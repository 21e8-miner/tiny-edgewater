/*
 * Optional Cloudflare Worker relay for public Tiny Edgewater deployments.
 *
 * Deploy with Wrangler (`wrangler deploy`) or paste into the Cloudflare Workers
 * dashboard, then connect your GitHub Pages site via:
 *   https://<user>.github.io/tiny-edgewater/?relay=https://<your-worker>.workers.dev
 *
 * Never invents, interpolates, or replays data.
 */

const CENTER = { lat: 40.8235, lon: -73.977 };
const RADIUS_NM = 5;
const ROUTES = ['158', '188', '156', '159', '181', '751', '755'];
const BOX = { s: 40.775, n: 40.87, w: -74.03, e: -73.94 };
const BOROUGH_BOX = { s: 40.7976, n: 40.8481, w: -73.9945, e: -73.9542 };
const UA = 'TinyEdgewater/2.1 (Cloudflare Worker relay)';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function getText(url, ms = 5500, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      ...opts,
      signal: ctl.signal,
      headers: { 'User-Agent': UA, Accept: '*/*', ...(opts.headers || {}) },
    });
    if (!r.ok) throw new Error(new URL(url).host + ' answered HTTP ' + r.status);
    return await r.text();
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? new URL(url).host + ' timed out' : e.message);
  } finally {
    clearTimeout(timer);
  }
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

function parseBuses(xml) {
  const tag = (block, name) => {
    const m = block.match(new RegExp('<' + name + '>([^<]*)</' + name + '>'));
    return m ? decodeXml(m[1].trim()) : '';
  };
  const feedTime = tag(xml, 'time');
  const buses = [];
  for (const m of xml.matchAll(/<bus>([\s\S]*?)<\/bus>/g)) {
    const b = m[1];
    const lat = parseFloat(tag(b, 'lat'));
    const lon = parseFloat(tag(b, 'lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const deg = parseFloat(tag(b, 'dn'));
    buses.push({
      id: tag(b, 'id'),
      route: tag(b, 'rt'),
      lat,
      lon,
      headsign: tag(b, 'fs'),
      destination: tag(b, 'dd'),
      direction: tag(b, 'd'),
      heading: tag(b, 'dn'),
      headingDeg: Number.isFinite(deg) ? deg : null,
    });
  }
  return { feedTime, buses };
}

function openskyUrl() {
  const dLat = (RADIUS_NM / 60) * 1.05;
  const dLon = dLat / Math.cos((CENTER.lat * Math.PI) / 180);
  return `https://opensky-network.org/api/states/all?lamin=${(CENTER.lat - dLat).toFixed(4)}&lomin=${(CENTER.lon - dLon).toFixed(4)}&lamax=${(CENTER.lat + dLat).toFixed(4)}&lomax=${(CENTER.lon + dLon).toFixed(4)}`;
}

async function fetchAircraft() {
  const sources = [
    ['adsb.fi', `https://opendata.adsb.fi/api/v3/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}`],
    ['adsb.fi (v2)', `https://opendata.adsb.fi/api/v2/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}`],
    ['adsb.lol', `https://api.adsb.lol/v2/point/${CENTER.lat}/${CENTER.lon}/${RADIUS_NM}`],
    ['OpenSky Network', openskyUrl()],
  ];
  const errors = [];
  for (const [name, url] of sources) {
    try {
      const j = JSON.parse(await getText(url, 4800));
      if (name === 'OpenSky Network') {
        const states = Array.isArray(j.states) ? j.states : null;
        if (!states) throw new Error('OpenSky returned no states');
        const nowSec = typeof j.time === 'number' ? j.time : Math.floor(Date.now() / 1000);
        const ac = states
          .filter((s) => Array.isArray(s) && typeof s[5] === 'number' && typeof s[6] === 'number')
          .map((s) => ({
            hex: String(s[0] || '').trim(),
            flight: String(s[1] || '').trim(),
            lat: s[6],
            lon: s[5],
            alt_baro: s[8] ? 'ground' : (s[7] ?? s[13]) != null ? Math.round((s[7] ?? s[13]) * 3.28084) : null,
            gs: s[9] != null ? Math.round(s[9] * 1.94384) : null,
            track: s[10] != null ? Math.round(s[10]) : null,
            baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : null,
            squawk: s[14] || undefined,
            seen_pos: s[3] != null ? Math.max(0, nowSec - s[3]) : null,
            ownOp: s[2] || undefined,
          }));
        return { source: name, fetchedAt: Date.now(), feedNow: nowSec * 1000, radiusNm: RADIUS_NM, ac };
      }
      const ac = Array.isArray(j.ac) ? j.ac : Array.isArray(j.aircraft) ? j.aircraft : null;
      if (!ac) throw new Error(name + ' returned no aircraft list');
      return { source: name, fetchedAt: Date.now(), feedNow: j.now || null, radiusNm: RADIUS_NM, ac };
    } catch (e) {
      errors.push(name + ': ' + e.message);
    }
  }
  throw new Error(errors.join('; '));
}

async function fetchBuses() {
  const errors = [];
  let feedTime = '';
  const seen = new Set();
  const all = [];
  await Promise.all(
    ROUTES.map(async (rt) => {
      try {
        const xml = await getText(
          'https://mybusnow.njtransit.com/bustime/map/getBusesForRoute.jsp?route=' + encodeURIComponent(rt),
          7000
        );
        if (!/<buses\b|<bus\b|<time\b/i.test(xml)) throw new Error('non-XML response');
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
  if (errors.length === ROUTES.length) {
    const blocked = errors.every((e) => /HTTP 403/.test(e));
    const err = new Error(
      blocked
        ? 'NJ Transit MyBusNow returned HTTP 403 (upstream access restricted)'
        : errors.join('; ')
    );
    err.code = blocked ? 'UPSTREAM_RESTRICTED' : 'UPSTREAM_ERROR';
    throw err;
  }
  return { source: 'NJ Transit MyBusNow', fetchedAt: Date.now(), feedTime, routes: ROUTES, buses: all, errors };
}

async function fetchExtras() {
  const q = `[out:json][timeout:20];node["emergency"](${BOROUGH_BOX.s},${BOROUGH_BOX.w},${BOROUGH_BOX.n},${BOROUGH_BOX.e});out tags 500;`;
  for (const host of ['https://overpass-api.de', 'https://overpass.kumi.systems', 'https://overpass.private.coffee']) {
    try {
      const t = await getText(host + '/api/interpreter', 12000, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(q),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      if (!t.trim().startsWith('{')) continue;
      const j = JSON.parse(t);
      if (Array.isArray(j.elements)) return { source: new URL(host).host, fetchedAt: Date.now(), elements: j.elements };
    } catch (e) {}
  }
  throw new Error('Overpass servers currently busy');
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/api/health') {
        return json({ ok: true, service: 'tiny-edgewater-worker', version: '2.1.0', stream: false, routes: ROUTES, radiusNm: RADIUS_NM });
      }
      if (pathname === '/api/aircraft') return json(await fetchAircraft());
      if (pathname === '/api/buses') return json(await fetchBuses());
      if (pathname === '/api/extras') return json(await fetchExtras());
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: e.message, code: e.code || 'UPSTREAM_ERROR' }, 502);
    }
  },
};
