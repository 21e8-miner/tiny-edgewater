'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBuses, decodeXml, normalizeAircraftPayload, createServer } = require('../server');

test('decodeXml decodes standard named and numeric entities', () => {
  assert.equal(decodeXml('GWB &amp; FT LEE &lt;EXP&gt; &#39;A&#39; &#x26;'), "GWB & FT LEE <EXP> 'A' &");
  assert.equal(decodeXml(''), '');
});

test('parseBuses extracts valid buses, decodes XML entities, and skips invalid coordinates', () => {
  const sample = `
    <buses>
      <time>1:15 PM</time>
      <bus>
        <id>5432</id>
        <rt>158</rt>
        <lat>40.8231</lat>
        <lon>-73.9772</lon>
        <fs>158 PORT AUTHORITY &amp; RIVER RD</fs>
        <dd>New York</dd>
        <d>South Bound</d>
        <dn>195</dn>
      </bus>
      <bus>
        <id>9999</id>
        <rt>158</rt>
        <lat>not-a-number</lat>
        <lon>-73.98</lon>
      </bus>
    </buses>
  `;
  const parsed = parseBuses(sample);
  assert.equal(parsed.feedTime, '1:15 PM');
  assert.equal(parsed.buses.length, 1);
  assert.deepEqual(parsed.buses[0], {
    id: '5432',
    route: '158',
    lat: 40.8231,
    lon: -73.9772,
    headsign: '158 PORT AUTHORITY & RIVER RD',
    destination: 'New York',
    direction: 'South Bound',
    heading: '195',
    headingDeg: 195,
  });
});

test('normalizeAircraftPayload supports both v3 (ac) and v2 (aircraft) shapes', () => {
  const v3 = normalizeAircraftPayload('adsb.fi', { now: 123, ac: [{ hex: 'abc123' }] }, 1000);
  assert.equal(v3.source, 'adsb.fi');
  assert.equal(v3.ac.length, 1);

  const v2 = normalizeAircraftPayload('adsb.fi (v2)', { now: 456, aircraft: [{ hex: 'def456' }] }, 2000);
  assert.equal(v2.source, 'adsb.fi (v2)');
  assert.equal(v2.ac[0].hex, 'def456');

  assert.throws(() => normalizeAircraftPayload('bad', {}), /returned no aircraft list/);
});

test('HTTP server serves health, mocked APIs, index HTML, CORS preflight, and 404/405', async () => {
  const srv = createServer({
    aircraft: async () => ({ source: 'mock', fetchedAt: 1, feedNow: 1, radiusNm: 5, ac: [] }),
    buses: async () => ({ source: 'mock', fetchedAt: 1, feedTime: '', routes: ['158'], buses: [], errors: [] }),
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    const health = await fetch(base + '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), '*');
    const hj = await health.json();
    assert.equal(hj.ok, true);
    assert.equal(hj.service, 'tiny-edgewater-relay');

    const ac = await fetch(base + '/api/aircraft');
    assert.equal(ac.status, 200);
    assert.deepEqual((await ac.json()).ac, []);

    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(await home.text(), /Tiny Edgewater/);

    const legacy = await fetch(base + '/tiny-edgewater.html', { method: 'HEAD' });
    assert.equal(legacy.status, 200);

    const opt = await fetch(base + '/api/health', { method: 'OPTIONS' });
    assert.equal(opt.status, 204);

    const post = await fetch(base + '/api/health', { method: 'POST' });
    assert.equal(post.status, 405);

    const missing = await fetch(base + '/does-not-exist');
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
