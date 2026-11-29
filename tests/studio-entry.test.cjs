const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

test('Studio opens Robot for the selected server and explains browser-only fallback', async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  t.after(() => dom.window.close());
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { RobotPairingButton } = await import('../.test-build/src/components/RobotPairingButton.js');
  const root = createRoot(document.querySelector('#root'));
  t.after(async () => { await React.act(async () => root.unmount()); delete global.window; delete global.document; delete global.IS_REACT_ACT_ENVIRONMENT; });
  let requested;
  window.electronAPI = { openRobotPairing: async url => { requested = url; return { ok: true }; } };
  await React.act(async () => root.render(React.createElement(RobotPairingButton, { serverUrl: 'https://runway.test' })));
  await React.act(async () => document.querySelector('button').click());
  assert.equal(requested, 'https://runway.test');
  assert(document.querySelector('[role=status]').textContent.includes('Robot opened'));
  delete window.electronAPI;
  await React.act(async () => document.querySelector('button').click());
  assert(document.querySelector('[role=status]').textContent.includes('installed Runway Robot app'));
});

test('launcher uses only the known Robot executable and argument list, never a shell command', async (t) => {
  const { robotLaunchCommand } = await import('../.test-build/electron/robotLauncher.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-launch-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  fs.mkdirSync(path.join(directory, 'Robot', 'dist-electron'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'Robot', 'dist-electron', 'main.js'), '');
  fs.writeFileSync(path.join(directory, 'Robot', 'Runway Robot.exe'), '');
  const dev = robotLaunchCommand('https://runway.test', false, '/known/electron', directory);
  assert.deepEqual(dev, { executable: '/known/electron', args: [path.join(directory, 'Robot'), '--pair-server=https://runway.test'] });
  const packaged = robotLaunchCommand('https://runway.test', true, path.join(directory, 'Studio', 'Runway Studio.exe'), directory, 'win32');
  assert.equal(packaged.executable, path.join(directory, 'Robot', 'Runway Robot.exe'));
  assert.throws(() => robotLaunchCommand('https://runway.test/;bad', false, 'electron', directory));
  assert.throws(() => robotLaunchCommand('https://runway.test', true, 'unknown', directory, 'linux'));
});
