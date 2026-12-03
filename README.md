# Tiny Edgewater

**Live shareable app:** https://21e8-miner.github.io/tiny-edgewater/

A small live 3D model of **Edgewater, New Jersey** — built as a zero-dependency web page and tiny local relay.

Aircraft, NJ Transit buses, National Weather Service conditions and alerts, the NOAA Hudson River tide, mapped emergency services, and sunlight are **real and current**. Nothing is simulated or interpolated.

Inspired by [Tiny SFO](https://tinysfo.com) by Eliot Hertenstein.

---

## Features

- **3D borough map** built with MapLibre GL and OpenStreetMap vector tiles via OpenFreeMap, with height-graded 3D buildings and live solar lighting (**Day / Dusk / Night**, plus manual preview).
- **Live ADS-B aircraft** within 5 nautical miles (planes, helicopters, emergency squawks, climb/descent indicators, real reported flight trails, and a **Follow** camera toggle).
- **NJ Transit buses** on local Edgewater routes (`158`, `188`, `156`, `159`, `181`, `751`, `755`) via MyBusNow.
- **National Weather Service** live station conditions (temperature, feels-like, wind, humidity, visibility) and clickable active alerts.
- **NOAA Hudson River tide** (The Battery, station `8518750`) with an inline 24-hour predicted tide curve, live water level marker, rising/falling trend, and flood-stage margin.
- **Emergency services & safety equipment**: clickable `tel:` numbers, Borough Hall, PD, Volunteer FD, Fire Prevention, First Aid Squad, nearby ERs, Cliffside Park mutual aid, plus OpenStreetMap hydrants and AEDs.
- **Shareable view links**: click **Share** (or **Copy link** on any selected place) to copy a URL preserving the exact 3D camera, lighting mode, or selected location.
- **TV mode**: fullscreen ambient tour across the borough and airborne traffic.

---

## Quick Start (Full Live Feeds)

Requires **Node.js 18+**. Zero npm dependencies.

```bash
node server.js
```

Then open **http://localhost:8787**.

### Why is `server.js` needed?

Weather (NWS), alerts (NWS), tide (NOAA), map tiles (OpenFreeMap), and safety equipment (Overpass) all work directly in the browser on GitHub Pages with no backend.

The ADS-B aircraft (`adsb.fi` / `adsb.lol`) and NJ Transit (`mybusnow.njtransit.com`) feeds do not send browser CORS headers. `server.js` acts as a thin, transparent CORS relay with short TTL caching and automatic ADS-B source failover (`adsb.fi` v3 → `adsb.fi` v2 → `adsb.lol`).

---

## Optional Public Relay (Cloudflare Worker)

If you host `index.html` on GitHub Pages and want live aircraft/bus feeds to work for visitors without running `node server.js` locally, deploy the included zero-dependency worker at [`relay/cloudflare-worker.js`](relay/cloudflare-worker.js), then share:

```text
https://<your-username>.github.io/tiny-edgewater/?relay=https://<your-worker>.workers.dev
```

You can also enter any relay URL directly inside the **Live feeds** panel in the app.

---

## Tests

Uses Node's built-in test runner (`node:test`):

```bash
npm test
```

---

## Data Sources & Attribution

| Layer | Source |
| --- | --- |
| Map & 3D buildings | [OpenStreetMap](https://www.openstreetmap.org) contributors, vector tiles by [OpenFreeMap](https://openfreemap.org) |
| Aircraft (ADS-B) | [adsb.fi](https://adsb.fi), fallback [adsb.lol](https://adsb.lol) |
| Buses | NJ Transit MyBusNow |
| Weather & alerts | [National Weather Service](https://www.weather.gov) |
| Hudson River tide | [NOAA CO-OPS](https://tidesandcurrents.noaa.gov) station `8518750` (The Battery) |
| Safety equipment | OpenStreetMap via Overpass API |
| Municipal contacts | [Borough of Edgewater](https://www.edgewaternj.org) |

## License

MIT — see [LICENSE](LICENSE).
