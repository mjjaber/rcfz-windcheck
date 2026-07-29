# RC Flight Zone — Wind Check ✈

**Can I fly today?** A free wind-forecast tool for RC plane and FPV pilots.

**Live site:** https://mjjaber.github.io/rcfz-windcheck/

Pick your location, pick an hour (up to 7 days out), and get a clear verdict:

- 🟢 **Good to fly**
- 🟡 **Flyable but challenging**
- 🔴 **Don't risk it**

Thresholds adjust to your pilot level (Beginner / Intermediate / Expert), and the verdict accounts for **gusts**, not just sustained wind — because gusts are what crash planes.

## The consensus algorithm

Wind Check doesn't trust a single forecast. Every hour is computed from **three independent weather models**, plus the National Weather Service when you're in the US:

| Source | Who runs it |
|---|---|
| GFS | NOAA (US) |
| ICON | DWD (Germany) |
| ECMWF | European Centre (widely considered the most accurate global model) |
| NWS hourly | US National Weather Service (US locations only) |

For each hour:

1. **Outlier rejection** — the median is the anchor; any model more than 4 mph *and* 35% off the median is flagged as an outlier and down-weighted to 20%.
2. **Agreement weighting** — remaining models are weighted by how close they sit to the median.
3. **Live accuracy scoring** — each model's forecast for the *current* hour is compared against live observed wind; the model closest to reality gets extra weight for the whole forecast (and you can see the ranking on the page).
4. **Confidence label** — if the models agree within ~3 mph you get "high confidence"; a wide spread means "models disagree — re-check closer to flight time."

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
