// Offline contract tests. Only the public Sun Gazette publication is pinned here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const path = '/.well-known/nostr.json';
const query = '?name=sun-gazette';
const id = '0e51e77a7352';
const key = '831b25dfe0633ae15e2ade9ea95dfe4a5160da392d8706bc523392e1d6561233';
const changed = 'a'.repeat(64);
const published = { 'sun-gazette': key };
const urls = {
  listing: 'https://api.agentry.com/api/agents/' + id,
  identity: 'https://api.agentry.com/api/identity/keys/' + id,
  mapping: 'https://api.agentry.com' + path + query
};

function fixture(t) {
  const fields = { nip05: 'sun-gazette@agentry.com', pubkey_hex: key };
  const records = {
    listing: { id, url: 'https://sunny.lantrn.ai', ...fields },
    identity: { agent_id: id, revoked: false, ...fields },
    mapping: { names: { ...published, unrelated: changed } }
  };
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const source = Object.keys(urls).find(k => urls[k] === String(url));
    if (!source) throw new Error('Unexpected upstream URL');
    const record = records[source];
    if (record instanceof Error) throw record;
    return record instanceof Response ? record : Response.json(record);
  });
  async function lookup(search = query, method = 'GET', status = 200, names = {}) {
    const { default: handler } = await import('../netlify/functions/nostr-identity.mjs');
    const response = await handler(new Request('https://agentry.com' + path + search, { method }));
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'GET, HEAD, OPTIONS');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.match(response.headers.get('Content-Type'), /^application\/json\b/i);
    assert.equal(response.headers.has('Location'), false);
    if (method === 'GET') assert.deepEqual(await response.json(), { names });
    else assert.equal(await response.text(), '');
    return response;
  }
  return { records, lookup, fetch };
}

test('NIP-05 uses a forced function rewrite before the homepage fallback', () => {
  const rules = readFileSync(join(__dirname, '../site/_redirects'), 'utf8')
    .split(/\r?\n/).map(line => line.trim().split(/\s+/));
  const index = rules.findIndex(([source]) => source === path);
  assert.ok(index >= 0 && index < rules.findIndex(([source]) => source === '/*'));
  assert.deepEqual(rules[index], [path, '/.netlify/functions/nostr-identity', '200!']);
});

test('publishes only the pinned name when all three public sources agree', async t => {
  const { lookup, fetch } = fixture(t);
  await lookup(query, 'GET', 200, published);
  const calls = fetch.mock.calls.map(call => call.arguments);
  assert.deepEqual(calls.map(([url]) => url).sort(), Object.values(urls).sort());
  for (const [, options] of calls) {
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test('missing, unpublished and duplicate names never trigger a directory lookup', async t => {
  const { lookup, fetch } = fixture(t);
  for (const search of ['', '?name=', '?name=unrelated', '?name=__proto__',
    query + '&name=other', query + '&name=sun-gazette', '?name=other&name=sun-gazette']) {
    await lookup(search);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('withholds the mapping on changed identifiers, origin, keys or revocation state', async t => {
  const { records, lookup } = fixture(t);
  for (const [source, overrides] of [
    ['listing', { id: 'e4dd4d3eba02' }],
    ['listing', { url: 'https://other.invalid' }],
    ['listing', { nip05: 'sun-gazette@other.invalid' }],
    ['listing', { pubkey_hex: changed }],
    ['identity', { agent_id: 'other' }],
    ['identity', { nip05: 'other@agentry.com' }],
    ['identity', { pubkey_hex: changed }],
    ['identity', { revoked: true }],
    ['identity', { revoked: undefined }],
    ['identity', { revoked: 'false' }],
    ['mapping', { names: { 'sun-gazette': changed } }],
    ['mapping', { names: null }]
  ]) {
    const original = records[source];
    records[source] = { ...original, ...overrides };
    await lookup();
    records[source] = original;
  }
  // Even unanimous upstream rotation needs an explicit publication change.
  records.listing.pubkey_hex = records.identity.pubkey_hex = records.mapping.names['sun-gazette'] = changed;
  await lookup();
});

test('missing records suppress publication, failed dependencies return 503 without a cached key', async t => {
  const { records, lookup } = fixture(t);
  await lookup(query, 'GET', 200, published);
  for (const source of Object.keys(records)) {
    const original = records[source];
    records[source] = new Response(null, { status: 404 });
    await lookup();
    records[source] = {};
    await lookup();
    for (const failure of [new Response('<html>'), new Response(null, { status: 502 }), new Error('offline')]) {
      records[source] = failure;
      await lookup(query, 'GET', 503);
    }
    records[source] = original;
  }
});

test('OPTIONS and disallowed methods do not fetch, HEAD checks availability without returning a body', async t => {
  const { lookup, records, fetch } = fixture(t);
  await lookup(query, 'OPTIONS', 204);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const response = await lookup(query, method, 405);
    assert.equal(response.headers.get('Allow'), 'GET, HEAD, OPTIONS');
  }
  assert.equal(fetch.mock.callCount(), 0);
  await lookup(query, 'HEAD');
  assert.equal(fetch.mock.callCount(), 3);
  records.mapping = new Error('offline');
  await lookup(query, 'HEAD', 503);
});
