#!/usr/bin/env node
/*
 * Tiny Edgewater real-time relay. Zero dependencies, Node 18+.
 *
 *   node server.js          then open  http://localhost:8787
 *
 * Why this exists: aircraft, bus, NYC DOT camera list, and FAA status feeds do
 * not send CORS headers, so a browser page cannot read them directly. This
 * relay fetches them and passes real current data through untouched (or
 * normalized to a common schema). It never invents, interpolates, or replays
 * data: if an upstream feed fails, the endpoint reports the real status.
 *
 *   /api/stream    Server-Sent Events live push stream (aircraft, buses, FAA)
 *   /api/aircraft  ADS-B within 5 nm of Edgewater (adsb.fi v3/v2, adsb.lol, OpenSky)
 *   /api/buses     NJ Transit MyBusNow vehicle positions for local routes
 *   /api/cameras   Live NYC DOT traffic cameras along Hudson River & GWB ramps
 *   /api/airports  Live FAA NAS airport delays / ground stops (TEB, LGA, EWR, JFK)
 *   /api/extras    OpenStreetMap emergency equipment in Edgewater (cached)
 *   /api/health    relay status and source health
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

if (typeof fetch !== 'function') {
  console.error('Node 18 or newer is required (this is ' + process.version + ').');
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const CENTER = { lat: 40.8235, lon: -73.977 };
const RADIUS_NM = Math.max(1, Math.min(25, Number(process.env.RADIUS_NM) || 5));
const ROUTES = ['158', '188', '156', '159', '181', '751', '755'];
const BOX = { s: 40.775, n: 40.87, w: -74.03, e: -73.94 };
const BOROUGH_BOX = { s: 40.7976, n: 40.8481, w: -73.9945, e: -73.9542 };
const AIRPORTS = [
  ['TEB', 'Teterboro'],
  ['LGA', 'LaGuardia'],
  ['EWR', 'Newark'],
  ['JFK', 'JFK'],
];
const UA = 'TinyEdgewater/2.2 (personal local relay; +https://github.com/21e8-miner/tiny-edgewater)';
const STARTED_AT = Date.now();

function openskyUrl() {
  const dLat = (RADIUS_NM / 60) * 1.05;
  const dLon = dLat / Math.cos((CENTER.lat * Math.PI) / 180);
  return `https://opensky-network.org/api/states/all?lamin=${(CENTER.lat - dLat).toFixed(4)}&lomin=${(CENTER.lon - dLon).toFixed(4)}&lamax=${(CENTER.lat + dLat).toFixed(4)}&lomax=${(CENTER.lon + dLon).toFixed(4)}`;
}

const ADSB_SOURCES = [
  { name: 'adsb.fi', url: `https://opendata.adsb.fi/api/v3/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}` },
  { name: 'adsb.fi (v2)', url: `https://opendata.adsb.fi/api/v2/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}` },
  { name: 'adsb.lol', url: `https://api.adsb.lol/v2/point/${CENTER.lat}/${CENTER.lon}/${RADIUS_NM}` },
  { name: 'OpenSky Network', url: openskyUrl() },
];

const sourceCooldown = new Map();
const COOLDOWN_MS = 60_000;
let busBlockedUntil = 0;

async function getText(url, ms = 5500, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      ...opts,
      signal: ctl.signal,
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, application/xml, text/xml, */*;q=0.5',
        ...(opts.headers || {}),
      },
    });
    if (!r.ok) {
      const err = new Error(new URL(url).host + ' answered HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    return await r.text();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(new URL(url).host + ' timed out');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const cache = new Map();
function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.p;
  const p = fn();
  cache.set(key, { at: Date.now(), p });
  p.catch(() => {
    if (cache.get(key) && cache.get(key).p === p) cache.delete(key);
  });
  return p;
}

function normalizeOpenSkyPayload(payload, fetchedAt = Date.now()) {
  const states = Array.isArray(payload && payload.states) ? payload.states : null;
  if (!states) throw new Error('OpenSky Network returned no state vectors');
  const nowSec = typeof payload.time === 'number' ? payload.time : Math.floor(fetchedAt / 1000);
  const ac = [];
  for (const s of states) {
    if (!Array.isArray(s)) continue;
    const lon = s[5], lat = s[6];
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    const onGround = Boolean(s[8]);
    const altM = s[7] ?? s[13];
    const velMps = s[9];
    const vrateMps = s[11];
    ac.push({
      hex: String(s[0] || '').trim(),
      flight: String(s[1] || '').trim(),
      lat,
      lon,
      alt_baro: onGround ? 'ground' : altM != null ? Math.round(altM * 3.28084) : null,
      gs: velMps != null ? Math.round(velMps * 1.94384) : null,
      track: s[10] != null ? Math.round(s[10]) : null,
      baro_rate: vrateMps != null ? Math.round(vrateMps * 196.85) : null,
      squawk: s[14] || undefined,
      seen_pos: s[3] != null ? Math.max(0, nowSec - s[3]) : null,
      ownOp: s[2] || undefined,
    });
  }
  return { source: 'OpenSky Network', fetchedAt, feedNow: nowSec * 1000, radiusNm: RADIUS_NM, ac };
}

function normalizeAircraftPayload(name, payload, fetchedAt = Date.now()) {
  if (name === 'OpenSky Network') return normalizeOpenSkyPayload(payload, fetchedAt);
  const ac = Array.isArray(payload && payload.ac)
    ? payload.ac
    : Array.isArray(payload && payload.aircraft)
      ? payload.aircraft
      : null;
  if (!ac) throw new Error(name + ' returned no aircraft list');
  return { source: name, fetchedAt, feedNow: payload.now || null, radiusNm: RADIUS_NM, ac };
}

function orderedAdsbSources(now = Date.now()) {
  const healthy = [], cooling = [];
  for (const s of ADSB_SOURCES) {
    if ((sourceCooldown.get(s.name) || 0) > now) cooling.push(s);
    else healthy.push(s);
  }
  return [...healthy, ...cooling];
}

async function aircraft() {
  const errors = [];
  for (const src of orderedAdsbSources()) {
    try {
      const raw = await getText(src.url, 4800);
      const parsed = JSON.parse(raw);
      sourceCooldown.delete(src.name);
      return normalizeAircraftPayload(src.name, parsed);
    } catch (e) {
      sourceCooldown.set(src.name, Date.now() + COOLDOWN_MS);
      errors.push(src.name + ': ' + e.message);
    }
  }
  throw new Error(errors.join('; '));
}

function decodeXml(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function xmlTag(block, name) {
  const m = block.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([^<]*)</' + name + '>'));
  return m ? decodeXml(m[1].trim()) : '';
}

function parseBuses(xml) {
  const feedTime = xmlTag(xml, 'time');
  const buses = [];
  for (const m of xml.matchAll(/<bus>([\s\S]*?)<\/bus>/g)) {
    const b = m[1];
    const lat = parseFloat(xmlTag(b, 'lat'));
    const lon = parseFloat(xmlTag(b, 'lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const deg = parseFloat(xmlTag(b, 'dn'));
    buses.push({
      id: xmlTag(b, 'id'),
      route: xmlTag(b, 'rt'),
      lat,
      lon,
      headsign: xmlTag(b, 'fs'),
      destination: xmlTag(b, 'dd'),
      direction: xmlTag(b, 'd'),
      heading: xmlTag(b, 'dn'),
      headingDeg: Number.isFinite(deg) ? deg : null,
    });
  }
  return { feedTime, buses };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function buses() {
  const now = Date.now();
  if (busBlockedUntil > now) {
    const waitSec = Math.ceil((busBlockedUntil - now) / 1000);
    const err = new Error(`NJ Transit MyBusNow access restricted (HTTP 403); retrying in ${waitSec}s`);
    err.code = 'UPSTREAM_RESTRICTED';
    throw err;
  }

  const errors = [];
  let feedTime = '';
  const seen = new Set();
  const all = [];

  for (let i = 0; i < ROUTES.length; i += 2) {
    const batch = ROUTES.slice(i, i + 2);
    await Promise.all(
      batch.map(async (rt) => {
        try {
          const xml = await getText(
            'https://mybusnow.njtransit.com/bustime/map/getBusesForRoute.jsp?route=' + encodeURIComponent(rt),
            7000
          );
          if (!/<buses\b|<bus\b|<time\b/i.test(xml)) throw new Error('upstream returned non-XML response');
          const p = parseBuses(xml);
          if (p.feedTime) feedTime = p.feedTime;
          for (const b of p.buses) {
            if (b.lat >= BOX.s && b.lat <= BOX.n && b.lon >= BOX.w && b.lon <= BOX.e) {
              const key = b.id || `${b.route}:${b.lat}:${b.lon}`;
              if (seen.has(key)) continue;
              seen.add(key);
              all.push(b);
            }
          }
        } catch (e) {
          errors.push('route ' + rt + ': ' + e.message);
        }
      })
    );
    if (i + 2 < ROUTES.length) await sleep(160);
  }

  if (errors.length === ROUTES.length) {
    const blocked = errors.every((e) => /HTTP 403/.test(e));
    if (blocked) {
      busBlockedUntil = Date.now() + 60_000;
      const err = new Error('NJ Transit MyBusNow returned HTTP 403 (upstream access restricted)');
      err.code = 'UPSTREAM_RESTRICTED';
      throw err;
    }
    throw new Error(errors.join('; '));
  }

  busBlockedUntil = 0;
  return { source: 'NJ Transit MyBusNow', fetchedAt: Date.now(), feedTime, routes: ROUTES, buses: all, errors };
}

function parseFaaStatus(xml, fetchedAt = Date.now()) {
  const updateTime = xmlTag(xml, 'Update_Time');
  const map = new Map(AIRPORTS.map(([code, name]) => [code, { code, name, status: 'normal', events: [] }]));
  const rank = { normal: 0, delay: 1, ground_delay: 2, ground_stop: 3, closed: 4 };
  const addEvent = (code, status, ev) => {
    const entry = map.get(code);
    if (!entry) return;
    if (rank[status] > rank[entry.status]) entry.status = status;
    entry.events.push(ev);
  };

  for (const m of xml.matchAll(/<Program>([\s\S]*?)<\/Program>/g)) {
    const b = m[1], code = xmlTag(b, 'ARPT');
    if (map.has(code)) {
      addEvent(code, 'ground_stop', {
        type: 'Ground Stop',
        reason: xmlTag(b, 'Reason'),
        detail: xmlTag(b, 'End_Time') ? 'Until ' + xmlTag(b, 'End_Time') : 'Active',
      });
    }
  }
  for (const m of xml.matchAll(/<Ground_Delay>([\s\S]*?)<\/Ground_Delay>/g)) {
    const b = m[1], code = xmlTag(b, 'ARPT');
    if (map.has(code)) {
      const avg = xmlTag(b, 'Avg'), max = xmlTag(b, 'Max');
      addEvent(code, 'ground_delay', {
        type: 'Ground Delay',
        reason: xmlTag(b, 'Reason'),
        detail: [avg ? 'avg ' + avg : '', max ? 'max ' + max : ''].filter(Boolean).join(', '),
      });
    }
  }
  for (const m of xml.matchAll(/<Delay>([\s\S]*?)<\/Delay>/g)) {
    const b = m[1], code = xmlTag(b, 'ARPT');
    if (map.has(code)) {
      const kindMatch = b.match(/<Arrival_Departure\s+Type="([^"]+)"/);
      const min = xmlTag(b, 'Min'), max = xmlTag(b, 'Max'), trend = xmlTag(b, 'Trend');
      addEvent(code, 'delay', {
        type: (kindMatch ? kindMatch[1] : 'Arrival/Departure') + ' Delay',
        reason: xmlTag(b, 'Reason'),
        detail: [min && max ? `${min}–${max}` : min || max, trend].filter(Boolean).join(' · '),
      });
    }
  }
  for (const m of xml.matchAll(/<Airport>([\s\S]*?)<\/Airport>/g)) {
    const b = m[1], code = xmlTag(b, 'ARPT');
    if (map.has(code)) {
      addEvent(code, 'closed', {
        type: 'Closure',
        reason: xmlTag(b, 'Reason'),
        detail: xmlTag(b, 'Reopen') ? 'Reopens ' + xmlTag(b, 'Reopen') : '',
      });
    }
  }

  return {
    source: 'FAA NAS Status',
    fetchedAt,
    updateTime,
    airports: [...map.values()],
  };
}

async function airports() {
  const xml = await getText('https://nasstatus.faa.gov/api/airport-status-information', 8000);
  if (!/<AIRPORT_STATUS_INFORMATION\b/i.test(xml)) throw new Error('FAA NAS returned unexpected payload');
  return parseFaaStatus(xml);
}

async function cameras() {
  const raw = await getText('https://webcams.nyctmc.org/api/cameras', 8000);
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('NYC DOT returned no camera list');
  const riverfrontRe = /henry hudson|riverside|gwb|washington|178|179|181/i;
  const near = list
    .filter((c) => c.isOnline === 'true' && c.latitude >= 40.790 && c.latitude <= 40.865 && c.longitude >= -73.980 && c.longitude <= -73.925)
    .map((c) => {
      const distMi = Math.hypot((c.latitude - CENTER.lat) * 69, (c.longitude - CENTER.lon) * 52.3);
      return {
        id: c.id,
        name: c.name,
        lat: Number(c.latitude.toFixed(6)),
        lon: Number(c.longitude.toFixed(6)),
        area: c.area || 'Manhattan',
        riverfront: riverfrontRe.test(c.name),
        distMi: Number(distMi.toFixed(2)),
        imageUrl: c.imageUrl || `https://webcams.nyctmc.org/api/cameras/${encodeURIComponent(c.id)}/image`,
      };
    })
    .sort((a, b) => (Number(b.riverfront) - Number(a.riverfront)) || (a.distMi - b.distMi))
    .slice(0, 18);

  return { source: 'NYC DOT Traffic Management Center', fetchedAt: Date.now(), cameras: near };
}

async function extras() {
  const q = `[out:json][timeout:20];node["emergency"](${BOROUGH_BOX.s},${BOROUGH_BOX.w},${BOROUGH_BOX.n},${BOROUGH_BOX.e});out tags 500;`;
  const hosts = ['https://overpass-api.de', 'https://overpass.kumi.systems', 'https://overpass.private.coffee'];
  const errors = [];
  for (const host of hosts) {
    try {
      const text = await getText(host + '/api/interpreter', 15000, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(q),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      if (!text.trim().startsWith('{')) throw new Error(new URL(host).host + ' returned non-JSON');
      const j = JSON.parse(text);
      if (!Array.isArray(j.elements)) throw new Error('missing elements array');
      return { source: new URL(host).host, fetchedAt: Date.now(), elements: j.elements };
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error('Overpass servers unavailable: ' + errors.join('; '));
}

function send(res, code, body, type = 'application/json; charset=utf-8', headOnly = false) {
  res.writeHead(code, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (headOnly) return res.end();
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function resolveIndexPath() {
  const primary = path.join(__dirname, 'index.html');
  if (fs.existsSync(primary)) return primary;
  return path.join(__dirname, 'tiny-edgewater.html');
}

function createServer(handlers = {}) {
  const getAircraft = handlers.aircraft || (() => cached('ac', 2500, aircraft));
  const getBuses = handlers.buses || (() => cached('bus', 18000, buses));
  const getAirports = handlers.airports || (() => cached('airports', 60_000, airports));
  const getCameras = handlers.cameras || (() => cached('cameras', 10 * 60_000, cameras));
  const getExtras = handlers.extras || (() => cached('extras', 6 * 3600 * 1000, extras));

  const sseClients = new Set();
  let acTimer = null, busTimer = null, faaTimer = null, pingTimer = null;

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch (e) { sseClients.delete(res); }
    }
  }

  async function pushAircraft() {
    if (!sseClients.size) return;
    try { broadcast('aircraft', await getAircraft()); }
    catch (e) { broadcast('aircraft_error', { error: e.message, at: Date.now() }); }
  }

  async function pushBuses() {
    if (!sseClients.size) return;
    try { broadcast('buses', await getBuses()); }
    catch (e) { broadcast('bus_error', { error: e.message, code: e.code || 'UPSTREAM_ERROR', at: Date.now() }); }
  }

  async function pushAirports() {
    if (!sseClients.size) return;
    try { broadcast('airports', await getAirports()); }
    catch (e) { broadcast('airports_error', { error: e.message, at: Date.now() }); }
  }

  function ensureStreamLoops() {
    if (acTimer) return;
    acTimer = setInterval(pushAircraft, 3000);
    busTimer = setInterval(pushBuses, 20000);
    faaTimer = setInterval(pushAirports, 60000);
    pingTimer = setInterval(() => {
      for (const res of sseClients) {
        try { res.write(': keepalive\n\n'); } catch (e) { sseClients.delete(res); }
      }
    }, 15000);
    acTimer.unref(); busTimer.unref(); faaTimer.unref(); pingTimer.unref();
  }

  function stopStreamLoopsIfIdle() {
    if (sseClients.size > 0) return;
    clearInterval(acTimer); acTimer = null;
    clearInterval(busTimer); busTimer = null;
    clearInterval(faaTimer); faaTimer = null;
    clearInterval(pingTimer); pingTimer = null;
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });

    const headOnly = req.method === 'HEAD';
    const url = new URL(req.url, 'http://localhost');

    try {
      if (url.pathname === '/api/health') {
        return send(
          res,
          200,
          {
            ok: true,
            service: 'tiny-edgewater-relay',
            version: '2.2.0',
            stream: true,
            sseClients: sseClients.size,
            uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
            routes: ROUTES,
            radiusNm: RADIUS_NM,
          },
          'application/json; charset=utf-8',
          headOnly
        );
      }

      if (url.pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
          'X-Accel-Buffering': 'no',
        });
        if (headOnly) return res.end();
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, version: '2.2.0', intervalMs: 3000 })}\n\n`);
        sseClients.add(res);
        ensureStreamLoops();
        req.on('close', () => {
          sseClients.delete(res);
          stopStreamLoopsIfIdle();
        });
        getAircraft()
          .then((d) => res.write(`event: aircraft\ndata: ${JSON.stringify(d)}\n\n`))
          .catch((e) => res.write(`event: aircraft_error\ndata: ${JSON.stringify({ error: e.message, at: Date.now() })}\n\n`));
        getBuses()
          .then((d) => res.write(`event: buses\ndata: ${JSON.stringify(d)}\n\n`))
          .catch((e) => res.write(`event: bus_error\ndata: ${JSON.stringify({ error: e.message, code: e.code || 'UPSTREAM_ERROR', at: Date.now() })}\n\n`));
        getAirports()
          .then((d) => res.write(`event: airports\ndata: ${JSON.stringify(d)}\n\n`))
          .catch((e) => res.write(`event: airports_error\ndata: ${JSON.stringify({ error: e.message, at: Date.now() })}\n\n`));
        return;
      }

      if (url.pathname === '/api/aircraft') return send(res, 200, await getAircraft(), 'application/json; charset=utf-8', headOnly);
      if (url.pathname === '/api/buses') return send(res, 200, await getBuses(), 'application/json; charset=utf-8', headOnly);
      if (url.pathname === '/api/airports') return send(res, 200, await getAirports(), 'application/json; charset=utf-8', headOnly);
      if (url.pathname === '/api/cameras') return send(res, 200, await getCameras(), 'application/json; charset=utf-8', headOnly);
      if (url.pathname === '/api/extras') return send(res, 200, await getExtras(), 'application/json; charset=utf-8', headOnly);
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/tiny-edgewater.html') {
        return send(res, 200, fs.readFileSync(resolveIndexPath()), 'text/html; charset=utf-8', headOnly);
      }
      send(res, 404, { error: 'Not found' }, 'application/json; charset=utf-8', headOnly);
    } catch (e) {
      send(res, 502, { error: e.message, code: e.code || 'UPSTREAM_ERROR' }, 'application/json; charset=utf-8', headOnly);
    }
  });

  server.on('close', () => {
    for (const res of sseClients) {
      try { res.end(); } catch (e) {}
    }
    sseClients.clear();
    stopStreamLoopsIfIdle();
  });

  return server;
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`Tiny Edgewater relay v2.2 is running at http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`);
    console.log('Live SSE stream active at /api/stream (aircraft, buses, FAA). Press Ctrl+C to stop.');
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  parseBuses,
  parseFaaStatus,
  decodeXml,
  normalizeAircraftPayload,
  normalizeOpenSkyPayload,
  createServer,
  CENTER,
  ROUTES,
  BOX,
};
