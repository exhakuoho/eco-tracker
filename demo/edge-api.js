/*
 * 邊緣裝置頁（800×480 監控螢幕 /edge/、設備管理 /edge/admin/）的瀏覽器內模擬 API。
 * 移植自一鍵 Demo 模擬包 edge_display_sim.py；資料來自 demo-api.js 在同一分頁產生的模擬機台。
 * 必須在 demo-api.js 之後載入。
 */
(() => {
  'use strict'
  const preview = window.__FJ_PREVIEW__
  if (!preview) throw new Error('edge-api.js 需要先載入 demo-api.js')
  const { state, lowerBound, midnightOf, dayKey, now } = preview

  // 與 edge_display_sim.py 相同的模擬 CozyLife 插座
  const plugs = [
    { device_id: 'SIM-H2D', name: 'H2D 3D 列印機', ip: '192.168.50.101', mac: 'A4:C1:38:40:61:01', rssi: -44 },
    { device_id: 'SIM-BEAMO2', name: 'beamo2 雷射雕刻機', ip: '192.168.50.102', mac: 'A4:C1:38:40:61:02', rssi: -48 },
    { device_id: 'SIM-PC', name: '電腦＋雙螢幕', ip: '192.168.50.103', mac: 'A4:C1:38:40:61:03', rssi: -41 },
    { device_id: 'SIM-AC', name: '冷氣', ip: '192.168.50.104', mac: 'A4:C1:38:40:61:04', rssi: -53 },
    { device_id: 'SIM-LIGHTS', name: '電燈', ip: '192.168.50.105', mac: 'A4:C1:38:40:61:05', rssi: -49 },
    { device_id: 'SIM-EXHAUST', name: '排風濾煙設備', ip: '192.168.50.106', mac: 'A4:C1:38:40:61:06', rssi: -56 },
  ]
  const extraDiscovered = [{ device_id: 'SIM-DRYER-NEW', ip: '192.168.50.119', mac: 'A4:C1:38:40:61:19', rssi: -61 }]

  // _integrate_wh：相鄰兩點間隔 0 < dt <= 25 秒才計入
  function integrateWh(s, from) {
    let wh = 0
    for (let i = Math.max(1, lowerBound(s.t, from) + 1); i < s.t.length; i++) {
      const dt = s.t[i] - s.t[i - 1]
      if (dt > 0 && dt <= 25) wh += (s.w[i - 1] + s.w[i]) / 2 * dt / 3600
    }
    return wh
  }
  const iso = t => new Date(t * 1000).toISOString()
  const round2 = v => Math.round(v * 100) / 100

  function current() {
    const todayStart = midnightOf(dayKey(now()))
    return [...state.devices].sort((a, b) => (a.id < b.id ? -1 : 1)).map(dev => {
      const s = state.samples[dev.id]
      const last = s.t.length - 1
      return {
        device_id: dev.id,
        name: dev.name,
        online: last >= 0,
        wattage: last >= 0 ? s.w[last] : 0,
        daily_kwh: round2(integrateWh(s, todayStart)), // kiosk 會再乘 1/1000，這裡給 Wh
        total_kwh: round2(integrateWh(s, -Infinity)),
        updated_at: last >= 0 ? iso(s.t[last]) : null,
      }
    })
  }

  function history(hours) {
    const since = now() - Math.max(0.05, Math.min(hours, 24)) * 3600
    const rows = []
    for (const dev of state.devices) {
      const s = state.samples[dev.id]
      for (let i = lowerBound(s.t, since); i < s.t.length; i++) rows.push([s.t[i], dev.id, s.w[i]])
    }
    rows.sort((a, b) => a[0] - b[0])
    return rows.map(([t, device_id, wattage]) => ({ device_id, timestamp: iso(t), wattage }))
  }

  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

  async function route(method, url, body) {
    const path = url.pathname
    if (method === 'GET' && path === '/api/current') return json(current())
    if (method === 'GET' && path === '/api/history') return json(history(Number(url.searchParams.get('hours') ?? 0.5) || 0.5))
    if (method === 'GET' && path === '/api/hosts') return json([{ host_id: '406lab-pi-demo', status: 'online' }])
    if (method === 'GET' && path === '/api/stats') {
      const count = state.devices.reduce((total, dev) => total + state.samples[dev.id].t.length, 0)
      return json({ sample_count: count, db_size_bytes: count * 80 })
    }
    if (method === 'GET' && path === '/admin/api/devices') return json(plugs)
    if (method === 'GET' && path === '/admin/api/scan') {
      await new Promise(resolve => setTimeout(resolve, 800))
      const registered = new Set(plugs.map(p => p.device_id))
      return json([...plugs, ...extraDiscovered].map(d => ({ ...d, registered: registered.has(d.device_id) })))
    }
    if (method === 'POST' && path === '/admin/api/devices') {
      if (!plugs.some(p => p.device_id === body?.device_id)) {
        plugs.push({ device_id: body?.device_id ?? '', name: body?.name ?? '新裝置', ip: body?.ip ?? '192.168.50.120', mac: body?.mac ?? '', rssi: -55 })
      }
      return json({ ok: true })
    }
    const removal = /^\/admin\/api\/devices\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && removal) {
      const id = decodeURIComponent(removal[1])
      plugs.splice(0, plugs.length, ...plugs.filter(p => p.device_id !== id))
      return json({ ok: true })
    }
    return json({ detail: 'Not Found' }, 404)
  }

  const previousFetch = window.fetch
  window.fetch = async function edgeFetch(input, init = {}) {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (url.origin !== location.origin || !(url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin/api/'))) {
      return previousFetch(input, init)
    }
    const method = (init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    let body
    try { body = init.body ? JSON.parse(init.body) : undefined } catch { return json({ detail: 'Invalid JSON body' }, 422) }
    return route(method, url, body)
  }
})()
