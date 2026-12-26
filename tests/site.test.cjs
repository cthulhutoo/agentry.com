// Run with node --test tests/site.test.cjs. No live calls or production writes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const read = file => readFileSync(join(__dirname, '..', 'site', file), 'utf8');

function inquiry(page, processed, fetch) {
  const html = read(page + '/index.html');
  const tag = html.match(/<form\b[^>]*data-contact[^>]*>/)[0];
  const name = tag.match(/ name="([^"]+)"/)[1];
  const received = tag.match(/ data-contact="([^"]+)"/)[1];
  assert.match(tag, /data-netlify="true"/);
  assert.match(tag, /method="POST"/);
  assert.match(html, /src="\/contact\.js/);
  assert.doesNotMatch(html, /formspree/);
  const button = { textContent: 'Submit' };
  const status = { focus() {} };
  const link = { getAttribute: () => html.match(/id="request-email" href="([^"]+)"/)[1] };
  const window = { location: {} };
  const form = {
    name, dataset: { contact: received },
    addEventListener(event, fn) { this[event] = fn; },
    querySelector(selector) {
      return selector.startsWith('button') ? button : processed && { value: name };
    }
  };
  const document = {
    querySelector: () => form,
    getElementById: id => ({ 'request-status': status, 'request-email': link })[id]
  };
  const fields = new URLSearchParams({email: 'test+news@example.invalid', 'bot-field': ''});
  if (page === 'feeds') {
    for (const [k,v] of Object.entries({service:'A & B', tier:'webhook', volume:'25', usecase:'New listings'})) {
      assert.ok(html.includes('name="' + k + '"'));
      fields.set(k,v);
    }
  }
  if (processed) fields.set('form-name', name);
  function FormData() { return fields; }
  vm.runInNewContext(read('contact.js'), {
    fetch, document, FormData, window, AbortController, URLSearchParams, setTimeout, clearTimeout
  });
  return {form, status, window, received, button, fields, submit: () => form.submit({preventDefault() {}})};
}

for (const page of ['feeds', 'newsletter']) {
  test(page + ' waits for a receipt and sends all fields once', async () => {
    const requests = [];
    const f = inquiry(page, true, async (url, init) => {
      requests.push({url,init});
      return new Response('<h1>Thank you!</h1>Your form submission has been received.');
    });
    const first = f.submit();
    assert.equal(f.button.disabled, true);
    assert.notEqual(f.status.textContent, f.received);
    await Promise.all([first, f.submit()]);
    assert.equal(requests.length, 1);
    const [{url,init}] = requests;
    assert.equal(url, '/');
    assert.equal(init.method, 'POST');
    assert.equal(init.body, f.fields.toString());
    assert.equal(f.status.textContent, f.received);
    assert.ok(f.form.hidden);
  });

  test(page + ' keeps entries available when submission is uncertain', async () => {
    for (const result of [new Response('error', {status:503}), new Response(read('index.html')), new Response(''), null]) {
      const f = inquiry(page, true, async () => {
        if (!result) throw Error('offline');
        return result;
      });
      await f.submit();
      assert.equal(f.button.disabled, false);
      assert.ok(!f.form.hidden);
      assert.match(f.status.textContent, /could not confirm/i);
    }
  });

  test(page + ' offers an explicit email draft when the host has no form handler', async () => {
    const f = inquiry(page, false, () => assert.fail('unexpected network request'));
    assert.match(f.button.textContent, /draft/i);
    await f.submit();
    const url = new URL(f.window.location.href);
    assert.equal(url.protocol, 'mailto:');
    assert.equal(url.pathname, 'hello@agentry.com');
    assert.ok(url.searchParams.get('body').includes(f.fields.get('email')));
    assert.notEqual(f.status.textContent, f.received);
    assert.ok(!f.form.hidden);
  });
}

test('published descriptions distinguish card checks from task completion', () => {
  for (const file of ['index.html','blog/index.html','llms.txt']) {
    assert.doesNotMatch(read(file), /tests whether AI agents actually work/);
  }
  const hero = read('index.html').split('id="hero"')[1].split('</section>')[0];
  assert.doesNotMatch(hero, /-X POST|nsec/);
  assert.match(hero, /api\/agents\/search/);
});

test('directory includes later pages and avoids false no-match results after an outage', async () => {
  function element() {
    return {
      style: {}, classList: {add() {}, toggle() {}}, children: [],
      setAttribute() {}, addEventListener(key, fn) { this[key] = fn; },
      replaceChildren() { this.children = []; },
      appendChild(child) { this.children.push(child); },
      get childElementCount() { return this.children.length; }
    };
  }
  const nodes = Object.fromEntries(Array.from(
    read('directory/index.html').matchAll(/\bid="([^"]+)"/g), m => [m[1], element()]
  ));
  const document = {
    documentElement: element(), createElement: element, addEventListener() {},
    getElementById: id => nodes[id], querySelector: () => null, querySelectorAll: () => []
  };
  const window = { addEventListener() {}, matchMedia: () => ({matches:false}) };
  const records = Array.from({length: 1001}, (_, k) => ({id:'record-' + k, name:'Catalog entry'}));
  // A later page can reveal a shared ID even on the legacy API.
  Object.assign(records[0], {id:'shared-id', trust_score:95, npub:'npub-stale', url:'https://one.invalid/'});
  Object.assign(records[525], {id:'shared-id', url:'https://two.invalid/'});
  Object.assign(records[1000], {nip05:'publisher@example.invalid', npub:'npub1mock', url:'https://publisher.invalid/'});
  const offsets = [];
  let offline = true;
  async function fetch(url) {
    const params = new URL(url).searchParams;
    const offset = Number(params.get('offset'));
    offsets.push(offset);
    if (offset && offline) return {ok: false};
    const items = records.slice(offset, offset + Number(params.get('limit')));
    return {ok: true, json: async () => ({items, offset, total: records.length})};
  }
  const input = nodes['search-input'];
  const grid = nodes['agent-grid'];
  const retry = nodes['directory-retry'];
  function search(value) { input.value = value; input.input(); }
  vm.runInNewContext(read('app.js'), {
    window, document, fetch, URL, AbortController, clearTimeout,
    setTimeout: (fn, delay) => delay < 1000 ? fn() : 0,
    requestAnimationFrame: fn => fn()
  });
  await new Promise(resolve => setImmediate(resolve));
  search(' Publisher@EXAMPLE.invalid ');
  assert.match(nodes['directory-status'].textContent, /partial/i);
  assert.equal(nodes['empty-state'].style.display, 'none');
  assert.equal(retry.hidden, false);
  offline = false;
  await retry.click();
  assert.deepEqual(offsets, [0, 500, 0, 500, 1000]);
  for (const query of [input.value,'record-1000','npub1mock','publisher.invalid']) {
    search(query);
    assert.equal(grid.childElementCount, 1);
    assert.match(grid.children[0].innerHTML, /record-1000/);
  }
  search('npub-stale');
  assert.equal(grid.childElementCount, 0);
  search('one.invalid');
  assert.equal(grid.childElementCount, 1);
  assert.match(grid.children[0].innerHTML, /Shared ID/);
  assert.doesNotMatch(grid.children[0].innerHTML, /95 \/ 100|npub-stale/);
  search(' SHARED-ID ');
  assert.equal(grid.childElementCount, 2);
  assert.match(nodes['directory-status'].textContent, /share this ID/);
  assert.match(grid.children[0].innerHTML, /one.invalid/);
  assert.match(grid.children[1].innerHTML, /two.invalid/);
  search('absent');
  assert.equal(nodes['empty-state'].style.display, 'block');
});

test('the Sun Gazette demo distinguishes domain, control and card evidence', async () => {
  const html = read('demo/index.html');
  assert.doesNotMatch(html, /invoke\/schema|provisioning\/status|e4dd4d3eba02/);
  const script = html.split('<script>').pop().split('</script>')[0];
  const urls = [...html.matchAll(/<span class="hl-url">([^<]+)<\/span>/g)].map(m => m[1]);
  const id = '0e51e77a7352';
  const api = 'https://api.agentry.com/api';
  assert.deepEqual(urls, [api + '/agents/' + id, api + '/identity/keys/' + id,
    'https://agentry.com/.well-known/nostr.json?name=sun-gazette',
    api + '/agents/' + id + '/card-history?limit=1', api + '/payments/options/' + id]);

  const key = '1'.repeat(64);
  const listing = {id, url:'https://sunny.lantrn.ai', nip05:'sun-gazette@agentry.com', pubkey_hex:key,
    contact_email:'never-display', trust_score:93.01, trust_tier:'verified'};
  const identity = {...listing, agent_id:id, verification_count:0, revoked:false};
  const card = {url:listing.url, 'x-agentry':{agentryId:'old-id'}, skills:[{id:'search'}]};
  const history = {agent_id:id, snapshots:[{agent_id:id, raw_json:card}]};
  const mapping = {names:{'sun-gazette':key}};
  const nodes = new Map();
  function element(key) {
    if (!nodes.has(key)) nodes.set(key, {
      classList: {add() {},remove() {}}, style: {}, scrollIntoView() {}, addEventListener() {},
      querySelector(selector) { return element(key + selector); }
    });
    return nodes.get(key);
  }
  const window = {addEventListener() {}};
  const document = {documentElement:{setAttribute() {}},getElementById:element};
  let fixture;
  vm.runInNewContext(script, {
    window, document, setTimeout:() => 0, clearTimeout, AbortController,
    fetch: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.method, undefined);
      return Response.json(fixture);
    }
  });
  async function run(n, record) {
    fixture = record;
    element('step-' + n + '.btn-run').disabled = false;
    element('step-' + n + '.hl-url').textContent = urls[n-1];
    await window.runStep(n);
    const html = element('response-body-' + n).innerHTML;
    assert.doesNotMatch(html, /never-display|trust_tier/);
    return JSON.parse(html.replace(/<[^>]+>/g,''));
  }
  assert.equal((await run(1, listing)).review_required, false);
  assert.equal((await run(2, identity)).review_required, true);
  assert.equal((await run(3, mapping)).matches_active_record, true);
  assert.equal((await run(4, history)).id_matches, false);
  assert.equal(element('status-4').textContent, 'Review needed');
  card['x-agentry'].agentryId = id;
  assert.equal((await run(4, history)).review_required, false);
  assert.equal((await run(4, {snapshots:[]})).review_required, true);
  assert.equal((await run(3, {names:{}})).review_required, true);
  await run(2, {...identity, revoked:true});
  assert.equal((await run(3, mapping)).matches_active_record, false);
});

test('example verification events and historical IDs cannot imply current pilot approval', () => {
  assert.doesNotMatch(read('feeds/index.html'), /0e51e77a7352|831b25dfe0633ae1/);
  assert.match(read('blog/task-invocation-api.html'), /ID in this guide is obsolete/);
});
