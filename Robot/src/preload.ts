import { contextBridge, ipcRenderer } from 'electron';
import type { PairingStatus } from './pairing.js';

contextBridge.exposeInMainWorld('robotAPI', {
  connect: (serverUrl: string) => ipcRenderer.invoke('robot:connect', serverUrl) as Promise<{ ok: boolean; message?: string }>,
  status: () => ipcRenderer.invoke('robot:status') as Promise<PairingStatus>,
  onStatus: (callback: (status: PairingStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: PairingStatus) => callback(status);
    ipcRenderer.on('robot:pairing-status', handler);
    return () => ipcRenderer.removeListener('robot:pairing-status', handler);
  },
});
