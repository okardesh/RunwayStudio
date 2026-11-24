const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '../..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'runway-heartbeat-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, label) {
  const deadline = Date.now() + 6000;
  while (!await check()) {
    if (Date.now() > deadline) throw Error('Timed out: ' + label);
    await sleep(20);
  }
}
const servers = [], sockets = new Set();
async function fixture() {
  const state = { requests: [], mode: 'ok', key: 'fixture-key', active: 0, maxActive: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    state.requests.push({ path: req.url, body: JSON.parse(raw), headers: req.headers });
    state.active++; state.maxActive = Math.max(state.active, state.maxActive);
    res.on('close', () => state.active--);
    if (state.mode === 'hang') return;
    res.setHeader('Content-Type', 'application/json');
    if (state.mode === 'denied') { res.writeHead(403); res.end('{"ok":false,"error":"License denied"}'); return; }
    res.end(JSON.stringify({ ok: true, authenticated: true, canUseRobots: true, leaseSeconds: 1, apiKey: state.key }));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return Object.assign(state, { url: 'http://127.0.0.1:' + server.address().port });
}
async function main() {
  await esbuild.build({ entryPoints: [path.join(root, 'Robot/src/licenseHeartbeat.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(out, 'heartbeat.cjs') });
  const { LicenseHeartbeat } = require(path.join(out, 'heartbeat.cjs'));
  let now = 0, pendingRenewal, oldSignal, accepted = 0;
  const timers = new Map();
  const clock = { now: () => now, setTimeout(callback, delay) { const timer = { unref() {} }; timers.set(timer, { callback, at: now + delay }); return timer; }, clearTimeout(timer) { timers.delete(timer); } };
  const loop = new LicenseHeartbeat({ clock, renew: signal => { oldSignal = signal; return new Promise(resolve => pendingRenewal = resolve); }, renewed: () => accepted++, failed: () => {} });
  loop.start();
  assert.equal(loop.status.nextHeartbeatAt, 60_000);
  assert.equal(loop.status.leaseExpiresAt, 300_000);
  now = 300_001;
  assert.equal(loop.status.connected, false);
  const [due, task] = [...timers][0]; timers.delete(due); task.callback();
  pendingRenewal({ leaseSeconds: 120 });
  await sleep(0);
  assert.equal(loop.status.connected, true);
  assert.equal(loop.status.nextHeartbeatAt, now + 40_000);
  assert.equal(loop.status.leaseExpiresAt, now + 120_000);
  console.log('PASS Default lease, server lease changes, and expired status after a suspended clock');
  const [next, renewal] = [...timers][0]; timers.delete(next); now = renewal.at; renewal.callback();
  loop.start(1);
  assert.equal(oldSignal.aborted, true);
  const nextAt = loop.status.nextHeartbeatAt;
  pendingRenewal({ leaseSeconds: 999 }); // Deliberately ignores AbortSignal, like a late transport response.
  await sleep(0);
  assert.equal(accepted, 1);
  assert.equal(loop.status.nextHeartbeatAt, nextAt);
  assert.equal(timers.size, 1);
  loop.stop();
  assert.equal(timers.size, 0);
  assert.equal(loop.status.connected, false);
  console.log('PASS Late responses cannot revive a stopped/replaced heartbeat or replace its lease');

  const a = await fixture(), b = await fixture();
  const portProbe = http.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const robotUrl = 'http://127.0.0.1:' + portProbe.address().port;
  process.env.RUNWAY_ROBOT_PORT = String(portProbe.address().port);
  await new Promise(resolve => portProbe.close(resolve));
  const profile = path.join(out, 'profile'); fs.mkdirSync(profile);
  global.robotHeartbeatIpc = new Map();
  fs.writeFileSync(path.join(out, 'electron.mjs'), `const hooks=new Map();
export const app={isPackaged:false,setAppUserModelId:id=>globalThis.robotHeartbeatAppId=id,getPath:()=>${JSON.stringify(profile)},whenReady:()=>Promise.resolve(),on:(name,fn)=>hooks.set(name,fn),quit:()=>hooks.get('before-quit')?.()};
export const ipcMain={handle:(name,fn)=>globalThis.robotHeartbeatIpc.set(name,fn)};
export class BrowserWindow{on(){}loadFile(){}show(){}focus(){}hide(){}}
export class Notification{show(){}}
export class Tray{setToolTip(text){globalThis.robotHeartbeatTooltip=text;}setContextMenu(){}}
export const nativeImage={createFromPath:()=>({})},Menu={buildFromTemplate:v=>v},dialog={},safeStorage={isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(v),decryptString:v=>v.toString()};
globalThis.robotHeartbeatQuit=()=>app.quit();`);
  fs.writeFileSync(path.join(out, 'native.mjs'), 'export const executeActivity=async()=>({success:true,log:"fixture"});');
  await esbuild.build({ entryPoints: [path.join(root, 'Robot/src/main.ts')], bundle: true, platform: 'node', format: 'esm', outfile: path.join(out, 'robot.mjs'), plugins: [{ name: 'fixture', setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: path.join(out, 'electron.mjs') }));
    build.onResolve({ filter: /electron\/automation\/index\.js$/ }, () => ({ path: path.join(out, 'native.mjs') }));
  } }] });
  await import(pathToFileURL(path.join(out, 'robot.mjs')).href);
  await waitFor(() => global.robotHeartbeatIpc.has('robot:connect'), 'Robot startup');
  const connect = url => global.robotHeartbeatIpc.get('robot:connect')(null, url);
  const health = async () => (await fetch(robotUrl + '/health')).json();
  const authenticatedGet = key => fetch(robotUrl + '/api/robot/jobs/missing', { headers: { 'X-API-Key': key } });
  assert.deepEqual(await connect(a.url), { ok: true });
  await waitFor(() => a.requests.length >= 5, 'renewals past the original one-second lease');
  assert.equal((await health()).connected, true);
  assert.equal(a.requests[0].path, '/api/license/register');
  for (const req of a.requests.slice(1)) {
    assert.equal(req.path, '/api/license/heartbeat');
    assert.equal('consume' in req.body, false);
    assert.equal(req.body.deviceName, os.hostname());
    assert.equal(req.body.hostname, os.hostname());
    assert.match(req.body.listenerUrl, /\/api\/robot\/jobs$/);
    assert.equal(req.headers['x-tenant-id'], 'default');
  }
  assert.ok((await health()).nextHeartbeatAt > (await health()).lastHeartbeatAt);
  console.log('PASS Production Robot stays connected past lease expiry and renews the same device without consuming another license');

  a.key = 'rotated-key';
  await waitFor(async () => (await authenticatedGet(a.key)).status === 404, 'rotated key installed');
  assert.equal((await authenticatedGet('fixture-key')).status, 401);
  assert.ok(!JSON.stringify(await health()).includes(a.key));
  console.log('PASS Rotated credentials are persisted and applied without exposing keys in health');

  a.mode = 'hang';
  await waitFor(async () => !(await health()).connected, 'bounded network timeout');
  const count = a.requests.length;
  await waitFor(() => a.requests.length > count, 'retry after stalled request');
  a.mode = 'ok';
  await waitFor(async () => (await health()).connected, 'automatic network recovery');
  assert.equal(a.maxActive, 1);
  assert.match(global.robotHeartbeatTooltip, /connected/);
  console.log('PASS Stalled requests time out, retries do not overlap, and connection and tray recover automatically');

  a.mode = 'denied';
  await waitFor(async () => !(await health()).connected, 'license denial');
  assert.equal((await fetch(robotUrl + '/api/robot/jobs', { method: 'POST', headers: { 'X-API-Key': a.key }, body: '{}' })).status, 503);
  a.mode = 'ok';
  await waitFor(async () => (await health()).connected, 'license recovery');
  console.log('PASS License denial marks Robot disconnected and rejects new jobs until renewal succeeds');

  a.mode = 'hang';
  await waitFor(() => a.active === 1, 'old connection request in flight');
  assert.deepEqual(await connect(b.url), { ok: true });
  const oldRequests = a.requests.length;
  await waitFor(() => b.requests.length >= 3, 'new server heartbeats');
  assert.equal(a.requests.length, oldRequests);
  assert.equal((await health()).connected, true);
  const renewedAt = (await health()).lastHeartbeatAt;
  assert.ok(renewedAt);
  console.log('PASS Switching servers cancels the old heartbeat and ignores stale in-flight responses');

  global.robotHeartbeatQuit();
  const finalCount = b.requests.length;
  await sleep(800);
  assert.equal(b.requests.length, finalCount);
  await assert.rejects(fetch(robotUrl + '/health'));
  if (process.platform === 'win32') assert.equal(global.robotHeartbeatAppId, 'com.runway.robot');
  console.log('PASS Quit stops heartbeat timers, closes the listener, and uses Runway Windows application identity');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  global.robotHeartbeatQuit?.();
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
});
