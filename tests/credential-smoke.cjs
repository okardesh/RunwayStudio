// Runs with Electron on an ephemeral Windows CI runner, using real OS encryption.
const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-dpapi-smoke-'));
app.setPath('userData', directory);
app.whenReady().then(async () => {
  const { encryptedStore } = await import('../.test-build/Robot/src/credentialStore.js');
  assert(safeStorage.isEncryptionAvailable(), 'OS credential encryption must be available.');
  const file = path.join(directory, 'synthetic-credentials.json');
  const record = { deviceName: 'ci-robot', apiKey: 'synthetic-key-for-windows-ci-only' };
  encryptedStore(file, safeStorage).save('https://ci.example.test', record);
  assert.deepEqual(encryptedStore(file, safeStorage).load('https://ci.example.test'), record);
  assert(!fs.readFileSync(file, 'utf8').includes(record.apiKey));
  console.log('Windows OS credential encryption: passed.');
  app.exit(0);
}).catch(() => { console.error('Windows OS credential encryption: failed.'); app.exit(1); });
