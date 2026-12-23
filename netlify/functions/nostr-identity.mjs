// A domain mapping is an explicit publication decision. Registrations alone do
// not add names here. Review the binding again before changing any public pin.
const publications = new Map([
  ['sun-gazette', {
    id: '0e51e77a7352',
    origin: 'https://sunny.lantrn.ai',
    key: '831b25dfe0633ae15e2ade9ea95dfe4a5160da392d8706bc523392e1d6561233'
  }]
]);

const headers = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff'
};

async function publicRecord(path, signal) {
  const response = await fetch('https://api.agentry.com' + path, {
    headers: { Accept: 'application/json' }, redirect: 'error', signal
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error('Lookup unavailable');
  return response.json();
}

export default async function lookup(request) {
  const reply = (names = {}, status = 200) => new Response(
    request.method === 'HEAD' ? null : JSON.stringify({ names }),
    { status, headers }
  );
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD, OPTIONS' } });
  }
  const query = new URL(request.url).searchParams.getAll('name');
  const name = query[0];
  const pin = publications.get(name);
  if (query.length !== 1 || !pin) return reply();

  try {
    const signal = AbortSignal.timeout(4500);
    const [listing, identity, mapping] = await Promise.all([
      publicRecord('/api/agents/' + pin.id, signal),
      publicRecord('/api/identity/keys/' + pin.id, signal),
      publicRecord('/.well-known/nostr.json?name=' + encodeURIComponent(name), signal)
    ]);
    const address = name + '@agentry.com';
    if (identity?.revoked !== false || identity.agent_id !== pin.id ||
        listing?.id !== pin.id || listing.url !== pin.origin ||
        identity.nip05 !== address || listing.nip05 !== address ||
        identity.pubkey_hex !== pin.key || listing.pubkey_hex !== pin.key ||
        mapping?.names?.[name] !== pin.key) return reply();

    return reply({ [name]: pin.key });
  } catch {
    // A failed dependency must never produce a stale or guessed binding.
    return reply({}, 503);
  }
}
