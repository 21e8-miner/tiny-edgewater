# Tiny Edgewater

**Live shareable app:** https://21e8-miner.github.io/tiny-edgewater/

A small live 3D model of **Edgewater, New Jersey** — built as a zero-dependency web page and real-time Server-Sent Events (SSE) local relay.

Aircraft, NJ Transit buses, live precipitation radar, National Weather Service conditions, hourly forecast & alerts, NOAA Hudson River tide, water temperature & barometric pressure, EPA US air quality, regional seismic activity, mapped emergency services, and sunlight are **real and current**. Nothing is simulated or interpolated.

Inspired by [Tiny SFO](https://tinysfo.com) by Eliot Hertenstein.

---

## Live Feeds & Features

- **3D Palisades terrain & architectural borough map** built with MapLibre GL, OpenStreetMap vector tiles via OpenFreeMap, and **AWS Terrarium DEM** elevation + solar-lit hillshade showing the 300-foot New Jersey Palisades cliff rising behind River Road — paired with 4-stop height-graded 3D buildings, atmospheric Day/Dusk/Night sky dome, Hudson River shoreline glow + live NOAA current flow chevrons, 3x-DPI aircraft/helicopter/vessel/bus icons, and frosted architectural glass HUD cards.
- **Real-time SSE aircraft stream (every 3s)** via local relay with 4-tier automatic failover (`adsb.fi` v3 → `adsb.fi` v2 → `adsb.lol` → `OpenSky Network`), quick aircraft filter chips (**All · Helis · < 3k ft · Emerg**), altitude-coded flight trails, climb/descent indicators (`▲`/`▼`), emergency squawk alerts, **Follow** camera toggle, and live ticking update heartbeat.
- **Live NYC DOT traffic cameras & 6-Camera Wall**: 10+ online cameras directly across the Hudson River (Henry Hudson Pkwy 96th–158th St, Riverside Dr, George Washington Bridge approaches) plotted on the 3D map with auto-refreshing live snapshots, plus a one-click **6-Camera Wall** modal (`C` shortcut) refreshing 6 feeds in parallel — works directly on GitHub Pages even without a relay.
- **Live GWB & Henry Hudson Pkwy traffic speeds**: Real-time NYC DOT roadway speeds (MPH) on the George Washington Bridge upper/lower levels and Henry Hudson Parkway (direct CORS, no relay needed), alongside NY Waterway Edgewater Landing weekday/weekend schedule status.
- **Distance-sorted "In range now" list & keyboard shortcuts**: Live list of every aircraft, bus, and vessel sorted closest to Edgewater (one click to locate and follow), map legend, and shortcuts (`/` search, `C` camera wall, `R` reset, `L` cycle lighting, `T` TV mode).
- **Live FAA airport status & METAR (`TEB`, `LGA`, `EWR`, `JFK`)**: Live ground stops, ground delays, arrival/departure delays from `nasstatus.faa.gov`, plus real-time `aviationweather.gov` flight categories (`VFR`/`MVFR`/`IFR`) and raw METARs.
- **Live precipitation radar** via RainViewer draped directly onto the 3D map with an **Animate 2h radar** loop — works directly in the browser with no relay.
- **National Weather Service** live conditions, **next-6-hours hourly forecast strip**, barometric pressure, and clickable active alerts.
- **NOAA Hudson River sensors** (The Battery `8518750` & George Washington Bridge `HUR0611`): live water level, rising/falling trend, **24-hour SVG predicted tide curve**, flood-stage margin, **live Hudson River current velocity & ebb/flood direction (knots)**, and real-time **Hudson River water temperature**.
- **Watchlist alerts**: opt-in real-time notifications (toast, optional Web Audio chime, optional browser notifications) when a helicopter enters Edgewater airspace, an emergency squawk (`7500`/`7600`/`7700`) appears, a new NWS alert fires, or an FAA delay triggers.
- **Optional live Hudson River boats & ferries (AIS)**: set a free `AISSTREAM_API_KEY` from [aisstream.io](https://aisstream.io) when running `server.js` to stream live ferries, tugboats, Coast Guard cutters, and vessels directly onto the Hudson River via built-in Node WebSocket.
- **Air quality & regional seismic**: live EPA US AQI / PM2.5 / O₃ (Open-Meteo) plus USGS earthquake monitoring within 150 km over the past 7 days.
- **Live activity log**: chronological feed of real observed events (flights entering 5 nm range, alerts, buses spotted).
- **NJ Transit buses**: local Edgewater routes (`158`, `188`, `156`, `159`, `181`, `751`, `755`) via MyBusNow with automatic backoff and a direct MyBusNow fallback link if upstream restricts automated requests.
- **Emergency services & shareable links**: clickable `tel:` numbers, OpenStreetMap links, **Share** / **Copy link** URL hash persistence (`#view=...`, `#place=...`, `#sky=...`), and fullscreen **TV mode**.

---

## Quick Start (Full Live SSE Stream)

Requires **Node.js 18+**. Zero npm dependencies.

```bash
node server.js
```

Then open **http://localhost:8787**.

### Enabling Live NJ Transit Buses (Official Free Developer Portal)

NJ Transit restricts automated requests to the unauthenticated `mybusnow.njtransit.com` web endpoint (`HTTP 403`). For reliable, authorized live Edgewater buses (`158`, `188`, `156`, `159`, `181`, `751`, `755`), register a free account at [developer.njtransit.com](https://developer.njtransit.com/) and start the relay with your credentials:

```bash
NJT_USERNAME="your_username" NJT_PASSWORD="your_password" node server.js
```

`server.js` authenticates once via NJ Transit's official `GTFSG2/authenticateUser` API, caches the 24-hour token, and decodes the live `GTFSG2/getVehiclePositions` feed with zero dependencies. You can also pass any custom GTFS-RT vehicle positions URL via `NJT_GTFS_RT_URL`.

### Enabling Live Hudson River Vessels & Ferries (Optional Free AIS Key)

Register a free API key at [aisstream.io](https://aisstream.io) and run:

```bash
AISSTREAM_API_KEY="your_key" node server.js
```

`server.js` opens a zero-dependency WebSocket to AISStream.io covering the Edgewater Hudson River corridor and streams live vessels over `/api/stream`.

### Why is `server.js` needed?

Map tiles (OpenFreeMap), live rain radar (RainViewer), weather & hourly forecast (NWS), weather alerts (NWS), Hudson tide/water temp/pressure (NOAA), air quality (Open-Meteo), and seismic events (USGS) all work directly in the browser on GitHub Pages with no backend.

The ADS-B aircraft and NJ Transit bus feeds do not send browser CORS headers. `server.js` acts as a zero-dependency CORS relay with a live Server-Sent Events stream (`/api/stream`), 4-tier ADS-B failover, paced NJ Transit fetching, and cached Overpass safety equipment (`/api/extras`).

---

## Optional Public Relay (Cloudflare Worker)

If you want live aircraft/bus feeds to work for visitors on GitHub Pages without running `node server.js` locally, deploy [`relay/cloudflare-worker.js`](relay/cloudflare-worker.js), then share:

```text
https://21e8-miner.github.io/tiny-edgewater/?relay=https://<your-worker>.workers.dev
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
| Aircraft (ADS-B) | [adsb.fi](https://adsb.fi), [adsb.lol](https://adsb.lol), [OpenSky Network](https://opensky-network.org) |
| Buses | NJ Transit MyBusNow |
| Precipitation radar | [RainViewer](https://www.rainviewer.com) |
| Weather, 6h forecast & alerts | [National Weather Service](https://www.weather.gov) |
| Hudson River tide, water temp & pressure | [NOAA CO-OPS](https://tidesandcurrents.noaa.gov) station `8518750` (The Battery) |
| Air quality (US AQI, PM2.5, O₃) | [Open-Meteo Air Quality](https://open-meteo.com) |
| Regional seismic (150 km) | [USGS Earthquake Hazards Program](https://earthquake.usgs.gov) |
| Safety equipment | OpenStreetMap via Overpass API |
| Municipal contacts | [Borough of Edgewater](https://www.edgewaternj.org) |

## License

MIT — see [LICENSE](LICENSE).
