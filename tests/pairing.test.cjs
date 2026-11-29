const { test, before } = require('node:test');
const assert = require('node:assert/strict');
let PairingClient, RequestError;
before(async () => {
  ({ PairingClient } = await import('../.test-build/Robot/src/pairing.js'));
  ({ RequestError } = await import('../.test-build/Robot/src/protocol.js'));
});
const secret = 'private-claim-token-' + 'x'.repeat(32);
const key = 'robot-only-key-' + 'y'.repeat(32);
function setup(overrides = {}) {
  let now = 1_800_000_000_000;
  let record = null;
  const calls = [], saved = [], ready = [];
  const api = async (server, path, data, apiKey, signal) => {
    calls.push({ server, path, data, apiKey, signal });
    if (path === '/api/pairing/start') return { ok: true, pairingId: 'a'.repeat(32), claimToken: secret, code: 'ABCD-EFGH', expiresAt: now + 600_000, interval: 5 };
    if (path === '/api/pairing/poll') return { ok: true, status: 'paired', apiKey: key, deviceName: 'robot-one', organizationId: 'default' };
    return { ok: true };
  };
  const deps = { load: () => record, save: (_server, value) => { record = structuredClone(value); saved.push(record); }, deviceName: () => 'robot-one', listenerUrl: () => 'http://192.168.1.8:5050/api/robot/jobs', ready: async (...args) => { ready.push(args); }, now: () => now, request: api, ...overrides };
  const client = new PairingClient(deps);
  return { client, deps, calls, saved, ready, advance: (ms = 5000) => { now += ms; }, getRecord: () => record };
}

test('shows only the public code; issues no license request before admin approval', async () => {
  const x = setup();
  const status = await x.client.start('https://runway.test/');
  assert.equal(status.code, 'ABCD-EFGH');
  assert.equal(status.state, 'waiting');
  assert(!JSON.stringify(status).includes(secret));
  assert(!JSON.stringify(status).includes('pairingId'));
  assert(!JSON.stringify(status).includes('apiKey'));
  assert.equal(x.saved[0].pending.claimToken, secret);
  await x.client.tick();
  assert.equal(x.calls.length, 1);
  x.advance();
  await x.client.tick();
  assert.equal(x.client.snapshot().state, 'connected');
  assert.equal(x.calls[1].data.claimToken, secret);
  assert.equal(x.calls[2].apiKey, key);
  assert.equal(x.saved[1].apiKey, key);
  assert(!JSON.stringify(x.client.snapshot()).includes(key));
});

test('persists the key before connecting; failed storage retries the same claim', async () => {
  let fail = true;
  const x = setup();
  const save = x.deps.save;
  x.deps.save = (server, record) => { if (record.apiKey && fail) throw new Error('synthetic disk full'); save(server, record); };
  await x.client.start('https://runway.test');
  x.advance();
  await x.client.tick();
  assert.equal(x.ready.length, 0);
  assert.equal(x.client.snapshot().code, 'ABCD-EFGH');
  fail = false;
  x.advance();
  await x.client.tick();
  const polls = x.calls.filter(c => c.path === '/api/pairing/poll');
  assert.deepEqual(polls[0].data, polls[1].data);
  assert.equal(x.ready.length, 1);
  assert.equal(x.getRecord().pending, undefined);
});

test('a restarted client resumes its encrypted proof, then its issued key', async () => {
  const x = setup();
  await x.client.start('https://runway.test');
  const second = new PairingClient(x.deps);
  await second.start('https://runway.test');
  assert.equal(x.calls.filter(c => c.path === '/api/pairing/start').length, 1);
  x.advance();
  await second.tick();
  const third = new PairingClient(x.deps);
  await third.start('https://runway.test');
  assert.equal(third.snapshot().state, 'connected');
  assert.equal(x.calls.filter(c => c.path === '/api/pairing/poll').length, 1);
  assert.equal(x.calls.at(-1).apiKey, key);
});

test('polling is single-flight and respects server backoff', async () => {
  const x = setup();
  const original = x.deps.request;
  let release;
  x.deps.request = async (...args) => {
    if (args[1] === '/api/pairing/poll') {
      await new Promise(resolve => { release = resolve; });
      throw new RequestError('wait', 429, 30);
    }
    return original(...args);
  };
  await x.client.start('https://runway.test');
  x.advance();
  const first = x.client.tick();
  await x.client.tick();
  assert(release);
  release();
  await first;
  release = null;
  x.advance();
  await x.client.tick();
  assert.equal(release, null);
  assert.equal(x.client.snapshot().state, 'waiting');
});

test('expired or refused claims stop; no silent master-key fallback', async () => {
  const x = setup();
  await x.client.start('https://runway.test');
  x.advance(600_000);
  await x.client.tick();
  assert.equal(x.client.snapshot().state, 'error');
  assert.equal(x.calls.length, 1);
  const y = setup();
  const original = y.deps.request;
  y.deps.request = (...args) => args[1] === '/api/pairing/poll' ? Promise.reject(new RequestError('refused', 403)) : original(...args);
  await y.client.start('https://runway.test');
  y.advance();
  await y.client.tick();
  assert.equal(y.client.snapshot().state, 'error');
  y.advance();
  await y.client.tick();
  assert.equal(y.calls.length, 1);
  assert.equal(y.ready.length, 0);
});

test('switching an unapproved server cannot send the previous server its claim', async () => {
  const x = setup({ load: () => null });
  await x.client.start('https://one.test');
  await x.client.start('https://two.test');
  assert.deepEqual(x.calls.map(c => c.server), ['https://one.test', 'https://two.test']);
  assert(x.calls.every(c => c.path === '/api/pairing/start'));
});

test('unexpected device/organization in a poll response never reaches storage or listener', async () => {
  const x = setup();
  const original = x.deps.request;
  x.deps.request = async (...args) => ({ ...await original(...args), ...(args[1] === '/api/pairing/poll' ? { organizationId: 'other' } : {}) });
  await x.client.start('https://runway.test');
  x.advance();
  await x.client.tick();
  assert.equal(x.ready.length, 0);
  assert(x.saved.every(record => !record.apiKey));
});

test('heartbeats carry only this robot key and preserve it after an outage', async () => {
  const x = setup();
  await x.client.start('https://runway.test');
  x.advance();
  await x.client.tick();
  await x.client.heartbeat();
  assert.equal(x.calls.at(-1).path, '/api/license/heartbeat');
  assert.equal(x.calls.at(-1).apiKey, key);
  const original = x.deps.request;
  x.deps.request = async () => { throw new Error('offline'); };
  await x.client.heartbeat();
  assert.equal(x.client.snapshot().state, 'error');
  assert.equal(x.getRecord().apiKey, key);
  x.deps.request = original;
  await x.client.start('https://runway.test');
  assert.equal(x.client.snapshot().state, 'connected');
  assert.equal(x.calls.filter(c => c.path === '/api/pairing/start').length, 1);
});
