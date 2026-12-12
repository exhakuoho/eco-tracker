/*
 * FactoryJarvis V2 公開預覽版 — 瀏覽器內模擬後端
 *
 * 把前端對 /v2/* 的 fetch 攔截下來，在訪客自己的瀏覽器裡回應。
 * 邏輯逐條移植自 V2 後端（statistics / energy / service / fsm / segments / dossiers / inventory / factory / review）
 * 與一鍵 Demo 模擬包（seed_demo.py / live_sim.py）。
 * 所有資料皆為模擬；任何操作只存在這個分頁的記憶體裡，重新整理即重置，不會連到任何伺服器。
 */
(() => {
  'use strict'

  const TZ = 8 * 3600 // Asia/Taipei，無夏令時間
  const OP_KEY = 'preview-operator'
  const ADMIN_KEY = 'preview-admin'
  const FIELDS = { before: ['product_name', 'material'], after: ['product_g', 'scrap_g', 'result'] }
  const PHASE_NAMES = ['預熱', '校正', '列印', '待機']
  const DETAIL_KEYS = ['product_name', 'material', 'product_g', 'scrap_g', 'result', 'product_type']
  const now = () => Date.now() / 1000
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value))

  class HttpError extends Error {
    constructor(status, detail) { super(detail); this.status = status; this.detail = detail }
  }

  // ---------- 亂數 ----------
  function mulberry32(seed) {
    let a = seed
    return () => {
      a |= 0; a = a + 0x6D2B79F5 | 0
      let t = Math.imul(a ^ a >>> 15, 1 | a)
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
      return ((t ^ t >>> 14) >>> 0) / 4294967296
    }
  }
  const seedRandom = mulberry32(20261211)
  const between = (random, lo, hi) => lo + (hi - lo) * random()
  const round1 = value => Math.round(value * 10) / 10

  // ---------- 台北時間 ----------
  const dayKey = t => new Date((t + TZ) * 1000).toISOString().slice(0, 10)
  const midnightOf = key => Date.parse(key + 'T00:00:00Z') / 1000 - TZ
  function addDays(key, days) {
    const date = new Date(key + 'T00:00:00Z')
    date.setUTCDate(date.getUTCDate() + days)
    return date.toISOString().slice(0, 10)
  }
  const localHour = t => { const d = new Date((t + TZ) * 1000); return d.getUTCHours() + d.getUTCMinutes() / 60 }

  function timeBound(value) {
    const text = String(value).trim()
    let stamp
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) stamp = Number(text)
    else {
      const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text)
      if (!m) throw new HttpError(422, 'Use Unix seconds or ISO 8601 dates')
      const [, y, mo, d, h = '00', mi = '00', s = '00', frac = '', zone] = m
      const base = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) / 1000 + (frac ? Number(frac) : 0)
      if (!zone) stamp = base - TZ
      else if (zone === 'Z') stamp = base
      else {
        const sign = zone[0] === '-' ? -1 : 1
        const digits = zone.slice(1).replace(':', '')
        stamp = base - sign * (Number(digits.slice(0, 2)) * 3600 + Number(digits.slice(2)) * 60)
      }
    }
    if (!Number.isFinite(stamp)) throw new HttpError(422, 'Use Unix seconds or ISO 8601 dates')
    return stamp
  }

  function elapsedWindow(start, end) {
    const left = timeBound(start), right = timeBound(end)
    if (right <= left) throw new HttpError(422, 'Use a supported date range with start before end')
    const current = now()
    return [Math.min(left, current), Math.min(right, current)]
  }

  // ---------- 資料 ----------
  const state = {
    devices: [],
    samples: {},
    jobs: [],
    settlements: {},
    segments: {},
    revisions: [],
    productTypes: [],
    factors: [],
    rollups: new Map(),
    seq: 0,
  }
  const listeners = new Set()

  function publish(type, data) {
    const frame = `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    for (const send of listeners) send(frame)
  }

  const device = id => {
    const found = state.devices.find(item => item.id === id)
    if (!found) throw new HttpError(404, 'Unknown devices id')
    return found
  }
  const jobRow = id => {
    const found = state.jobs.find(item => item.id === id)
    if (!found) throw new HttpError(404, 'Unknown jobs id')
    return found
  }

  function lowerBound(array, value) {
    let lo = 0, hi = array.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (array[mid] < value) lo = mid + 1; else hi = mid }
    return lo
  }

  function sampleRow(id, index) {
    const s = state.samples[id]
    return {
      device: id, t: s.t[index], watts: s.w[index], daily_raw: null, total_raw: s.total[index],
      counter_unit: s.unit[index], online: 1, quality: 'ok', hint: null, provenance: 'simulation',
    }
  }

  // ---------- energy.py ----------
  function forEachSegment(id, start, end, gap, visit) {
    const s = state.samples[id], T = s.t, W = s.w
    const limit = end + gap
    for (let i = lowerBound(T, start - gap); i + 1 < T.length && T[i + 1] <= limit; i++) {
      const at = T[i], bt = T[i + 1], dt = bt - at
      const left = Math.max(start, at), right = Math.min(end, bt)
      if (left >= right || dt > gap) continue
      const slope = (W[i + 1] - W[i]) / dt
      visit(i, i + 1, left, right, Math.max(0, W[i] + slope * (left - at)), Math.max(0, W[i] + slope * (right - at)))
    }
  }

  function integrate(id, start, end, gap) {
    const s = state.samples[id]
    let wh = 0, covered = 0, counterWh = 0, counterSeconds = 0, resets = 0
    forEachSegment(id, start, end, gap, (a, b, left, right, first, last) => {
      const seconds = right - left
      wh += (first + last) / 2 * seconds / 3600
      covered += seconds
      const unit = s.unit[a]
      if (unit !== s.unit[b] || unit === 'unknown' || s.total[a] == null || s.total[b] == null) return
      const delta = s.total[b] - s.total[a]
      if (delta < 0) { resets++; return }
      counterWh += delta * (unit === 'kWh' ? 1000 : 1) * seconds / (s.t[b] - s.t[a])
      counterSeconds += seconds
    })
    const duration = Math.max(0, end - start)
    return {
      duration_s: duration,
      covered_s: covered,
      missing_s: Math.max(0, duration - covered),
      observed_kwh: covered ? wh / 1000 : null,
      energy_kwh: covered && Math.abs(duration - covered) < 1e-5 ? wh / 1000 : null,
      counter_kwh: counterSeconds && Math.abs(duration - counterSeconds) < 1e-5 ? counterWh / 1000 : null,
      counter_resets: resets,
    }
  }

  // ---------- statistics.py ----------
  function coverageFields(duration, covered) {
    const missing = Math.max(0, duration - covered)
    return {
      duration_s: duration, covered_s: covered, missing_s: missing,
      coverage_ratio: duration ? Math.min(1, covered / duration) : null,
      complete: Boolean(covered) && missing < 1e-5,
    }
  }

  const atOrAbove = (lo, hi, threshold) => lo >= threshold ? 1 : hi <= threshold ? 0 : (hi - threshold) / (hi - lo)

  function median(values) {
    const sorted = [...values].sort((a, b) => a - b)
    const mid = sorted.length >> 1
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  }

  function measurements(id, profile, start, end) {
    let wattSeconds = 0, covered = 0, operating = 0, off = 0, minimum = null, maximum = null
    forEachSegment(id, start, end, profile.max_gap_s, (a, b, left, right, first, last) => {
      const seconds = right - left
      const lo = Math.min(first, last), hi = Math.max(first, last)
      covered += seconds
      wattSeconds += (lo + hi) / 2 * seconds
      minimum = minimum === null ? lo : Math.min(minimum, lo)
      maximum = maximum === null ? hi : Math.max(maximum, hi)
      operating += seconds * atOrAbove(lo, hi, profile.active_w)
      if (hi === 0) off += seconds
    })
    const s = state.samples[id]
    const idle = []
    for (let i = lowerBound(s.t, start); i < s.t.length && s.t[i] < end; i++) {
      if (s.w[i] > 0 && s.w[i] <= profile.idle_w) idle.push(s.w[i])
    }
    return {
      kwh: covered ? wattSeconds / 3_600_000 : null,
      covered_s: covered,
      avg_w: covered ? wattSeconds / covered : null,
      max_w: maximum,
      min_w: minimum,
      standby_w: idle.length ? median(idle) : null,
      operating_s: operating,
      off_s: off,
    }
  }

  function deviceMetrics(dev, start, end) {
    const { kwh, ...stats } = measurements(dev.id, dev.config, start, end) // 回應模型不含 kwh
    const covered = stats.covered_s
    return {
      ...stats,
      ...coverageFields(end - start, covered),
      device: dev.id, start, end,
      operating_rate: covered ? stats.operating_s / covered : null,
      off_ratio: covered ? stats.off_s / covered : null,
    }
  }

  function bucketDay(key, bucket) {
    if (bucket === 'week') {
      const weekday = (new Date(key + 'T00:00:00Z').getUTCDay() + 6) % 7
      return addDays(key, -weekday)
    }
    if (bucket === 'month') return key.slice(0, 8) + '01'
    if (bucket === 'year') return key.slice(0, 4) + '-01-01'
    return key
  }

  function daily(dev, key, dayStart, dayEnd, left, right, today) {
    const cacheable = key < today && left === dayStart && right === dayEnd
    const cacheKey = dev.id + '|' + key
    if (cacheable && state.rollups.has(cacheKey)) return state.rollups.get(cacheKey)
    const stats = measurements(dev.id, dev.config, left, right)
    if (cacheable) state.rollups.set(cacheKey, { device: dev.id, day_start: dayStart, day_end: dayEnd, ...stats })
    return stats
  }

  function invalidateRollups(id, stamp, gap) {
    for (const [key, row] of state.rollups) {
      if (row.device === id && row.day_end > stamp - gap && row.day_start <= stamp + gap) state.rollups.delete(key)
    }
  }

  function energySummary(devices, bucket, start, end) {
    const today = dayKey(now())
    let key = dayKey(start)
    let dayStart = midnightOf(key)
    const buckets = new Map()
    while (Math.max(start, dayStart) < end) {
      const next = addDays(key, 1)
      const dayEnd = midnightOf(next)
      const left = Math.max(start, dayStart), right = Math.min(end, dayEnd)
      const label = bucketDay(key, bucket)
      let totals = buckets.get(label)
      if (!totals) { totals = { start: left, end: right, duration: 0, covered: 0, kwh: 0 }; buckets.set(label, totals) }
      totals.end = right
      totals.duration += (right - left) * devices.length
      for (const dev of devices) {
        const stats = daily(dev, key, dayStart, dayEnd, left, right, today)
        totals.covered += stats.covered_s
        totals.kwh += stats.kwh || 0
      }
      key = next
      dayStart = dayEnd
    }
    const items = []
    for (const [date, totals] of buckets) {
      const quality = coverageFields(totals.duration, totals.covered)
      items.push({
        date, start: totals.start, end: totals.end, ...quality,
        observed_kwh: totals.covered ? totals.kwh : null,
        kwh: quality.complete ? totals.kwh : null,
      })
    }
    return { timezone: 'Asia/Taipei', bucket, device_count: devices.length, items }
  }

  // ---------- product_types.py ----------
  function latestType(key) {
    const versions = state.productTypes.filter(type => type.id === key)
    if (!versions.length) throw new HttpError(404, 'Unknown product type')
    return clone(versions.reduce((a, b) => (b.version > a.version ? b : a)))
  }
  function allLatestTypes() {
    const ids = [...new Set(state.productTypes.map(type => type.id))].sort()
    return ids.map(latestType)
  }
  function saveType(key, current, settings) {
    if (current && Object.entries(settings).every(([k, v]) => JSON.stringify(current[k]) === JSON.stringify(v))) return current
    const record = { id: key, version: current ? current.version + 1 : 1, name: settings.name, fields: clone(FIELDS), phases: clone(settings.phases), active: Boolean(settings.active) }
    state.productTypes.push(record)
    return clone(record)
  }
  function typeWrite(body) {
    if (!body || typeof body !== 'object') throw new HttpError(422, 'Invalid body')
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) throw new HttpError(422, 'name is required')
    const phases = body.phases ?? {}
    if (typeof phases !== 'object' || Array.isArray(phases) || Object.keys(phases).some(k => !PHASE_NAMES.includes(k))) {
      throw new HttpError(422, 'phases must use 預熱/校正/列印/待機')
    }
    return { name, phases, active: body.active === undefined ? true : Boolean(body.active) }
  }

  // ---------- inventory.py ----------
  function matchingFactors(material) {
    const candidates = {}
    for (const row of state.factors) {
      if ((row.kind === 'electricity' && row.material === '') || (row.kind !== 'electricity' && row.material === material)) {
        candidates[row.kind] = row.kind in candidates ? null : clone(row)
      }
    }
    return candidates
  }
  function flows(details, energy, factors) {
    const product = details.product_g ?? null, scrap = details.scrap_g ?? null
    const masses = product !== null && scrap !== null ? (product + scrap) / 1000 : null
    const quantities = [
      ['electricity', 'input', 'kWh', energy],
      ['material', 'input', 'kg', masses],
      ['waste', 'output', 'kg', scrap !== null ? scrap / 1000 : null],
    ]
    return quantities.map(([kind, direction, unit, amount]) => {
      const factor = factors[kind] ?? null
      return { flow: kind, direction, unit, amount, factor, kgco2e: factor && amount !== null ? amount * factor.kgco2e_per_unit : null }
    })
  }

  // ---------- service.py ----------
  const latestSettlement = job => {
    const list = state.settlements[job.id] || []
    return list.length ? list[list.length - 1] : null
  }

  function settle(job) {
    const gap = job.settings.max_gap_s
    const list = state.settlements[job.id] || (state.settlements[job.id] = [])
    list.push({
      version: job.version,
      metrics: { total: integrate(job.device, job.start, job.end, gap), factors: matchingFactors(job.details.material) },
      provenance: 'simulation',
    })
  }

  function fullDetails(details) {
    const out = {}
    for (const key of DETAIL_KEYS) out[key] = details[key] ?? null
    return out
  }

  // review.py：已取消的記錄在資料裡仍是 pending＋Cancelled，對外才換算成 cancelled
  const reviewOf = job => job.state === 'Cancelled' && job.review !== 'confirmed' ? 'cancelled' : job.review

  function summary(job, live = true) {
    const settlement = latestSettlement(job)
    let metrics = settlement ? settlement.metrics.total : null
    if (!metrics && live && job.end === null) {
      const end = Math.max(now(), job.last_t || 0, job.start)
      metrics = integrate(job.device, job.start, end, job.settings.max_gap_s)
    }
    const energy = metrics ? metrics.energy_kwh : null
    return clone({
      id: job.id, device: job.device, start: job.start, end: job.end, state: job.state,
      review: reviewOf(job), version: job.version, details: fullDetails(job.details),
      product_type_snapshot: job.product_type_snapshot, file: null, metrics,
      lci: flows(job.details, energy, settlement ? settlement.metrics.factors : {}),
      provenance: 'simulation',
    })
  }

  function validateWindow(id, start, end, exclude = '') {
    if (end !== null && end <= start) throw new HttpError(422, 'End must follow start')
    // 已取消的記錄不佔機台時段
    const overlap = state.jobs.some(job => job.device === id && job.id !== exclude && reviewOf(job) !== 'cancelled'
      && (job.end === null || job.end > start) && (end === null || job.start < end))
    if (overlap) throw new HttpError(409, 'Time window overlaps another job')
  }

  function audit(job, actor, reason, old) {
    state.revisions.push({ id: state.revisions.length + 1, job: job.id, t: now(), actor, reason, previous: old ? clone(old) : null, replacement: clone(job) })
  }

  const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16)
  }))

  function createJob(body, recovered = false, shared = null) {
    if (!body || typeof body !== 'object' || !body.details || !nonEmpty(body.request_id)) throw new HttpError(422, 'Invalid job request')
    const dev = device(body.device)
    if (dev.kind === 'facility') throw new HttpError(409, 'Facility devices cannot record product jobs')
    const details = {
      product_type: String(body.details.product_type ?? '').trim(),
      product_name: String(body.details.product_name ?? '').trim(),
      material: String(body.details.material ?? '').trim(),
    }
    if (!details.product_type || !details.product_name || !details.material) throw new HttpError(422, 'Product name and material are required')
    const prior = state.jobs.find(job => job.request_id === body.request_id)
    if (prior) {
      const first = state.revisions.find(revision => revision.job === prior.id).replacement
      if (first.device !== body.device || Object.entries(details).some(([k, v]) => first.details[k] !== v)) {
        throw new HttpError(409, 'Request key already used for a different operation')
      }
      return summary(prior)
    }
    const productType = latestType(details.product_type)
    if (!productType.active) throw new HttpError(409, 'Product type is inactive')
    const start = recovered ? body.start : shared ? shared.start : now()
    const end = recovered ? body.end : null
    validateWindow(body.device, start, end)
    if (recovered) {
      const t = state.samples[body.device].t
      const index = lowerBound(t, start)
      if (index >= t.length || t[index] > end) throw new HttpError(422, 'No evidence in selected interval')
    }
    const job = {
      id: shared ? shared.id : uuid(), request_id: body.request_id, device: body.device, start, end,
      state: recovered ? 'Completed' : 'Idle', review: recovered ? 'pending' : 'recording',
      active_since: null, low_since: null, last_t: null, paused: 0,
      settings: clone(dev.config), details, version: 1, product_type_snapshot: productType, seq: ++state.seq,
    }
    state.jobs.push(job)
    audit(job, recovered ? body.actor : 'operator', recovered ? body.reason : 'start', null)
    if (recovered) settle(job)
    return summary(job)
  }

  function revisedDetails(old, changes, confirm) {
    const details = { ...old.details }
    const updates = changes && typeof changes === 'object' ? changes : {}
    for (const key of FIELDS.before) {
      if (key in updates && (updates[key] === null || !nonEmpty(updates[key]))) throw new HttpError(422, 'Product name and material are required')
    }
    for (const key of ['product_g', 'scrap_g']) {
      if (key in updates && updates[key] !== null && !(typeof updates[key] === 'number' && Number.isFinite(updates[key]) && updates[key] >= 0)) {
        throw new HttpError(422, key + ' must be a non-negative number')
      }
    }
    if ('result' in updates && updates.result !== null && !['success', 'failed'].includes(updates.result)) throw new HttpError(422, 'result must be success or failed')
    for (const [key, value] of Object.entries(updates)) {
      if (DETAIL_KEYS.includes(key) && key !== 'product_type') details[key] = typeof value === 'string' ? value.trim() : value
    }
    if (confirm) {
      const missing = [...FIELDS.before, ...FIELDS.after].filter(key => details[key] == null)
      if (missing.length) throw new HttpError(422, 'Required product details: ' + missing.join(', '))
    }
    return details
  }

  function requireAudit(body) {
    if (!body || typeof body !== 'object') throw new HttpError(422, 'Invalid body')
    if (!Number.isInteger(body.version) || body.version < 1) throw new HttpError(422, 'version is required')
    if (!nonEmpty(body.actor)) throw new HttpError(422, 'actor is required')
    if (!nonEmpty(body.reason)) throw new HttpError(422, 'reason is required')
  }

  function editJob(id, body) {
    requireAudit(body)
    const job = jobRow(id)
    if (job.version !== body.version) throw new HttpError(409, 'Refresh job before saving changes')
    if (job.end === null) throw new HttpError(409, 'Job is still recording')
    if (reviewOf(job) === 'cancelled') throw new HttpError(409, 'Cancelled jobs cannot be edited')
    const old = clone(job)
    const start = body.start == null ? job.start : body.start
    const end = body.end == null ? job.end : body.end
    validateWindow(job.device, start, end, id)
    const details = revisedDetails(job, body.details, Boolean(body.confirm))
    Object.assign(job, { start, end, details, review: body.confirm ? 'confirmed' : 'pending', version: job.version + 1 })
    audit(job, body.actor.trim(), body.reason.trim(), old)
    settle(job)
    return summary(job)
  }

  function completeJob(id, body) {
    requireAudit(body)
    const job = jobRow(id)
    if (job.version !== body.version || job.end !== null) throw new HttpError(409, 'Refresh job before completing')
    const old = clone(job)
    const end = body.end != null ? body.end : Math.max(now(), (job.last_t || job.start) + 1e-6)
    validateWindow(job.device, job.start, end, id)
    Object.assign(job, { end, state: 'Completed', review: 'pending', version: job.version + 1 })
    audit(job, body.actor, body.reason, old)
    settle(job)
    return summary(job)
  }

  function cancelJob(id, body) {
    requireAudit(body)
    const job = jobRow(id)
    if (job.version !== body.version || job.end !== null) throw new HttpError(409, 'Refresh job before cancelling')
    const old = clone(job)
    Object.assign(job, { end: now(), state: 'Cancelled', review: 'pending', version: job.version + 1 })
    audit(job, body.actor, body.reason, old)
    settle(job)
    return summary(job)
  }

  function liveUpdate(id, body) {
    requireAudit({ ...body, reason: body?.reason ?? 'live_update' })
    const job = jobRow(id)
    if (job.version !== body.version) throw new HttpError(409, 'Refresh job before saving changes')
    if (job.end !== null) throw new HttpError(409, 'Job is no longer recording; use PATCH /v2/jobs/{job}')
    const old = clone(job)
    job.details = revisedDetails(job, body.details, false)
    job.version += 1
    audit(job, body.actor, body.reason ?? 'live_update', old)
    return summary(job)
  }

  function jobSummaries({ device: id, product_type: type, start, end, review, limit, offset }) {
    return state.jobs
      .filter(job => (id == null || job.device === id) && (type == null || job.details.product_type === type)
        && (start == null || job.start >= start) && (end == null || job.start < end)
        && (review == null ? reviewOf(job) !== 'cancelled' : reviewOf(job) === review)) // 沒指定 review 時不含已取消
      .sort((a, b) => b.start - a.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(offset, offset + limit)
      .map(job => summary(job, false))
  }

  // ---------- fsm.py ----------
  function advance(id, sample) {
    const job = state.jobs.find(item => item.device === id && item.end === null)
    const t = sample.t
    if (!job || t < job.start || (job.last_t !== null && t <= job.last_t)) return false
    const cfg = job.settings
    let next = job.state, active = job.active_since, low = job.low_since, paused = job.paused, end = null
    if (job.last_t !== null && t - job.last_t > cfg.max_gap_s) low = null
    if (paused) { next = 'Paused'; low = null }
    else if (sample.watts >= cfg.active_w) {
      paused = 0; low = null
      active = active === null ? t : active
      next = t - active >= cfg.warmup_s ? 'Running' : 'Preheating'
    } else if (active !== null && sample.watts <= cfg.idle_w) {
      low = low === null ? t : low
      next = 'Cooling'; paused = 0
      if (t > low && t - low >= cfg.idle_hold_s) { next = 'Completed'; end = low }
    } else {
      low = null
      next = active !== null ? 'Running' : 'Idle'
    }
    const changed = next !== job.state
    Object.assign(job, { state: next, active_since: active, low_since: low, last_t: t, paused, end })
    if (end !== null) { job.review = 'pending'; settle(job) }
    return changed || end !== null
  }

  function addSample(id, t, watts, total = null, unit = 'unknown') {
    const s = state.samples[id]
    if (s.t.length && t <= s.t[s.t.length - 1]) return false
    s.t.push(t); s.w.push(watts); s.total.push(total); s.unit.push(unit)
    invalidateRollups(id, t, device(id).config.max_gap_s)
    return advance(id, { t, watts })
  }

  // ---------- segments.py ----------
  function splitByPhases(phases, id, start, end) {
    const s = state.samples[id]
    const pts = []
    for (let i = lowerBound(s.t, start); i < s.t.length && s.t[i] <= end; i++) pts.push([s.t[i], s.w[i]])
    const span = end - start
    if (span <= 0) throw new HttpError(422, 'Invalid settlement window')
    const preheat = phases && typeof phases === 'object' ? phases['預熱'] : null
    const mode = preheat && typeof preheat === 'object' ? preheat.demo_mode : null
    let t1 = null, t2 = null, t3 = null
    if (pts.length >= 4) {
      if (mode === 'laser_engraving') {
        for (const [t, w] of pts) {
          if (t > start && t1 === null && w < 50) t1 = t
          else if (t1 !== null && t2 === null && w >= 100) t2 = t
          else if (t2 !== null && t3 === null && w <= 22) { t3 = t; break }
        }
      } else {
        let seenPreheat = false
        for (const [t, w] of pts) {
          if (w >= 180) seenPreheat = true
          else if (seenPreheat && t1 === null && w < 100 && t > start) t1 = t
          else if (t1 !== null && t2 === null && w >= 100) t2 = t
          else if (t2 !== null && t3 === null && w <= 20) { t3 = t; break }
        }
      }
    }
    if (t1 === null || !(start < t1 && t1 < end)) t1 = start + span * 0.14
    if (t2 === null || !(t1 < t2 && t2 < end)) t2 = Math.min(end - span * 0.2, t1 + span * 0.12)
    if (t3 === null || !(t2 < t3 && t3 < end)) t3 = Math.max(t2 + span * 0.1, end - span * 0.12)
    if (!(start < t1 && t1 < t2 && t2 < t3 && t3 < end)) {
      t1 = start + span * 0.14; t2 = start + span * 0.25; t3 = start + span * 0.88
    }
    return [['預熱', start, t1], ['校正', t1, t2], ['列印', t2, t3], ['待機', t3, end]]
  }

  function requireSettlement(job) {
    const settlement = latestSettlement(job)
    if (!settlement) throw new HttpError(409, 'This job has no settlement')
    return settlement.version
  }
  const segmentResult = (version, status, message = null, items = []) => ({ settlement_version: version, status, message, items })

  function getSegments(job) {
    const version = requireSettlement(job)
    const saved = state.segments[job.id + '|' + version]
    if (saved && saved.length) {
      return segmentResult(version, 'ready', null, saved.map(segment => ({
        name: segment.name, start: segment.start, end: segment.end, kwh: segment.kwh, observed_kwh: segment.observed_kwh,
        ...coverageFields(segment.end - segment.start, segment.covered_s),
      })))
    }
    if (!Object.keys(job.product_type_snapshot.phases || {}).length) return segmentResult(version, 'rules_not_configured', '尚未設定切段標準')
    return segmentResult(version, 'pending', '尚未切段')
  }

  function generateSegments(job) {
    const version = requireSettlement(job)
    const phases = job.product_type_snapshot.phases || {}
    if (!Object.keys(phases).length) return segmentResult(version, 'rules_not_configured', '尚未設定切段標準')
    const windows = splitByPhases(phases, job.device, job.start, job.end)
    state.segments[job.id + '|' + version] = windows.map(([name, start, end]) => {
      const metric = integrate(job.device, start, end, job.settings.max_gap_s)
      return { name, start, end, kwh: metric.energy_kwh, observed_kwh: metric.observed_kwh, covered_s: metric.covered_s }
    })
    return getSegments(job)
  }

  // ---------- dossiers.py ----------
  function revisionState(raw) {
    if (!raw) return null
    return { start: raw.start, end: raw.end, review: reviewOf(raw), version: raw.version, details: fullDetails(raw.details) }
  }

  function dossier(id) {
    const job = jobRow(id)
    const segments = getSegments(job)
    const base = summary(job)
    const metric = base.metrics
    let quality = coverageFields(metric.duration_s, metric.covered_s)
    let energy = metric.energy_kwh
    let observed = metric.observed_kwh
    let carbon = base.lci
    if (segments.items.length) {
      const phases = segments.items.filter(item => item.name !== '待機')
      quality = coverageFields(phases.reduce((a, p) => a + p.duration_s, 0), phases.reduce((a, p) => a + p.covered_s, 0))
      observed = quality.covered_s ? phases.reduce((a, p) => a + (p.observed_kwh || 0), 0) : null
      energy = phases.every(p => p.kwh !== null) ? phases.reduce((a, p) => a + p.kwh, 0) : null
      carbon = flows(base.details, energy, Object.fromEntries(carbon.map(flow => [flow.flow, flow.factor])))
    }
    const emissions = carbon.map(flow => flow.kgco2e)
    return {
      id: base.id, device: base.device, state: base.state, start: base.start, end: base.end, review: base.review,
      version: segments.settlement_version, provenance: 'simulation', details: base.details,
      product_type_snapshot: base.product_type_snapshot, total_kwh: energy, observed_kwh: observed, quality, segments,
      carbon: { total_kgco2e: emissions.every(v => v !== null) ? emissions.reduce((a, b) => a + b, 0) : null, flows: carbon },
      revisions: state.revisions.filter(r => r.job === id).map(r => ({
        t: r.t, actor: r.actor, reason: r.reason, previous: revisionState(r.previous), replacement: revisionState(r.replacement),
      })),
    }
  }

  function workbookRows(record) {
    const type = record.product_type_snapshot
    return {
      '產品檔案': [{
        job_id: record.id, device: record.device, start: record.start, end: record.end, review: record.review,
        state: record.state, version: record.version, provenance: record.provenance,
        product_type_name: type.name, product_type_version: type.version, ...record.details,
        total_kwh: record.total_kwh, observed_kwh: record.observed_kwh, ...record.quality,
        total_kgco2e: record.carbon.total_kgco2e, segments_status: record.segments.status, segments_message: record.segments.message,
      }],
      '製程段': record.segments.items.map(item => ({ name: item.name, ...item })),
      '碳排': record.carbon.flows.map(flow => {
        const { factor, ...rest } = flow
        return { ...rest, factor: factor ? JSON.stringify(factor) : null }
      }),
      '修訂紀錄': record.revisions.map(r => ({
        ...r, previous: r.previous ? JSON.stringify(r.previous) : null, replacement: JSON.stringify(r.replacement),
      })),
    }
  }

  // ---------- 最小 XLSX（zip stored）產生器 ----------
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0 }
    return table
  })()
  function crc32(bytes) {
    let c = 0xFFFFFFFF
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8)
    return (c ^ 0xFFFFFFFF) >>> 0
  }
  function zip(files) {
    const encoder = new TextEncoder()
    const chunks = [], central = []
    let offset = 0
    for (const [name, text] of files) {
      const nameBytes = encoder.encode(name), data = encoder.encode(text), crc = crc32(data)
      const local = new DataView(new ArrayBuffer(30))
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true)
      local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true)
      local.setUint16(26, nameBytes.length, true)
      chunks.push(new Uint8Array(local.buffer), nameBytes, data)
      const entry = new DataView(new ArrayBuffer(46))
      entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true)
      entry.setUint32(16, crc, true); entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true)
      entry.setUint16(28, nameBytes.length, true); entry.setUint32(42, offset, true)
      central.push(new Uint8Array(entry.buffer), nameBytes)
      offset += 30 + nameBytes.length + data.length
    }
    const size = central.reduce((a, c) => a + c.length, 0)
    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true)
    end.setUint32(12, size, true); end.setUint32(16, offset, true)
    return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  }
  const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  function cellRef(col, row) { let s = ''; col++; while (col) { const m = (col - 1) % 26; s = String.fromCharCode(65 + m) + s; col = (col - m - 1) / 26 } return s + row }
  function sheetXml(rows) {
    const header = rows.length ? Object.keys(rows[0]) : []
    const lines = rows.length ? [header, ...rows.map(row => header.map(key => row[key]))] : []
    const body = lines.map((values, r) => `<row r="${r + 1}">` + values.map((value, c) => {
      const ref = cellRef(c, r + 1)
      if (value === null || value === undefined) return ''
      if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`
      if (typeof value === 'boolean') return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`
      const text = typeof value === 'object' ? JSON.stringify(value) : value
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`
    }).join('') + '</row>').join('')
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`
  }
  function workbook(sheets) {
    const names = Object.keys(sheets)
    const files = [
      ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
      ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
      ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`],
      ...names.map((name, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheets[name])]),
    ]
    return zip(files)
  }

  // ---------- 一鍵 Demo 模擬資料（seed_demo.py 移植） ----------
  function seed() {
    const current = now()
    const today = dayKey(current)
    const profile = (idle_w, active_w, idle_hold_s, warmup_s) => ({ idle_w, active_w, idle_hold_s, warmup_s, max_gap_s: 25 })
    state.devices = [
      { id: 'SIM-H2D', name: 'H2D 3D 列印機', kind: 'production', config: profile(12, 35, 8, 4) },
      { id: 'SIM-BEAMO2', name: 'beamo2 雷射雕刻機', kind: 'production', config: profile(15, 40, 8, 3) },
      { id: 'SIM-PC', name: '電腦＋雙螢幕', kind: 'facility', config: profile(20, 60, 60, 10) },
      { id: 'SIM-AC', name: '冷氣', kind: 'facility', config: profile(25, 150, 60, 10) },
      { id: 'SIM-LIGHTS', name: '電燈', kind: 'facility', config: profile(5, 30, 60, 5) },
      { id: 'SIM-EXHAUST', name: '排風濾煙設備', kind: 'facility', config: profile(10, 30, 60, 10) },
    ]
    for (const dev of state.devices) state.samples[dev.id] = { t: [], w: [], total: [], unit: [] }

    const fields = clone(FIELDS)
    state.productTypes = [
      { id: '3d_print', version: 1, name: '3D 列印', fields, phases: {}, active: true },
      { id: 'laser_engraving', version: 1, name: '雷射雕刻', fields: clone(FIELDS), phases: {}, active: true },
      { id: '3d_print', version: 2, name: '3D 列印', fields: clone(FIELDS), active: true, phases: {
        '預熱': { demo_mode: '3d_print', min_w: 180, note: '熱床與噴頭升溫（Demo 模擬規則）' },
        '校正': { demo_mode: '3d_print', range_w: [50, 98], note: '自動調平與振動補償（Demo 模擬規則）' },
        '列印': { demo_mode: '3d_print', min_w: 100, note: '主體列印（Demo 模擬規則）' },
        '待機': { demo_mode: '3d_print', max_w: 20, note: '列印完成降溫待機（不計入產品總耗電）' },
      } },
      { id: 'laser_engraving', version: 2, name: '雷射雕刻', fields: clone(FIELDS), active: true, phases: {
        '預熱': { demo_mode: 'laser_engraving', range_w: [52, 78], note: '水冷啟動與初始化（Demo 模擬規則）' },
        '校正': { demo_mode: 'laser_engraving', range_w: [30, 49], note: '對焦與走框定位（Demo 模擬規則）' },
        '列印': { demo_mode: 'laser_engraving', min_w: 100, note: '雷射加工主體（Demo 模擬規則）' },
        '待機': { demo_mode: 'laser_engraving', max_w: 22, note: '加工完成排煙待機（不計入產品總耗電）' },
      } },
    ]

    state.factors = [
      ['f-elec-tw', 'electricity', '', 'tw-2024', 'MOEA 模擬參考', 0.474],
      ['f-mat-pla', 'material', 'PLA', 'demo-1', 'ecoinvent 參考', 2.40],
      ['f-mat-petg', 'material', 'PETG', 'demo-1', 'ecoinvent 參考', 3.10],
      ['f-mat-wood', 'material', '椴木合板', 'demo-1', 'ecoinvent 參考', 0.65],
      ['f-mat-acrylic', 'material', '壓克力', 'demo-1', 'ecoinvent 參考', 4.20],
      ['f-waste-pla', 'waste', 'PLA', 'demo-1', '處理係數參考', 0.08],
      ['f-waste-petg', 'waste', 'PETG', 'demo-1', '處理係數參考', 0.09],
      ['f-waste-wood', 'waste', '椴木合板', 'demo-1', '處理係數參考', 0.04],
      ['f-waste-acrylic', 'waste', '壓克力', 'demo-1', '處理係數參考', 0.12],
    ].map(([id, kind, material, version, source, kgco2e_per_unit]) => ({ id, kind, material, version, source, kgco2e_per_unit }))

    const ts = (offset, hour) => midnightOf(addDays(today, offset)) + Math.floor(hour) * 3600 + Math.floor((hour - Math.floor(hour)) * 60) * 60
    const specs = [
      { key: 'demo-h2d-1', dev: 'SIM-H2D', pt: '3d_print', day: -4, hour: 10.0, dur: 5400, name: '手機支架 V2', mat: 'PLA', pg: 42.5, sg: 3.8, res: 'success', confirm: true, actor: '林工程師', segment: true },
      { key: 'demo-h2d-2', dev: 'SIM-H2D', pt: '3d_print', day: -2, hour: 14.0, dur: 7200, name: '感測器外殼', mat: 'PETG', pg: 68.0, sg: 6.2, res: 'success', confirm: true, actor: '林工程師', segment: true },
      { key: 'demo-h2d-3', dev: 'SIM-H2D', pt: '3d_print', day: -1, hour: 10.5, dur: 2700, name: '齒輪測試件', mat: 'PLA', pg: 15.0, sg: 18.4, res: 'failed', confirm: true, actor: '陳技術員', segment: false },
      { key: 'demo-h2d-4', dev: 'SIM-H2D', pt: '3d_print', day: 0, hour: 9.0, dur: 4500, name: '定位治具 A1', mat: 'PLA', pg: 31.2, sg: 2.5, res: 'success', confirm: true, actor: '林工程師', segment: true },
      { key: 'demo-h2d-5', dev: 'SIM-H2D', pt: '3d_print', day: 0, hour: 13.0, dur: 3600, name: '散熱導風罩', mat: 'PLA', pg: null, sg: null, res: null, confirm: false, actor: '陳技術員', segment: false },
      { key: 'demo-bm-1', dev: 'SIM-BEAMO2', pt: 'laser_engraving', day: -4, hour: 15.0, dur: 1800, name: '品牌木質名牌 ×10', mat: '椴木合板', pg: 85.0, sg: 12.0, res: 'success', confirm: true, actor: '陳技術員', segment: true },
      { key: 'demo-bm-2', dev: 'SIM-BEAMO2', pt: 'laser_engraving', day: -1, hour: 15.0, dur: 2400, name: '壓克力儀表板面板', mat: '壓克力', pg: 120.5, sg: 14.5, res: 'success', confirm: true, actor: '林工程師', segment: false },
      { key: 'demo-bm-3', dev: 'SIM-BEAMO2', pt: 'laser_engraving', day: 0, hour: 10.5, dur: 1500, name: '客製鑰匙圈', mat: '椴木合板', pg: 46.0, sg: 5.2, res: 'success', confirm: true, actor: '陳技術員', segment: true },
      { key: 'demo-bm-4', dev: 'SIM-BEAMO2', pt: 'laser_engraving', day: 0, hour: 14.0, dur: 1800, name: '雷雕杯墊組', mat: '椴木合板', pg: null, sg: null, res: null, confirm: false, actor: '陳技術員', segment: false },
    ]
    // 今天還沒到的工單改放在昨天同一時段（原模擬包會在清晨把工單擠在一起，公開版改用不重疊的安排）
    for (const spec of specs) {
      spec.start = ts(spec.day, spec.hour)
      if (spec.start + spec.dur > current - 60) spec.start = ts(spec.day - 1, spec.hour)
    }

    const intervals = { 'SIM-H2D': [], 'SIM-BEAMO2': [] }
    for (const spec of specs) intervals[spec.dev].push([spec.start, spec.start + spec.dur])
    intervals['SIM-H2D'].push([ts(-5, 11.0), ts(-5, 12.5)], [ts(-3, 13.5), ts(-3, 15.0)])
    intervals['SIM-BEAMO2'].push([ts(-5, 14.0), ts(-5, 14.5)], [ts(-3, 16.0), ts(-3, 16.6)])
    const gapStart = ts(-3, 10.0), gapEnd = ts(-3, 13.0)
    const within = (list, t) => list.some(([a, b]) => a <= t && t <= b)

    function powerAt(id, t) {
      const R = (lo, hi) => between(seedRandom, lo, hi)
      const facility = facilityPower(id, t, seedRandom)
      if (facility !== undefined) return facility
      if (id === 'SIM-EXHAUST') {
        const base = within(intervals['SIM-BEAMO2'], t) ? 46 : within(intervals['SIM-H2D'], t) ? 34 : 16
        return round1(base + R(-1.2, 1.2))
      }
      for (const [a, b] of intervals[id]) {
        if (a <= t && t <= b) {
          const frac = (t - a) / (b - a)
          if (id === 'SIM-H2D') {
            if (frac < 0.11) return round1(255 + R(-12, 18))
            if (frac < 0.19) return round1(74 + 10 * Math.sin(t / 25) + R(-5, 5))
            if (frac < 0.89) return round1(125 + 14 * Math.sin((t - a) / 90) + R(-6, 6))
            return round1(6.5 + R(-0.4, 0.4))
          }
          if (frac < 0.10) return round1(64 + R(-4, 5))
          if (frac < 0.19) return round1(40 + R(-3, 3))
          if (frac < 0.87) return round1(175 + 22 * Math.sin((t - a) / 35) + R(-12, 12))
          return round1(11.5 + R(-0.5, 0.5))
        }
      }
      if (localHour(t) < 7) return 0
      return round1((id === 'SIM-H2D' ? 6.2 : 11.2) + R(-0.4, 0.4))
    }

    const tStart = midnightOf(addDays(today, -5))
    const tEnd = Math.floor(current)
    const step = 20
    for (const dev of state.devices) {
      const s = state.samples[dev.id]
      let t = tStart
      for (; t <= tEnd; t += step) {
        if (gapStart <= t && t <= gapEnd) continue
        s.t.push(t); s.w.push(powerAt(dev.id, t)); s.total.push(null); s.unit.push('unknown')
      }
      if ((tEnd - tStart) % step !== 0) { s.t.push(tEnd); s.w.push(powerAt(dev.id, tEnd)); s.total.push(null); s.unit.push('unknown') }
    }

    for (const spec of specs) {
      const created = createJob({
        device: spec.dev, request_id: spec.key, start: spec.start, end: spec.start + spec.dur,
        actor: spec.actor, reason: '模擬歷史記錄',
        details: { product_type: spec.pt, product_name: spec.name, material: spec.mat },
      }, true)
      if (spec.confirm) {
        editJob(created.id, {
          version: created.version, actor: spec.actor, reason: '補填重量與結果', confirm: true,
          details: { product_g: spec.pg, scrap_g: spec.sg, result: spec.res },
        })
      }
      if (spec.segment) generateSegments(jobRow(created.id))
    }
    return tEnd
  }

  // 共用負載：依台北時段變化（與 seed_demo.py 相同公式）；回傳 undefined 代表不是這類設備
  function facilityPower(id, t, random) {
    const R = (lo, hi) => between(random, lo, hi)
    const hr = localHour(t)
    if (id === 'SIM-PC') return hr >= 8.5 && hr <= 19.5 ? round1(192 + 24 * Math.sin(t / 300) + R(-12, 15)) : round1(9.2 + R(-0.4, 0.4))
    if (id === 'SIM-AC') {
      if (hr < 9 || hr > 18.5) return 0
      const boost = 180 * Math.sin(Math.max(0, (hr - 9) / 9.5) * Math.PI)
      return round1(Math.max(120, 560 + boost + 140 * Math.sin(t / 600) + R(-20, 20)))
    }
    if (id === 'SIM-LIGHTS') return hr >= 8 && hr <= 20 ? round1(128 + R(-1.5, 1.5)) : 0
    return undefined
  }

  // ---------- 即時模擬器（live_sim.py 移植，每 2 秒一筆） ----------
  const totals = {}
  let lastLive = 0

  function livePower(id, t) {
    const R = (lo, hi) => between(Math.random, lo, hi)
    const active = devId => state.jobs.find(job => job.device === devId && job.review === 'recording')
    if (id === 'SIM-H2D') {
      const job = active(id)
      if (!job) return round1(6.2 + R(-0.3, 0.3))
      const age = t - job.start
      if (age < 6) return round1(260 + R(-6, 10))
      if (age < 10) return round1(75 + R(-5, 5))
      if (age < 22) return round1(125 + R(-10, 10))
      return round1(6.5 + R(-0.3, 0.3))
    }
    if (id === 'SIM-BEAMO2') {
      const job = active(id)
      if (!job) return round1(11.2 + R(-0.4, 0.4))
      const age = t - job.start
      if (age < 4) return round1(64 + R(-3, 4))
      if (age < 8) return round1(43 + R(-2, 2))
      if (age < 20) return round1(175 + R(-15, 18))
      return round1(11.4 + R(-0.4, 0.4))
    }
    if (id === 'SIM-EXHAUST') return round1((active('SIM-BEAMO2') ? 46 : active('SIM-H2D') ? 35 : 16.2) + R(-0.8, 0.8))
    return facilityPower(id, t, Math.random)
  }

  function emitAll(t, announce) {
    let jobChanged = false
    for (const dev of state.devices) {
      const watts = livePower(dev.id, t)
      totals[dev.id] = (totals[dev.id] || 0) + watts * (t - lastLive) / 3600
      const changed = addSample(dev.id, t, watts, Math.round(totals[dev.id] * 10000) / 10000, 'Wh')
      jobChanged = jobChanged || changed
      if (announce) {
        const job = [...state.jobs].filter(j => j.device === dev.id).sort((a, b) => b.start - a.start)[0]
        publish('sample', { device: dev.id, t, watts, online: true, quality: 'ok', job_id: job ? job.id : null, job_state: job ? job.state : null })
      }
    }
    lastLive = t
    return jobChanged
  }

  function liveTick() {
    const t = now()
    let changed = false
    // 分頁在背景時計時器會被瀏覽器放慢：把錯過的時間補齊（最多補 12 小時），避免曲線出現缺口
    if (t - lastLive > 4) {
      const from = Math.max(lastLive, t - 12 * 3600)
      if (from > lastLive) lastLive = from
      const step = t - from > 3600 ? 10 : 2
      for (let x = from + step; x < t - 1; x += step) changed = emitAll(x, false) || changed
    }
    changed = emitAll(t, true) || changed
    if (changed) publish('job_updated', {})
  }

  // ---------- 路由 ----------
  const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } })

  function authorize(key, role) {
    const allowed = role === 'admin' ? [ADMIN_KEY] : [OP_KEY, ADMIN_KEY]
    if (!allowed.includes(key)) throw new HttpError(401, 'A local sandbox key is required')
  }

  function streamResponse(signal) {
    const encoder = new TextEncoder()
    let send
    const body = new ReadableStream({
      start(controller) {
        send = frame => { try { controller.enqueue(encoder.encode(frame)) } catch { listeners.delete(send) } }
        listeners.add(send)
        send('event: ready\ndata: {"mode": "simulation", "unit_verified": false}\n\n')
        signal?.addEventListener('abort', () => { listeners.delete(send); try { controller.close() } catch { /* closed */ } })
      },
      cancel() { listeners.delete(send) },
    })
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } })
  }

  function parseBody(text) {
    if (text == null || text === '') return undefined
    try { return JSON.parse(text) } catch { throw new HttpError(422, 'Invalid JSON body') }
  }

  function intParam(params, name, fallback, min, max) {
    if (!params.has(name)) return fallback
    const value = Number(params.get(name))
    if (!Number.isInteger(value) || value < min || value > max) throw new HttpError(422, `Invalid ${name}`)
    return value
  }

  function route(method, path, params, body, key, signal) {
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent) // ['v2', ...]
    const [, head, id, sub] = parts
    const n = parts.length

    if (head === 'health' && n === 2 && method === 'GET') return json({ mode: 'simulation', provenance: 'simulation', unit_verified: false, schema: 2 })
    if (head === 'stream' && n === 2 && method === 'GET') {
      authorize(key || params.get('api_key') || '', 'operator')
      return streamResponse(signal)
    }

    if (head === 'devices') {
      authorize(key, 'operator')
      if (n === 2 && method === 'GET') {
        const current = now()
        return json([...state.devices].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(dev => {
          const s = state.samples[dev.id]
          const latest = s.t.length ? sampleRow(dev.id, s.t.length - 1) : null
          const active = state.jobs.find(job => job.device === dev.id && job.end === null)
          return { id: dev.id, name: dev.name, kind: dev.kind, profile: clone(dev.config), latest, stale: !latest || current - latest.t > dev.config.max_gap_s, active_job_id: active ? active.id : null }
        }))
      }
      if (n === 4 && sub === 'metrics' && method === 'GET') {
        const [left, right] = elapsedWindow(params.get('start') ?? '', params.get('end') ?? '')
        return json(deviceMetrics(device(id), left, right))
      }
      if (n === 4 && sub === 'samples' && method === 'GET') {
        device(id)
        const start = Number(params.get('start')), end = Number(params.get('end'))
        const after = params.has('after') ? Number(params.get('after')) : null
        const limit = intParam(params, 'limit', 2000, 1, 10000)
        const s = state.samples[id], items = []
        for (let i = lowerBound(s.t, start); i < s.t.length && s.t[i] <= end && items.length <= limit; i++) {
          if (after === null || s.t[i] > after) items.push(sampleRow(id, i))
        }
        return json({ items: items.slice(0, limit), next_after: items.length > limit ? items[limit - 1].t : null })
      }
    }

    if (head === 'energy' && id === 'summary' && n === 3 && method === 'GET') {
      authorize(key, 'operator')
      const bucket = params.get('bucket')
      if (!['day', 'week', 'month', 'year'].includes(bucket)) throw new HttpError(422, 'Invalid bucket')
      const [left, right] = elapsedWindow(params.get('start') ?? '', params.get('end') ?? '')
      const only = params.get('device'), kind = params.get('kind')
      if (kind && !['production', 'facility'].includes(kind)) throw new HttpError(422, 'Invalid kind')
      if (only) device(only)
      const devices = state.devices.filter(dev => (!only || dev.id === only) && (!kind || dev.kind === kind))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
      return json(energySummary(devices, bucket, left, right))
    }

    if (head === 'factory') {
      authorize(key, 'operator')
      if (id === 'monthly' && n === 3 && method === 'GET') return json(factoryMonthly(params.get('from') ?? '', params.get('to') ?? ''))
      if (id === 'bills' && n === 3 && method === 'GET') {
        const bills = billStore()
        return json(monthRange(params.get('from') ?? '', params.get('to') ?? '').filter(month => bills[month]?.length).map(month => clone(bills[month][bills[month].length - 1])))
      }
      if (id === 'bills' && n === 3 && method === 'POST') return json(createBill(body), 201)
      if (id === 'bills' && n === 4 && method === 'GET') return json(billHistory(sub))
      if (id === 'bills' && n === 4 && method === 'PUT') return json(correctBill(sub, body))
    }

    if (head === 'product-types') {
      if (n === 2 && method === 'GET') { authorize(key, 'operator'); return json(allLatestTypes()) }
      if (n === 2 && method === 'POST') {
        authorize(key, 'admin')
        const typeId = body?.id
        if (typeof typeId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(typeId)) throw new HttpError(422, 'Invalid product type id')
        const settings = typeWrite(body)
        if (state.productTypes.some(type => type.id === typeId)) throw new HttpError(409, 'Product type already exists')
        return json(saveType(typeId, null, settings), 201)
      }
      if (n === 3 && method === 'GET') { authorize(key, 'operator'); return json(latestType(id)) }
      if (n === 3 && method === 'PUT') { authorize(key, 'admin'); const current = latestType(id); return json(saveType(id, current, typeWrite(body))) }
      if (n === 3 && method === 'DELETE') {
        authorize(key, 'admin')
        const current = latestType(id)
        return json(saveType(id, current, { name: current.name, phases: current.phases, active: false }))
      }
      if (n === 4 && sub === 'defaults' && method === 'GET') {
        authorize(key, 'operator')
        const dev = params.get('device')
        if (!dev) throw new HttpError(422, 'device is required')
        device(dev); latestType(id)
        const row = state.jobs.filter(job => job.details.product_type === id && job.device === dev)
          .sort((a, b) => b.start - a.start || b.seq - a.seq)[0]
        return json({ product_name: row ? row.details.product_name ?? null : null, material: row ? row.details.material ?? null : null })
      }
    }

    if (head === 'jobs') {
      authorize(key, 'operator')
      if (n === 3 && id === 'start' && method === 'POST') {
        const job = createJob(body)
        publish('job_updated', { id: job.id, device: job.device, state: job.state, review: job.review })
        tabs?.postMessage({ kind: 'start', body, id: job.id, start: job.start })
        return json(job)
      }
      if (n === 2 && method === 'GET') {
        const review = params.get('review')
        if (review && !['recording', 'pending', 'confirmed', 'cancelled'].includes(review)) throw new HttpError(422, 'Invalid review')
        const start = params.get('from') ? timeBound(params.get('from')) : null
        const end = params.get('to') ? timeBound(params.get('to')) : null
        if (start !== null && end !== null && start >= end) throw new HttpError(422, 'End must follow start')
        return json(jobSummaries({
          device: params.get('device') || null, product_type: params.get('product_type') || null, start, end,
          review: review || null, limit: intParam(params, 'limit', 100, 1, 500), offset: intParam(params, 'offset', 0, 0, 1e9),
        }))
      }
      if (n === 3 && method === 'GET') return json(summary(jobRow(id)))
      if (n === 3 && method === 'PATCH') {
        const job = editJob(id, body)
        publish('job_updated', { id: job.id, device: job.device, state: job.state, review: job.review })
        return json(job)
      }
      if (n === 4 && sub === 'segments' && method === 'GET') return json(getSegments(jobRow(id)))
      if (n === 4 && sub === 'segments' && method === 'POST') return json(generateSegments(jobRow(id)))
      if (n === 4 && sub === 'dossier' && method === 'GET') return json(dossier(id))
      if (n === 4 && sub === 'dossier.xlsx' && method === 'GET') {
        const record = dossier(id)
        const filename = `${record.provenance}-${id}-dossier.xlsx`
        return new Response(workbook(workbookRows(record)), { status: 200, headers: { 'Content-Disposition': `attachment; filename="${filename}"` } })
      }
      const mutate = { live: liveUpdate, complete: completeJob, cancel: cancelJob }[sub]
      if (n === 4 && mutate && method === (sub === 'live' ? 'PATCH' : 'POST')) {
        const job = mutate(id, body)
        publish('job_updated', { id: job.id, device: job.device, state: job.state, review: job.review })
        return json(job)
      }
    }
    throw new HttpError(404, 'Not Found')
  }

  // ---------- factory.py（整廠評估：每月插座量測對照整廠電費單）----------
  // 樣本只有最近幾天。更早的日子用「典型日 × 冷氣季節係數 × 每日 ±6 %」推算（同 V2 前端展示模式的 demoFactory.ts），
  // 讓 12 個月趨勢與電費單對照有內容可看；燈具在四個月前有一週沒有量測，示範資料不完整的月份。
  // 電費單只存在這個分頁的記憶體，重新整理即重置。不分攤到產品。
  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
  const MAX_MONTHS = 24
  const DAY_S = 86400
  const AC_SEASON = [0.12, 0.12, 0.25, 0.55, 0.95, 1.35, 1.6, 1.6, 1.3, 0.75, 0.35, 0.18] // 一月 = 0
  const monthOf = t => dayKey(t).slice(0, 7)
  const monthStart = month => midnightOf(month + '-01')
  const weekdayOf = key => (new Date(key + 'T00:00:00Z').getUTCDay() + 6) % 7 // 0 = 週一
  const dayNumber = key => Math.round(Date.parse(key + 'T00:00:00Z') / 86400000)
  function shiftMonth(month, months) {
    const [year, index] = month.split('-').map(Number)
    return new Date(Date.UTC(year, index - 1 + months, 1)).toISOString().slice(0, 7)
  }
  function dayNoise(seed, index) {
    let x = (Math.imul(seed, 374761393) + Math.imul(index, 668265263)) | 0
    x = Math.imul(x ^ (x >>> 13), 1274126177)
    x ^= x >>> 16
    return (x >>> 0) / 4294967296
  }
  const factoryState = { anchor: now(), dataStart: null, typical: new Map(), bills: null }

  function sampleStart() {
    if (factoryState.dataStart === null) {
      factoryState.dataStart = Math.min(...state.devices.map(dev => state.samples[dev.id].t.length ? state.samples[dev.id].t[0] : Infinity))
    }
    return factoryState.dataStart
  }

  // 樣本期間內完整日的平均用電（平日／假日分開）；缺其中一種時，假日以平日的四成估計
  function typicalDay(dev) {
    let cached = factoryState.typical.get(dev.id)
    if (cached) return cached
    const totals = { workday: [0, 0], weekend: [0, 0] }
    const current = now(), today = dayKey(current)
    for (let key = dayKey(sampleStart()); midnightOf(addDays(key, 1)) <= current; key = addDays(key, 1)) {
      const start = midnightOf(key), end = midnightOf(addDays(key, 1))
      const stats = daily(dev, key, start, end, start, end, today)
      if (stats.covered_s < DAY_S * 0.99) continue
      const bucket = weekdayOf(key) < 5 ? totals.workday : totals.weekend
      bucket[0] += stats.kwh || 0
      bucket[1]++
    }
    const workday = totals.workday[1] ? totals.workday[0] / totals.workday[1] : null
    const weekend = totals.weekend[1] ? totals.weekend[0] / totals.weekend[1] : null
    cached = { workday: workday ?? (weekend ?? 0), weekend: weekend ?? (workday ?? 0) * 0.4 }
    factoryState.typical.set(dev.id, cached)
    return cached
  }

  function modelledDay(dev, key) {
    const ref = typicalDay(dev)
    const base = weekdayOf(key) < 5 ? ref.workday : ref.weekend
    const month = Number(key.slice(5, 7)) - 1
    const anchorMonth = Number(monthOf(factoryState.anchor).slice(5)) - 1
    const season = dev.id === 'SIM-AC' ? AC_SEASON[month] / AC_SEASON[anchorMonth] : 1
    return base * season * (0.94 + 0.12 * dayNoise(31 + dev.id.length, dayNumber(key)))
  }

  function unplugged(dev, key) {
    if (dev.id !== 'SIM-LIGHTS') return false
    const day = Number(key.slice(8, 10))
    return key.slice(0, 7) === shiftMonth(monthOf(factoryState.anchor), -4) && day >= 10 && day < 17
  }

  function factoryDevice(dev, start, end) {
    const first = sampleStart(), today = dayKey(now())
    let kwh = 0, covered = 0
    for (let key = dayKey(start); midnightOf(key) < end; key = addDays(key, 1)) {
      const dayStart = midnightOf(key), dayEnd = midnightOf(addDays(key, 1))
      const left = Math.max(start, dayStart), right = Math.min(end, dayEnd)
      if (right <= left) continue
      const modelled = Math.min(right, first) // [left, modelled) 早於樣本，用推算
      if (modelled > left && !unplugged(dev, key)) {
        kwh += modelledDay(dev, key) * (modelled - left) / DAY_S
        covered += modelled - left
      }
      if (right > first) {
        const stats = daily(dev, key, dayStart, dayEnd, Math.max(left, first), right, today)
        kwh += stats.kwh || 0
        covered += stats.covered_s
      }
    }
    return { id: dev.id, name: dev.name, kind: dev.kind, ...coverageFields(end - start, covered), observed_kwh: covered ? kwh : null, share: null }
  }

  function loadGroup(rows, kind) {
    const members = rows.filter(row => !kind || row.kind === kind)
    const duration = members.reduce((sum, row) => sum + row.duration_s, 0)
    const covered = members.reduce((sum, row) => sum + row.covered_s, 0)
    const energies = members.filter(row => row.observed_kwh !== null).map(row => row.observed_kwh)
    return { ...coverageFields(duration, covered), device_count: members.length, observed_kwh: energies.length ? energies.reduce((a, b) => a + b, 0) : null }
  }

  function factoryMonth(month, bills) {
    const start = monthStart(month), monthEnd = monthStart(shiftMonth(month, 1))
    const end = Math.min(monthEnd, now())
    const devices = [...state.devices].sort((a, b) => a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    const rows = devices.map(dev => factoryDevice(dev, start, end))
    const facility = loadGroup(rows, 'facility')
    for (const row of rows) row.share = row.kind === 'facility' && facility.observed_kwh ? (row.observed_kwh || 0) / facility.observed_kwh : null
    const metered = loadGroup(rows)
    const versions = bills[month]
    const bill = versions && versions.length ? versions[versions.length - 1] : null
    const difference = bill && metered.observed_kwh !== null ? bill.kwh - metered.observed_kwh : null
    return {
      month, start, end, in_progress: end < monthEnd, metered, facility, production: loadGroup(rows, 'production'),
      devices: rows, bill: clone(bill), difference_kwh: difference, difference_ratio: difference !== null ? difference / bill.kwh : null,
    }
  }

  function monthRange(first, last) {
    if (!MONTH_RE.test(first) || !MONTH_RE.test(last)) throw new HttpError(422, 'Use YYYY-MM months')
    if (last < first) throw new HttpError(422, 'End month must not precede start month')
    const months = []
    for (let month = first; month <= last; month = shiftMonth(month, 1)) {
      months.push(month)
      if (months.length > MAX_MONTHS) throw new HttpError(422, `Request at most ${MAX_MONTHS} months`)
    }
    return months
  }

  const withPrice = bill => ({ ...bill, price_per_kwh: bill.kwh ? bill.amount_twd / bill.kwh : null })

  // 前 12 個月各一張模擬電費單：比插座量測多 6–14 %（沒裝插座的負載），夏月電價較高；兩個月前那張有一次更正
  function billStore() {
    if (factoryState.bills) return factoryState.bills
    const bills = {}
    const current = monthOf(factoryState.anchor)
    for (let back = 12; back >= 1; back--) {
      const month = shiftMonth(current, -back)
      const metered = factoryMonth(month, {}).metered.observed_kwh || 0
      const index = Number(month.slice(5))
      const kwh = Math.round(metered * (1.06 + 0.08 * dayNoise(41, index)))
      const price = index >= 6 && index <= 9 ? 4.95 : 4.38
      const created = monthStart(shiftMonth(month, 1)) + 9 * DAY_S + 10 * 3600
      const first = withPrice({
        month, version: 1, kwh, amount_twd: Math.round(kwh * price),
        period_start: `${shiftMonth(month, -1)}-08`, period_end: `${month}-07`, note: '台電電費單（模擬）',
        entered_by: '王主管', reason: null, created_at: created,
      })
      bills[month] = [first]
      if (back === 2) {
        const typo = kwh + 100
        bills[month] = [
          withPrice({ ...first, kwh: typo, amount_twd: Math.round(typo * price) }),
          withPrice({ ...first, version: 2, reason: '度數抄錯，依電費單更正', created_at: created + DAY_S }),
        ]
      }
    }
    factoryState.bills = bills
    return bills
  }

  function factoryMonthly(first, last) {
    const current = now(), bills = billStore()
    return { timezone: 'Asia/Taipei', months: monthRange(first, last).filter(month => monthStart(month) < current).map(month => factoryMonth(month, bills)) }
  }

  function billHistory(month) {
    const versions = MONTH_RE.test(month) ? billStore()[month] : null
    if (!versions || !versions.length) throw new HttpError(404, 'No bill for this month')
    return clone({ month, current: versions[versions.length - 1], versions })
  }

  function billValues(body) {
    const text = (value, max) => value == null ? null : typeof value === 'string' && value.trim().length <= max ? value.trim() : undefined
    const date = value => value == null || value === '' ? null : typeof value === 'string' && DATE_RE.test(value) && !Number.isNaN(Date.parse(value)) ? value : undefined
    const values = {
      kwh: body?.kwh, amount_twd: body?.amount_twd, period_start: date(body?.period_start), period_end: date(body?.period_end),
      note: text(body?.note, 500), actor: text(body?.actor, 100),
    }
    if (typeof values.kwh !== 'number' || !Number.isFinite(values.kwh) || values.kwh <= 0) throw new HttpError(422, 'kwh must be greater than 0')
    if (typeof values.amount_twd !== 'number' || !Number.isFinite(values.amount_twd) || values.amount_twd < 0) throw new HttpError(422, 'amount_twd must not be negative')
    if (values.period_start === undefined || values.period_end === undefined) throw new HttpError(422, 'Use YYYY-MM-DD dates')
    if (values.period_start && values.period_end && values.period_end < values.period_start) throw new HttpError(422, 'period_end must not precede period_start')
    if (values.note === undefined) throw new HttpError(422, 'note is too long')
    if (!values.actor) throw new HttpError(422, 'actor is required')
    return { ...values, note: values.note || null }
  }

  function saveBill(month, version, values, reason) {
    const bill = withPrice({
      month, version, kwh: values.kwh, amount_twd: values.amount_twd, period_start: values.period_start, period_end: values.period_end,
      note: values.note, entered_by: values.actor, reason, created_at: now(),
    })
    const bills = billStore()
    ;(bills[month] = bills[month] || []).push(bill)
    return clone(bill)
  }

  function createBill(body) {
    const month = body?.month
    if (typeof month !== 'string' || !MONTH_RE.test(month)) throw new HttpError(422, 'Use YYYY-MM months')
    const values = billValues(body)
    if (month > monthOf(now())) throw new HttpError(422, 'A bill cannot be entered for a future month')
    if (billStore()[month]?.length) throw new HttpError(409, 'This month already has a bill; correct it instead')
    return saveBill(month, 1, values, null)
  }

  function correctBill(month, body) {
    const values = billValues(body)
    if (!Number.isInteger(body.version) || body.version < 1) throw new HttpError(422, 'version is required')
    if (!nonEmpty(body.reason) || body.reason.trim().length > 500) throw new HttpError(422, 'reason is required')
    const current = billHistory(month).current
    if (current.version !== body.version) throw new HttpError(409, 'The bill changed; refresh before correcting')
    return saveBill(month, current.version + 1, values, body.reason.trim())
  }

  // ---------- 啟動 ----------
  lastLive = seed()
  setInterval(liveTick, 2000)

  // 同一瀏覽器的其他分頁（例如邊緣螢幕 /edge/）也跟著開始同一筆記錄，機台功率才會一致
  const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel('factoryjarvis-preview') : null
  if (tabs) {
    tabs.onmessage = ({ data }) => {
      if (data?.kind !== 'start' || state.jobs.some(job => job.id === data.id)) return
      try {
        const job = createJob(data.body, false, { id: data.id, start: data.start })
        publish('job_updated', { id: job.id, device: job.device, state: job.state, review: job.review })
      } catch { /* 這個分頁的狀態已不同（例如同機台已有記錄），略過 */ }
    }
  }

  // 預覽版自動填入展示用金鑰（只存在這台瀏覽器）
  try {
    const storageKey = 'factoryjarvis.settings'
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (!saved.operatorKey && !saved.adminKey) {
      localStorage.setItem(storageKey, JSON.stringify({ operatorKey: OP_KEY, adminKey: ADMIN_KEY, actor: saved.actor || '訪客' }))
    }
  } catch { /* 無法使用 localStorage 時，訪客可到設定頁手動輸入 */ }

  const realFetch = window.fetch.bind(window)
  window.fetch = async function demoFetch(input, init = {}) {
    const request = input instanceof Request ? input : null
    const url = new URL(request ? request.url : String(input), location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith('/v2/')) return realFetch(input, init)
    const method = (init.method || request?.method || 'GET').toUpperCase()
    const headers = new Headers(init.headers || request?.headers || {})
    try {
      const text = init.body !== undefined ? init.body : request ? await request.text() : undefined
      const response = route(method, url.pathname, url.searchParams, parseBody(text), headers.get('X-API-Key') || '', init.signal || request?.signal)
      await new Promise(resolve => setTimeout(resolve, 40)) // 模擬網路往返，讓載入狀態看得到
      return response
    } catch (error) {
      if (error instanceof HttpError) return json({ detail: error.detail }, error.status)
      console.error('[FactoryJarvis 預覽版]', error)
      return json({ detail: 'Internal Server Error' }, 500)
    }
  }

  window.__FJ_PREVIEW__ = { keys: { operator: OP_KEY, admin: ADMIN_KEY }, state, lowerBound, midnightOf, dayKey, now }
})()
