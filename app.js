/* RC Flight Zone — Wind Check
 * Pulls 3 independent weather models (GFS, ICON, ECMWF) + NWS in the US,
 * scores them against live observed wind, and produces a weighted consensus. */

"use strict";

const MODELS = [
  { id: "gfs_seamless",  name: "GFS",   desc: "US model (NOAA)" },
  { id: "icon_seamless", name: "ICON",  desc: "German model (DWD)" },
  { id: "ecmwf_ifs025",  name: "ECMWF", desc: "European model" },
];
const NWS_NAME = "NWS";

// Verdict thresholds (mph, sustained). Gust thresholds are these x1.4.
const SKILLS = {
  beginner:     { t: [7, 12],  label: "Beginner" },
  intermediate: { t: [12, 18], label: "Intermediate" },
  expert:       { t: [18, 25], label: "Expert" },
};
const VERDICTS = [
  { icon: "🟢", title: "Good to fly",              advice: "Calm enough — go get some stick time." },
  { icon: "🟡", title: "Flyable but challenging",  advice: "Doable, but expect a workout. Land into the wind and keep speed up on final." },
  { icon: "🔴", title: "Don't risk it",            advice: "Too much wind for your setup. Sit this one out — planes are expensive." },
];

const state = {
  loc: null,          // {name, lat, lon}
  skill: "intermediate",
  times: [],          // ISO local hour strings from Open-Meteo
  hours: [],          // per-hour computed data
  sources: [],        // [{name, desc, ok, speeds[], gusts[], accWeight, err}]
  observed: null,     // live observed wind (mph)
  conditions: null,   // {temp[], precip[], dir[]}
  utcOffsetSec: 0,
  dayIdx: 0,
  hourIdx: 0,
};

const $ = (id) => document.getElementById(id);

/* ---------------- Data fetching ---------------- */

async function fetchJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

function modelURL(m, lat, lon) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=wind_speed_10m,wind_gusts_10m&models=${m.id}` +
    `&wind_speed_unit=mph&timezone=auto&forecast_days=7`;
}

function conditionsURL(lat, lon) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=temperature_2m,precipitation_probability,wind_direction_10m` +
    `&current=wind_speed_10m,wind_gusts_10m,temperature_2m` +
    `&wind_speed_unit=mph&temperature_unit=fahrenheit&timezone=auto&forecast_days=7`;
}

// NWS hourly forecast (US only; two-step: point metadata -> hourly grid forecast).
async function fetchNWS(lat, lon) {
  const pt = await fetchJSON(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`);
  const fc = await fetchJSON(pt.properties.forecastHourly);
  const byTime = {};
  for (const p of fc.properties.periods) {
    const mph = parseInt(p.windSpeed, 10); // "12 mph" -> 12
    if (!isNaN(mph)) byTime[p.startTime.slice(0, 13)] = mph; // key: YYYY-MM-DDTHH
  }
  return byTime;
}

async function loadForecast() {
  const { lat, lon, name } = state.loc;
  showStatus(`Pulling forecasts for ${name}…`);
  $("forecast").classList.add("hidden");
  $("welcome").classList.add("hidden");

  const jobs = [
    ...MODELS.map((m) => fetchJSON(modelURL(m, lat, lon))),
    fetchJSON(conditionsURL(lat, lon)),
    fetchNWS(lat, lon),
  ];
  const results = await Promise.allSettled(jobs);
  const modelRes = results.slice(0, MODELS.length);
  const condRes = results[MODELS.length];
  const nwsRes = results[MODELS.length + 1];

  // Reference timeline comes from the first model that succeeded.
  const firstOk = modelRes.find((r) => r.status === "fulfilled");
  if (!firstOk) {
    showStatus("Couldn't reach the forecast services. Check your connection and try again.", true);
    return;
  }
  state.times = firstOk.value.hourly.time;
  state.utcOffsetSec = firstOk.value.utc_offset_seconds;

  state.sources = MODELS.map((m, i) => {
    const r = modelRes[i];
    const ok = r.status === "fulfilled" && Array.isArray(r.value?.hourly?.wind_speed_10m);
    return {
      name: m.name, desc: m.desc, ok,
      speeds: ok ? r.value.hourly.wind_speed_10m : [],
      gusts: ok ? r.value.hourly.wind_gusts_10m : [],
      accWeight: 1, err: null,
    };
  });

  // NWS as a 4th source, aligned to the reference timeline (sustained wind only).
  if (nwsRes.status === "fulfilled") {
    const byTime = nwsRes.value;
    const speeds = state.times.map((t) => byTime[t.slice(0, 13)] ?? null);
    if (speeds.some((v) => v !== null)) {
      state.sources.push({
        name: NWS_NAME, desc: "National Weather Service", ok: true,
        speeds, gusts: [], accWeight: 1, err: null,
      });
    }
  }

  if (condRes.status === "fulfilled") {
    const h = condRes.value.hourly;
    state.conditions = { temp: h.temperature_2m, precip: h.precipitation_probability, dir: h.wind_direction_10m };
    state.observed = condRes.value.current?.wind_speed_10m ?? null;
  } else {
    state.conditions = null;
    state.observed = null;
  }

  scoreAccuracy();
  computeHours();

  const now = nowIndex();
  state.dayIdx = Math.floor(now / 24);
  state.hourIdx = now;
  hideStatus();
  renderAll();
}

/* ---------------- The algorithm ---------------- */

// Index of the current hour in the location's local timeline.
function nowIndex() {
  const localNow = new Date(Date.now() + state.utcOffsetSec * 1000);
  const key = localNow.toISOString().slice(0, 13);
  const i = state.times.findIndex((t) => t.slice(0, 13) === key);
  return i >= 0 ? i : 0;
}

// Score each model against live observed wind at the current hour.
function scoreAccuracy() {
  if (state.observed === null) return;
  const i = nowIndex();
  for (const s of state.sources) {
    if (!s.ok || s.speeds[i] == null) continue;
    s.err = Math.abs(s.speeds[i] - state.observed);
    s.accWeight = 1 / (1 + s.err / 3); // 0 mph off -> 1.0, 3 mph off -> 0.5
  }
}

function median(vals) {
  const v = [...vals].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/* Consensus of one hour's values across sources:
 * 1. median as the anchor
 * 2. outliers (>4 mph AND >35% off the median) down-weighted to 20%
 * 3. remaining weights ~ 1/(1+distance from median), x model accuracy weight
 * 4. weighted average; spread (max-min) drives the confidence label */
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
    sum += e.v * w;
    wsum += w;
  }
  const vals = usable.map((e) => e.v);
  return { value: sum / wsum, spread: Math.max(...vals) - Math.min(...vals), entries: usable };
}

function computeHours() {
  state.hours = state.times.map((t, i) => {
    const speedC = consensus(state.sources.map((s) => ({
      name: s.name, v: s.ok ? s.speeds[i] : null, acc: s.accWeight,
    })));
    const gustC = consensus(state.sources.filter((s) => s.gusts.length).map((s) => ({
      name: s.name, v: s.ok ? s.gusts[i] : null, acc: s.accWeight,
    })));
    return { time: t, speed: speedC, gust: gustC };
  });
}

// 0 = green, 1 = yellow, 2 = red. Gusts judged against thresholds x1.4.
function verdictLevel(speed, gust) {
  const [a, b] = SKILLS[state.skill].t;
  const lvl = (v, lo, hi) => (v < lo ? 0 : v < hi ? 1 : 2);
  let L = lvl(speed, a, b);
  if (gust != null) L = Math.max(L, lvl(gust, a * 1.4, b * 1.4));
  return L;
}

function confidenceLabel(h) {
  const n = h.speed.entries.length;
  const spread = h.speed.spread;
  if (n < 2) return { text: "Single-source data — treat with caution", cls: "" };
  if (spread <= 3) return { text: `High confidence — ${n} models agree within ${spread.toFixed(1)} mph`, cls: "" };
  if (spread <= 6) return { text: `Medium confidence — models spread ${spread.toFixed(1)} mph apart`, cls: "" };
  return { text: `Low confidence — models disagree by ${spread.toFixed(1)} mph. Re-check closer to flight time.`, cls: "" };
}

// Best contiguous flyable window between 6:00 and 21:00 for a day.
function bestWindow(dayIdx) {
  const start = dayIdx * 24, now = nowIndex();
  let best = null, run = null;
  for (let h = 6; h <= 21; h++) {
    const i = start + h;
    const hr = state.hours[i];
    const usable = hr && hr.speed && i >= now;
    const green = usable && verdictLevel(hr.speed.value, hr.gust?.value) === 0;
    if (green) {
      if (!run) run = { from: h, to: h, sum: 0, n: 0 };
      run.to = h;
      run.sum += hr.speed.value;
      run.n++;
      if (!best || run.n > best.n) best = { ...run };
    } else run = null;
  }
  return best;
}

/* ---------------- Rendering ---------------- */

const fmtHour = (h) => { const hr = h % 24; return hr === 0 ? "12 AM" : hr < 12 ? `${hr} AM` : hr === 12 ? "12 PM" : `${hr - 12} PM`; };
const DIRS = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
const dirText = (deg) => DIRS[Math.round(deg / 22.5) % 16];

function renderAll() {
  $("forecast").classList.remove("hidden");
  $("loc-name").textContent = `📍 ${state.loc.name}`;
  renderDayTabs();
  renderHourStrip();
  renderHero();
  renderAccuracy();
}

function renderDayTabs() {
  const tabs = $("day-tabs");
  tabs.innerHTML = "";
  const nDays = Math.floor(state.times.length / 24);
  for (let d = 0; d < nDays; d++) {
    // Worst verdict across daylight hours colors the tab dot.
    let worst = 0, sum = 0, n = 0;
    for (let h = 8; h <= 20; h++) {
      const hr = state.hours[d * 24 + h];
      if (!hr?.speed) continue;
      worst = Math.max(worst, verdictLevel(hr.speed.value, hr.gust?.value));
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
      state.hourIdx = Math.max(d * 24 + 14, nowIndex()); // default to 2 PM, or now if later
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
    const L = has ? verdictLevel(hr.speed.value, hr.gust?.value) : 0;
    cell.className = `hour-cell ${has ? "c" + L : ""}${i === state.hourIdx ? " selected" : ""}${i < now ? " past" : ""}`;
    cell.innerHTML = `<div class="h">${fmtHour(h)}</div>` +
      `<div class="s">${has ? Math.round(hr.speed.value) : "–"}</div>` +
      `<div class="g">${hr.gust ? "g " + Math.round(hr.gust.value) : ""}</div>`;
    cell.onclick = () => { state.hourIdx = i; renderHourStrip(); renderHero(); };
    strip.appendChild(cell);
  }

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

  const speed = hr.speed.value;
  const gust = hr.gust?.value;
  const L = verdictLevel(speed, gust);
  const v = VERDICTS[L];
  const date = new Date(hr.time + ":00");

  hero.className = `hero v${L}`;
  $("hero-time").textContent = date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }) + " · " + fmtHour(state.hourIdx % 24);
  $("hero-verdict").textContent = `${v.icon} ${v.title}`;
  $("hero-speed").textContent = Math.round(speed);
  $("hero-gust").textContent = gust != null ? Math.round(gust) : "–";
  $("hero-advice").textContent = v.advice;

  const conf = confidenceLabel(hr);
  $("hero-confidence").textContent = conf.text;

  const dir = state.conditions?.dir?.[state.hourIdx];
  if (dir != null) {
    $("hero-arrow").style.transform = `rotate(${dir + 180}deg)`; // arrow points where wind blows TO
    $("hero-dirtext").textContent = `from ${dirText(dir)}`;
  } else {
    $("hero-dirtext").textContent = "";
  }

  renderSources(hr);
  renderDetails();
}

function renderSources(hr) {
  const wrap = $("source-rows");
  wrap.innerHTML = "";
  const maxV = Math.max(...hr.speed.entries.map((e) => e.v), 1);
  for (const e of hr.speed.entries) {
    const src = state.sources.find((s) => s.name === e.name);
    const gustE = hr.gust?.entries.find((g) => g.name === e.name);
    const row = document.createElement("div");
    row.className = "source-row" + (e.outlier ? " outlier" : "");
    row.innerHTML =
      `<div class="sname">${e.name} <span style="font-size:0.7rem">${src?.desc ?? ""}</span></div>` +
      `<div class="sbar"><i style="width:${(e.v / maxV) * 100}%"></i></div>` +
      `<div class="sval">${e.v.toFixed(1)}${gustE ? " / g" + gustE.v.toFixed(0) : ""} mph` +
      `${e.outlier ? ' <span class="tag">outlier ↓</span>' : ""}</div>`;
    wrap.appendChild(row);
  }
  $("consensus-row").innerHTML =
    `<span>Weighted consensus</span><span>${hr.speed.value.toFixed(1)}${hr.gust ? " / g" + hr.gust.value.toFixed(0) : ""} mph</span>`;
}

function renderAccuracy() {
  const wrap = $("accuracy-rows");
  wrap.innerHTML = "";
  const scored = state.sources.filter((s) => s.ok && s.err !== null).sort((a, b) => a.err - b.err);
  if (!scored.length) {
    wrap.innerHTML = '<div class="acc-err">Live observation unavailable — all models weighted equally.</div>';
    return;
  }
  scored.forEach((s, i) => {
    const row = document.createElement("div");
    row.className = "acc-row" + (i === 0 ? " best" : "");
    row.innerHTML = `<span><span class="rank">#${i + 1}</span> ${s.name} — ${s.desc}</span>` +
      `<span class="acc-err">${s.err.toFixed(1)} mph off observed${i === 0 ? " · most accurate ⭐" : ""}</span>`;
    wrap.appendChild(row);
  });
  const obs = document.createElement("div");
  obs.className = "acc-err";
  obs.style.marginTop = "8px";
  obs.textContent = `Observed right now: ${state.observed.toFixed(1)} mph`;
  wrap.appendChild(obs);
}

function renderDetails() {
  const i = state.hourIdx;
  const c = state.conditions;
  const cards = [];
  if (c?.temp?.[i] != null) cards.push(["Temperature", `${Math.round(c.temp[i])}°F`]);
  if (c?.precip?.[i] != null) cards.push(["Rain chance", `${c.precip[i]}%`]);
  if (c?.dir?.[i] != null) cards.push(["Wind from", `${dirText(c.dir[i])} (${Math.round(c.dir[i])}°)`]);
  cards.push(["Sources live", `${state.sources.filter((s) => s.ok).length} of ${state.sources.length}`]);
  $("details").innerHTML = cards.map(([l, v]) =>
    `<div class="detail-card"><div class="dlabel">${l}</div><div class="dval">${v}</div></div>`).join("");
}

/* ---------------- Location ---------------- */

function setLocation(loc) {
  state.loc = loc;
  localStorage.setItem("wc_loc", JSON.stringify(loc));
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
        const sub = [r.admin1, r.country].filter(Boolean).join(", ");
        div.innerHTML = `${r.name} <span class="sub">${sub}</span>`;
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

function init() {
  $("search-input").addEventListener("input", (e) => onSearchInput(e.target.value));
  $("locate-btn").addEventListener("click", useMyLocation);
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

  const saved = localStorage.getItem("wc_loc");
  if (saved) {
    try { state.loc = JSON.parse(saved); } catch { /* ignore */ }
    if (state.loc?.lat != null) {
      loadForecast().catch((e) => showStatus("Couldn't load the forecast. Try again.", true, e));
    }
  }
}

init();
