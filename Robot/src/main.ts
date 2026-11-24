import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, Tray } from 'electron';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeActivity } from '../../electron/automation/index.js';
import type { RobotWorkflowResult } from './workflowRuntime';
import { RobotJobRegistry, type RobotTrigger } from './jobRegistry';
import type { RobotJobView } from '../../src/shared/robotJobs';
import { robotAssetResolver } from './assetsClient';
import { robotQueueSession } from './queuesClient';
import { robotHumanClient } from './humanClient';
import { jobJournal } from './jobJournal';
import type { HumanCheckpoint } from '../../src/shared/humanTasks';
import { LicenseHeartbeat } from './licenseHeartbeat';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.join(__dirname, '..');
const ORGANIZATION_ID = 'default';
const CLIENT_TYPE = 'robot';
const LISTENER_PORT = Number(process.env.RUNWAY_ROBOT_PORT ?? 5050);

type Settings = { serverUrl?: string; deviceId?: string; registeredServerUrl?: string; registrationProtocol?: string };
const REGISTRATION_PROTOCOL = 'hostname-listener-path-v1';
type LicenseResponse = {
  leaseSeconds?: number;
  ok?: boolean;
  authenticated?: boolean;
  canUseRobots?: boolean;
  can_use_robots?: boolean;
  license?: { canUseRobots?: boolean; can_use_robots?: boolean };
  apiKey?: string;
  api_key?: string;
  accessToken?: string;
  token?: string;
  message?: string;
  error?: string;
};
type Trigger = RobotTrigger;
type JobLog = { timestamp: string; level: 'info' | 'error'; message: string };

let tray: Tray | null = null;
let connectionWindow: BrowserWindow | null = null;
let listener: http.Server | null = null;
let isQuitting = false;
const jobs = new RobotJobRegistry(executeActivity, async (trigger, view, result, checkpoint) => {
  await report(trigger, view.status as 'success' | 'failed' | 'stopped' | 'waiting', view.logs, view.error, result, view, checkpoint);
  refreshTray();
  new Notification({ title: 'Runway Robot', body: `Job ${view.jobId}: ${view.status}` }).show();
}, (trigger, signal) => connection ? robotAssetResolver(trigger, connection.serverUrl, connection.apiKey, signal) : undefined,
(trigger, signal) => connection ? robotQueueSession(trigger, connection.serverUrl, connection.apiKey, signal) : undefined,
trigger => connection ? robotHumanClient(trigger, connection.serverUrl, connection.apiKey) : undefined,
jobJournal(app.getPath('userData')));
let connection: { serverUrl: string; apiKey: string; deviceName: string } | null = null;
let heartbeat: LicenseHeartbeat<LicenseResponse> | null = null;
let connecting = false;

function logoPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'assets', process.platform === 'win32' ? 'icon.ico' : 'logo.png')
    : path.resolve(APP_ROOT, '..', process.platform === 'win32' ? 'build/icon.ico' : 'public/logo.png');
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
  const address = Object.values(os.networkInterfaces())
    .flat()
    .find((network) => network?.family === 'IPv4' && !network.internal)?.address ?? hostname();
  return `http://${address}:${LISTENER_PORT}/api/robot/jobs`;
}
function stableDeviceName() {
  const settings = readSettings();
  if (!settings.deviceId) {
    settings.deviceId = `${os.hostname().replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase()}-${crypto.randomUUID()}`;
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
function storeApiKey(serverUrl: string, apiKey: string) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows credential encryption is unavailable.');
  const credentials = readJson<Record<string, string>>(credentialPath(), {});
  credentials[serverUrl] = safeStorage.encryptString(apiKey).toString('base64');
  writeJson(credentialPath(), credentials);
}
function normalizeUrl(value: string) {
  const url = new URL(value.trim().replace(/\/+$/, ''));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Enter a Runway URL using HTTP or HTTPS.');
  return url.toString().replace(/\/$/, '');
}
function apiKeyFrom(payload: LicenseResponse) { return payload.apiKey ?? payload.api_key ?? payload.accessToken ?? payload.token; }
function robotAccess(payload: LicenseResponse) {
  return payload.canUseRobots === true || payload.can_use_robots === true || payload.license?.canUseRobots === true || payload.license?.can_use_robots === true;
}
async function licenseRequest(serverUrl: string, action: 'register' | 'heartbeat', machineName: string, signal = AbortSignal.timeout(12000)) {
  const response = await fetch(`${serverUrl}/api/license/${action}`, {
    method: 'POST',
    redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': ORGANIZATION_ID },
    body: JSON.stringify({ organizationId: ORGANIZATION_ID, clientType: CLIENT_TYPE, hostname: machineName, deviceName: machineName, listenerUrl: listenerUrl(), ...(action === 'register' ? { consume: true } : {}) }),
  });
  const text = await response.text();
  let payload: LicenseResponse = {};
  try { payload = text ? JSON.parse(text) as LicenseResponse : {}; } catch { throw new Error(`Runway ${action} returned an invalid response.`); }
  if (!response.ok || payload.ok !== true || (action === 'register' && payload.authenticated !== true)) throw new Error(payload.message ?? payload.error ?? `Runway ${action} failed (${response.status}).`);
  if (!robotAccess(payload)) throw new Error('Runway did not grant Robot license access.');
  return payload;
}
async function connectToRunway(value: string) {
  if (connecting) throw Error('A Robot connection is already in progress.');
  connecting = true;
  try { await establishConnection(value); } finally { connecting = false; }
}
async function establishConnection(value: string) {
  const serverUrl = normalizeUrl(value);
  if (connection && connection.serverUrl !== serverUrl && (jobs.running || jobs.queued)) throw Error('Finish or stop current jobs before changing Runway servers.');
  const settings = readSettings();
  const deviceName = hostname();
  await startListener();
  let action: 'register' | 'heartbeat' = settings.registeredServerUrl === serverUrl && settings.registrationProtocol === REGISTRATION_PROTOCOL ? 'heartbeat' : 'register';
  let payload = await licenseRequest(serverUrl, action, deviceName);
  if (action === 'heartbeat' && /registration not active/i.test(payload.message ?? payload.error ?? '')) {
    action = 'register';
    payload = await licenseRequest(serverUrl, action, deviceName);
  }
  const apiKey = apiKeyFrom(payload) ?? readApiKey(serverUrl);
  if (!apiKey) throw new Error('Runway did not issue a Robot API key.');
  if (apiKeyFrom(payload)) storeApiKey(serverUrl, apiKey);
  saveSettings({ ...readSettings(), serverUrl, registeredServerUrl: serverUrl, registrationProtocol: REGISTRATION_PROTOCOL });
  connection = { serverUrl, apiKey, deviceName };
  heartbeat?.stop();
  const current = connection;
  heartbeat = new LicenseHeartbeat<LicenseResponse>({
    renew: signal => licenseRequest(current.serverUrl, 'heartbeat', current.deviceName, signal),
    renewed: response => {
      const issuedKey = apiKeyFrom(response);
      if (issuedKey && issuedKey !== current.apiKey) {
        storeApiKey(current.serverUrl, issuedKey);
        current.apiKey = issuedKey;
      }
      refreshTray();
    },
    failed: () => { console.warn('Runway heartbeat failed; retrying automatically.'); refreshTray(); },
  });
  heartbeat.start(payload.leaseSeconds);
  connectionWindow?.hide();
  refreshTray();
  new Notification({ title: 'Runway Robot connected', body: `Listening for workflow jobs on port ${LISTENER_PORT}.` }).show();
}
function readRequest(request: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; if (body.length > 10 * 1024 * 1024) request.destroy(new Error('Request too large')); });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}
function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}
async function report(trigger: Trigger, status: 'success' | 'failed' | 'stopped' | 'waiting', logs: JobLog[], error?: string, result?: RobotWorkflowResult, view?: RobotJobView, checkpoint?: HumanCheckpoint) {
  const callbackUrl = new URL(trigger.callbackUrl);
  if (!connection || !['http:', 'https:'].includes(callbackUrl.protocol) || callbackUrl.origin !== new URL(connection.serverUrl).origin) throw Error('Connect to the checkpoint’s Maestro server before reporting it.');
  try {
    const response = await fetch(callbackUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'application/json', 'X-API-Key': connection.apiKey, 'X-Tenant-Id': ORGANIZATION_ID },
      body: JSON.stringify({ jobId: trigger.jobId, workflowId: trigger.workflowId, status, logs, error, ...(view ? { job: view } : {}), ...(checkpoint ? { checkpoint } : {}), ...(result ? { outputs: trigger.assetContext ? view?.outputs : result.outputs, package: result.package, workflowCalls: result.calls } : {}), completedAt: new Date().toISOString(), apiKey: connection.apiKey }),
    });
    if (!response.ok) throw Error(`Runway callback returned HTTP ${response.status}.`);
  } catch (reason) {
    console.error(`Robot could not report ${status} for job ${trigger.jobId}:`, reason);
    throw Error('Runway completion callback could not be delivered.');
  }
}
function startListener(): Promise<void> {
  if (listener?.listening) return Promise.resolve();
  if (listener) throw new Error(`Robot listener is starting on port ${LISTENER_PORT}.`);
  listener = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/health') return send(response, 200, { ok: true, connected: !!connection && !!heartbeat?.status.connected, activeJob: jobs.running, queued: jobs.queued, ...heartbeat?.status });

    if (!connection || request.headers['x-api-key'] !== connection.apiKey) return send(response, 401, { ok: false, error: 'Unauthorized.' });
    const route = new URL(request.url ?? '/', 'http://robot');
    const match = route.pathname.match(/^\/api\/robot\/jobs\/([a-zA-Z0-9_-]{1,120})(\/stop)?$/);
    if (match && (request.method === 'GET' && !match[2] || request.method === 'POST' && match[2])) {
      const job = match[2] ? await jobs.stop(match[1]) : jobs.get(match[1]);
      return send(response, job ? 200 : 404, job ? { ok: true, job } : { ok: false, error: 'Job not found or no longer retained.' });
    }
    const resumeRoute = route.pathname.match(/^\/api\/robot\/jobs\/([a-zA-Z0-9_-]{1,120})\/resume$/);
    if (request.method !== 'POST' || route.pathname !== '/api/robot/jobs' && !resumeRoute) return send(response, 404, { ok: false, error: 'Not found.' });
    if (!heartbeat?.status.connected) return send(response, 503, { ok: false, error: 'Runway connection is being renewed. Retry after Robot reconnects.' });
    try {
      const trigger = JSON.parse(await readRequest(request)) as Trigger;
      if (!trigger.jobId || !trigger.callbackUrl || (!trigger.definition && !trigger.workflow)) return send(response, 400, { ok: false, error: 'jobId, callbackUrl, and workflow are required.' });
      if (!/^[a-zA-Z0-9_-]{1,120}$/.test(trigger.jobId)) throw Error('Invalid job ID.');
      if (resumeRoute && (trigger.jobId !== resumeRoute[1] || !trigger.resume) || !resumeRoute && trigger.resume) throw Error('Invalid resume request.');
      if (new URL(trigger.callbackUrl).origin !== new URL(connection.serverUrl).origin) throw Error('Callback must belong to the connected Runway server.');
      const job = jobs.submit(trigger);
      send(response, 202, { ok: true, jobId: trigger.jobId, status: job.status, job });
      refreshTray();
    } catch {
      send(response, 400, { ok: false, error: 'Invalid job JSON.' });
    }
  });
  return new Promise((resolve, reject) => {
    const server = listener!;
    const fail = (error: Error) => { listener = null; reject(new Error(`Robot could not start its listener on port ${LISTENER_PORT}: ${error.message}`)); };
    server.once('error', fail);
    server.listen(LISTENER_PORT, '0.0.0.0', () => { server.removeListener('error', fail); resolve(); });
  });
}
function refreshTray() {
  if (!tray) return;
  const connected = !!connection && !!heartbeat?.status.connected;
  tray.setToolTip(connected ? `Runway Robot: ${jobs.running ? 'running a job' : 'connected'}` : 'Runway Robot: reconnecting');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: connected ? `Connected to ${connection!.serverUrl}` : connection ? 'Reconnecting to Runway' : 'Not connected', enabled: false },
    { label: jobs.running ? 'Job running' : `${jobs.queued} queued job${jobs.queued === 1 ? '' : 's'}`, enabled: false },
    { type: 'separator' },
    { label: 'Connection settings', click: () => { showConnectionWindow(); } },
    { label: 'Quit Robot', click: () => { isQuitting = true; app.quit(); } },
  ]));
}
function showConnectionWindow() {
  if (!connectionWindow) {
    connectionWindow = new BrowserWindow({ width: 540, height: 650, resizable: false, title: 'Runway Robot', icon: logoPath(), webPreferences: { preload: path.join(__dirname, 'preload.mjs'), contextIsolation: true, nodeIntegration: false } });
    connectionWindow.on('close', (event) => { if (!isQuitting && connection) { event.preventDefault(); connectionWindow?.hide(); } });
  }
  connectionWindow.loadFile(path.join(APP_ROOT, app.isPackaged ? 'dist' : 'public', 'connect.html'));
  connectionWindow.show();
  connectionWindow.focus();
}
app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('com.runway.robot');
  tray = new Tray(nativeImage.createFromPath(logoPath()));
  refreshTray();
  ipcMain.handle('robot:status', () => ({ connected: !!connection && !!heartbeat?.status.connected, serverUrl: readSettings().serverUrl, port: LISTENER_PORT, deviceName: hostname() }));
  ipcMain.handle('robot:connect', async (_event, serverUrl: string) => {
    try { await connectToRunway(serverUrl); return { ok: true }; }
    catch (reason) { return { ok: false, message: reason instanceof Error ? reason.message : 'Could not connect Robot.' }; }
  });
  const savedUrl = readSettings().serverUrl;
  if (savedUrl) {
    try { await connectToRunway(savedUrl); } catch { showConnectionWindow(); }
  } else showConnectionWindow();
});
app.on('window-all-closed', () => { if (isQuitting) app.quit(); });
app.on('before-quit', () => { isQuitting = true; heartbeat?.stop(); listener?.close(); });
