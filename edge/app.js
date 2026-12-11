// Factory JAVIS kiosk — 800x480 SCADA telemetry
// 用既有 pi-api endpoint /api/current /api/history /api/hosts /api/stats

(() => {
  "use strict";

  const REFRESH_SEC = 5;
  const ELECTRICITY_RATE_TWD = 5.5;
  const CO2_FACTOR = 0.474;
  const HISTORY_HOURS = 0.5;
  const BUCKET_SEC = 60;     // heatmap + chart 同樣 60s bucket，30 buckets / 30 min
  const HM_BUCKETS = 30;
  const STALE_SEC = 90;
  const KWH_SCALE = 1 / 1000;

  // 多 series 顏色 (Grafana palette)
  const PALETTE = ["#5794f2", "#56a64b", "#f2cc0c", "#ff7b00",
                   "#e02f44", "#b877d9", "#37c9d7", "#f59bbb"];

  const $ = (id) => document.getElementById(id);

  // ---- helpers ----
  const fmt0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const fmt1 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
  const fmt2 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const pad = (n, w=2) => String(n).padStart(w, "0");

  function toEpoch(iso) {
    if (!iso) return null;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
  }
  function fmtClock(epochSec) {
    const d = new Date(epochSec * 1000);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function fmtClockSec(epochSec) {
    const d = new Date(epochSec * 1000);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function fmtSize(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[c]);
  }
  function statusOf(d) {
    const epoch = toEpoch(d.updated_at);
    if (!d.online) return "offline";
    if (epoch === null) return "offline";
    const age = Math.floor(Date.now() / 1000) - epoch;
    if (age > STALE_SEC) return "stale";
    if ((d.wattage || 0) > 10) return "running";
    return "idle";
  }
  const STATE_LABEL = { running: "RUN", idle: "IDLE", stale: "STALE", offline: "OFF" };
  function hexAlpha(hex, a) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex);
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  // ---- bucket label tier for heatmap ----
  // 階梯 W → tier (對應 CSS color)
  function wattTier(w) {
    if (w < 5) return "idle";
    if (w < 50) return "lo";
    if (w < 200) return "md";
    if (w < 500) return "hi";
    return "peak";
  }

  // ---- Main chart (multi-line, not stacked) ----
  const chart = new Chart($("chart").getContext("2d"), {
    type: "line",
    data: { labels: [], datasets: [] },
    options: {
      animation: { duration: 200 },
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "#161a20",
          titleColor: "#c9d1d9",
          bodyColor: "#c9d1d9",
          borderColor: "#2d3340",
          borderWidth: 1,
          padding: 6,
          bodyFont: { size: 10, family: "ui-monospace, monospace" },
          titleFont: { size: 10, family: "ui-monospace, monospace" },
          callbacks: {
            label: (item) => ` ${item.dataset.label}  ${fmt0.format(item.parsed.y)} W`,
          },
        },
      },
      scales: {
        x: {
          ticks: { color: "#6e7681", font: { size: 9, family: "ui-monospace, monospace" }, maxRotation: 0, autoSkipPadding: 20 },
          grid: { color: "#21262d", drawTicks: false },
          border: { display: false },
        },
        y: {
          beginAtZero: true,
          ticks: { color: "#6e7681", font: { size: 9, family: "ui-monospace, monospace" }, padding: 4 },
          grid: { color: "#21262d", drawTicks: false },
          border: { display: false },
        },
      },
    },
  });

  // ---- Device card refs ----
  const devRefs = new Map();   // device_id -> elements
  const devSparks = new Map(); // device_id -> Chart

  function ensureDevCard(d) {
    if (devRefs.has(d.device_id)) return devRefs.get(d.device_id);
    const row = $("dev-row");
    if (row.querySelector(".dev-empty")) row.innerHTML = "";
    const card = document.createElement("div");
    card.className = "dev-card is-idle";
    card.innerHTML = `
      <div class="dev-head">
        <span class="dev-ch"></span>
        <span class="dev-state">IDLE</span>
      </div>
      <div class="dev-name"></div>
      <div class="dev-watt"><span class="v">0</span><span class="u">W</span></div>
      <canvas class="dev-spark"></canvas>
      <div class="dev-foot">
        <span><span class="lbl">td</span><span class="today">0.00</span></span>
        <span><span class="lbl">tot</span><span class="total">0.0</span></span>
      </div>
    `;
    row.appendChild(card);
    const ref = {
      card,
      ch: card.querySelector(".dev-ch"),
      name: card.querySelector(".dev-name"),
      state: card.querySelector(".dev-state"),
      watt: card.querySelector(".dev-watt .v"),
      today: card.querySelector(".today"),
      total: card.querySelector(".total"),
      spark: card.querySelector(".dev-spark"),
    };
    devRefs.set(d.device_id, ref);
    return ref;
  }

  function mkSpark(canvas, color) {
    return new Chart(canvas.getContext("2d"), {
      type: "line",
      data: { labels: [], datasets: [{
        data: [], borderColor: color, backgroundColor: hexAlpha(color, 0.2),
        borderWidth: 1, fill: true, tension: 0.3,
      }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: { x: { display: false }, y: { display: false, beginAtZero: true } },
        elements: { point: { radius: 0 } },
      },
    });
  }

  function updateDevCard(d, idx, history) {
    const color = PALETTE[idx % PALETTE.length];
    const ref = ensureDevCard(d);
    const st = statusOf(d);
    ref.ch.textContent = `CH${pad(idx + 1)}`;
    ref.name.textContent = d.name || d.device_id.slice(0, 12);
    ref.state.textContent = STATE_LABEL[st];
    ref.watt.textContent = fmt0.format(d.wattage || 0);
    ref.today.textContent = fmt2.format((d.daily_kwh || 0) * KWH_SCALE);
    ref.total.textContent = fmt1.format((d.total_kwh || 0) * KWH_SCALE);
    ref.card.className = `dev-card is-${st}`;

    let sp = devSparks.get(d.device_id);
    if (!sp) {
      sp = mkSpark(ref.spark, color);
      devSparks.set(d.device_id, sp);
    }
    const series = history.filter(r => r.device_id === d.device_id).slice(-30).map(r => r.wattage || 0);
    sp.data.labels = series.map((_, i) => i);
    sp.data.datasets[0].data = series;
    sp.data.datasets[0].borderColor = color;
    sp.data.datasets[0].backgroundColor = hexAlpha(color, 0.2);
    sp.update("none");
  }

  function pruneDevCards(activeIds) {
    for (const [id, ref] of devRefs) {
      if (!activeIds.has(id)) {
        ref.card.remove();
        devRefs.delete(id);
        const sp = devSparks.get(id);
        if (sp) { sp.destroy(); devSparks.delete(id); }
      }
    }
  }

  // ---- Heatmap render ----
  function renderHeatmap(current, history) {
    const grid = $("hm-grid");
    if (!current.length) {
      grid.className = "hm-grid";
      grid.innerHTML = `<div class="hm-empty">waiting…</div>`;
      return;
    }
    grid.className = "hm-grid has-rows";

    // bucket per device per minute (last 30 min)
    const now = Math.floor(Date.now() / 1000);
    const t0 = Math.floor(now / BUCKET_SEC) * BUCKET_SEC - (HM_BUCKETS - 1) * BUCKET_SEC;
    const bucketOf = new Map();  // device_id -> Map(bucket -> [w...])
    for (const r of history) {
      const t = Date.parse(r.timestamp);
      if (!Number.isFinite(t)) continue;
      const b = Math.floor(t / 1000 / BUCKET_SEC) * BUCKET_SEC;
      if (b < t0) continue;
      if (!bucketOf.has(r.device_id)) bucketOf.set(r.device_id, new Map());
      const m = bucketOf.get(r.device_id);
      if (!m.has(b)) m.set(b, []);
      m.get(b).push(r.wattage || 0);
    }

    const sorted = current.slice().sort((a, b) =>
      (b.daily_kwh || 0) - (a.daily_kwh || 0)
    );

    const buckets = [];
    for (let i = 0; i < HM_BUCKETS; i++) buckets.push(t0 + i * BUCKET_SEC);

    let html = "";
    sorted.forEach((d, idx) => {
      const st = statusOf(d);
      const m = bucketOf.get(d.device_id);
      const cells = buckets.map((b) => {
        const ws = m && m.get(b);
        if (!ws || !ws.length) {
          // 沒資料：根據設備當前狀態給色
          if (st === "offline") return `<div class="hm-cell t-off"></div>`;
          if (st === "stale") return `<div class="hm-cell t-stale"></div>`;
          return `<div class="hm-cell"></div>`;
        }
        const avg = ws.reduce((s, w) => s + w, 0) / ws.length;
        const tier = wattTier(avg);
        return `<div class="hm-cell t-${tier}" title="${fmtClockSec(b)}  ${fmt0.format(avg)} W"></div>`;
      }).join("");
      const shortName = (d.name || d.device_id.slice(0, 8))
        .replace(/3Dprinter/i, "3DP")
        .replace(/reducer/i, "REDU");
      html += `
        <div class="hm-label"><span class="ch">CH${pad(idx + 1)}</span> ${escapeHtml(shortName.slice(0, 9))}</div>
        <div class="hm-cells">${cells}</div>
      `;
    });
    grid.innerHTML = html;

    // X axis (顯示 4 個時間刻度，起點 / 1/3 / 2/3 / 終點)
    const axis = $("hm-xaxis");
    axis.innerHTML = `
      <div></div>
      <div class="ticks">
        <span>${fmtClock(buckets[0])}</span>
        <span>${fmtClock(buckets[Math.floor(HM_BUCKETS / 4)])}</span>
        <span>${fmtClock(buckets[Math.floor(HM_BUCKETS / 2)])}</span>
        <span>${fmtClock(buckets[Math.floor(HM_BUCKETS * 3 / 4)])}</span>
        <span>${fmtClock(buckets[HM_BUCKETS - 1])}</span>
      </div>
    `;
  }

  // ---- Main chart (multi-line per device) ----
  function renderMainChart(history, current) {
    if (!history.length) {
      chart.data.labels = [];
      chart.data.datasets = [];
      chart.update();
      $("chart-peak").textContent = "0";
      return;
    }
    const byDev = new Map();
    for (const r of history) {
      const t = Date.parse(r.timestamp);
      if (!Number.isFinite(t)) continue;
      const b = Math.floor(t / 1000 / BUCKET_SEC) * BUCKET_SEC;
      if (!byDev.has(r.device_id)) byDev.set(r.device_id, new Map());
      const m = byDev.get(r.device_id);
      if (!m.has(b)) m.set(b, []);
      m.get(b).push(r.wattage || 0);
    }
    const now = Math.floor(Date.now() / 1000);
    const t0 = Math.floor(now / BUCKET_SEC) * BUCKET_SEC - HISTORY_HOURS * 3600;
    const buckets = [];
    for (let b = Math.floor(t0 / BUCKET_SEC) * BUCKET_SEC; b <= now; b += BUCKET_SEC) {
      buckets.push(b);
    }

    const sorted = current.slice().sort((a, b) =>
      (b.daily_kwh || 0) - (a.daily_kwh || 0)
    );

    const datasets = sorted.filter(d => byDev.has(d.device_id)).map((d, i) => {
      const color = PALETTE[i % PALETTE.length];
      const m = byDev.get(d.device_id);
      const data = buckets.map((b) => {
        const ws = m.get(b);
        return ws ? ws.reduce((s, w) => s + w, 0) / ws.length : null;
      });
      return {
        label: d.name || d.device_id.slice(0, 8),
        data,
        borderColor: color,
        backgroundColor: hexAlpha(color, 0.05),
        borderWidth: 1.2,
        pointRadius: 0,
        fill: false,
        tension: 0.3,
        spanGaps: true,
      };
    });

    chart.data.labels = buckets.map(fmtClock);
    chart.data.datasets = datasets;
    chart.update();

    let peak = 0;
    for (const ds of datasets) for (const v of ds.data) if (v != null && v > peak) peak = v;
    $("chart-peak").textContent = fmt0.format(peak);
  }

  // ---- KPI ----
  function renderKpi(current, hosts) {
    let totalW = 0, totalDaily = 0, totalAll = 0;
    let onlineCount = 0, runningCount = 0;
    for (const d of current) {
      const st = statusOf(d);
      if (st === "running" || st === "idle") onlineCount++;
      if (st === "running") { runningCount++; totalW += d.wattage || 0; }
      totalDaily += (d.daily_kwh || 0) * KWH_SCALE;
      totalAll += (d.total_kwh || 0) * KWH_SCALE;
    }
    const totalCost = totalDaily * ELECTRICITY_RATE_TWD;
    const totalCo2 = totalDaily * CO2_FACTOR;

    $("kpi-watt").textContent = fmt0.format(totalW);
    $("kpi-watt-sub").textContent = `${runningCount}/${current.length} run`;
    $("kpi-kwh").textContent = fmt2.format(totalDaily);
    $("kpi-kwh-sub").textContent = `total ${fmt1.format(totalAll)}`;
    $("kpi-cost").textContent = fmt0.format(totalCost);
    $("kpi-co2").textContent = fmt2.format(totalCo2);

    $("m-dev").textContent = `${onlineCount}/${current.length}`;
    if (hosts && hosts.length) {
      const onHosts = hosts.filter(h => h.status === "online").length;
      $("m-host").textContent = `${onHosts}/${hosts.length}`;
    }

    if (current.length === 0 || onlineCount === 0) $("conn-dot").className = "dot is-offline";
    else if (onlineCount < current.length) $("conn-dot").className = "dot is-degraded";
    else $("conn-dot").className = "dot is-online";
  }

  function renderStats(stats) {
    if (!stats) return;
    $("m-smpl").textContent = stats.sample_count > 9999
      ? `${(stats.sample_count / 1000).toFixed(0)}k`
      : fmt0.format(stats.sample_count);
    $("m-db").textContent = fmtSize(stats.db_size_bytes);
  }

  // ---- Clock ----
  setInterval(() => {
    const now = Math.floor(Date.now() / 1000);
    $("clock").textContent = fmtClockSec(now);
  }, 1000);

  // ---- Main tick ----
  async function tick() {
    try {
      const [curR, histR, hostsR, statsR] = await Promise.all([
        fetch("/api/current"),
        fetch(`/api/history?hours=${HISTORY_HOURS}`),
        fetch("/api/hosts"),
        fetch("/api/stats"),
      ]);
      if (!curR.ok || !histR.ok) throw new Error("fetch failed");
      const [current, history, hosts, stats] = await Promise.all([
        curR.json(),
        histR.json(),
        hostsR.ok ? hostsR.json() : [],
        statsR.ok ? statsR.json() : null,
      ]);
      renderKpi(current, hosts);
      renderStats(stats);
      renderHeatmap(current, history);
      renderMainChart(history, current);
      const sorted = current.slice().sort((a, b) => (b.wattage || 0) - (a.wattage || 0));
      const ids = new Set();
      sorted.forEach((d, i) => { updateDevCard(d, i, history); ids.add(d.device_id); });
      pruneDevCards(ids);
    } catch (e) {
      console.warn("tick failed", e);
      $("conn-dot").className = "dot is-offline";
    }
  }

  tick();
  setInterval(tick, REFRESH_SEC * 1000);
})();
