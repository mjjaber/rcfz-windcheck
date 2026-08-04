# RC Flight Zone — Wind Check ✈

**Can I fly today?** A free wind-forecast tool for RC plane and FPV pilots.

**Live site:** https://mjjaber.github.io/rcfz-windcheck/

Pick your location, pick an hour (up to 7 days out), and get a clear verdict:

- 🟢 **Good to fly**
- 🟡 **Flyable but challenging**
- 🔴 **Don't risk it**

Thresholds adjust to your pilot level (Beginner / Intermediate / Expert), and the verdict accounts for **gusts**, not just sustained wind — because gusts are what crash planes.

## The consensus algorithm

Wind Check doesn't trust a single forecast. Every hour is computed from **10 independent weather models**:

| Source | Who runs it |
|---|---|
| GFS | NOAA (US global) |
| HRRR | NOAA (US high-resolution, 3 km — US only) |
| ICON | DWD (Germany) |
| ECMWF IFS | European Centre (widely considered the best global model) |
| ECMWF AIFS | European Centre's machine-learning model |
| AROME/ARPEGE | Météo-France |
| UKMO | UK Met Office |
| GEM | Environment Canada |
| JMA | Japan Meteorological Agency |
| NWS hourly | US National Weather Service (US only) |

All nine Open-Meteo models arrive in a **single API call**, so more sources costs no extra loading time.

But more models alone don't make a forecast more accurate — averaging ten models that are all wrong the same way at your field just produces a confident wrong answer. So Wind Check also **calibrates against reality**:

1. **Real measurements** — it finds the nearest airport weather station (via the NWS) and pulls the last ~48 hours of actually-measured wind.
2. **Bias correction** — each model's recent output is compared against those measurements. If a model consistently runs 2 mph hot at your spot (terrain, coastline and canyon effects the models can't resolve), that bias is subtracted. Corrections are damped to 70% and hard-capped at ±6 mph so a bad data feed can never swing a forecast.
3. **Skill weighting** — models are weighted by their measured average error *at your location*, not by reputation. The site shows you the ranking.
4. **Outlier rejection** — the median is the anchor; any model more than 4 mph *and* 35% off it is down-weighted to 20%.
5. **Ensemble uncertainty** — a 31-member GFS ensemble gives a real "likely range" (10th–90th percentile), not just model spread.
6. **Confidence label** — models agreeing within ~3 mph reads "high confidence"; a wide spread warns you to re-check closer to flight time.

Outside the US (no NWS station), it degrades gracefully: models are scored against the current observed wind instead, and the page says so.

## Tech

Pure static site — one HTML, one CSS, one JS file. No build step, no framework, no backend, no API keys (all data sources are keyless and free: [Open-Meteo](https://open-meteo.com) and [api.weather.gov](https://www.weather.gov/documentation/services-web-api)). Hosted free on GitHub Pages.

## Run locally

Serve the folder with any static server, e.g.:

```
python -m http.server 8080
```

then open http://localhost:8080.

---

Built by [RC Flight Zone](https://www.facebook.com/RCFlightZone) — RC planes, FPV, builds & reviews.
