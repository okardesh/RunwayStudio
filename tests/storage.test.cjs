const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let encryptedStore;
before(async () => { ({ encryptedStore } = await import('../.test-build/Robot/src/credentialStore.js')); });

const { fakeOSStore } = require('./helpers.cjs');

test('encrypted proof/key survive reopening without clobbering other servers', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'credentials.json');
  const encryption = fakeOSStore();
  const store = encryptedStore(file, encryption);
  const proof = { deviceName: 'robot', pending: { claimToken: 'private-proof' } };
  store.save('https://one.test', proof);
  store.save('https://two.test', { deviceName: 'robot2', apiKey: 'private-key' });
  const reopened = encryptedStore(file, encryption);
  assert.deepEqual(reopened.load('https://one.test'), proof);
  assert.equal(reopened.load('https://two.test').apiKey, 'private-key');
  assert(!fs.readFileSync(file, 'utf8').includes('private-'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('unavailable/basic-text encryption and malformed stores fail without overwriting data', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-bad-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'credentials.json');
  fs.writeFileSync(file, '{broken-existing-store');
  const encryption = fakeOSStore();
  assert.throws(() => encryptedStore(file, encryption).save('https://one.test', { deviceName: 'robot' }));
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken-existing-store');
  for (const options of [{ isEncryptionAvailable: () => false }, { getSelectedStorageBackend: () => 'basic_text' }]) {
    const store = encryptedStore(file, { ...encryption, ...options }, 'linux');
    assert.throws(() => store.load('https://one.test'));
    assert.throws(() => store.save('https://one.test', { deviceName: 'robot' }));
  }
});
