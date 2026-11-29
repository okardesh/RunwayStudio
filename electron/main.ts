import { app, BrowserWindow, Menu, ipcMain, desktopCapturer, dialog, safeStorage } from 'electron'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import { robotLaunchCommand } from './robotLauncher.js'
import { spawn, execFile } from 'node:child_process'
import { executeActivity } from './automation/index.js'
import { pickDesktopElement } from './automation/picker.js'

const _require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const APP_ROOT = path.join(__dirname, '..')
process.env.APP_ROOT = APP_ROOT

export const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const RENDERER_DIST = path.join(APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(APP_ROOT, 'public')
  : RENDERER_DIST

let win: BrowserWindow | null = null

type StoredCredentials = Record<string, string>

function credentialsPath() {
  return path.join(app.getPath('userData'), 'runway-studio-credentials.json')
}

function readCredentials(): StoredCredentials {
  try { return JSON.parse(fs.readFileSync(credentialsPath(), 'utf8')) as StoredCredentials }
  catch { return {} }
}

function writeCredentials(credentials: StoredCredentials) {
  fs.writeFileSync(credentialsPath(), JSON.stringify(credentials), { encoding: 'utf8', mode: 0o600 })
}
function logoPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'logo.png')
    : path.join(APP_ROOT, 'public', 'logo.png')
}

function createWindow() {
  // Remove the default native menu bar — the app has its own toolbar
  Menu.setApplicationMenu(null)

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#1E1F2E',
    title: 'Runway Studio',
    icon: logoPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,       // required for the Element Recorder
    },
  })

  win.maximize()

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

app.whenReady().then(() => {
  ipcMain.handle('runway:open-robot-pairing', async (event, serverUrl: string) => {
    if (event.sender !== win?.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('Untrusted Studio window.');
    if (typeof serverUrl !== 'string' || serverUrl.length > 2048) return { ok: false, message: 'Enter a valid Runway server address.' };
    try {
      const command = robotLaunchCommand(serverUrl, app.isPackaged, process.execPath, APP_ROOT);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(command.executable, command.args, { detached: true, stdio: 'ignore', shell: false });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Could not open Robot. Start Robot from the Runway menu.' };
    }
  });
  ipcMain.handle('runway:get-api-key', (_event, serverUrl: string) => {
    if (!safeStorage.isEncryptionAvailable()) return null;
    const encrypted = readCredentials()[serverUrl];
    if (!encrypted) return null;
    try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')); }
    catch { return null; }
  });

  ipcMain.handle('runway:store-api-key', (_event, serverUrl: string, apiKey: string) => {
    if (!safeStorage.isEncryptionAvailable()) return false;
    const credentials = readCredentials();
    credentials[serverUrl] = safeStorage.encryptString(apiKey).toString('base64');
    writeCredentials(credentials);
    return true;
  });

  ipcMain.handle('runway:delete-api-key', (_event, serverUrl: string) => {
    const credentials = readCredentials();
    if (!(serverUrl in credentials)) return;
    delete credentials[serverUrl];
    writeCredentials(credentials);
  });

  ipcMain.handle('runway:publish-workflow', async (_event, request: { url: string; apiKey: string; tenantId: string; payload: unknown }) => {
    try {
      const response = await fetch(request.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': request.apiKey,
          'X-Tenant-Id': request.tenantId,
        },
        body: JSON.stringify(request.payload),
      });
      return { networkError: false, status: response.status, body: await response.text() };
    } catch {
      return { networkError: true, status: 0, body: '' };
    }
  });

  // Handle all automation activity execution requests from the renderer
  ipcMain.handle('automation:execute', async (_e, id: string, props: Record<string, unknown>) =>
    executeActivity(id, props)
  );

  // Return all open windows with title and base64 thumbnail for the Indicate modal
  ipcMain.handle('get-open-windows', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: 160, height: 100 },
      fetchWindowIcons: true,
    });
    return sources
      .filter((s) => s.name && s.name !== 'Entire Screen' && !s.name.startsWith('Screen '))
      .map((s) => ({
        id: s.id,
        name: s.name,
        thumbnail: s.thumbnail.toDataURL(),
        appIcon: s.appIcon ? s.appIcon.toDataURL() : null,
      }));
  });

  // Point-and-click desktop element picker — minimizes the app so the target
  // window is reachable, then restores it once an element is captured/cancelled.
  ipcMain.handle('pick-desktop-element', async (_e, windowTitle?: string) => {
    win?.minimize();
    try {
      return await pickDesktopElement(windowTitle ?? '');
    } finally {
      win?.restore();
      win?.focus();
    }
  });

  // Save: writes straight to an already-known path (repeat saves overwrite in place);
  // with no path yet, prompts once via a native Save dialog and remembers the choice.
  ipcMain.handle('save-workflow', async (_e, content: string, existingPath: string | null, defaultName: string) => {
    let targetPath = existingPath;
    if (!targetPath) {
      const result = await dialog.showSaveDialog(win!, {
        defaultPath: defaultName,
        filters: [{ name: 'RPA Workflow', extensions: ['json'] }],
      });
      if (result.canceled || !result.filePath) return { cancelled: true };
      targetPath = result.filePath;
    }
    fs.writeFileSync(targetPath, content, { encoding: 'utf8' });
    return { path: targetPath };
  });

  ipcMain.handle('open-workflow', async () => {
    const result = await dialog.showOpenDialog(win!, {
      filters: [{ name: 'RPA Workflow', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return { cancelled: true };
    const filePath = result.filePaths[0];
    const content = fs.readFileSync(filePath, { encoding: 'utf8' });
    return { path: filePath, content };
  });

  // Populate the type browser from the installed .NET runtime. The renderer
  // still has a built-in catalog for browser-preview mode and query failures.
  ipcMain.handle('get-dotnet-types', () => new Promise<string[]>((resolve) => {
    const script = [
      "$root = Join-Path $env:ProgramFiles 'dotnet\\shared\\Microsoft.NETCore.App'",
      "$runtime = Get-ChildItem $root -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1",
      "if (-not $runtime) { '[]'; exit }",
      "$types = foreach ($dll in Get-ChildItem $runtime.FullName -Filter *.dll) { try { [Reflection.Assembly]::LoadFrom($dll.FullName).GetExportedTypes() | ForEach-Object { $_.FullName } } catch {} }",
      "$types | Where-Object { $_ } | Sort-Object -Unique | ConvertTo-Json -Compress",
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error || !stdout.trim()) { resolve([]); return; }
      try {
        const parsed = JSON.parse(stdout) as string | string[];
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch {
        resolve([]);
      }
    });
  }));

  createWindow();
})
