const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

// Exercise the actual renderers without exporting application internals to visitors.
const app = readFileSync(join(__dirname, '../site/app.js'), 'utf8').replace(
  /\}\)\(\);\s*$/, 'Object.assign(window, {createAgentCard, openAgentPanel, runHealthCheck}); })();'
);
function render(fields, discovery, trust) {
  const window = {addEventListener() {}, matchMedia: () => ({matches:false})};
  const element = () => ({style:{}, classList:{add() {}}, setAttribute() {}, addEventListener() {}});
  const nodes = Object.fromEntries(['agent-panel', 'agent-panel-body', 'agent-panel-header',
    'agent-panel-overlay', 'panel-close-btn', 'panel-health-results'].map(id => [id, element()]));
  const document = {
    documentElement:element(), body:element(), createElement:element,
    getElementById: id => nodes[id], querySelector: () => null, querySelectorAll: () => [], addEventListener() {}
  };
  const requests = [];
  async function fetch(url) {
    if (!url.endsWith('/registry/stats')) requests.push(url);
    const data = url.includes('/discover/') ? discovery : url.endsWith('/trust') ? trust : null;
    return {ok: !!data && !data.conflict, status: data?.conflict ? 409 : 200, json: async () => data};
  }
  vm.runInNewContext(app, {document, window, fetch, URL, setTimeout() {}});
  const agent = {id:'sample', name:'Sample', url:'https://example.invalid', ...fields};
  const card = window.createAgentCard(agent).innerHTML;
  window.openAgentPanel(agent);
  return {
    card, requests, panel:nodes['agent-panel-body'].innerHTML,
    async check() {
      window.runHealthCheck(agent, element());
      await new Promise(resolve => setImmediate(resolve));
      return nodes['panel-health-results'].innerHTML;
    }
  };
}

test('a suspicious tier wins at and above 80 and remains visible without a number', () => {
  for (const score of [81.44, 84.8, 80, 75, null]) {
    const {card, panel} = render({trust_score:score, trust_tier:'suspicious'});
    for (const html of [card, panel]) {
      assert.match(html, />Suspicious</);
      assert.ok(html.includes(score === null ? 'No score' : score + ' / 100'));
      assert.doesNotMatch(html, /trust-bar|Verified|MCP-only/);
    }
  }
});

test('explicit MCP-only null has no score, failure, or A2A call to action', () => {
  const {card, panel} = render({score_scope:'mcp_only', trust_score:null, trust_tier:'unverified'});
  for (const html of [card, panel]) {
    assert.match(html, /MCP-only/);
    assert.match(html, /A2A scoring not applicable/);
    assert.doesNotMatch(html, /No score|\/ 100|trust-bar|Unverified|Test A2A availability/);
  }
});

test('legacy flags, dual protocol, zero, missing and malformed scores stay distinct', () => {
  const legacy = {mcp_support:'Yes', a2a_support:'No', trust_tier:'unverified'};
  assert.match(render({...legacy, trust_score:0}).card, />0 \/ 100/);
  for (const score of [undefined, null, -1, 101, NaN, Infinity, '90', '<img src=x>']) {
    const {card, panel} = render({...legacy, trust_score:score});
    for (const html of [card,panel]) {
      assert.match(html, /No score/);
      assert.doesNotMatch(html, /MCP-only|trust-bar|<img|NaN/);
    }
  }
  const dual = render({...legacy, a2a_support:'Yes', score_scope:'a2a_card', trust_score:80, trust_tier:'verified'});
  assert.match(dual.card, /trust-bar-fill--high/);
  assert.match(dual.panel, /A2A card score · Verified/);
  const basic = render({trust_tier:'basic', trust_score:79.99});
  assert.match(basic.card, /79\.99 \/ 100/);
  assert.match(basic.panel, /trust-bar-fill--medium/);
  assert.doesNotMatch(render({trust_score:92, trust_tier:'"><img>'}).panel, /<img|--high|Verified/);
});

test('health result uses discovery over an older read and preserves null and zero', async () => {
  const older = {trust_tier:'verified', trust_score:95};
  const flagged = await render(older, {trust_tier:'suspicious', trust_score:84.8}, older).check();
  assert.match(flagged, /Suspicious/);
  assert.doesNotMatch(flagged, /95 \/ 100|trust-bar/);
  const mcp = await render(older, {trust_score:null, score_scope:'mcp_only'}, older).check();
  assert.match(mcp, /A2A scoring not applicable/);
  assert.doesNotMatch(mcp, /Card Found|\/ 100/);
  assert.match(await render({}, null, {trust_score:0, score:94}).check(), />0 \/ 100/);
  assert.match(await render({}, null, {trust_score:null, score:94}).check(), /No score/);
});

test('a shared ID withholds stale scores, certifications and identity even without a sibling on screen', async () => {
  for (const signal of [{ambiguous_id:true}, {verification_status:'ambiguous'}]) {
    const view = render({...signal, id:'shared', url:'https://one.invalid/', trust_score:96,
      trust_tier:'verified', identity_registered:true, nip05:'hidden@example.invalid',
      npub:'npub-stale', did:'did:old', certification_tier:'Gold'});
    for (const html of [view.card, view.panel, await view.check()]) {
      assert.match(html, /Shared ID/);
      assert.doesNotMatch(html, /96 \/ 100|trust-bar|Verified|npub-stale|did:old|hidden@|Gold|Check Now|Claim This Agent/);
    }
    assert.match(view.card, /<details[^>]* open>/);
    assert.match(view.panel, /one\.invalid/);
    assert.deepEqual(view.requests, []);
  }
});

test('unattributed evidence withholds a platform number but keeps independent identity and warning', async () => {
  const result = render({trust_score:98, score_scope:'unattributed', trust_tier:'suspicious',
    npub:'npub-listing', a2a_support:'Yes'});
  for (const html of [result.card, result.panel, await result.check()]) {
    assert.match(html, /A2A score withheld/);
    assert.match(html, /host’s score does not apply/);
    assert.match(html, /Suspicious/);
    assert.doesNotMatch(html, /98 \/ 100|trust-bar|Check Now|MCP-only/);
  }
  assert.match(result.card, /npub-listing/);
  assert.deepEqual(result.requests, []);
});

test('a registry conflict vetoes the parallel score and never auto-selects a candidate', async () => {
  const conflict = {conflict:true, detail:'ambiguous_agent_id', candidates:[{url:'https://other.invalid'}]};
  const score = {trust_score:97, trust_tier:'verified'};
  for (const [d,t] of [[conflict,score], [score,conflict]]) {
    const view = render({}, d, t);
    const html = await view.check();
    assert.match(html, /Shared ID/);
    assert.doesNotMatch(html, /97|other.invalid/);
    assert.equal(view.requests.length, 2);
    await view.check();
    assert.equal(view.requests.length, 2);
  }
  const stale = await render({}, {conflict:true, detail:'stale_scan_target'}, score).check();
  assert.doesNotMatch(stale, /Shared ID|97/);
  assert.match(stale, /Refresh/);
});

test('a fresh withheld response cannot fall back to a previous platform score', async () => {
  const older = {trust_score:99, trust_tier:'verified'};
  const html = await render(older, {score_scope:'unattributed',trust_score:null}, older).check();
  assert.match(html, /A2A score withheld/);
  assert.doesNotMatch(html, /99|Card Found|trust-bar/);
});
