const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHmac, randomBytes } = require('node:crypto');
let protocol, jobHandler;
before(async () => {
  protocol = await import('../.test-build/Robot/src/protocol.js');
  ({ jobHandler } = await import('../.test-build/Robot/src/jobListener.js'));
});

test('requires TLS except loopback, without URL credentials, paths, queries or fragments', () => {
  assert.equal(protocol.normalizeServerUrl('https://runway.example/'), 'https://runway.example');
  assert.equal(protocol.normalizeServerUrl('http://[::1]:5050'), 'http://[::1]:5050');
  for (const url of ['http://192.168.1.1:5050', 'https://u:p@server', 'https://server/path', 'https://server?key=x', 'https://server/#secret', 'file:///tmp/x']) assert.throws(() => protocol.normalizeServerUrl(url));
});

test('signatures verify exact bytes, reject tampering, stale requests and replay', () => {
  const now = 1_800_000_000_000;
  const verify = protocol.signatureVerifier(() => now);
  const key = 'secret', body = Buffer.from('{"label":"İstanbul"}');
  const stamp = String(now / 1000), nonce = 'a'.repeat(32);
  const signature = createHmac('sha256', key).update(`${stamp}\n${nonce}\n`).update(body).digest('hex');
  assert.equal(verify(key, Buffer.from('tampered'), stamp, nonce, signature), false);
  assert.equal(verify(key, body, stamp, nonce, signature), true);
  assert.equal(verify(key, body, stamp, nonce, signature), false);
  assert.equal(verify(key, body, String(now / 1000 - 61), 'b'.repeat(32), signature), false);
});

test('callbacks are pinned to Runway and use a job token rather than the reusable key', () => {
  const result = protocol.callbackRequest('https://runway.test', { jobId: 'job1', callbackUrl: '/api/rpa/jobs/job1/callback?callbackToken=job-secret' });
  assert.equal(result.token, 'job-secret');
  assert(!result.url.includes('job-secret'));
  assert.equal(result.headers['X-API-Key'], undefined);
  for (const url of ['https://evil.test/api/rpa/jobs/job1/callback', 'https://user@runway.test/api/rpa/jobs/job1/callback', '/api/rpa/jobs/job2/callback', '/api/admin/users']) assert.throws(() => protocol.callbackRequest('https://runway.test', { jobId: 'job1', callbackUrl: url, callbackApiKey: 'job-secret' }));
  assert.throws(() => protocol.callbackRequest('https://runway.test', { jobId: 'job1', callbackUrl: '/api/rpa/jobs/job1/callback' }));
});

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('paired listener rejects old key headers and forged callbacks, and bounds its queue', async (t) => {
  const key = 'robot-secret';
  const accepted = [];
  const connection = { serverUrl: 'https://runway.test', apiKey: key, deviceName: 'robot' };
  const { server, base } = await serve(jobHandler(() => connection, trigger => { if (accepted.length >= 1) return false; accepted.push(trigger); return true; }));
  t.after(() => server.close());
  function signed(body, nonce = randomBytes(16).toString('hex')) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return { 'X-Runway-Timestamp': timestamp, 'X-Runway-Nonce': nonce, 'X-Runway-Signature': createHmac('sha256', key).update(`${timestamp}\n${nonce}\n${body}`).digest('hex') };
  }
  const job = { jobId: 'j1', callbackUrl: 'https://runway.test/api/rpa/jobs/j1/callback', callbackApiKey: 'per-job', definition: { nodes: [] } };
  const body = JSON.stringify(job);
  assert.equal((await fetch(base + '/api/robot/jobs', { method: 'POST', headers: { 'X-API-Key': key }, body })).status, 401);
  const headers = signed(body);
  assert.equal((await fetch(base + '/api/robot/jobs', { method: 'POST', headers, body })).status, 202);
  assert.equal((await fetch(base + '/api/robot/jobs', { method: 'POST', headers, body })).status, 401);
  assert.equal((await fetch(base + '/api/robot/jobs', { method: 'POST', headers: signed(body), body })).status, 200);
  assert.equal(accepted.length, 1);
  const invalid = JSON.stringify({ ...job, jobId: 'j2', callbackUrl: 'https://evil.test/api/rpa/jobs/j2/callback' });
  assert.equal((await fetch(base + '/api/robot/jobs', { method: 'POST', headers: signed(invalid), body: invalid })).status, 400);
  const full = JSON.stringify({ ...job, jobId: 'j2', callbackUrl: 'https://runway.test/api/rpa/jobs/j2/callback' });
  assert.equal((await fetch(base + '/api/robot/jobs', { method: 'POST', headers: signed(full), body: full })).status, 429);
});

test('credential-bearing JSON requests never follow redirects or echo response secrets', async (t) => {
  let leaked = false;
  const target = await serve((_req, res) => { leaked = true; res.end('{}'); });
  const redirect = await serve((_req, res) => { res.writeHead(307, { Location: target.base }); res.end(); });
  const echo = await serve((_req, res) => { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"echoed-private-key"}'); });
  t.after(() => { target.server.close(); redirect.server.close(); echo.server.close(); });
  await assert.rejects(protocol.postJson(redirect.base, '/api/pairing/poll', { claimToken: 'never-leak' }));
  assert.equal(leaked, false);
  await assert.rejects(protocol.postJson(echo.base, '/api/pairing/poll', {}), error => !error.message.includes('echoed-private-key'));
});


test('an HTTPS listener override advertises only the Robot job endpoint', () => {
  assert.equal(protocol.validateListenerUrl('https://robot.test/api/robot/jobs'), 'https://robot.test/api/robot/jobs');
  for (const url of ['https://user:pass@robot.test/api/robot/jobs', 'https://robot.test/api/other', 'file:///api/robot/jobs', 'https://robot.test/api/robot/jobs?key=secret']) assert.throws(() => protocol.validateListenerUrl(url));
});
