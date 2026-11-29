import { app, BrowserWindow, ipcMain, Menu, nativeImage, Notification, safeStorage, Tray } from 'electron';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PairingClient, type PairingStatus } from './pairing.js';
import { encryptedStore } from './credentialStore.js';
import { jobHandler, type RobotConnection } from './jobListener.js';
import { callbackRequest, normalizeServerUrl, validateListenerUrl, postJson } from './protocol.js';
import { randomUUID } from 'node:crypto';
import { executeActivity } from '../../electron/automation/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.join(__dirname, '..');
const ORGANIZATION_ID = 'default';
const CLIENT_TYPE = 'robot';
const LISTENER_PORT = Number(process.env.RUNWAY_ROBOT_PORT ?? 5050);

type Settings = { serverUrl?: string; deviceId?: string; registeredServerUrl?: string; registrationProtocol?: string };
const REGISTRATION_PROTOCOL = 'hostname-listener-path-v1';
type WorkflowNode = { id: string; data?: { activityId?: string; label?: string; properties?: Record<string, unknown>; childIds?: string[]; parentId?: string } };
type Trigger = { jobId: string; workflowId?: string; workflow?: { definition?: WorkflowDefinition } | WorkflowDefinition; definition?: WorkflowDefinition; inputs?: Record<string, unknown>; callbackUrl: string; callbackApiKey?: string };
type WorkflowDefinition = { nodes?: WorkflowNode[]; edges?: unknown[]; variables?: Array<{ name: string; defaultValue?: unknown }> };
type JobLog = { timestamp: string; level: 'info' | 'error'; message: string };

let tray: Tray | null = null;
let connectionWindow: BrowserWindow | null = null;
let listener: http.Server | null = null;
let isQuitting = false;
let activeJob = false;
const queue: Trigger[] = [];
let connection: RobotConnection | null = null;
let pairing: PairingClient;
let tickTimer: ReturnType<typeof setInterval>;
let heartbeatTimer: ReturnType<typeof setInterval>;
let connecting = false;

function logoPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'logo.png')
    : path.resolve(APP_ROOT, '..', 'public', 'logo.png');
}
function settingsPath() { return path.join(app.getPath('userData'), 'robot-settings.json'); }
function credentialPath() { return path.join(app.getPath('userData'), 'robot-credentials.json'); }
function readJson<T>(filePath: string, fallback: T): T { try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T; } catch { return fallback; } }
function writeJson(filePath: string, value: unknown) { fs.writeFileSync(filePath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 }); }
function readSettings() { return readJson<Settings>(settingsPath(), {}); }
function saveSettings(settings: Settings) { writeJson(settingsPath(), settings); }
function hostname() {
  return os.hostname();
}
function listenerUrl() {
  if (process.env.RUNWAY_ROBOT_LISTENER_URL) return validateListenerUrl(process.env.RUNWAY_ROBOT_LISTENER_URL);
  const address = Object.values(os.networkInterfaces())
    .flat()
    .find((network) => network?.family === 'IPv4' && !network.internal)?.address ?? hostname();
  return `http://${address}:${LISTENER_PORT}/api/robot/jobs`;
}
function stableDeviceName() {
  const settings = readSettings();
  if (!settings.deviceId) {
    settings.deviceId = `${os.hostname().replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase().slice(0, 80)}-${randomUUID()}`;
    saveSettings(settings);
  }
  return settings.deviceId;
}
function readApiKey(serverUrl: string) {
  if (!safeStorage.isEncryptionAvailable()) return null;
  const encrypted = readJson<Record<string, string>>(credentialPath(), {})[serverUrl];
  if (!encrypted) return null;
  try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')); } catch { return null; }
}
function notifyStatus(status: PairingStatus) {
  connectionWindow?.webContents.send('robot:pairing-status', status);
  refreshTray();
  if (status.state === 'connected') {
    new Notification({ title: 'Runway Robot connected', body: `Listening for workflow jobs on port ${LISTENER_PORT}.` }).show();
  }
}
async function connectToRunway(value: string) {
  if (connecting) throw new Error('A connection attempt is already in progress.');
  connecting = true;
  try {
    const serverUrl = normalizeServerUrl(value);
    if (activeJob || queue.length) throw new Error('Wait for queued jobs to finish before reconnecting.');
    const settings = readSettings();
    const modern = privateStore().load(serverUrl);
    // Check that this machine can receive jobs before requesting an approval/seat.
    await startListener();
    // Keep existing legacy credentials untouched; new installations always pair.
    const legacy = !modern && settings.registeredServerUrl === serverUrl && settings.registrationProtocol === REGISTRATION_PROTOCOL ? readApiKey(serverUrl) : null;
    if (legacy) {
      if (connection && connection.serverUrl !== serverUrl) throw new Error('Quit Robot before changing servers.');
      await postJson(serverUrl, '/api/license/register', { organizationId: ORGANIZATION_ID, clientType: CLIENT_TYPE, deviceName: hostname(), listenerUrl: listenerUrl(), consume: true }, legacy);
      await startListener();
      connection = { serverUrl, apiKey: legacy, deviceName: hostname(), legacy: true };
      notifyStatus({ state: 'connected', serverUrl, deviceName: connection.deviceName, listenerUrl: listenerUrl(), message: 'Connected using the existing legacy credential.' });
      return;
    }
    if (connection?.legacy) throw new Error('Quit Robot before changing an existing legacy connection.');
    await pairing.start(serverUrl);
    saveSettings({ ...readSettings(), serverUrl });
  } finally { connecting = false; }
}
function privateStore() {
  return encryptedStore(path.join(app.getPath('userData'), 'robot-pairing-credentials.json'), safeStorage);
}
function log(logs: JobLog[], level: JobLog['level'], message: string) { logs.push({ timestamp: new Date().toISOString(), level, message }); }
async function executeWorkflow(definition: WorkflowDefinition, inputs: Record<string, unknown>, logs: JobLog[]) {
  const nodes = definition.nodes ?? [];
  const values: Record<string, unknown> = Object.fromEntries((definition.variables ?? []).map((variable) => [variable.name, variable.defaultValue]));
  Object.assign(values, inputs);
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const resolveProperties = (properties: Record<string, unknown>) => Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, typeof value === 'string' ? value.replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, (match, name) => name in values ? String(values[name] ?? '') : match) : value]));
  const runNode = async (node: WorkflowNode): Promise<void> => {
    const data = node.data;
    const activityId = data?.activityId;
    if (!activityId) throw new Error(`Workflow node ${node.id} has no activity ID.`);
    log(logs, 'info', `Starting ${data?.label ?? activityId}`);
    const result = await executeActivity(activityId, resolveProperties(data?.properties ?? {}));
    log(logs, result.success ? 'info' : 'error', result.log);
    if (!result.success) throw new Error(result.log || `${activityId} failed.`);
    Object.assign(values, result.outputs ?? {});
    for (const childId of data?.childIds ?? []) {
      const child = nodesById.get(childId);
      if (child) await runNode(child);
    }
  };
  const topLevel = nodes.filter((node) => !node.data?.parentId);
  if (!topLevel.length) throw new Error('Published workflow has no executable nodes.');
  for (const node of topLevel) await runNode(node);
}
async function report(trigger: Trigger, status: 'success' | 'failed', logs: JobLog[], error?: string) {
  if (!connection) return;
  try {
    const callback = callbackRequest(connection.serverUrl, trigger, connection.legacy ? connection.apiKey : undefined);
    const response = await fetch(callback.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: callback.headers,
      body: JSON.stringify({ jobId: trigger.jobId, workflowId: trigger.workflowId, status, logs, error, completedAt: new Date().toISOString(), ...(callback.token ? { callbackApiKey: callback.token } : {}) }),
    });
    if (!response.ok) console.error(`Runway rejected the callback: HTTP ${response.status}.`);
  } catch { console.error('Robot could not report the job result to Runway.'); }
}
async function drainQueue() {
  if (activeJob || !connection) return;
  const trigger = queue.shift();
  if (!trigger) return;
  activeJob = true;
  const logs: JobLog[] = [];
  try {
    const definition: WorkflowDefinition | undefined = trigger.definition
      ?? (trigger.workflow && 'definition' in trigger.workflow ? trigger.workflow.definition : trigger.workflow as WorkflowDefinition | undefined);
    if (!definition || typeof definition !== 'object') throw new Error('Trigger is missing a workflow definition.');
    log(logs, 'info', `Robot accepted job ${trigger.jobId}.`);
    await executeWorkflow(definition, trigger.inputs ?? {}, logs);
    log(logs, 'info', `Job ${trigger.jobId} completed successfully.`);
    await report(trigger, 'success', logs);
    new Notification({ title: 'Runway Robot', body: `Job ${trigger.jobId} completed.` }).show();
  } catch (reason) {
    const error = reason instanceof Error ? reason.message : 'Workflow execution failed.';
    log(logs, 'error', error);
    await report(trigger, 'failed', logs, error);
    new Notification({ title: 'Runway Robot', body: `Job ${trigger.jobId} failed.` }).show();
  } finally {
    activeJob = false;
    refreshTray();
    void drainQueue();
  }
}
function startListener(): Promise<void> {
  if (listener?.listening) return Promise.resolve();
  if (listener) throw new Error(`Robot listener is starting on port ${LISTENER_PORT}.`);
  listener = http.createServer(jobHandler(
    () => connection && (connection.legacy || pairing.snapshot().state === 'connected') ? connection : null,
    (trigger) => {
      if (queue.length >= 100) return false;
      queue.push(trigger as Trigger);
      refreshTray();
      void drainQueue();
      return true;
    },
  ));
  return new Promise((resolve, reject) => {
    const server = listener!;
    const fail = (error: Error) => { listener = null; reject(new Error(`Robot could not start its listener on port ${LISTENER_PORT}: ${error.message}`)); };
    server.once('error', fail);
    server.listen(LISTENER_PORT, '0.0.0.0', () => { server.removeListener('error', fail); resolve(); });
  });
}
function refreshTray() {
  if (!tray) return;
  tray.setToolTip(connection ? `Runway Robot: ${activeJob ? 'running a job' : 'connected'}` : 'Runway Robot: not connected');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: connection ? `Connected to ${connection.serverUrl}` : 'Not connected', enabled: false },
    { label: activeJob ? 'Job running' : `${queue.length} queued job${queue.length === 1 ? '' : 's'}`, enabled: false },
    { type: 'separator' },
    { label: 'Connection settings', click: () => { showConnectionWindow(); } },
    { label: 'Quit Robot', click: () => { isQuitting = true; app.quit(); } },
  ]));
}
function showConnectionWindow() {
  if (!connectionWindow) {
    connectionWindow = new BrowserWindow({ width: 560, height: 860, minHeight: 650, resizable: true, title: 'Runway Robot', icon: logoPath(), webPreferences: { preload: path.join(__dirname, 'preload.mjs'), contextIsolation: true, nodeIntegration: false } });
    connectionWindow.on('closed', () => { connectionWindow = null; });
    connectionWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    connectionWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    connectionWindow.on('close', (event) => { if (!isQuitting && connection) { event.preventDefault(); connectionWindow?.hide(); } });
  }
  connectionWindow.loadFile(path.join(APP_ROOT, app.isPackaged ? 'dist' : 'public', 'connect.html'));
  connectionWindow.show();
  connectionWindow.focus();
}
// One process owns the listener, pairing attempt and credential store.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (!pairing) return;
    showConnectionWindow();
    const requested = argv.find((arg) => arg.startsWith('--pair-server='))?.slice('--pair-server='.length);
    if (requested) void connectToRunway(requested).catch(() => notifyStatus(pairing.snapshot()));
  });
  app.whenReady().then(async () => {
    pairing = new PairingClient({
      load: (server) => privateStore().load(server), save: (server, record) => privateStore().save(server, record),
      deviceName: stableDeviceName, listenerUrl,
      ready: async (serverUrl, apiKey, deviceName) => {
        await startListener();
        connection = { serverUrl, apiKey, deviceName };
        saveSettings({ ...readSettings(), serverUrl, registeredServerUrl: serverUrl, registrationProtocol: 'device-code-v1' });
      }, changed: notifyStatus,
    });
    tray = new Tray(nativeImage.createFromPath(logoPath()));
    refreshTray();
    function trusted(event: Electron.IpcMainInvokeEvent) {
      if (event.sender !== connectionWindow?.webContents || event.senderFrame !== connectionWindow.webContents.mainFrame) throw new Error('Untrusted connection window.');
    }
    ipcMain.handle('robot:status', (event) => {
      trusted(event);
      return connection?.legacy ? { state: 'connected', serverUrl: connection.serverUrl, deviceName: connection.deviceName } : { ...pairing.snapshot(), serverUrl: pairing.snapshot().serverUrl || readSettings().serverUrl };
    });
    ipcMain.handle('robot:connect', async (event, serverUrl: string) => {
      trusted(event);
      if (typeof serverUrl !== 'string' || serverUrl.length > 2048) return { ok: false, message: 'Enter a valid Runway address.' };
      try { await connectToRunway(serverUrl); return { ok: true }; }
      catch { return { ok: false, message: pairing.snapshot().message || 'Could not connect Robot. Use HTTPS, check secure storage and the Robot listener port.' }; }
    });
    tickTimer = setInterval(() => { void pairing.tick(); }, 1000);
    heartbeatTimer = setInterval(() => {
      if (connection?.legacy) {
        void postJson(connection.serverUrl, '/api/license/heartbeat', { organizationId: ORGANIZATION_ID, clientType: CLIENT_TYPE, deviceName: connection.deviceName, listenerUrl: listenerUrl() }, connection.apiKey).catch(() => notifyStatus({ state: 'error', message: 'Could not renew the existing Robot connection.' }));
      } else void pairing.heartbeat();
    }, 60_000);
    const requested = process.argv.find((arg) => arg.startsWith('--pair-server='))?.slice('--pair-server='.length);
    const savedUrl = requested || readSettings().serverUrl;
    showConnectionWindow();
    if (savedUrl) { try { await connectToRunway(savedUrl); } catch { notifyStatus(pairing.snapshot()); } }
  });
}
app.on('window-all-closed', () => { if (isQuitting) app.quit(); });
app.on('before-quit', () => { isQuitting = true; clearInterval(tickTimer); clearInterval(heartbeatTimer); pairing?.stop(); listener?.close(); });
