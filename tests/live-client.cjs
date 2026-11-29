// Integration driver for the production pairing, credential and listener modules.
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { fakeOSStore } = require('./helpers.cjs');
(async () => {
  const { PairingClient } = await import('../.test-build/Robot/src/pairing.js');
  const { encryptedStore } = await import('../.test-build/Robot/src/credentialStore.js');
  const { jobHandler } = await import('../.test-build/Robot/src/jobListener.js');
  const { callbackRequest } = await import('../.test-build/Robot/src/protocol.js');
  const base = process.env.RUNWAY_PAIR_TEST_BASE;
  const store = encryptedStore(path.join(process.env.RUNWAY_PAIR_TEST_DATA, 'test-credentials.json'), fakeOSStore());
  const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
  let connection, client, originalKey;
  const server = http.createServer(jobHandler(() => connection && client.snapshot().state === 'connected' ? connection : null, trigger => {
    const callback = callbackRequest(base, trigger);
    void fetch(callback.url, { method: 'POST', headers: callback.headers, redirect: 'error', body: JSON.stringify({ status: 'success', callbackApiKey: callback.token, logs: [{ level: 'info', message: 'Integration robot accepted the signed job.' }] }) })
      .then(response => emit({ event: 'job', status: response.status, jobId: trigger.jobId }))
      .catch(() => emit({ event: 'job', status: 0 }));
    return true;
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function makeClient() {
    return new PairingClient({ load: store.load, save: store.save, deviceName: () => 'integration-robot', listenerUrl: () => `http://127.0.0.1:${server.address().port}/api/robot/jobs`,
      ready: async (serverUrl, apiKey, deviceName) => { originalKey ||= apiKey; connection = { serverUrl, apiKey, deviceName }; },
      changed: status => emit({ event: status.state === 'waiting' ? 'code' : status.state, status, sameCredential: connection ? connection.apiKey === originalKey : undefined }),
    });
  }
  client = makeClient();
  const timer = setInterval(() => { void client.tick(); }, 100);
  const commands = readline.createInterface({ input: process.stdin });
  commands.on('line', line => {
    void (async () => {
      if (line === 'scope') {
        const response = await fetch(base + '/api/v1/keys', { headers: { 'X-API-Key': connection.apiKey } });
        emit({ event: 'scope', status: response.status });
      } else if (line === 'heartbeat') {
        await client.heartbeat();
        emit({ event: 'heartbeat', state: client.snapshot().state });
      } else if (line === 'reconnect') {
        client.stop(); client = makeClient(); await client.start(base);
      } else if (line === 'quit') {
        clearInterval(timer); client.stop(); commands.close(); process.stdin.destroy(); server.closeAllConnections(); server.close();
      }
    })().catch(() => emit({ event: 'driver-error' }));
  });
  await client.start(base);
})().catch(() => { process.stderr.write('Integration client failed.\n'); process.exitCode = 1; });
