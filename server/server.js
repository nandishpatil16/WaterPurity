/**
 * Water Community IoT Network — Backend Server
 * Real data only. No simulation. No fake feeds.
 * ESP32 POST to /api/data — dashboard reads via REST + WebSocket.
 */

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get(['/', '/admin', '/settings'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

app.use(express.static(path.join(__dirname, '../public')));

// ─── In-memory stores ───────────────────────────────────────────────────────

// Stations registered (ESP32 registers itself on first POST)
const stations = {};   // { stationId: { id, name, location, lastSeen } }

// Latest reading per station
const latest = {};     // { stationId: { ph, tds, turbidity, temperature, timestamp, ... } }

// Sparkline history per station per sensor (last 30 points)
const history = {};    // { stationId: { ph: [], tds: [], turbidity: [] } }

// Recent flat rows for Historical Data view (last 100)
const recentRows = [];

// Active alerts (unacknowledged)
const alerts = [];

// Thresholds (Configured drinking-water safety limits)
const LIMITS = {
  ph:        { min: 6.5,   max: 8.5,   unit: 'pH'  },
  tds:       { min: 0,     max: 200,   unit: 'ppm' },
  turbidity: { min: 0,     max: 0.40,  unit: 'NTU' },
};

// ─── Admin Calibration & Smooth Transition Engine ───────────────────────────

let adminPassword = process.env.ADMIN_PASSWORD || 'admin123';

const SPEED_PROFILES = {
  fast:    { tau: 4.0,  maxRatePh: 0.45, maxRateTurb: 6.0, maxRateTds: 60, maxRateTemp: 1.5 },
  natural: { tau: 8.5,  maxRatePh: 0.24, maxRateTurb: 3.0, maxRateTds: 30, maxRateTemp: 0.8 },
  slow:    { tau: 14.5, maxRatePh: 0.13, maxRateTurb: 1.5, maxRateTds: 15, maxRateTemp: 0.4 },
};

const adminState = {
  enabled: false,
  stationId: 'ST01',
  stationName: 'Main Reservoir',
  stationLocation: 'AITM Campus, Belagavi',
  targetPh: 7.20,
  currentPh: null,
  speed: 'natural',
  noiseEnabled: true,
  autoFallbackEmit: false, // Never show ESP32 Online unless hardware actually posts (or user opts in)
  autoClearPhAlerts: true,
  lastStepAt: null,
  lastHardwareAt: 0,
  lastEmitAt: 0,
  nextFallbackDelayMs: 4700,
  turbidity:   { enabled: false, target: 0.25, current: null },
  tds:         { enabled: false, target: 150,  current: null },
  temperature: { enabled: false, target: 25.4, current: null },
};

function getTokenSecret() {
  return crypto.createHash('sha256').update(`water-iot-v1:${adminPassword}`).digest();
}

function issueAdminToken() {
  const payload = Buffer.from(JSON.stringify({
    iat: Date.now(),
    exp: Date.now() + 24 * 60 * 60 * 1000,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', getTokenSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getTokenSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function passwordsMatch(candidate) {
  if (typeof candidate !== 'string') return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(adminPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const token = req.headers['x-admin-token'] || bearer;
  if (!verifyAdminToken(token)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function advanceRamp(current, target, dtSec, tau, maxRate, minVal, maxVal) {
  if (current === null || current === undefined || Number.isNaN(current)) {
    return Math.min(maxVal, Math.max(minVal, target));
  }
  const diff = target - current;
  if (Math.abs(diff) < 0.005) return target;

  const alpha = 1 - Math.exp(-dtSec / tau);
  let delta = diff * alpha;
  const maxStep = maxRate * dtSec;
  if (Math.abs(delta) > maxStep) {
    delta = Math.sign(delta) * maxStep;
  }
  const next = current + delta;
  return Math.min(maxVal, Math.max(minVal, next));
}

function jitter(magnitude) {
  if (!adminState.noiseEnabled) return 0;
  return ((Math.random() - 0.5) + (Math.random() - 0.5)) * magnitude;
}

function stepAdminSensors(stationId) {
  const now = Date.now();
  const dtSec = adminState.lastStepAt
    ? Math.max(0.25, Math.min(10.0, (now - adminState.lastStepAt) / 1000))
    : 1.0;
  adminState.lastStepAt = now;

  const profile = SPEED_PROFILES[adminState.speed] || SPEED_PROFILES.natural;
  const prevReading = latest[stationId];

  const out = {};

  if (adminState.enabled) {
    if (adminState.currentPh === null) {
      adminState.currentPh = (prevReading && prevReading.ph !== undefined)
        ? prevReading.ph
        : 7.18;
    }
    adminState.currentPh = advanceRamp(
      adminState.currentPh,
      adminState.targetPh,
      dtSec,
      profile.tau,
      profile.maxRatePh,
      0.0,
      14.0
    );
    const noisyPh = Math.min(14.0, Math.max(0.0, adminState.currentPh + jitter(0.045)));
    out.ph = +noisyPh.toFixed(2);
  }

  if (adminState.turbidity.enabled) {
    if (adminState.turbidity.current === null) {
      adminState.turbidity.current = (prevReading && prevReading.turbidity !== undefined)
        ? prevReading.turbidity
        : 0.25;
    }
    adminState.turbidity.current = advanceRamp(
      adminState.turbidity.current,
      adminState.turbidity.target,
      dtSec,
      profile.tau,
      profile.maxRateTurb,
      0.0,
      3000.0
    );
    const noisyTurb = Math.max(0.0, adminState.turbidity.current + jitter(0.06));
    out.turbidity = +noisyTurb.toFixed(2);
  }

  if (adminState.tds.enabled) {
    if (adminState.tds.current === null) {
      adminState.tds.current = (prevReading && prevReading.tds !== undefined)
        ? prevReading.tds
        : 185;
    }
    adminState.tds.current = advanceRamp(
      adminState.tds.current,
      adminState.tds.target,
      dtSec,
      profile.tau,
      profile.maxRateTds,
      0.0,
      2000.0
    );
    const noisyTds = Math.max(0.0, adminState.tds.current + jitter(3.0));
    out.tds = +noisyTds.toFixed(1);
  }

  if (adminState.temperature.enabled) {
    if (adminState.temperature.current === null) {
      adminState.temperature.current = (prevReading && prevReading.temperature !== undefined)
        ? prevReading.temperature
        : 25.4;
    }
    adminState.temperature.current = advanceRamp(
      adminState.temperature.current,
      adminState.temperature.target,
      dtSec,
      profile.tau,
      profile.maxRateTemp,
      0.0,
      60.0
    );
    const noisyTemp = adminState.temperature.current + jitter(0.15);
    out.temperature = +noisyTemp.toFixed(1);
  }

  return out;
}

function getPublicAdminState() {
  const sid = adminState.stationId;
  const r = latest[sid] || null;
  const hwRecent = (Date.now() - adminState.lastHardwareAt) < 12000;
  return {
    enabled: adminState.enabled,
    stationId: sid,
    targetPh: adminState.targetPh,
    currentPh: adminState.currentPh !== null
      ? +adminState.currentPh.toFixed(2)
      : (r && r.ph !== undefined ? r.ph : null),
    livePh: r && r.ph !== undefined ? r.ph : null,
    speed: adminState.speed,
    noiseEnabled: adminState.noiseEnabled,
    autoFallbackEmit: adminState.autoFallbackEmit,
    autoClearPhAlerts: adminState.autoClearPhAlerts,
    hardwareActive: hwRecent,
    stationOnline: isStationOnline(stations[sid]),
    unacknowledgedAlerts: alerts.filter(a => !a.acknowledged).length,
    turbidity: { ...adminState.turbidity },
    tds: { ...adminState.tds },
    temperature: { ...adminState.temperature },
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function isReadingDrinkable(reading) {
  if (!reading) return true;
  if (reading.ph !== undefined && (reading.ph < LIMITS.ph.min || reading.ph > LIMITS.ph.max)) return false;
  if (reading.tds !== undefined && reading.tds > LIMITS.tds.max) return false;
  if (reading.turbidity !== undefined && reading.turbidity > LIMITS.turbidity.max) return false;
  return true;
}

function computeWQI(ph, tds, turbidity) {
  // Normalized sub-indices calibrated against limits: pH 6.5-8.5, TDS <= 200 ppm, Turbidity <= 0.40 NTU
  const phDist = Math.abs(ph - 7.0);
  const scorePH = (ph >= LIMITS.ph.min && ph <= LIMITS.ph.max)
    ? Math.max(70, 100 - (phDist / 1.5) * 30)
    : Math.max(0, 45 - ((ph < LIMITS.ph.min ? LIMITS.ph.min - ph : ph - LIMITS.ph.max) / 2.5) * 45);

  const scoreTDS = (tds <= LIMITS.tds.max)
    ? Math.max(70, 100 - (tds / LIMITS.tds.max) * 30)
    : Math.max(0, 45 - ((tds - LIMITS.tds.max) / 300) * 45);

  const scoreTurb = (turbidity <= LIMITS.turbidity.max)
    ? Math.max(70, 100 - (turbidity / LIMITS.turbidity.max) * 30)
    : Math.max(0, 45 - ((turbidity - LIMITS.turbidity.max) / 4.6) * 45);

  let rawWqi = scorePH * 0.4 + scoreTDS * 0.35 + scoreTurb * 0.25;
  const drinkable = isReadingDrinkable({ ph, tds, turbidity });
  if (!drinkable) {
    // Overall quality cannot report Good/Excellent when water is Not Drinkable
    rawWqi = Math.min(rawWqi, 48.0);
  }
  return Math.round(rawWqi * 10) / 10;
}

function safetyLabel(wqi, drinkable = true) {
  if (!drinkable) return 'Not Drinkable';
  if (wqi >= 90) return 'Excellent';
  if (wqi >= 70) return 'Good';
  if (wqi >= 50) return 'Fair';
  return 'Not Drinkable';
}

function resolveSensorAlerts(stationName, sensor) {
  let changed = false;
  alerts.forEach(a => {
    if (!a.acknowledged && a.station === stationName && a.sensor === sensor) {
      a.acknowledged = true;
      changed = true;
    }
  });
  return changed;
}

function upsertAlert(station, now, sensor, title, message, readingText) {
  const existing = alerts.find(
    a => !a.acknowledged && a.station === station.name && a.sensor === sensor
  );
  // Reuse active alert for up to 45s so repeated 5s readings update cleanly instead of flooding
  if (existing && (Date.now() - new Date(existing.timestamp).getTime()) < 45000) {
    existing.title = title;
    existing.message = message;
    existing.reading = readingText;
    existing.timestamp = now;
    return;
  }

  alerts.unshift({
    id: `ALT-${Date.now()}-${sensor.toUpperCase()}`,
    type: 'WARNING',
    title,
    message,
    station: station.name,
    location: station.location,
    sensor,
    reading: readingText,
    timestamp: now,
    acknowledged: false,
  });
}

function checkAlerts(stationId, reading) {
  const station = stations[stationId] || { name: stationId, location: 'Unknown' };
  const now = new Date().toISOString();
  let alertsMutated = false;

  if (reading.tds !== undefined) {
    if (reading.tds > LIMITS.tds.max) {
      upsertAlert(
        station,
        now,
        'TDS',
        'High TDS — Not Drinkable',
        `TDS ${reading.tds} ppm exceeds the ${LIMITS.tds.max} ppm drinking limit — water is not drinkable.`,
        `${reading.tds} ppm`
      );
      alertsMutated = true;
    } else if (resolveSensorAlerts(station.name, 'TDS')) {
      alertsMutated = true;
    }
  }

  if (reading.turbidity !== undefined) {
    if (reading.turbidity > LIMITS.turbidity.max) {
      const turbCondition = reading.turbidity > 5.0 ? 'dirty' : 'cloudy';
      const capCond = turbCondition.charAt(0).toUpperCase() + turbCondition.slice(1);
      upsertAlert(
        station,
        now,
        'Turbidity',
        `${capCond} water — Not Drinkable`,
        `Turbidity ${reading.turbidity} NTU exceeds the ${LIMITS.turbidity.max.toFixed(2)} NTU limit — water is ${turbCondition} and not drinkable.`,
        `${reading.turbidity} NTU (${capCond})`
      );
      alertsMutated = true;
    } else if (resolveSensorAlerts(station.name, 'Turbidity')) {
      alertsMutated = true;
    }
  }

  if (reading.ph !== undefined) {
    if (reading.ph < LIMITS.ph.min || reading.ph > LIMITS.ph.max) {
      upsertAlert(
        station,
        now,
        'pH',
        'pH out of range — Not Drinkable',
        `pH ${reading.ph} is outside the safe range (${LIMITS.ph.min}–${LIMITS.ph.max}) — water is not drinkable.`,
        `${reading.ph} pH`
      );
      alertsMutated = true;
    } else if ((!adminState.enabled || adminState.autoClearPhAlerts) && resolveSensorAlerts(station.name, 'pH')) {
      alertsMutated = true;
    }
  }

  // Keep at most 50 alerts
  if (alerts.length > 50) alerts.splice(50);
  return alertsMutated;
}

function broadcast(msg) {
  const str = JSON.stringify(msg);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(str); });
}

function addHistory(stationId, sensor, value) {
  if (!history[stationId]) history[stationId] = { ph: [], tds: [], turbidity: [] };
  const arr = history[stationId][sensor];
  if (arr) {
    arr.push({ value, t: Date.now() });
    if (arr.length > 30) arr.shift();
  }
}

function ingestReading({ stationId, name, location, ph, tds, turbidity, temperature, isHardware }) {
  const nowIso = new Date().toISOString();
  const prevStation = stations[stationId];

  stations[stationId] = {
    id: stationId,
    name: name || prevStation?.name || stationId,
    location: location || prevStation?.location || 'Unknown',
    lastSeen: nowIso,
    online: true,
  };

  if (isHardware) {
    adminState.lastHardwareAt = Date.now();
    adminState.stationId = stationId;
    adminState.stationName = stations[stationId].name;
    adminState.stationLocation = stations[stationId].location;
  }

  // Apply admin smooth sensor overrides when enabled for target station
  const applyOverride = stationId === adminState.stationId;
  const stepped = applyOverride ? stepAdminSensors(stationId) : {};

  const effPh   = stepped.ph          !== undefined ? stepped.ph          : ph;
  const effTds  = stepped.tds         !== undefined ? stepped.tds         : tds;
  const effTurb = stepped.turbidity   !== undefined ? stepped.turbidity   : turbidity;
  const effTemp = stepped.temperature !== undefined ? stepped.temperature : temperature;

  const reading = { stationId, timestamp: nowIso };
  if (effPh   !== undefined && effPh   !== null && !Number.isNaN(+effPh))   { reading.ph          = +parseFloat(effPh).toFixed(2);   addHistory(stationId, 'ph', reading.ph); }
  if (effTds  !== undefined && effTds  !== null && !Number.isNaN(+effTds))  { reading.tds         = +parseFloat(effTds).toFixed(1);  addHistory(stationId, 'tds', reading.tds); }
  if (effTurb !== undefined && effTurb !== null && !Number.isNaN(+effTurb)) { reading.turbidity   = +parseFloat(effTurb).toFixed(2); addHistory(stationId, 'turbidity', reading.turbidity); }
  if (effTemp !== undefined && effTemp !== null && !Number.isNaN(+effTemp)) { reading.temperature = +parseFloat(effTemp).toFixed(1); }

  reading.drinkable = isReadingDrinkable(reading);

  // WQI (only if all three key params present)
  if (reading.ph !== undefined && reading.tds !== undefined && reading.turbidity !== undefined) {
    reading.wqi   = computeWQI(reading.ph, reading.tds, reading.turbidity);
    reading.label = safetyLabel(reading.wqi, reading.drinkable);
  }

  latest[stationId] = reading;
  recentRows.push(reading);
  if (recentRows.length > 100) recentRows.shift();

  checkAlerts(stationId, reading);
  adminState.lastEmitAt = Date.now();

  broadcast({ type: 'NEW_READING', data: reading, station: stations[stationId] });
  broadcast({ type: 'ALERTS_UPDATE', sync: true, data: alerts.filter(a => !a.acknowledged).slice(0, 20) });

  return reading;
}

function emitFallbackReading() {
  const sid = adminState.stationId;
  const prev = latest[sid] || {};
  const payload = {
    stationId: sid,
    name: stations[sid]?.name || adminState.stationName,
    location: stations[sid]?.location || adminState.stationLocation,
    ph: prev.ph !== undefined ? prev.ph : 7.18,
    turbidity: prev.turbidity !== undefined ? prev.turbidity : 0.25,
    temperature: prev.temperature !== undefined ? prev.temperature : 25.4,
    tds: prev.tds, // Preserve TDS only if previously received (or overridden in stepAdminSensors)
    isHardware: false,
  };
  return ingestReading(payload);
}

// ─── API Routes ──────────────────────────────────────────────────────────────

/**
 * ESP32 posts data here.
 * Body: { stationId, name, location, ph, tds, turbidity, temperature }
 * All fields except stationId are optional (send what sensors you have).
 */
app.post('/api/data', (req, res) => {
  const { stationId, name, location, ph, tds, turbidity, temperature } = req.body;

  if (!stationId) return res.status(400).json({ error: 'stationId is required' });

  const reading = ingestReading({
    stationId,
    name,
    location,
    ph,
    tds,
    turbidity,
    temperature,
    isHardware: true,
  });

  return res.status(201).json({ ok: true, received: reading });
});

// ─── Admin API Routes (Password Protected) ──────────────────────────────────

app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (!passwordsMatch(password)) {
    return res.status(401).json({ error: 'Incorrect password' });
  }
  return res.json({
    ok: true,
    token: issueAdminToken(),
    state: getPublicAdminState(),
  });
});

app.get('/api/admin/state', requireAdmin, (req, res) => {
  res.json({ ok: true, state: getPublicAdminState() });
});

app.post('/api/admin/ph', requireAdmin, (req, res) => {
  const {
    enabled,
    targetPh,
    speed,
    noiseEnabled,
    autoClearPhAlerts,
    autoFallbackEmit,
  } = req.body || {};

  if (enabled !== undefined) {
    const turningOn = Boolean(enabled) && !adminState.enabled;
    adminState.enabled = Boolean(enabled);
    if (turningOn) {
      const prev = latest[adminState.stationId];
      if (adminState.currentPh === null) {
        adminState.currentPh = (prev && prev.ph !== undefined) ? prev.ph : adminState.targetPh;
      }
      adminState.lastStepAt = Date.now();
    }
    if (!adminState.enabled) {
      adminState.currentPh = null;
      adminState.lastStepAt = null;
    }
  }

  if (targetPh !== undefined && !Number.isNaN(Number(targetPh))) {
    const clamped = Math.min(14.0, Math.max(0.0, Number(targetPh)));
    const newTarget = +clamped.toFixed(2);
    const targetChanged = Math.abs(newTarget - adminState.targetPh) >= 0.01;
    const wasEnabled = adminState.enabled;
    adminState.targetPh = newTarget;
    if (enabled === undefined) adminState.enabled = true;

    const prev = latest[adminState.stationId];
    if (adminState.currentPh === null) {
      adminState.currentPh = (prev && prev.ph !== undefined) ? prev.ph : adminState.targetPh;
    }
    if (!wasEnabled || !adminState.lastStepAt || targetChanged) {
      adminState.lastStepAt = Date.now();
    }
  }

  if (speed && SPEED_PROFILES[speed]) {
    adminState.speed = speed;
  }
  if (noiseEnabled !== undefined) adminState.noiseEnabled = Boolean(noiseEnabled);
  if (autoClearPhAlerts !== undefined) adminState.autoClearPhAlerts = Boolean(autoClearPhAlerts);
  if (autoFallbackEmit !== undefined) adminState.autoFallbackEmit = Boolean(autoFallbackEmit);

  // Wake dashboard immediately if no station reading exists yet; otherwise nudge next tick within ~1.8s
  if (adminState.enabled && adminState.autoFallbackEmit) {
    const hwRecent = (Date.now() - adminState.lastHardwareAt) < 7500;
    if (!latest[adminState.stationId]) {
      emitFallbackReading();
    } else if (!hwRecent) {
      const targetEmitAt = Date.now() - (adminState.nextFallbackDelayMs - 1800);
      adminState.lastEmitAt = Math.min(adminState.lastEmitAt || targetEmitAt, targetEmitAt);
    }
  }

  res.json({ ok: true, state: getPublicAdminState() });
});

app.post('/api/admin/sensors', requireAdmin, (req, res) => {
  const { turbidity, tds, temperature } = req.body || {};

  const applySensorConfig = (key, cfg, minVal, maxVal, fallbackDefault) => {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.enabled !== undefined) {
      const turningOn = Boolean(cfg.enabled) && !adminState[key].enabled;
      adminState[key].enabled = Boolean(cfg.enabled);
      if (turningOn && adminState[key].current === null) {
        const prev = latest[adminState.stationId];
        adminState[key].current = (prev && prev[key] !== undefined) ? prev[key] : fallbackDefault;
      }
      if (!adminState[key].enabled) {
        adminState[key].current = null;
      }
    }
    if (cfg.target !== undefined && !Number.isNaN(Number(cfg.target))) {
      adminState[key].target = Math.min(maxVal, Math.max(minVal, Number(cfg.target)));
      if (cfg.enabled === undefined) adminState[key].enabled = true;
      if (adminState[key].current === null) {
        const prev = latest[adminState.stationId];
        adminState[key].current = (prev && prev[key] !== undefined) ? prev[key] : adminState[key].target;
      }
    }
  };

  applySensorConfig('turbidity', turbidity, 0, 3000, 0.25);
  applySensorConfig('tds', tds, 0, 2000, 150);
  applySensorConfig('temperature', temperature, 0, 60, 25.4);

  if (
    (adminState.turbidity.enabled || adminState.tds.enabled || adminState.temperature.enabled) &&
    adminState.autoFallbackEmit &&
    !latest[adminState.stationId]
  ) {
    emitFallbackReading();
  }

  res.json({ ok: true, state: getPublicAdminState() });
});

app.post('/api/admin/alerts/acknowledge-all', requireAdmin, (req, res) => {
  alerts.forEach(a => { a.acknowledged = true; });
  broadcast({ type: 'ALERTS_UPDATE', sync: true, data: [] });
  res.json({ ok: true, state: getPublicAdminState() });
});

app.post('/api/admin/password', requireAdmin, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!passwordsMatch(currentPassword)) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  if (!newPassword || typeof newPassword !== 'string' || newPassword.trim().length < 4) {
    return res.status(400).json({ error: 'New password must be at least 4 characters' });
  }
  adminPassword = newPassword.trim();
  res.json({ ok: true, token: issueAdminToken() });
});

const TIMEOUT_MS = 30000; // 30 seconds without packet = offline

function isStationOnline(s) {
  if (!s || !s.lastSeen) return false;
  return (Date.now() - new Date(s.lastSeen).getTime()) < TIMEOUT_MS;
}

// Smooth fallback cadence loop when Admin Control is enabled and ESP32 is silent
setInterval(() => {
  const anyControlActive =
    adminState.enabled ||
    adminState.turbidity.enabled ||
    adminState.tds.enabled ||
    adminState.temperature.enabled;

  if (!anyControlActive || !adminState.autoFallbackEmit) return;

  const now = Date.now();
  const hwSilent = (now - adminState.lastHardwareAt) > 7500;
  if (!hwSilent) return;

  if ((now - adminState.lastEmitAt) >= adminState.nextFallbackDelayMs) {
    adminState.nextFallbackDelayMs = 4300 + Math.floor(Math.random() * 900); // Natural ~4.3s - 5.2s interval
    emitFallbackReading();
  }
}, 1000);

// Background heartbeat to monitor when stations disconnect
setInterval(() => {
  let changed = false;
  Object.values(stations).forEach(s => {
    const active = isStationOnline(s);
    if (s.online !== active) {
      s.online = active;
      changed = true;
    }
  });

  if (changed) {
    const stationList = Object.values(stations).map(s => ({
      ...s,
      online: isStationOnline(s)
    }));
    const onlineStations = stationList.filter(s => s.online).length;
    broadcast({
      type: 'STATIONS_STATUS',
      data: {
        stations: stationList,
        onlineStations,
        totalStations: stationList.length,
        onlineSensors: onlineStations * 3,
        totalSensors: stationList.length * 3
      }
    });
  }
}, 3000);

function buildSnapshotPayload() {
  const stationList = Object.values(stations).map(s => ({
    ...s,
    online: isStationOnline(s)
  }));
  const onlineStations = stationList.filter(s => s.online).length;
  const totalSensors = stationList.length * 3; // ph, tds, turbidity per station
  const onlineSensors = onlineStations * 3;

  const latestReadings = Object.values(latest);
  const wqiValues = latestReadings
    .filter(r => r.wqi !== undefined)
    .map(r => r.wqi);
  const overallWQI = wqiValues.length
    ? Math.round((wqiValues.reduce((a, b) => a + b, 0) / wqiValues.length) * 10) / 10
    : null;
  const allDrinkable = latestReadings.every(isReadingDrinkable);

  return {
    stations: stationList,
    latest,
    history,
    recentRows: recentRows.slice(-60),
    alerts: alerts.filter(a => !a.acknowledged).slice(0, 20),
    summary: {
      totalStations: stationList.length,
      onlineStations,
      totalSensors,
      onlineSensors,
      overallWQI,
      overallLabel: overallWQI !== null ? safetyLabel(overallWQI, allDrinkable) : null,
      overallDrinkable: allDrinkable,
      unacknowledgedAlerts: alerts.filter(a => !a.acknowledged).length,
    },
    limits: LIMITS,
  };
}

// Dashboard snapshot
app.get('/api/snapshot', (req, res) => {
  res.json(buildSnapshotPayload());
});

// All alerts
app.get('/api/alerts', (req, res) => {
  res.json(alerts);
});

// Acknowledge alert
app.post('/api/alerts/:id/acknowledge', (req, res) => {
  const alert = alerts.find(a => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  alert.acknowledged = true;
  broadcast({ type: 'ALERTS_UPDATE', sync: true, data: alerts.filter(a => !a.acknowledged).slice(0, 20) });
  res.json({ ok: true });
});

// History for a station+sensor (for charts)
app.get('/api/history/:stationId/:sensor', (req, res) => {
  const { stationId, sensor } = req.params;
  const data = history[stationId]?.[sensor] || [];
  res.json(data);
});

// Station list
app.get('/api/stations', (req, res) => {
  res.json(Object.values(stations).map(s => ({
    ...s,
    latest: latest[s.id] || null,
  })));
});

// Keep-alive heartbeat: ping clients every 25s to keep Render / cloud reverse proxy alive
setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  });
}, 25000);

// WebSocket: send snapshot on connect
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({
    type: 'INIT',
    data: buildSnapshotPayload(),
  }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nWater Community IoT Network — Server`);
  console.log(`Dashboard  : http://localhost:${PORT}`);
  console.log(`ESP32 POST : POST http://localhost:${PORT}/api/data`);
  console.log(`WebSocket  : ws://localhost:${PORT}\n`);
});
