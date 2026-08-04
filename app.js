/* RC Flight Zone — Wind Check
 * Pulls 10 independent weather models, calibrates each one against real
 * measured wind from the nearest airport, and produces a bias-corrected,
 * skill-weighted consensus. Verdicts fold in gusts, rain and visibility,
 * tuned to pilot skill + aircraft. */

"use strict";

// All 9 fetched in a single Open-Meteo call. NWS is added separately in the US.
const MODELS = [
  { id: "gfs_seamless",         name: "GFS",     desc: "US NOAA global" },
  { id: "gfs_hrrr",             name: "HRRR",    desc: "US high-res 3 km" },
  { id: "icon_seamless",        name: "ICON",    desc: "German DWD" },
  { id: "ecmwf_ifs025",         name: "ECMWF",   desc: "European Centre" },
  { id: "ecmwf_aifs025_single", name: "AIFS",    desc: "ECMWF AI model" },
  { id: "meteofrance_seamless", name: "AROME",   desc: "Météo-France" },
  { id: "ukmo_seamless",        name: "UKMO",    desc: "UK Met Office" },
  { id: "gem_seamless",         name: "GEM",     desc: "Canadian CMC" },
  { id: "jma_seamless",         name: "JMA",     desc: "Japan Met Agency" },
];
const NWS_NAME = "NWS";
const PAST_DAYS = 2;            // days of history used to calibrate
const BIAS_DAMPING = 0.7;       // apply 70% of measured bias — avoids overcorrecting
const MAX_BIAS = 6;             // never shift a model more than this (bad-data guard)

// NWS reports wind in km/h; older/other stations may use m/s. Trust the unitCode.
function toMph(value, unitCode = "") {
  if (unitCode.includes("km_h")) return value * 0.621371;
  if (unitCode.includes("m_s")) return value * 2.23694;
  if (unitCode.includes("mi_h")) return value;
  return value * 0.621371; // NWS default
}

const SKILLS = {
  beginner:     { t: [7, 12] },
  intermediate: { t: [12, 18] },
  expert:       { t: [18, 25] },
};
const AIRCRAFT = {
  micro:   { mult: 0.6 },
  trainer: { mult: 0.8 },
  sport:   { mult: 1.0 },
  fpv:     { mult: 1.3 },
  glider:  { mult: 0.9 },
};
const VERDICTS = [
  { icon: "🟢", title: "Good to fly",              advice: "Calm enough — go get some stick time." },
  { icon: "🟡", title: "Flyable but challenging",  advice: "Doable, but expect a workout. Land into the wind and keep speed up on final." },
  { icon: "🔴", title: "Don't risk it",            advice: "Not worth it for your setup. Sit this one out — planes are expensive." },
];

const state = {
  loc: null,
  skill: "intermediate",
  aircraft: "sport",
  runway: null,
  times: [],          // local hour strings, forecast portion only
  hours: [],
  sources: [],        // {name, desc, ok, speeds[], gusts[], bias, mae, n, weight}
  observed: null,     // latest measured wind (mph)
  station: null,      // {id, name, distMi, obsCount}
  conditions: null,
  sun: null,
  elevation: 0,
  kp: null,
  ensemble: null,     // {p10[], p90[]} per forecast hour
  utcOffsetSec: 0,
  dayIdx: 0,
  hourIdx: 0,
};

const $ = (id) => document.getElementById(id);

/* ---------------- Data fetching ---------------- */

async function fetchJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// One call for every model, including PAST_DAYS of history for calibration.
function modelsURL(lat, lon) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=wind_speed_10m,wind_gusts_10m&models=${MODELS.map((m) => m.id).join(",")}` +
    `&wind_speed_unit=mph&timezone=auto&past_days=${PAST_DAYS}&forecast_days=7`;
}

function conditionsURL(lat, lon) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=temperature_2m,precipitation_probability,precipitation,wind_direction_10m,` +
    `cloud_cover,visibility,wind_speed_120m,wind_direction_120m,cape` +
    `&daily=sunrise,sunset&current=wind_speed_10m,wind_gusts_10m,temperature_2m` +
    `&wind_speed_unit=mph&temperature_unit=fahrenheit&timezone=auto&forecast_days=7`;
}

// 31-member GFS ensemble → a real uncertainty range, not just model spread.
function ensembleURL(lat, lon) {
  return `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}` +
    `&hourly=wind_speed_10m&models=gfs025&wind_speed_unit=mph&timezone=auto&forecast_days=7`;
}

const haversineMi = (a, b, c, d) => {
  const R = 3959, r = Math.PI / 180;
  const dLat = (c - a) * r, dLon = (d - b) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

/* NWS bundle (US only): hourly forecast as a 10th source, plus real measured
 * observations from the nearest airport for calibration. */
async function fetchNWS(lat, lon) {
  const pt = await fetchJSON(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`);
  const [fcRes, stRes] = await Promise.allSettled([
    fetchJSON(pt.properties.forecastHourly),
    fetchJSON(pt.properties.observationStations),
  ]);

  let forecast = null;
  if (fcRes.status === "fulfilled") {
    forecast = {};
    for (const p of fcRes.value.properties.periods) {
      const mph = parseInt(p.windSpeed, 10);
      if (!isNaN(mph)) forecast[p.startTime.slice(0, 13)] = mph; // local-hour key
    }
  }

  let obs = null, station = null;
  if (stRes.status === "fulfilled") {
    const feats = stRes.value.features ?? [];
    // Prefer real airport (ICAO K___) stations — citizen stations are noisy.
    const airports = feats.filter((f) => /^K[A-Z]{3}$/.test(f.properties.stationIdentifier));
    const pick = (airports.length ? airports : feats)[0];
    if (pick) {
      const [sLon, sLat] = pick.geometry.coordinates;
      try {
        // Ask by time range — busy airports emit ~13 reports/hour, so a plain
        // row limit would only reach back a few hours.
        const start = new Date(Date.now() - (PAST_DAYS * 24 + 2) * 3600e3).toISOString().slice(0, 19) + "Z";
        const o = await fetchJSON(`https://api.weather.gov/stations/${pick.properties.stationIdentifier}/observations?start=${start}&limit=500`);
        // Bucket measured wind into UTC hours (several obs per hour → mean).
        const buckets = {};
        for (const f of o.features) {
          const w = f.properties.windSpeed;
          if (w?.value == null) continue;
          const key = new Date(f.properties.timestamp).toISOString().slice(0, 13);
          (buckets[key] ??= []).push(toMph(w.value, w.unitCode ?? ""));
        }
        obs = {};
        for (const [k, arr] of Object.entries(buckets)) obs[k] = arr.reduce((x, y) => x + y, 0) / arr.length;
        station = {
          id: pick.properties.stationIdentifier,
          name: pick.properties.name,
          distMi: haversineMi(lat, lon, sLat, sLon),
          obsCount: Object.keys(obs).length,
        };
      } catch { /* observations are best-effort */ }
    }
  }
  return { forecast, obs, station };
}

async function fetchKp() {
  const rows = await fetchJSON("https://services.swpc.noaa.gov/json/planetary_k_index_1m.json");
  return rows.length ? rows[rows.length - 1].kp_index : null;
}

async function loadForecast() {
  const { lat, lon, name } = state.loc;
  showStatus(`Pulling 10 forecast models for ${name}…`);
  $("forecast").classList.add("hidden");
  $("welcome").classList.add("hidden");

  const [modelsRes, condRes, nwsRes, kpRes, ensRes] = await Promise.allSettled([
    fetchJSON(modelsURL(lat, lon)),
    fetchJSON(conditionsURL(lat, lon)),
    fetchNWS(lat, lon),
    fetchKp(),
    fetchJSON(ensembleURL(lat, lon)),
  ]);

  if (modelsRes.status !== "fulfilled") {
    showStatus("Couldn't reach the forecast services. Check your connection and try again.", true);
    return;
  }

  const md = modelsRes.value;
  const cut = PAST_DAYS * 24;            // index where the forecast portion begins
  state.times = md.hourly.time.slice(cut);
  state.utcOffsetSec = md.utc_offset_seconds;
  const pastTimes = md.hourly.time.slice(0, cut);

  state.sources = MODELS.map((m) => {
    const sp = md.hourly[`wind_speed_10m_${m.id}`] ?? [];
    const gu = md.hourly[`wind_gusts_10m_${m.id}`] ?? [];
    const speeds = sp.slice(cut), gusts = gu.slice(cut);
    return {
      name: m.name, desc: m.desc,
      ok: speeds.some((v) => v != null),
      speeds, gusts: gusts.some((v) => v != null) ? gusts : [],
      pastSpeeds: sp.slice(0, cut),
      bias: null, mae: null, n: 0, weight: 1,
    };
  });

  const nws = nwsRes.status === "fulfilled" ? nwsRes.value : {};
  if (nws.forecast) {
    const speeds = state.times.map((t) => nws.forecast[t.slice(0, 13)] ?? null);
    const pastSpeeds = pastTimes.map((t) => nws.forecast[t.slice(0, 13)] ?? null);
    if (speeds.some((v) => v !== null)) {
      state.sources.push({
        name: NWS_NAME, desc: "US National Weather Service", ok: true,
        speeds, gusts: [], pastSpeeds, bias: null, mae: null, n: 0, weight: 1,
      });
    }
  }
  state.station = nws.station ?? null;

  if (condRes.status === "fulfilled") {
    const d = condRes.value, h = d.hourly;
    state.conditions = {
      temp: h.temperature_2m, precipProb: h.precipitation_probability, precip: h.precipitation,
      dir: h.wind_direction_10m, clouds: h.cloud_cover, vis: h.visibility,
      alt: h.wind_speed_120m, altDir: h.wind_direction_120m, cape: h.cape,
    };
    state.observed = d.current?.wind_speed_10m ?? null;
    state.elevation = d.elevation ?? 0;
    state.sun = {
      rise: d.daily.sunrise.map((s) => +s.slice(11, 13) + +s.slice(14, 16) / 60),
      set: d.daily.sunset.map((s) => +s.slice(11, 13) + +s.slice(14, 16) / 60),
      riseStr: d.daily.sunrise.map((s) => s.slice(11, 16)),
      setStr: d.daily.sunset.map((s) => s.slice(11, 16)),
    };
  } else { state.conditions = null; state.observed = null; state.sun = null; }

  state.kp = kpRes.status === "fulfilled" ? kpRes.value : null;
  state.ensemble = ensRes.status === "fulfilled" ? buildEnsemble(ensRes.value) : null;

  calibrate(pastTimes, nws.obs);
  computeHours();

  const now = nowIndex();
  const params = new URLSearchParams(location.search);
  const d = parseInt(params.get("d"), 10), h = parseInt(params.get("h"), 10);
  if (!isNaN(d) && !isNaN(h) && d >= 0 && d < 7 && h >= 0 && h < 24) {
    state.dayIdx = d; state.hourIdx = d * 24 + h;
  } else {
    state.dayIdx = Math.floor(now / 24); state.hourIdx = now;
  }
  hideStatus();
  renderAll();
}

// 10th/90th percentile across the 31 ensemble members, per hour.
function buildEnsemble(data) {
  const keys = Object.keys(data.hourly).filter((k) => k.startsWith("wind_speed_10m"));
  if (keys.length < 5) return null;
  const n = data.hourly[keys[0]].length;
  const p10 = [], p90 = [];
  for (let i = 0; i < n; i++) {
    const vals = keys.map((k) => data.hourly[k][i]).filter((v) => v != null).sort((a, b) => a - b);
    if (!vals.length) { p10.push(null); p90.push(null); continue; }
    p10.push(vals[Math.floor(vals.length * 0.1)]);
    p90.push(vals[Math.floor(vals.length * 0.9)]);
  }
  return { p10, p90, members: keys.length };
}

/* ---------------- Calibration against measured wind ---------------- */

const localToUTCKey = (localStr, offsetSec) =>
  new Date(Date.parse(localStr + ":00Z") - offsetSec * 1000).toISOString().slice(0, 13);

/* For each model, compare its last 48 h against real measured wind at the
 * nearest airport. bias = how much it runs hot/cold here (terrain, coastline,
 * canyon effects the models can't resolve); mae = how trustworthy it is. */
function calibrate(pastTimes, obs) {
  if (!obs || !Object.keys(obs).length) { fallbackScore(); return; }
  const utcKeys = pastTimes.map((t) => localToUTCKey(t, state.utcOffsetSec));

  for (const s of state.sources) {
    let sum = 0, abs = 0, n = 0;
    for (let i = 0; i < utcKeys.length; i++) {
      const m = s.pastSpeeds?.[i], o = obs[utcKeys[i]];
      if (m == null || o == null) continue;
      sum += m - o; abs += Math.abs(m - o); n++;
    }
    if (n >= 6) {
      // Clamp: a station glitch or unit surprise must never swing a forecast.
      s.bias = Math.max(-MAX_BIAS, Math.min(MAX_BIAS, sum / n));
      s.mae = abs / n;
      s.n = n;
      s.weight = 1 / (1 + s.mae);   // models that track reality here count more
    }
  }
  if (!state.sources.some((s) => s.n)) fallbackScore();
}

// No measured data (outside the US, or station offline): fall back to
// scoring each model against the current-hour observation.
function fallbackScore() {
  if (state.observed == null) return;
  const i = nowIndex();
  for (const s of state.sources) {
    if (!s.ok || s.speeds[i] == null) continue;
    s.mae = Math.abs(s.speeds[i] - state.observed);
    s.weight = 1 / (1 + s.mae / 3);
  }
}

// Bias-corrected forecast value for a source at hour i.
function corrected(s, i) {
  const v = s.speeds[i];
  if (v == null) return null;
  if (s.bias == null) return v;
  return Math.max(0, v - s.bias * BIAS_DAMPING);
}

/* ---------------- Consensus ---------------- */

function nowIndex() {
  const localNow = new Date(Date.now() + state.utcOffsetSec * 1000);
  const key = localNow.toISOString().slice(0, 13);
  const i = state.times.findIndex((t) => t.slice(0, 13) === key);
  return i >= 0 ? i : 0;
}

function median(vals) {
  const v = [...vals].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/* 1. median anchor  2. outliers (>4 mph AND >35% off) down-weighted to 20%
 * 3. weights ~ 1/(1+deviation) x each model's measured skill  4. weighted mean */
function consensus(entries) {
  const usable = entries.filter((e) => e.v != null && !isNaN(e.v));
  if (!usable.length) return null;
  const med = median(usable.map((e) => e.v));
  let sum = 0, wsum = 0;
  for (const e of usable) {
    const dev = Math.abs(e.v - med);
    e.outlier = dev > 4 && dev > 0.35 * Math.max(med, 1);
    let w = (1 / (1 + dev)) * e.acc;
    if (e.outlier) w *= 0.2;
    e.w = w;
    sum += e.v * w; wsum += w;
  }
  const vals = usable.map((e) => e.v);
  return { value: sum / wsum, spread: Math.max(...vals) - Math.min(...vals), entries: usable };
}

function computeHours() {
  state.hours = state.times.map((t, i) => {
    const speedC = consensus(state.sources.map((s) => ({
      name: s.name, v: s.ok ? corrected(s, i) : null, raw: s.speeds[i], acc: s.weight,
    })));
    const gustC = consensus(state.sources.filter((s) => s.gusts.length).map((s) => ({
      name: s.name, v: s.ok ? s.gusts[i] : null, acc: s.weight,
    })));
    return { time: t, speed: speedC, gust: gustC };
  });
}

function weatherFlags(i) {
  const c = state.conditions;
  if (!c) return [];
  const flags = [];
  const prob = c.precipProb?.[i], mm = c.precip?.[i], vis = c.vis?.[i];
  if ((prob != null && prob >= 75) || (mm != null && mm > 1)) flags.push({ sev: 2, text: "🌧 Rain likely — electronics say no" });
  else if (prob != null && prob >= 50) flags.push({ sev: 1, text: "🌦 Rain possible — watch the sky" });
  if (vis != null && vis < 1600) flags.push({ sev: 2, text: "🌫 Very low visibility" });
  else if (vis != null && vis < 5000) flags.push({ sev: 1, text: "🌁 Reduced visibility — keep it close" });
  return flags;
}

function verdictLevel(speed, gust, hourI = null) {
  const mult = AIRCRAFT[state.aircraft].mult;
  const [a, b] = SKILLS[state.skill].t.map((t) => t * mult);
  const lvl = (v, lo, hi) => (v < lo ? 0 : v < hi ? 1 : 2);
  let L = lvl(speed, a, b);
  if (gust != null) L = Math.max(L, lvl(gust, a * 1.4, b * 1.4));
  if (hourI !== null) for (const f of weatherFlags(hourI)) L = Math.max(L, f.sev);
  return L;
}

function confidenceLabel(h) {
  const n = h.speed.entries.length;
  const spread = h.speed.spread;
  if (n < 2) return "Single-source data — treat with caution";
  if (spread <= 3) return `High confidence — ${n} models agree within ${spread.toFixed(1)} mph`;
  if (spread <= 6) return `Medium confidence — ${n} models spread ${spread.toFixed(1)} mph apart`;
  return `Low confidence — ${n} models disagree by ${spread.toFixed(1)} mph. Re-check closer to flight time.`;
}

function isDaylight(dayIdx, hour) {
  if (!state.sun) return hour >= 6 && hour <= 20;
  return hour + 0.5 >= state.sun.rise[dayIdx] && hour + 0.5 <= state.sun.set[dayIdx];
}

function bestWindow(dayIdx) {
  const start = dayIdx * 24, now = nowIndex();
  let best = null, run = null;
  for (let h = 0; h < 24; h++) {
    const i = start + h;
    const hr = state.hours[i];
    const usable = hr?.speed && i >= now && isDaylight(dayIdx, h);
    const green = usable && verdictLevel(hr.speed.value, hr.gust?.value, i) === 0;
    if (green) {
      if (!run) run = { from: h, to: h, sum: 0, n: 0 };
      run.to = h; run.sum += hr.speed.value; run.n++;
      if (!best || run.n > best.n) best = { ...run };
    } else run = null;
  }
  return best;
}

function densityAltitude(tempF) {
  const elevFt = state.elevation * 3.281;
  const tempC = (tempF - 32) / 1.8;
  const isaC = 15 - (elevFt / 1000) * 2;
  return Math.round(elevFt + 120 * (tempC - isaC));
}

/* ---------------- Rendering ---------------- */

const fmtHour = (h) => { const hr = h % 24; return hr === 0 ? "12 AM" : hr < 12 ? `${hr} AM` : hr === 12 ? "12 PM" : `${hr - 12} PM`; };
const DIRS = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
const dirText = (deg) => DIRS[Math.round(deg / 22.5) % 16];
const fmt12 = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };

function renderAll() {
  $("forecast").classList.remove("hidden");
  $("loc-name").textContent = `📍 ${state.loc.name}`;
  updateShareURL();
  renderSavedFields();
  renderSaveBtn();
  renderDayTabs();
  renderHourStrip();
  renderHero();
  renderAccuracy();
}

function updateShareURL() {
  const p = new URLSearchParams({
    name: state.loc.name, lat: state.loc.lat, lon: state.loc.lon,
    d: state.dayIdx, h: state.hourIdx % 24,
  });
  history.replaceState(null, "", `${location.pathname}?${p}`);
}

function renderDayTabs() {
  const tabs = $("day-tabs");
  tabs.innerHTML = "";
  const nDays = Math.floor(state.times.length / 24);
  for (let d = 0; d < nDays; d++) {
    let worst = 0, sum = 0, n = 0;
    for (let h = 8; h <= 20; h++) {
      const i = d * 24 + h;
      const hr = state.hours[i];
      if (!hr?.speed) continue;
      worst = Math.max(worst, verdictLevel(hr.speed.value, hr.gust?.value, i));
      sum += hr.speed.value; n++;
    }
    const date = new Date(state.times[d * 24] + ":00");
    const btn = document.createElement("button");
    btn.className = d === state.dayIdx ? "active" : "";
    btn.innerHTML =
      `<div class="d-name">${d === 0 ? "Today" : date.toLocaleDateString(undefined, { weekday: "short" })}</div>` +
      `<div class="d-sub">${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${n ? Math.round(sum / n) : "–"} mph</div>` +
      `<div class="d-dot" style="background:var(--${["green","yellow","red"][worst]})"></div>`;
    btn.onclick = () => {
      state.dayIdx = d;
      state.hourIdx = Math.max(d * 24 + 14, nowIndex());
      if (Math.floor(state.hourIdx / 24) !== d) state.hourIdx = d * 24 + 14;
      renderAll();
    };
    tabs.appendChild(btn);
  }
}

function renderHourStrip() {
  const strip = $("hour-strip");
  strip.innerHTML = "";
  const start = state.dayIdx * 24, now = nowIndex();
  for (let h = 0; h < 24; h++) {
    const i = start + h;
    const hr = state.hours[i];
    if (!hr) break;
    const cell = document.createElement("div");
    const has = !!hr.speed;
    const L = has ? verdictLevel(hr.speed.value, hr.gust?.value, i) : 0;
    const night = !isDaylight(state.dayIdx, h);
    cell.className = `hour-cell ${has ? "c" + L : ""}${i === state.hourIdx ? " selected" : ""}${i < now ? " past" : ""}${night ? " night" : ""}`;
    cell.innerHTML = `<div class="h">${night ? "☾ " : ""}${fmtHour(h)}</div>` +
      `<div class="s">${has ? Math.round(hr.speed.value) : "–"}</div>` +
      `<div class="g">${hr.gust ? "g " + Math.round(hr.gust.value) : ""}</div>`;
    cell.onclick = () => { state.hourIdx = i; updateShareURL(); renderHourStrip(); renderHero(); };
    strip.appendChild(cell);
  }

  $("sun-line").textContent = state.sun
    ? `☀ Sunrise ${fmt12(state.sun.riseStr[state.dayIdx])} · Sunset ${fmt12(state.sun.setStr[state.dayIdx])}`
    : "";

  const bw = bestWindow(state.dayIdx);
  const el = $("best-window");
  if (bw) {
    const label = bw.from === bw.to ? fmtHour(bw.from) : `${fmtHour(bw.from)}–${fmtHour(bw.to + 1)}`;
    el.textContent = `🟢 Best flying window: ${label}, averaging ${Math.round(bw.sum / bw.n)} mph`;
    el.className = "best-window";
  } else {
    el.textContent = "No green flying window in daylight hours — check another day.";
    el.className = "best-window none";
  }
}

function renderHero() {
  const hr = state.hours[state.hourIdx];
  const hero = $("hero");
  if (!hr?.speed) { hero.className = "hero"; return; }

  const i = state.hourIdx;
  const speed = hr.speed.value, gust = hr.gust?.value;
  const L = verdictLevel(speed, gust, i);
  const v = VERDICTS[L];
  const date = new Date(hr.time + ":00");

  hero.className = `hero v${L}`;
  $("hero-time").textContent = date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }) + " · " + fmtHour(i % 24);
  $("hero-verdict").textContent = `${v.icon} ${v.title}`;
  $("hero-speed").textContent = Math.round(speed);
  $("hero-gust").textContent = gust != null ? Math.round(gust) : "–";
  $("hero-advice").textContent = v.advice;
  $("hero-confidence").textContent = confidenceLabel(hr);

  const alt = state.conditions?.alt?.[i];
  const parts = [];
  if (alt != null) parts.push(`At altitude (~400 ft): ${Math.round(alt)} mph`);
  if (state.ensemble?.p10?.[i] != null) {
    parts.push(`Likely range ${Math.round(state.ensemble.p10[i])}–${Math.round(state.ensemble.p90[i])} mph (${state.ensemble.members}-member ensemble)`);
  }
  $("hero-alt").innerHTML = parts.map((p) => `<div>${p}</div>`).join("");

  $("hero-flags").innerHTML = weatherFlags(i).map((f) => `<div>${f.text}</div>`).join("");

  const dir = state.conditions?.dir?.[i];
  if (dir != null) {
    $("hero-arrow").style.transform = `rotate(${dir + 180}deg)`;
    $("hero-dirtext").textContent = `from ${dirText(dir)}`;
  } else $("hero-dirtext").textContent = "";

  renderSources(hr);
  renderDetails();
}

function renderSources(hr) {
  const wrap = $("source-rows");
  wrap.innerHTML = "";
  const entries = [...hr.speed.entries].sort((a, b) => b.w - a.w);
  const maxV = Math.max(...entries.map((e) => e.v), 1);
  for (const e of entries) {
    const src = state.sources.find((s) => s.name === e.name);
    const gustE = hr.gust?.entries.find((g) => g.name === e.name);
    const adj = src?.bias != null && Math.abs(src.bias) >= 0.5
      ? `<span class="tag-adj" title="Raw model said ${e.raw?.toFixed(1)} mph; corrected using measured wind">adj ${src.bias > 0 ? "−" : "+"}${Math.abs(src.bias * BIAS_DAMPING).toFixed(1)}</span>` : "";
    const row = document.createElement("div");
    row.className = "source-row" + (e.outlier ? " outlier" : "");
    row.innerHTML =
      `<div class="sname">${e.name} <span style="font-size:0.7rem">${src?.desc ?? ""}</span></div>` +
      `<div class="sbar"><i style="width:${(e.v / maxV) * 100}%"></i></div>` +
      `<div class="sval">${e.v.toFixed(1)}${gustE ? " / g" + gustE.v.toFixed(0) : ""} mph ${adj}` +
      `${e.outlier ? ' <span class="tag">outlier ↓</span>' : ""}</div>`;
    wrap.appendChild(row);
  }
  $("consensus-row").innerHTML =
    `<span>Weighted consensus</span><span>${hr.speed.value.toFixed(1)}${hr.gust ? " / g" + hr.gust.value.toFixed(0) : ""} mph</span>`;
}

function renderAccuracy() {
  const wrap = $("accuracy-rows");
  const note = $("accuracy-note");
  wrap.innerHTML = "";

  const calibrated = state.sources.filter((s) => s.n >= 6);
  if (calibrated.length && state.station) {
    note.textContent = `Calibrated against ${state.station.obsCount} real measurements from ${state.station.id} — ${state.station.name} (${state.station.distMi.toFixed(1)} mi away) over the last ${PAST_DAYS} days. Models that track reality at this spot get more weight, and each one's habitual bias is subtracted.`;
    for (const s of [...calibrated].sort((a, b) => a.mae - b.mae)) {
      const row = document.createElement("div");
      const isBest = s === [...calibrated].sort((x, y) => x.mae - y.mae)[0];
      row.className = "acc-row" + (isBest ? " best" : "");
      const dirLabel = Math.abs(s.bias) < 0.5 ? "spot on"
        : s.bias > 0 ? `runs ${s.bias.toFixed(1)} mph high here` : `runs ${Math.abs(s.bias).toFixed(1)} mph low here`;
      row.innerHTML = `<span>${s.name} <span class="rank">${s.desc}</span></span>` +
        `<span class="acc-err">±${s.mae.toFixed(1)} mph avg error · ${dirLabel}${isBest ? " ⭐" : ""}</span>`;
      wrap.appendChild(row);
    }
  } else {
    note.textContent = "No nearby measuring station reachable for this location, so models are scored against the current observed wind instead.";
    const scored = state.sources.filter((s) => s.ok && s.mae != null).sort((a, b) => a.mae - b.mae);
    if (!scored.length) { wrap.innerHTML = '<div class="acc-err">No observation available — all models weighted equally.</div>'; return; }
    scored.forEach((s, i) => {
      const row = document.createElement("div");
      row.className = "acc-row" + (i === 0 ? " best" : "");
      row.innerHTML = `<span><span class="rank">#${i + 1}</span> ${s.name} — ${s.desc}</span>` +
        `<span class="acc-err">${s.mae.toFixed(1)} mph off observed${i === 0 ? " · most accurate ⭐" : ""}</span>`;
      wrap.appendChild(row);
    });
  }

  if (state.observed != null) {
    const obs = document.createElement("div");
    obs.className = "acc-err"; obs.style.marginTop = "8px";
    obs.textContent = `Observed right now: ${state.observed.toFixed(1)} mph`;
    wrap.appendChild(obs);
  }
}

function renderDetails() {
  const i = state.hourIdx, c = state.conditions, hr = state.hours[i];
  const cards = [];

  if (c?.temp?.[i] != null) cards.push(["Temperature", `${Math.round(c.temp[i])}°F`]);
  if (c?.precipProb?.[i] != null) cards.push(["Rain chance", `${c.precipProb[i]}%`]);
  if (c?.clouds?.[i] != null) cards.push(["Cloud cover", `${c.clouds[i]}%`]);
  if (c?.vis?.[i] != null) cards.push(["Visibility", `${(c.vis[i] / 1609).toFixed(1)} mi`]);
  if (c?.dir?.[i] != null) cards.push(["Wind from", `${dirText(c.dir[i])} (${Math.round(c.dir[i])}°)`]);

  if (state.runway != null && c?.dir?.[i] != null && hr?.speed) {
    const delta = ((c.dir[i] - state.runway) * Math.PI) / 180;
    const cross = Math.abs(hr.speed.value * Math.sin(delta));
    const head = hr.speed.value * Math.cos(delta);
    cards.push(["Crosswind", `${cross.toFixed(1)} mph`]);
    cards.push([head >= 0 ? "Headwind" : "Tailwind", `${Math.abs(head).toFixed(1)} mph`]);
  }

  if (c?.temp?.[i] != null) {
    const da = densityAltitude(c.temp[i]);
    cards.push(["Density altitude", `${da.toLocaleString()} ft${da > 5000 ? " ⚠ thin air" : ""}`]);
  }
  if (c?.cape?.[i] != null) {
    cards.push(["Thermals", c.cape[i] > 800 ? "Strong 🌡" : c.cape[i] > 300 ? "Moderate" : "Weak"]);
  }
  if (state.kp != null) {
    cards.push(["Kp index (GPS)", `${state.kp.toFixed(1)}${state.kp >= 5 ? " ⚠ GPS may degrade" : " · GPS OK"}`]);
  }
  cards.push(["Models live", `${state.sources.filter((s) => s.ok).length} of ${state.sources.length}`]);

  $("details").innerHTML = cards.map(([l, v]) =>
    `<div class="detail-card"><div class="dlabel">${l}</div><div class="dval">${v}</div></div>`).join("");
}

/* ---------------- Saved fields ---------------- */

function getSavedFields() {
  try { return JSON.parse(localStorage.getItem("wc_fields")) ?? []; } catch { return []; }
}

function renderSavedFields() {
  const wrap = $("saved-fields");
  wrap.innerHTML = "";
  for (const f of getSavedFields()) {
    const chip = document.createElement("span");
    chip.className = "field-chip" + (state.loc && f.lat === state.loc.lat && f.lon === state.loc.lon ? " active" : "");
    chip.innerHTML = `⭐ ${f.name} <b class="chip-x" title="Remove">✕</b>`;
    chip.onclick = (e) => {
      if (e.target.classList.contains("chip-x")) {
        localStorage.setItem("wc_fields", JSON.stringify(getSavedFields().filter((x) => !(x.lat === f.lat && x.lon === f.lon))));
        renderSavedFields();
      } else setLocation(f);
    };
    wrap.appendChild(chip);
  }
}

function renderSaveBtn() {
  const saved = getSavedFields().some((f) => f.lat === state.loc.lat && f.lon === state.loc.lon);
  $("save-field-btn").textContent = saved ? "★ Saved" : "☆ Save field";
}

function toggleSaveField() {
  let fields = getSavedFields();
  const isSaved = fields.some((f) => f.lat === state.loc.lat && f.lon === state.loc.lon);
  if (isSaved) fields = fields.filter((f) => !(f.lat === state.loc.lat && f.lon === state.loc.lon));
  else fields.push({ name: state.loc.name, lat: state.loc.lat, lon: state.loc.lon });
  localStorage.setItem("wc_fields", JSON.stringify(fields.slice(0, 8)));
  renderSavedFields(); renderSaveBtn();
}

/* ---------------- Location ---------------- */

function setLocation(loc) {
  state.loc = { name: loc.name, lat: loc.lat, lon: loc.lon };
  localStorage.setItem("wc_loc", JSON.stringify(state.loc));
  $("search-input").value = "";
  $("search-results").classList.add("hidden");
  loadForecast().catch((e) => showStatus("Something went wrong loading the forecast. Try again.", true, e));
}

let searchTimer = null;
function onSearchInput(q) {
  clearTimeout(searchTimer);
  if (q.trim().length < 2) { $("search-results").classList.add("hidden"); return; }
  searchTimer = setTimeout(async () => {
    try {
      const data = await fetchJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
      const box = $("search-results");
      box.innerHTML = "";
      for (const r of data.results ?? []) {
        const div = document.createElement("div");
        div.innerHTML = `${r.name} <span class="sub">${[r.admin1, r.country].filter(Boolean).join(", ")}</span>`;
        div.onclick = () => setLocation({ name: `${r.name}${r.admin1 ? ", " + r.admin1 : ""}`, lat: r.latitude, lon: r.longitude });
        box.appendChild(div);
      }
      box.classList.toggle("hidden", !(data.results ?? []).length);
    } catch { /* search is best-effort */ }
  }, 300);
}

function useMyLocation() {
  if (!navigator.geolocation) { showStatus("Your browser doesn't support geolocation — search for your city instead.", true); return; }
  showStatus("Getting your location…");
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      let name = "Your location";
      try {
        const g = await fetchJSON(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`);
        name = [g.city || g.locality, g.principalSubdivisionCode?.split("-")[1]].filter(Boolean).join(", ") || name;
      } catch { /* name is cosmetic */ }
      setLocation({ name, lat: +lat.toFixed(4), lon: +lon.toFixed(4) });
    },
    () => showStatus("Location permission denied — search for your city instead.", true),
    { timeout: 10000 }
  );
}

/* ---------------- UI glue ---------------- */

function showStatus(msg, isErr = false, err = null) {
  if (err) console.error(err);
  const el = $("status");
  el.textContent = msg;
  el.className = "status" + (isErr ? " error" : "");
}
function hideStatus() { $("status").classList.add("hidden"); }

async function shareForecast() {
  try {
    await navigator.clipboard.writeText(location.href);
    $("share-btn").textContent = "✓ Copied!";
    setTimeout(() => { $("share-btn").textContent = "🔗 Share"; }, 1500);
  } catch { showStatus(`Share this link: ${location.href}`); }
}

function init() {
  $("search-input").addEventListener("input", (e) => onSearchInput(e.target.value));
  $("locate-btn").addEventListener("click", useMyLocation);
  $("save-field-btn").addEventListener("click", toggleSaveField);
  $("share-btn").addEventListener("click", shareForecast);
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) $("search-results").classList.add("hidden");
  });

  const savedSkill = localStorage.getItem("wc_skill");
  if (savedSkill && SKILLS[savedSkill]) state.skill = savedSkill;
  const skillBtns = $("skill-btns").querySelectorAll("button");
  skillBtns.forEach((b) => {
    b.classList.toggle("active", b.dataset.skill === state.skill);
    b.onclick = () => {
      state.skill = b.dataset.skill;
      localStorage.setItem("wc_skill", state.skill);
      skillBtns.forEach((x) => x.classList.toggle("active", x === b));
      if (state.hours.length) renderAll();
    };
  });

  const savedAircraft = localStorage.getItem("wc_aircraft");
  if (savedAircraft && AIRCRAFT[savedAircraft]) state.aircraft = savedAircraft;
  const acSel = $("aircraft-select");
  acSel.value = state.aircraft;
  acSel.onchange = () => {
    state.aircraft = acSel.value;
    localStorage.setItem("wc_aircraft", state.aircraft);
    if (state.hours.length) renderAll();
  };

  const savedRunway = localStorage.getItem("wc_runway");
  if (savedRunway !== null && savedRunway !== "") state.runway = +savedRunway;
  const rwInput = $("runway-input");
  if (state.runway != null) rwInput.value = state.runway;
  rwInput.onchange = () => {
    const v = rwInput.value.trim();
    state.runway = v === "" ? null : Math.min(360, Math.max(0, +v));
    localStorage.setItem("wc_runway", v === "" ? "" : state.runway);
    if (state.hours.length) renderHero();
  };

  renderSavedFields();

  const params = new URLSearchParams(location.search);
  const lat = parseFloat(params.get("lat")), lon = parseFloat(params.get("lon"));
  if (!isNaN(lat) && !isNaN(lon)) {
    state.loc = { name: params.get("name") || "Shared location", lat, lon };
  } else {
    try { state.loc = JSON.parse(localStorage.getItem("wc_loc")); } catch { /* ignore */ }
  }
  if (state.loc?.lat != null) {
    loadForecast().catch((e) => showStatus("Couldn't load the forecast. Try again.", true, e));
  }

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}

init();
