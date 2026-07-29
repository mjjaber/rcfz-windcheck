/* SoCal field map — one batched Open-Meteo call colors every pin by live wind. */

"use strict";

// Sport/intermediate defaults for the at-a-glance verdict (12/18 mph, gusts x1.4).
function quickVerdict(speed, gust) {
  const lvl = (v, lo, hi) => (v < lo ? 0 : v < hi ? 1 : 2);
  let L = lvl(speed, 12, 18);
  if (gust != null) L = Math.max(L, lvl(gust, 16.8, 25.2));
  return L;
}

const COLORS = ["#2ecc71", "#f1c40f", "#e74c3c"];
const LABELS = ["🟢 Good to fly", "🟡 Flyable but challenging", "🔴 Too windy"];

const map = L.map("map").setView([33.75, -117.55], 8);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 17,
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);

function popupHTML(f, cur) {
  const forecastLink = `index.html?name=${encodeURIComponent(f.name)}&lat=${f.lat}&lon=${f.lon}`;
  let windLine = "Wind data unavailable";
  if (cur) {
    const L2 = quickVerdict(cur.speed, cur.gust);
    windLine = `<div class="fp-wind">${LABELS[L2]}</div>` +
      `<div>${Math.round(cur.speed)} mph now, gusting ${Math.round(cur.gust)}</div>`;
  }
  return `<div class="fp-name">${f.name}</div>` +
    `<div class="fp-club">${f.club} · ${f.city}${f.approx ? " · pin approximate" : ""}</div>` +
    windLine +
    `<a class="fp-link" href="${forecastLink}">Open 7-day forecast →</a>`;
}

async function init() {
  const lats = RC_FIELDS.map((f) => f.lat).join(",");
  const lons = RC_FIELDS.map((f) => f.lon).join(",");
  let currents = null;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&current=wind_speed_10m,wind_gusts_10m&wind_speed_unit=mph&timezone=auto`);
    const data = await r.json();
    const arr = Array.isArray(data) ? data : [data];
    currents = arr.map((d) => ({ speed: d.current.wind_speed_10m, gust: d.current.wind_gusts_10m }));
  } catch (e) {
    console.error("batched wind fetch failed", e);
  }

  RC_FIELDS.forEach((f, i) => {
    const cur = currents?.[i] ?? null;
    const color = cur ? COLORS[quickVerdict(cur.speed, cur.gust)] : "#666";
    const marker = L.circleMarker([f.lat, f.lon], {
      radius: 9, color: "#0c1220", weight: 2, fillColor: color, fillOpacity: 0.95,
    }).addTo(map);
    marker.bindTooltip(cur ? `${f.name} — ${Math.round(cur.speed)} mph` : f.name);
    marker.bindPopup(popupHTML(f, cur));
  });
}

init();
