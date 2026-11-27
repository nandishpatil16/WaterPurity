/**
 * Water Community IoT Network — Dashboard Client
 * Connects via WebSocket. Renders real data only.
 */

// ─── State ─────────────────────────────────────────────────────
const S = {
  stations: {},
  latest: {},
  history: {},
  alerts: [],
  limits: {
    ph:        { min: 6.5, max: 8.5 },
    tds:       { min: 0,   max: 200 },
    turbidity: { min: 0,   max: 0.40 },
  },
  sparkCharts: {},   // { stationId_sensor : Chart instance }
  analyticsChart: null,
  historyRows: [],   // array of reading rows
};

let ws = null;
let wsReconnectTimer = null;

// ─── Helpers ────────────────────────────────────────────────────
function isStationOnline(s) {
  if (!s) return false;
  if (typeof s.online === 'boolean') return s.online;
  if (!s.lastSeen) return false;
  return (Date.now() - new Date(s.lastSeen).getTime()) < 30000;
}

function updateTopBarStatus() {
  const stationList = Object.values(S.stations);
  const onlineStations = stationList.filter(isStationOnline).length;
  const totalStations = stationList.length;

  const liveDot = document.getElementById('liveDot');
  if (liveDot) {
    liveDot.style.opacity = '1';
    const liveLabel = liveDot.querySelector('.live-label');
    if (onlineStations > 0) {
      liveDot.className = 'live-dot online';
      if (liveLabel) liveLabel.textContent = `ESP32 Online (${onlineStations})`;
    } else {
      liveDot.className = 'live-dot offline';
      if (liveLabel) liveLabel.textContent = 'ESP32 Offline';
    }
  }

  const stnEl = document.getElementById('statusStations');
  if (stnEl) stnEl.textContent = `${onlineStations}/${totalStations}`;

  const sensEl = document.getElementById('statusSensors');
  if (sensEl) sensEl.textContent = `${onlineStations * 3}/${totalStations * 3}`;
}

function timeAgo(iso) {
  if (!iso) return '—';
  const sec = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 5)  return 'just now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec/60)}m ago`;
  return `${Math.round(sec/3600)}h ago`;
}

function isoToTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit', second:'2-digit' });
}

function safeStatus(sensor, val, limits) {
  if (sensor === 'ph')        return val >= limits.ph.min        && val <= limits.ph.max;
  if (sensor === 'tds')       return val >= limits.tds.min       && val <= limits.tds.max;
  if (sensor === 'turbidity') return val >= limits.turbidity.min && val <= limits.turbidity.max;
  return true;
}

function getWaterCondition(key, val, limits) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) {
    const prefixes = { ph: 'pH Level', tds: 'TDS Level', turbidity: 'Water Condition' };
    return { prefix: prefixes[key] || 'Condition', text: 'Waiting', tone: 'muted' };
  }
  const v = Number(val);
  if (key === 'turbidity') {
    if (v <= limits.turbidity.max) return { prefix: 'Water Condition', text: 'Clean · Drinkable',      tone: 'good' };
    if (v <= 5.0)                  return { prefix: 'Water Condition', text: 'Cloudy · Not Drinkable', tone: 'warn' };
    return { prefix: 'Water Condition', text: 'Dirty · Not Drinkable', tone: 'danger' };
  }
  if (key === 'tds') {
    if (v < 150 && v <= limits.tds.max) return { prefix: 'TDS Level', text: 'Low TDS · Drinkable',      tone: 'info' };
    if (v <= limits.tds.max)            return { prefix: 'TDS Level', text: 'Moderate TDS · Drinkable', tone: 'good' };
    return { prefix: 'TDS Level', text: 'High TDS · Not Drinkable', tone: 'danger' };
  }
  if (key === 'ph') {
    if (v < limits.ph.min) return { prefix: 'pH Level', text: 'Acidic · Not Drinkable',            tone: v < 4.5 ? 'danger' : 'warn' };
    if (v > limits.ph.max) return { prefix: 'pH Level', text: 'Alkaline · Not Drinkable',          tone: v > 10.5 ? 'danger' : 'warn' };
    if (v <= 7.6)          return { prefix: 'pH Level', text: 'Neutral · Drinkable',               tone: 'good' };
    return { prefix: 'pH Level', text: 'Slightly Alkaline · Drinkable', tone: 'good' };
  }
  return { prefix: 'Condition', text: '—', tone: 'muted' };
}

function getOverallWaterStatus() {
  const readings = Object.values(S.latest).filter(Boolean);
  if (!readings.length) return { hasData: false, drinkable: true, issues: [] };

  const issues = [];
  readings.forEach(r => {
    if (r.turbidity !== undefined && r.turbidity > S.limits.turbidity.max) {
      const cond = r.turbidity > 5.0 ? 'Dirty' : 'Cloudy';
      issues.push(`${cond} turbidity (${Number(r.turbidity).toFixed(2)} NTU)`);
    }
    if (r.tds !== undefined && r.tds > S.limits.tds.max) {
      issues.push(`High TDS (${Math.round(r.tds)} ppm)`);
    }
    if (r.ph !== undefined && (r.ph < S.limits.ph.min || r.ph > S.limits.ph.max)) {
      const cond = r.ph < S.limits.ph.min ? 'Acidic' : 'Alkaline';
      issues.push(`${cond} pH (${Number(r.ph).toFixed(2)})`);
    }
  });

  return { hasData: true, drinkable: issues.length === 0, issues };
}

function phLabel(ph) {
  if (ph === null || ph === undefined) return '—';
  if (ph < S.limits.ph.min) return `Not drinkable — below safe limit (${S.limits.ph.min}–${S.limits.ph.max} pH)`;
  if (ph > S.limits.ph.max) return `Not drinkable — above safe limit (${S.limits.ph.min}–${S.limits.ph.max} pH)`;
  if (ph <= 7.6) return 'Drinkable — balanced pH for drinking water';
  return 'Drinkable — mildly alkaline within safe range';
}

function tdsLabel(tds, limits) {
  if (tds === null || tds === undefined) return '—';
  if (tds > limits.tds.max) return `Not drinkable — exceeds ${limits.tds.max} ppm limit`;
  if (tds < 150) return `Drinkable — low dissolved solids (<= ${limits.tds.max} ppm)`;
  return `Drinkable — moderate dissolved solids (<= ${limits.tds.max} ppm)`;
}

function turbLabel(turb, limits) {
  if (turb === null || turb === undefined) return '—';
  if (turb > 5.0) return 'Not drinkable — water is dirty (> 5.0 NTU)';
  if (turb > limits.turbidity.max) return `Not drinkable — cloudy (above ${limits.turbidity.max.toFixed(2)} NTU)`;
  return `Drinkable — clean water (<= ${limits.turbidity.max.toFixed(2)} NTU)`;
}

// ─── Gauge drawing ───────────────────────────────────────────────
function drawGauge(canvas, value, label) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const cx = W / 2, cy = H - 10;
  const r  = Math.min(W, H * 2) * 0.42;
  const startAngle = Math.PI;
  const endAngle   = 2 * Math.PI;

  // Track
  ctx.beginPath();
  ctx.arc(cx, cy, r, startAngle, endAngle);
  ctx.strokeStyle = '#e5e7eb';
  ctx.lineWidth = 14;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Fill
  const pct = Math.max(0, Math.min(100, value || 0)) / 100;
  const fillEnd = startAngle + pct * Math.PI;
  const color = pct >= .9 ? '#22c55e' : pct >= .7 ? '#3b82f6' : pct >= .5 ? '#f59e0b' : '#ef4444';

  ctx.beginPath();
  ctx.arc(cx, cy, r, startAngle, fillEnd);
  ctx.strokeStyle = color;
  ctx.lineWidth = 14;
  ctx.lineCap = 'round';
  ctx.stroke();
}

// ─── Sparkline Chart ─────────────────────────────────────────────
const COLORS = {
  ph:        { border: '#3b82f6', bg: 'rgba(59,130,246,.08)' },
  tds:       { border: '#f97316', bg: 'rgba(249,115,22,.08)' },
  turbidity: { border: '#14b8a6', bg: 'rgba(20,184,166,.08)' },
  temperature:{ border: '#f59e0b', bg: 'rgba(245,158,11,.08)' },
};

function makeSparkline(canvasEl, sensor) {
  if (typeof Chart === 'undefined') return null;
  const c = COLORS[sensor] || COLORS.ph;
  try {
    return new Chart(canvasEl.getContext('2d'), {
      type: 'line',
      data: { labels: [], datasets: [{ data: [], borderColor: c.border, backgroundColor: c.bg, borderWidth: 1.8, pointRadius: 0, fill: true, tension: 0.35 }] },
      options: {
        responsive: false, maintainAspectRatio: false,
        animation: { duration: 300 },
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: {
          x: { display: false },
          y: { display: false },
        },
        elements: { line: { borderCapStyle: 'round' } }
      }
    });
  } catch (err) {
    console.warn('Sparkline initialization skipped:', err);
    return null;
  }
}

function updateSparkline(chart, histArr) {
  if (!chart || !histArr) return;
  try {
    chart.data.labels   = histArr.map(p => '');
    chart.data.datasets[0].data = histArr.map(p => p.value);
    chart.update('none');
  } catch (err) {
    // Ignore sparkline chart update errors
  }
}

// ─── Render Dashboard ─────────────────────────────────────────────
function computeOverallWQI() {
  const wqiValues = Object.values(S.latest).filter(r => r && r.wqi !== undefined).map(r => r.wqi);
  return wqiValues.length
    ? Math.round((wqiValues.reduce((a, b) => a + b, 0) / wqiValues.length) * 10) / 10
    : null;
}

function getSensorMeta() {
  return [
    { key: 'ph',        label: 'pH Level',               dot: 'dot-blue',   unit: 'pH',  limitTxt: `Safe ${S.limits.ph.min}–${S.limits.ph.max} pH`,          descFn: ph => phLabel(ph) },
    { key: 'tds',       label: 'Total Dissolved Solids', dot: 'dot-orange', unit: 'ppm', limitTxt: `Drinkable <= ${S.limits.tds.max} ppm`,                 descFn: tds => tdsLabel(tds, S.limits) },
    { key: 'turbidity', label: 'Turbidity',              dot: 'dot-teal',   unit: 'NTU', limitTxt: `Clean <= ${Number(S.limits.turbidity.max).toFixed(2)} NTU`, descFn: t => turbLabel(t, S.limits) },
  ];
}

function allStationCardsMounted(stationIds) {
  return stationIds.length > 0 && stationIds.every(sid => document.getElementById(`card-${sid}-ph`));
}

function renderDashboard(incrementalIfMounted = false) {
  const stationIds = Object.keys(S.stations);
  const hasData    = stationIds.length > 0;

  document.getElementById('emptyState').style.display  = hasData ? 'none' : '';
  document.getElementById('sensorCards').style.display = hasData ? '' : 'none';
  document.getElementById('bottomRow').style.display   = hasData ? '' : 'none';

  // Station count
  document.getElementById('stationCount').textContent = stationIds.length;

  if (!hasData) {
    updateStatusBar();
    return;
  }

  const overallWQI = computeOverallWQI();
  updateStatusBar({ overallWQI, stationIds });

  if (incrementalIfMounted && allStationCardsMounted(stationIds)) {
    stationIds.forEach(sid => {
      const r = S.latest[sid];
      if (!r) return;
      ['ph', 'tds', 'turbidity'].forEach(key => updateSensorCard(sid, key, r));
    });
  } else {
    renderSensorCards();
  }

  renderGauge(overallWQI);
  renderDashAlerts();
}

function updateStatusBar(opts) {
  const { overallWQI } = opts || {};
  const unacked = S.alerts.filter(a => !a.acknowledged);
  const overall = getOverallWaterStatus();
  const isNotDrinkable = overall.hasData ? !overall.drinkable : unacked.length > 0;
  const hasWarning = isNotDrinkable || unacked.length > 0;

  const statusBadge = document.getElementById('statusBadge');
  const statusBadgeText = document.getElementById('statusBadgeText');
  if (statusBadge) statusBadge.classList.toggle('hidden', !hasWarning);
  if (statusBadgeText) statusBadgeText.textContent = isNotDrinkable ? 'Not Drinkable' : 'Warning';

  const safePill = document.getElementById('safeStatusPill');
  const onlineStations = Object.values(S.stations).filter(isStationOnline).length;
  if (safePill) safePill.style.display = (!hasWarning && overall.hasData && (onlineStations > 0 || overall.drinkable)) ? '' : 'none';

  if (overallWQI !== null && overallWQI !== undefined) {
    const label = !overall.drinkable
      ? 'Not Drinkable'
      : (overallWQI >= 90 ? 'Excellent · Drinkable' : overallWQI >= 70 ? 'Good · Drinkable' : overallWQI >= 50 ? 'Fair' : 'Not Drinkable');
    document.getElementById('statusWQI').textContent   = `${overallWQI}`;
    document.getElementById('statusLabel').textContent = label;
  } else {
    document.getElementById('statusWQI').textContent   = '—';
    document.getElementById('statusLabel').textContent = overall.hasData
      ? (overall.drinkable ? 'Drinkable' : 'Not Drinkable')
      : '—';
  }

  updateTopBarStatus();

  const lastTs = Object.values(S.latest).map(r => r.timestamp).filter(Boolean).sort().pop();
  document.getElementById('statusLastUpdate').textContent = lastTs ? timeAgo(lastTs) : '—';

  // Nav alert badge
  const badge = document.getElementById('navAlertCount');
  badge.textContent = unacked.length || '';
  badge.style.display = unacked.length > 0 ? '' : 'none';
}

// ─── Sensor Cards ─────────────────────────────────────────────────
function formatSensorValue(key, val) {
  if (val === undefined || val === null) return '—';
  return (key === 'ph' || key === 'turbidity') ? Number(val).toFixed(2) : Math.round(val);
}

function renderSensorCards() {
  const container = document.getElementById('sensorCards');
  const stationIds = Object.keys(S.stations);
  if (!stationIds.length) { container.innerHTML = ''; return; }

  const sensors = getSensorMeta();
  let html = '';

  stationIds.forEach(sid => {
    const r = S.latest[sid];
    if (!r) return;

    sensors.forEach(({ key, label, dot, unit, limitTxt, descFn }) => {
      const val  = r[key];
      const hist = S.history[sid]?.[key] || [];
      const safe = val !== undefined ? safeStatus(key, val, S.limits) : true;
      const prev = hist.length >= 2 ? hist[hist.length - 2]?.value : null;
      const delta = (val !== undefined && prev !== null) ? (val - prev) : null;
      const deltaStr = delta !== null ? `${delta > 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(2)}` : '';
      const deltaClass = delta !== null && delta < 0 ? 'neg' : '';
      const cond = getWaterCondition(key, val, S.limits);

      const cardId = `card-${sid}-${key}`;
      html += `
<div class="card sensor-card" id="${cardId}">
  <div class="sensor-card-header">
    <div class="sensor-name">
      <span class="sensor-dot ${dot}"></span>
      ${label}
    </div>
    <span class="${safe ? 'safe-badge' : 'unsafe-badge'}" id="badge-${sid}-${key}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
      ${safe ? 'Drinkable' : 'Not Drinkable'}
    </span>
  </div>
  <div class="sensor-limit">${limitTxt}</div>
  <div class="sensor-value-row">
    <span class="sensor-value">${formatSensorValue(key, val)}</span>
    <span class="sensor-unit">${val !== undefined ? unit : ''}</span>
    <span class="sensor-delta ${deltaClass}" ${deltaStr ? '' : 'style="display:none"'}>${deltaStr}</span>
  </div>
  <div class="sensor-condition-row">
    <span class="sensor-cond-prefix">${cond.prefix}:</span>
    <span class="cond-pill ${cond.tone}" id="cond-${sid}-${key}">${cond.text}</span>
  </div>
  <div class="sensor-desc" id="desc-${sid}-${key}">${val !== undefined ? descFn(val) : 'Waiting for data...'}</div>
  <div class="sparkline-wrap">
    <canvas id="spark-${sid}-${key}" height="50"></canvas>
  </div>
  <div class="sensor-footer">
    <span>Updated ${r.timestamp ? timeAgo(r.timestamp) : '—'}</span>
    <span class="sensor-pts">${hist.length} pts</span>
  </div>
</div>`;
    });
  });

  container.innerHTML = html;

  // Create sparklines
  stationIds.forEach(sid => {
    ['ph','tds','turbidity'].forEach(key => {
      const canvas = document.getElementById(`spark-${sid}-${key}`);
      if (!canvas) return;
      const chartKey = `${sid}_${key}`;
      if (S.sparkCharts[chartKey]) S.sparkCharts[chartKey].destroy();
      S.sparkCharts[chartKey] = makeSparkline(canvas, key);
      updateSparkline(S.sparkCharts[chartKey], S.history[sid]?.[key] || []);
    });
  });
}

function updateSensorCard(sid, key, reading) {
  const chartKey = `${sid}_${key}`;
  updateSparkline(S.sparkCharts[chartKey], S.history[sid]?.[key] || []);

  const val  = reading[key];
  const hist = S.history[sid]?.[key] || [];
  const prev = hist.length >= 2 ? hist[hist.length - 2]?.value : null;
  const delta = (val !== undefined && prev !== null) ? (val - prev) : null;
  const meta = getSensorMeta().find(m => m.key === key);

  // Update value + unit text
  const valEl = document.querySelector(`#card-${sid}-${key} .sensor-value`);
  if (valEl) valEl.textContent = formatSensorValue(key, val);

  const unitEl = document.querySelector(`#card-${sid}-${key} .sensor-unit`);
  if (unitEl && meta) unitEl.textContent = val !== undefined ? meta.unit : '';

  // Update safe/warning badge
  const badgeEl = document.getElementById(`badge-${sid}-${key}`);
  if (badgeEl) {
    const safe = val !== undefined ? safeStatus(key, val, S.limits) : true;
    badgeEl.className = safe ? 'safe-badge' : 'unsafe-badge';
    badgeEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> ${safe ? 'Drinkable' : 'Not Drinkable'}`;
  }

  // Update condition pill
  const condEl = document.getElementById(`cond-${sid}-${key}`);
  if (condEl) {
    const cond = getWaterCondition(key, val, S.limits);
    condEl.className = `cond-pill ${cond.tone}`;
    condEl.textContent = cond.text;
  }

  // Update description text
  const descEl = document.getElementById(`desc-${sid}-${key}`);
  if (descEl && meta) {
    descEl.textContent = val !== undefined ? meta.descFn(val) : 'Waiting for data...';
  }

  // Update delta
  const deltaEl = document.querySelector(`#card-${sid}-${key} .sensor-delta`);
  if (deltaEl) {
    if (delta !== null) {
      deltaEl.style.display = '';
      deltaEl.textContent = `${delta > 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(2)}`;
      deltaEl.className = `sensor-delta ${delta < 0 ? 'neg' : ''}`;
    } else {
      deltaEl.style.display = 'none';
    }
  }

  // Updated time
  const footerEl = document.querySelector(`#card-${sid}-${key} .sensor-footer span:first-child`);
  if (footerEl) footerEl.textContent = `Updated ${timeAgo(reading.timestamp)}`;

  // Pts
  const ptsEl = document.querySelector(`#card-${sid}-${key} .sensor-pts`);
  if (ptsEl) ptsEl.textContent = `${hist.length} pts`;
}

// ─── Gauge ────────────────────────────────────────────────────────
function renderGauge(wqi) {
  const canvas   = document.getElementById('gaugeCanvas');
  const valEl    = document.getElementById('gaugeValue');
  const lblEl    = document.getElementById('gaugeLabel');
  const reasonEl = document.getElementById('overallVerdictReason');
  if (!canvas) return;

  const overall = getOverallWaterStatus();

  if (reasonEl) {
    if (!overall.hasData) {
      reasonEl.className = 'overall-verdict-reason empty';
      reasonEl.textContent = 'Waiting for sensor readings...';
    } else if (overall.drinkable) {
      reasonEl.className = 'overall-verdict-reason';
      reasonEl.textContent = 'Drinkable — pH, TDS and turbidity are within safe limits';
    } else {
      reasonEl.className = 'overall-verdict-reason unsafe';
      reasonEl.textContent = `Not Drinkable — ${overall.issues.join(' · ')}`;
    }
  }

  if (wqi === null || wqi === undefined) {
    valEl.textContent = '—';
    lblEl.textContent = overall.hasData ? (overall.drinkable ? 'Drinkable' : 'Not Drinkable') : '—';
    lblEl.className = overall.hasData
      ? `gauge-label ${overall.drinkable ? 'good' : 'poor'}`
      : 'gauge-label';
    drawGauge(canvas, overall.hasData && !overall.drinkable ? 35 : 0, lblEl.textContent);
    return;
  }

  const label = !overall.drinkable
    ? 'Not Drinkable'
    : (wqi >= 90 ? 'Excellent · Drinkable' : wqi >= 70 ? 'Good · Drinkable' : wqi >= 50 ? 'Fair' : 'Not Drinkable');
  const toneClass = !overall.drinkable
    ? 'poor'
    : (wqi >= 90 ? 'excellent' : wqi >= 70 ? 'good' : wqi >= 50 ? 'fair' : 'poor');

  valEl.textContent = wqi;
  lblEl.textContent = label;
  lblEl.className = `gauge-label ${toneClass}`;
  drawGauge(canvas, wqi, label);
}

// ─── Alerts ───────────────────────────────────────────────────────
function renderDashAlerts() {
  const unacked = S.alerts.filter(a => !a.acknowledged).slice(0, 5);
  const listEl  = document.getElementById('dashAlertsList');
  const countEl = document.getElementById('alertsCount');
  if (!listEl) return;

  countEl.textContent = `${unacked.length} condition${unacked.length !== 1 ? 's' : ''} needing attention`;

  if (!unacked.length) {
    listEl.innerHTML = '<div class="alerts-empty">No active alerts — all parameters within safe limits.</div>';
    return;
  }

  listEl.innerHTML = unacked.map(a => alertHTML(a)).join('');
  attachAckHandlers(listEl);
}

function renderAlertsPage() {
  const listEl = document.getElementById('alertsFullList');
  if (!listEl) return;

  const all = S.alerts;
  if (!all.length) {
    listEl.innerHTML = '<div class="empty-state" style="padding:40px 0"><h3>No alerts</h3><p>All parameters within safe limits.</p></div>';
    return;
  }
  listEl.innerHTML = all.map(a => alertHTML(a, true)).join('');
  attachAckHandlers(listEl);
}

function alertHTML(a, showAck = true) {
  return `
<div class="alert-item" id="alert-${a.id}">
  <div class="alert-item-header">
    <span class="alert-tag ${a.type}">${a.type}</span>
    <span class="alert-title">${a.title}</span>
    <span class="alert-time">${timeAgo(a.timestamp)}</span>
  </div>
  <div class="alert-message">${a.message}</div>
  <div class="alert-meta">
    <span class="alert-meta-item">STATION <strong>${a.station}</strong></span>
    <span class="alert-meta-item">SENSOR <strong>${a.sensor}</strong></span>
    <span class="alert-meta-item">READING <strong>${a.reading}</strong></span>
    ${!a.acknowledged && showAck ? `<button class="ack-btn" data-id="${a.id}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> Acknowledge</button>` : ''}
  </div>
</div>`;
}

function attachAckHandlers(container) {
  container.querySelectorAll('.ack-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      await fetch(`/api/alerts/${id}/acknowledge`, { method: 'POST' });
      const a = S.alerts.find(x => x.id === id);
      if (a) a.acknowledged = true;
      renderDashAlerts();
      renderAlertsPage();
      updateStatusBar({ overallWQI: null, stationIds: Object.keys(S.stations) });
    });
  });
}

// ─── Stations Page ────────────────────────────────────────────────
function renderStationsPage() {
  const grid = document.getElementById('stationsGrid');
  const ids  = Object.keys(S.stations);

  if (!ids.length) {
    grid.innerHTML = `<div class="empty-state">
      <div class="empty-icon"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="1.5"><circle cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4"/></svg></div>
      <h3>No stations registered yet</h3>
      <p>Stations appear automatically when an ESP32 sends its first data packet.</p>
    </div>`;
    return;
  }

  grid.innerHTML = ids.map(sid => {
    const s = S.stations[sid];
    const r = S.latest[sid];
    const online = isStationOnline(s);
    return `<div class="station-card">
      <div class="station-card-head">
        <div>
          <div class="station-name">${s.name}</div>
          <div class="station-loc">${s.location}</div>
        </div>
        <div>
          <span class="station-id">${sid}</span>
          <div style="margin-top:6px">${online ? '<span class="online-pill">● Online</span>' : '<span class="offline-pill">● Offline</span>'}</div>
        </div>
      </div>
      ${r ? `
      <div class="station-row"><span class="station-row-label">pH Level</span><span class="station-row-val">${r.ph !== undefined ? `${r.ph.toFixed(2)} pH · ${getWaterCondition('ph', r.ph, S.limits).text}` : '—'}</span></div>
      <div class="station-row"><span class="station-row-label">TDS Level</span><span class="station-row-val">${r.tds !== undefined ? `${Math.round(r.tds)} ppm · ${getWaterCondition('tds', r.tds, S.limits).text}` : '—'}</span></div>
      <div class="station-row"><span class="station-row-label">Turbidity Condition</span><span class="station-row-val">${r.turbidity !== undefined ? `${r.turbidity.toFixed(2)} NTU · ${getWaterCondition('turbidity', r.turbidity, S.limits).text}` : '—'}</span></div>
      <div class="station-row"><span class="station-row-label">Temperature</span><span class="station-row-val">${r.temperature !== undefined ? r.temperature : '—'} °C</span></div>
      <div class="station-row"><span class="station-row-label">WQI Score</span><span class="station-row-val">${r.wqi !== undefined ? r.wqi : '—'} / 100</span></div>
      <div class="station-row"><span class="station-row-label">Last Seen</span><span class="station-row-val">${timeAgo(s.lastSeen)}</span></div>
      ` : '<div class="station-row"><span style="color:#9ca3af;font-size:12px">Waiting for first reading...</span></div>'}
    </div>`;
  }).join('');
}

// ─── History Table ────────────────────────────────────────────────
function renderHistoryTable() {
  const tbody = document.getElementById('historyTableBody');
  if (!S.historyRows.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-row">No data received yet.</td></tr>';
    return;
  }
  const rows = [...S.historyRows].reverse().slice(0, 100);
  tbody.innerHTML = rows.map(r => `
<tr>
  <td>${isoToTime(r.timestamp)}</td>
  <td>${S.stations[r.stationId]?.name || r.stationId}</td>
  <td>${r.ph !== undefined ? r.ph.toFixed(2) : '—'}</td>
  <td>${r.tds !== undefined ? Math.round(r.tds) : '—'}</td>
  <td>${r.turbidity !== undefined ? r.turbidity.toFixed(2) : '—'}</td>
  <td>${r.temperature !== undefined ? r.temperature : '—'}</td>
  <td>${r.wqi !== undefined ? r.wqi : '—'}</td>
  <td><span class="status-badge ${(r.label || '').replace(/\s+/g, '-')}">${r.label || '—'}</span></td>
</tr>`).join('');
}

// ─── Analytics ────────────────────────────────────────────────────
function buildAnalyticsStationSelect() {
  const sel = document.getElementById('analyticsStation');
  const ids = Object.keys(S.stations);
  sel.innerHTML = '<option value="">— Select Station —</option>' +
    ids.map(id => `<option value="${id}">${S.stations[id].name}</option>`).join('');
}

function renderAnalyticsChart() {
  const sid    = document.getElementById('analyticsStation').value;
  const sensor = document.getElementById('analyticsSensor').value;
  const data   = sid ? (S.history[sid]?.[sensor] || []) : [];

  const canvas = document.getElementById('analyticsChart');
  if (!canvas) return;

  if (S.analyticsChart) {
    S.analyticsChart.destroy();
    S.analyticsChart = null;
  }

  const c = COLORS[sensor] || COLORS.ph;
  const sensorLabels = { ph: 'pH Level', tds: 'TDS (ppm)', turbidity: 'Turbidity (NTU)' };

  S.analyticsChart = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: {
      labels: data.map((_, i) => `#${i + 1}`),
      datasets: [{
        label: sensorLabels[sensor] || sensor,
        data: data.map(p => p.value),
        borderColor: c.border,
        backgroundColor: c.bg,
        borderWidth: 2,
        pointRadius: 3,
        pointBackgroundColor: c.border,
        fill: true,
        tension: 0.3,
      }]
    },
    options: {
      responsive: true,
      plugins: {
        legend: { display: true },
        tooltip: { mode: 'index', intersect: false }
      },
      scales: {
        x: { grid: { color: '#f3f4f6' }, ticks: { color: '#9ca3af', font: { size: 11 } } },
        y: { grid: { color: '#f3f4f6' }, ticks: { color: '#9ca3af', font: { size: 11 } } }
      }
    }
  });
}

// ─── Page Navigation ─────────────────────────────────────────────
function navigateTo(page) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));

  const pageEl = document.getElementById(`page-${page}`);
  const navEl  = document.querySelector(`.nav-item[data-page="${page}"]`);
  if (pageEl) pageEl.classList.add('active');
  if (navEl)  navEl.classList.add('active');

  if (page === 'stations') renderStationsPage();
  if (page === 'alerts')   renderAlertsPage();
  if (page === 'analytics') { buildAnalyticsStationSelect(); renderAnalyticsChart(); }
  if (page === 'history')  renderHistoryTable();
  if (page === 'settings') onSettingsOpened();
}

// ─── Data Sync (REST Snapshot + Polling Fallback) ──────────────────
async function fetchSnapshot() {
  try {
    const res = await fetch('/api/snapshot');
    if (!res.ok) return;
    const d = await res.json();
    if (d && d.stations) {
      applySnapshotData(d);
    }
  } catch (err) {
    console.warn('Snapshot fetch warning:', err);
  }
}

function applySnapshotData(d) {
  if (!d) return;
  if (Array.isArray(d.stations)) {
    d.stations.forEach(s => S.stations[s.id] = s);
  }
  S.latest  = d.latest || S.latest || {};
  S.history = d.history || S.history || {};
  S.alerts  = d.alerts || S.alerts || [];
  S.limits  = d.limits || S.limits;

  // Sync history table rows if empty
  if (S.historyRows.length === 0) {
    if (Array.isArray(d.recentRows) && d.recentRows.length) {
      S.historyRows = [...d.recentRows];
    } else if (d.latest) {
      Object.values(d.latest).forEach(r => {
        if (r && r.timestamp) S.historyRows.push(r);
      });
    }
  }

  renderDashboard(true);
  updateTopBarStatus();
  syncAdminLiveReadout();

  // Refresh active page if needed
  const activePage = document.querySelector('.nav-item.active')?.dataset.page;
  if (activePage === 'stations') renderStationsPage();
  if (activePage === 'alerts')   renderAlertsPage();
  if (activePage === 'history')  renderHistoryTable();
}

// ─── WebSocket ────────────────────────────────────────────────────
function connectWS() {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    ws = new WebSocket(`${proto}//${location.host}`);
  } catch (e) {
    console.warn('WebSocket init error, relying on REST polling:', e);
    wsReconnectTimer = setTimeout(connectWS, 4000);
    return;
  }

  ws.onopen = () => {
    updateTopBarStatus();
  };

  ws.onclose = () => {
    updateTopBarStatus();
    wsReconnectTimer = setTimeout(connectWS, 4000);
  };

  ws.onerror = () => {
    // Rely on polling fallback and onclose reconnect
  };

  ws.onmessage = ({ data }) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    handleMessage(msg);
  };
}

function handleMessage(msg) {
  switch (msg.type) {

    case 'INIT': {
      applySnapshotData(msg.data);
      break;
    }

    case 'NEW_READING': {
      const r   = msg.data;
      const stn = msg.station;
      S.stations[r.stationId] = stn || S.stations[r.stationId] || { id: r.stationId, name: r.stationId, online: true };
      S.latest[r.stationId] = r;

      // Update history in-memory
      if (!S.history[r.stationId]) S.history[r.stationId] = { ph: [], tds: [], turbidity: [] };
      ['ph','tds','turbidity'].forEach(key => {
        if (r[key] !== undefined) {
          const arr = S.history[r.stationId][key];
          arr.push({ value: r[key], t: Date.now() });
          if (arr.length > 30) arr.shift();
        }
      });

      // Add to history table rows
      S.historyRows.push(r);
      if (S.historyRows.length > 200) S.historyRows.shift();

      // Check if sensor card exists — update or full re-render
      const cardEl = document.getElementById(`card-${r.stationId}-ph`);
      if (cardEl) {
        ['ph','tds','turbidity'].forEach(key => {
          updateSensorCard(r.stationId, key, r);
        });
        const overallWQI = computeOverallWQI();
        renderGauge(overallWQI);
        updateStatusBar({ overallWQI, stationIds: Object.keys(S.stations) });
      } else {
        renderDashboard();
      }

      syncAdminLiveReadout();

      // Refresh open page
      const activePage = document.querySelector('.nav-item.active')?.dataset.page;
      if (activePage === 'stations') renderStationsPage();
      if (activePage === 'history')  renderHistoryTable();
      if (activePage === 'analytics' && S.analyticsChart) {
        const sid = document.getElementById('analyticsStation')?.value;
        const sensor = document.getElementById('analyticsSensor')?.value;
        if (sid === r.stationId && sensor) renderAnalyticsChart();
      }
      break;
    }

    case 'ALERTS_UPDATE': {
      const incoming = msg.data || [];
      if (msg.sync) {
        S.alerts = incoming;
      } else {
        incoming.forEach(a => {
          const existing = S.alerts.find(x => x.id === a.id);
          if (!existing) S.alerts.unshift(a);
        });
        S.alerts = S.alerts.slice(0, 50);
      }
      renderDashAlerts();
      updateStatusBar({ overallWQI: computeOverallWQI(), stationIds: Object.keys(S.stations) });
      const ap = document.querySelector('.nav-item.active')?.dataset.page;
      if (ap === 'alerts') renderAlertsPage();
      break;
    }

    case 'STATIONS_STATUS': {
      const d = msg.data;
      if (d.stations) {
        d.stations.forEach(s => {
          if (S.stations[s.id]) {
            S.stations[s.id].online = s.online;
            S.stations[s.id].lastSeen = s.lastSeen;
          } else {
            S.stations[s.id] = s;
          }
        });
      }
      updateTopBarStatus();
      const activePage = document.querySelector('.nav-item.active')?.dataset.page;
      if (activePage === 'stations') renderStationsPage();
      break;
    }
  }
}

// ─── Settings ─────────────────────────────────────────────────────
function saveSettings() {
  const phMin  = parseFloat(document.getElementById('set-ph-min').value);
  const phMax  = parseFloat(document.getElementById('set-ph-max').value);
  const tdsMax = parseFloat(document.getElementById('set-tds-max').value);
  const turbMax = parseFloat(document.getElementById('set-turb-max').value);
  S.limits.ph.min        = Number.isNaN(phMin)   ? 6.5  : phMin;
  S.limits.ph.max        = Number.isNaN(phMax)   ? 8.5  : phMax;
  S.limits.tds.max       = Number.isNaN(tdsMax)  ? 200  : tdsMax;
  S.limits.turbidity.max = Number.isNaN(turbMax) ? 0.40 : turbMax;
  renderDashboard(false);
  alert('Settings saved (applies to this session only).');
}

// ─── Administrator Panel (Multi-Device Sync via Server) ────────────
const ADMIN_TOKEN_KEY = 'wq_admin_token';
let adminToken = sessionStorage.getItem(ADMIN_TOKEN_KEY) || '';
let adminStateCache = null;
let adminPollTimer = null;

async function adminFetch(url, options = {}) {
  const headers = {
    ...(options.headers || {}),
    'x-admin-token': adminToken,
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    lockAdminPanel(false);
    const errEl = document.getElementById('adminAuthError');
    if (errEl) errEl.textContent = 'Session expired. Please unlock again.';
    throw new Error('Unauthorized');
  }
  return res;
}

function setAdminViewUnlocked(unlocked) {
  const cardEl = document.getElementById('adminAccessCard');
  const lockedEl = document.getElementById('adminLockedView');
  const unlockedEl = document.getElementById('adminUnlockedView');
  if (cardEl) cardEl.classList.toggle('unlocked', unlocked);
  if (lockedEl) lockedEl.style.display = unlocked ? 'none' : '';
  if (unlockedEl) unlockedEl.style.display = unlocked ? '' : 'none';
}

function lockAdminPanel(clearError = true) {
  adminToken = '';
  adminStateCache = null;
  sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  if (adminPollTimer) {
    clearInterval(adminPollTimer);
    adminPollTimer = null;
  }
  setAdminViewUnlocked(false);
  const passEl = document.getElementById('adminPassInput');
  if (passEl) passEl.value = '';
  const errEl = document.getElementById('adminAuthError');
  if (errEl && clearError) errEl.textContent = '';
}

function syncAdminLiveReadout() {
  if (!adminToken || !adminStateCache) return;
  const st = adminStateCache;
  const sid = st.stationId || Object.keys(S.stations)[0] || 'ST01';
  const r = S.latest[sid];
  const livePh = r && r.ph !== undefined ? r.ph : st.livePh;

  const liveEl = document.getElementById('admLivePh');
  if (liveEl) liveEl.textContent = livePh !== null && livePh !== undefined ? `${Number(livePh).toFixed(2)} pH` : '—';

  const tgtEl = document.getElementById('admTargetPh');
  if (tgtEl) tgtEl.textContent = st.enabled ? `${Number(st.targetPh).toFixed(2)} pH` : 'Off';

  const statusEl = document.getElementById('admRampStatus');
  const sidOnline = S.stations[sid] ? isStationOnline(S.stations[sid]) : st.stationOnline;
  if (statusEl) {
    if (!st.enabled) {
      statusEl.textContent = 'Hardware Sensor';
      statusEl.className = 'admin-stat-val sub';
    } else if (!sidOnline && !st.autoFallbackEmit) {
      statusEl.textContent = `Armed (${Number(st.targetPh).toFixed(1)} · waiting for ESP32)`;
      statusEl.className = 'admin-stat-val sub';
    } else if (livePh !== null && livePh !== undefined && Math.abs(livePh - st.targetPh) > 0.12) {
      statusEl.textContent = `Moving → ${Number(st.targetPh).toFixed(1)}`;
      statusEl.className = 'admin-stat-val sub ramping';
    } else {
      statusEl.textContent = 'Stable at target';
      statusEl.className = 'admin-stat-val sub';
    }
  }

  const stnEl = document.getElementById('admStationStatus');
  if (stnEl) {
    stnEl.textContent = sidOnline ? `${sid} · Online` : 'ESP32 Offline';
  }
}

function renderAdminState(st) {
  if (!st) return;
  adminStateCache = st;

  const enEl = document.getElementById('adminPhEnabled');
  if (enEl) enEl.checked = Boolean(st.enabled);

  const badge = document.getElementById('admModeBadge');
  if (badge) {
    badge.className = st.enabled ? 'online-pill' : 'offline-pill';
    badge.textContent = st.enabled ? 'Control Active' : 'Hardware Mode';
  }

  // Highlight matching 1-10 number & presets
  document.querySelectorAll('#phPadGrid .ph-num-btn').forEach(btn => {
    const v = parseFloat(btn.dataset.ph);
    btn.classList.toggle('active', st.enabled && Math.abs(st.targetPh - v) < 0.05);
  });
  document.querySelectorAll('.preset-btn[data-ph]').forEach(btn => {
    const v = parseFloat(btn.dataset.ph);
    btn.classList.toggle('active', st.enabled && Math.abs(st.targetPh - v) < 0.05);
  });

  // Sync slider & input only when user isn't actively typing/dragging them
  const slider = document.getElementById('adminPhSlider');
  const numIn = document.getElementById('adminPhInput');
  if (slider && document.activeElement !== slider) slider.value = st.targetPh;
  if (numIn && document.activeElement !== numIn) numIn.value = Number(st.targetPh).toFixed(1);

  document.querySelectorAll('#speedPills .speed-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.speed === st.speed);
  });

  const noiseEl = document.getElementById('adminNoiseCheck');
  if (noiseEl) noiseEl.checked = Boolean(st.noiseEnabled);

  const clearEl = document.getElementById('adminAutoClearCheck');
  if (clearEl) clearEl.checked = Boolean(st.autoClearPhAlerts);

  const fbEl = document.getElementById('adminFallbackCheck');
  if (fbEl) fbEl.checked = Boolean(st.autoFallbackEmit);

  // Secondary sensors
  const turbChk = document.getElementById('admTurbEnabled');
  const turbIn = document.getElementById('admTurbInput');
  if (turbChk && st.turbidity) turbChk.checked = Boolean(st.turbidity.enabled);
  if (turbIn && st.turbidity && document.activeElement !== turbIn) turbIn.value = st.turbidity.target;

  const tdsChk = document.getElementById('admTdsEnabled');
  const tdsIn = document.getElementById('admTdsInput');
  if (tdsChk && st.tds) tdsChk.checked = Boolean(st.tds.enabled);
  if (tdsIn && st.tds && document.activeElement !== tdsIn) tdsIn.value = st.tds.target;

  const tempChk = document.getElementById('admTempEnabled');
  const tempIn = document.getElementById('admTempInput');
  if (tempChk && st.temperature) tempChk.checked = Boolean(st.temperature.enabled);
  if (tempIn && st.temperature && document.activeElement !== tempIn) tempIn.value = st.temperature.target;

  syncAdminLiveReadout();
}

async function fetchAdminState() {
  if (!adminToken) return;
  try {
    const res = await adminFetch('/api/admin/state');
    const data = await res.json();
    if (data && data.ok) {
      setAdminViewUnlocked(true);
      renderAdminState(data.state);
    }
  } catch (_) {
    // Handled inside adminFetch on 401; transient network errors ignored
  }
}

async function updateAdminPh(payload) {
  try {
    const res = await adminFetch('/api/admin/ph', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data && data.ok) renderAdminState(data.state);
  } catch (err) {
    console.warn('Admin update failed:', err);
  }
}

async function updateAdminSensors(payload) {
  try {
    const res = await adminFetch('/api/admin/sensors', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data && data.ok) renderAdminState(data.state);
  } catch (err) {
    console.warn('Admin sensor update failed:', err);
  }
}

function startAdminPolling() {
  if (adminPollTimer) clearInterval(adminPollTimer);
  if (!adminToken) return;
  adminPollTimer = setInterval(() => {
    const activePage = document.querySelector('.nav-item.active')?.dataset.page;
    if (activePage === 'settings' && adminToken) {
      fetchAdminState();
    }
  }, 2000);
}

function onSettingsOpened() {
  if (adminToken) {
    setAdminViewUnlocked(true);
    fetchAdminState();
    startAdminPolling();
  } else {
    setAdminViewUnlocked(false);
  }
}

function initAdminPanel() {
  const form = document.getElementById('adminLoginForm');
  form?.addEventListener('submit', async e => {
    e.preventDefault();
    const passEl = document.getElementById('adminPassInput');
    const errEl = document.getElementById('adminAuthError');
    const btn = document.getElementById('adminUnlockBtn');
    const password = passEl?.value || '';
    if (!password) return;

    if (errEl) errEl.textContent = '';
    if (btn) btn.disabled = true;

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        if (errEl) errEl.textContent = data.error || 'Incorrect password';
        return;
      }
      adminToken = data.token;
      sessionStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
      if (passEl) passEl.value = '';
      setAdminViewUnlocked(true);
      renderAdminState(data.state);
      startAdminPolling();
    } catch (_) {
      if (errEl) errEl.textContent = 'Connection error — please retry.';
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Master pH control toggle
  document.getElementById('adminPhEnabled')?.addEventListener('change', e => {
    updateAdminPh({ enabled: e.target.checked });
  });

  // Presets & 1-10 buttons
  document.querySelectorAll('.preset-btn[data-ph], #phPadGrid .ph-num-btn[data-ph]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetPh = parseFloat(btn.dataset.ph);
      if (Number.isNaN(targetPh)) return;
      if (adminStateCache) {
        adminStateCache.enabled = true;
        adminStateCache.targetPh = targetPh;
        renderAdminState(adminStateCache);
      }
      updateAdminPh({ targetPh, enabled: true });
    });
  });

  // Slider & decimal input
  const slider = document.getElementById('adminPhSlider');
  const numIn = document.getElementById('adminPhInput');
  slider?.addEventListener('input', () => {
    if (numIn) numIn.value = Number(slider.value).toFixed(1);
  });
  slider?.addEventListener('change', () => {
    updateAdminPh({ targetPh: parseFloat(slider.value), enabled: true });
  });
  numIn?.addEventListener('input', () => {
    if (slider && numIn.value !== '') slider.value = numIn.value;
  });
  document.getElementById('adminSetPhBtn')?.addEventListener('click', () => {
    const val = parseFloat(numIn?.value);
    if (!Number.isNaN(val)) updateAdminPh({ targetPh: val, enabled: true });
  });

  // Speed pills
  document.querySelectorAll('#speedPills .speed-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const speed = btn.dataset.speed;
      if (adminStateCache) {
        adminStateCache.speed = speed;
        renderAdminState(adminStateCache);
      }
      updateAdminPh({ speed });
    });
  });

  // Realism checkboxes
  document.getElementById('adminNoiseCheck')?.addEventListener('change', e => {
    updateAdminPh({ noiseEnabled: e.target.checked });
  });
  document.getElementById('adminAutoClearCheck')?.addEventListener('change', e => {
    updateAdminPh({ autoClearPhAlerts: e.target.checked });
  });
  document.getElementById('adminFallbackCheck')?.addEventListener('change', e => {
    updateAdminPh({ autoFallbackEmit: e.target.checked });
  });

  // Secondary sensors
  const secInputs = { turbidity: 'admTurbInput', tds: 'admTdsInput', temperature: 'admTempInput' };
  document.getElementById('admTurbEnabled')?.addEventListener('change', e => {
    updateAdminSensors({ turbidity: { enabled: e.target.checked } });
  });
  document.getElementById('admTdsEnabled')?.addEventListener('change', e => {
    updateAdminSensors({ tds: { enabled: e.target.checked } });
  });
  document.getElementById('admTempEnabled')?.addEventListener('change', e => {
    updateAdminSensors({ temperature: { enabled: e.target.checked } });
  });

  document.querySelectorAll('.mini-btn[data-sensor]').forEach(btn => {
    btn.addEventListener('click', () => {
      const sensor = btn.dataset.sensor;
      const target = parseFloat(btn.dataset.val);
      const inputEl = document.getElementById(secInputs[sensor]);
      if (inputEl) inputEl.value = target;
      updateAdminSensors({ [sensor]: { enabled: true, target } });
    });
  });

  document.querySelectorAll('[data-apply-sensor]').forEach(btn => {
    btn.addEventListener('click', () => {
      const sensor = btn.dataset.applySensor;
      const inputEl = document.getElementById(secInputs[sensor]);
      const target = parseFloat(inputEl?.value);
      if (!Number.isNaN(target)) {
        updateAdminSensors({ [sensor]: { enabled: true, target } });
      }
    });
  });

  // Footer utilities
  document.getElementById('adminAckAllBtn')?.addEventListener('click', async () => {
    try {
      const res = await adminFetch('/api/admin/alerts/acknowledge-all', { method: 'POST' });
      const data = await res.json();
      if (data?.ok) renderAdminState(data.state);
    } catch (_) {}
  });

  document.getElementById('adminResetHardwareBtn')?.addEventListener('click', async () => {
    await updateAdminPh({ enabled: false });
    await updateAdminSensors({
      turbidity: { enabled: false },
      tds: { enabled: false },
      temperature: { enabled: false },
    });
  });

  document.getElementById('adminTogglePwBtn')?.addEventListener('click', () => {
    document.getElementById('adminPwBox')?.classList.toggle('open');
  });

  document.getElementById('admSavePwBtn')?.addEventListener('click', async () => {
    const oldEl = document.getElementById('admOldPw');
    const newEl = document.getElementById('admNewPw');
    const msgEl = document.getElementById('admPwMsg');
    try {
      const res = await adminFetch('/api/admin/password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: oldEl?.value || '',
          newPassword: newEl?.value || '',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        if (msgEl) msgEl.textContent = data.error || 'Failed to update';
        return;
      }
      adminToken = data.token;
      sessionStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
      if (oldEl) oldEl.value = '';
      if (newEl) newEl.value = '';
      if (msgEl) msgEl.textContent = 'Password updated.';
    } catch (_) {
      if (msgEl) msgEl.textContent = 'Error updating password';
    }
  });

  document.getElementById('adminLockBtn')?.addEventListener('click', () => {
    lockAdminPanel(true);
  });
}

// ─── Bootstrap ───────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {

  // Auto-fill exact endpoint URL for ESP32
  const exactApiUrl = `${window.location.origin}/api/data`;
  const hintEl = document.getElementById('hintUrl');
  if (hintEl) hintEl.textContent = exactApiUrl;
  const apiEp = document.getElementById('apiEndpoint');
  if (apiEp) apiEp.textContent = exactApiUrl;

  // Nav & quick link click handlers
  document.querySelectorAll('[data-page]').forEach(el => {
    el.addEventListener('click', e => {
      if (el.tagName === 'A') e.preventDefault();
      navigateTo(el.dataset.page);
    });
  });

  // Analytics selects
  document.getElementById('analyticsStation')?.addEventListener('change', renderAnalyticsChart);
  document.getElementById('analyticsSensor')?.addEventListener('change',  renderAnalyticsChart);

  // Admin Panel handlers (stays dormant unless password unlocked)
  initAdminPanel();

  // Support direct links (/admin or /settings or #admin)
  const routePath = window.location.pathname.toLowerCase();
  const routeHash = window.location.hash.toLowerCase();
  if (routePath === '/admin' || routeHash === '#admin') {
    navigateTo('settings');
    setTimeout(() => {
      document.getElementById('adminAccessCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (!adminToken) document.getElementById('adminPassInput')?.focus();
    }, 60);
  } else if (routePath === '/settings' || routeHash === '#settings') {
    navigateTo('settings');
  }

  // 1. Initial empty render
  renderDashboard();

  // 2. Fetch snapshot IMMEDIATELY via REST for instant dashboard display
  fetchSnapshot();

  // 3. Connect real-time WebSocket
  connectWS();

  // 4. Background polling fallback every 3 seconds
  setInterval(fetchSnapshot, 3000);

  // 5. Periodically check station online status and refresh timestamps
  setInterval(() => {
    updateTopBarStatus();
    const lastTs = Object.values(S.latest).map(r => r.timestamp).filter(Boolean).sort().pop();
    if (lastTs) {
      document.getElementById('statusLastUpdate').textContent = timeAgo(lastTs);
    }
  }, 3000);
});
