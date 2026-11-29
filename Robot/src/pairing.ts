import { normalizeServerUrl, postJson, RequestError } from './protocol.js';

export type PendingClaim = { pairingId: string; claimToken: string; code: string; expiresAt: number; interval: number; deviceName: string; listenerUrl: string };
export type PrivateRecord = { deviceName: string; apiKey?: string; pending?: PendingClaim };
export type PairingStatus = { state: 'idle' | 'waiting' | 'saving' | 'connected' | 'error'; serverUrl?: string; deviceName?: string; listenerUrl?: string; code?: string; expiresAt?: number; message?: string };
type Dependencies = {
  load: (server: string) => PrivateRecord | null;
  save: (server: string, record: PrivateRecord) => void;
  deviceName: () => string;
  listenerUrl: () => string;
  ready: (server: string, key: string, device: string) => Promise<void>;
  changed?: (status: PairingStatus) => void;
  now?: () => number;
  request?: typeof postJson;
};

export class PairingClient {
  private status: PairingStatus = { state: 'idle' };
  private claim: PendingClaim | null = null;
  private server = '';
  private controller: AbortController | null = null;
  private busy = false;
  private nextPoll = 0;
  private connectedKey = '';
  private device = '';
  constructor(private readonly deps: Dependencies) {}
  snapshot() { return { ...this.status }; } // Explicit allowlist: never expose private record/claim/key.
  private publish(status: PairingStatus) { this.status = status; this.deps.changed?.(this.snapshot()); }
  private now() { return (this.deps.now || Date.now)(); }
  private request: typeof postJson = (...args) => (this.deps.request || postJson)(...args);

  async start(input: string) {
    if (this.busy) throw new Error('A connection attempt is already in progress.');
    const server = normalizeServerUrl(input);
    if (this.connectedKey) {
      if (server !== this.server) throw new Error('Quit Robot before connecting to a different server.');
      if (this.status.state === 'connected') return this.snapshot();
    }
    this.controller?.abort();
    this.controller = new AbortController();
    this.busy = true;
    try {
      if (this.server !== server) this.claim = null;
      this.server = server;
      const saved = this.deps.load(server);
      this.device = saved?.deviceName || this.deps.deviceName();
      this.claim = this.claim?.expiresAt && this.claim.expiresAt > this.now() ? this.claim : null;
      if (saved?.apiKey) {
        await this.connect(saved.apiKey);
        return this.snapshot();
      }
      this.claim ||= saved?.pending && saved.pending.expiresAt > this.now() ? saved.pending : null;
      if (!this.claim) {
        const listenerUrl = this.deps.listenerUrl();
        const data = await this.request(server, '/api/pairing/start', { deviceName: this.device, organizationId: 'default', listenerUrl }, undefined, this.controller.signal);
        if (typeof data.pairingId !== 'string' || !/^[a-f0-9]{32}$/.test(data.pairingId) || typeof data.claimToken !== 'string' || data.claimToken.length < 40 || !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(data.code) || !Number.isFinite(data.expiresAt) || data.expiresAt <= this.now() || data.expiresAt > this.now() + 610_000) {
          throw new Error('Runway returned invalid pairing details.');
        }
        this.claim = { pairingId: data.pairingId, claimToken: data.claimToken, code: data.code, expiresAt: data.expiresAt, interval: Math.max(5, Number(data.interval) || 5), deviceName: this.device, listenerUrl };
      }
      // Preserve the proof through storage failures and restart, before showing a code.
      this.deps.save(server, { deviceName: this.device, pending: this.claim });
      this.nextPoll = this.now() + this.claim.interval * 1000;
      this.showWaiting();
      return this.snapshot();
    } catch (error) {
      this.publish({ state: 'error', serverUrl: server, message: error instanceof RequestError ? error.message : 'Could not connect or securely save pairing details. Retry; existing credentials were preserved.' });
      throw error;
    } finally { this.busy = false; }
  }

  private showWaiting() {
    if (!this.claim) return;
    this.publish({ state: 'waiting', serverUrl: this.server, deviceName: this.claim.deviceName, listenerUrl: this.claim.listenerUrl, code: this.claim.code, expiresAt: this.claim.expiresAt });
  }

  async tick() {
    if (!this.claim || this.busy || this.connectedKey || this.status.state !== 'waiting' || this.now() < this.nextPoll) return;
    if (this.claim.expiresAt <= this.now()) {
      this.publish({ state: 'error', message: 'Pairing code expired. Request a new code.' });
      return;
    }
    this.busy = true;
    this.nextPoll = this.now() + this.claim.interval * 1000;
    try {
      const data = await this.request(this.server, '/api/pairing/poll', { pairingId: this.claim.pairingId, claimToken: this.claim.claimToken }, undefined, this.controller?.signal);
      if (data.status === 'pending') return;
      if (data.status !== 'paired' || typeof data.apiKey !== 'string' || data.apiKey.length < 40 || data.deviceName !== this.claim.deviceName || data.organizationId !== 'default') throw new Error('Invalid claim result.');
      this.publish({ state: 'saving', serverUrl: this.server });
      // Never forget the proof or mark connected until the issued key is durable.
      this.deps.save(this.server, { deviceName: this.claim.deviceName, apiKey: data.apiKey });
      await this.connect(data.apiKey);
      this.claim = null;
    } catch (error) {
      if (error instanceof RequestError && error.status === 429) {
        this.nextPoll = this.now() + Math.max(this.claim?.interval || 5, error.retryAfter) * 1000;
      } else if (error instanceof RequestError && [400, 401, 403, 404, 409].includes(error.status)) {
        this.publish({ state: 'error', message: error.message });
      } else {
        // A lost response or OS storage failure is retried with the same proof.
        this.showWaiting();
        this.publish({ ...this.status, message: 'Connection or secure storage is unavailable. Retrying this code; do not approve a new one.' });
      }
    } finally { this.busy = false; }
  }

  private async connect(key: string) {
    const listenerUrl = this.deps.listenerUrl();
    await this.request(this.server, '/api/license/register', { organizationId: 'default', clientType: 'robot', deviceName: this.device, listenerUrl, consume: true }, key, this.controller?.signal);
    await this.deps.ready(this.server, key, this.device);
    this.connectedKey = key;
    this.publish({ state: 'connected', serverUrl: this.server, deviceName: this.device, listenerUrl });
  }

  async heartbeat() {
    if (!this.connectedKey || this.busy) return;
    this.busy = true;
    try {
      await this.request(this.server, '/api/license/heartbeat', { organizationId: 'default', clientType: 'robot', deviceName: this.device, listenerUrl: this.deps.listenerUrl() }, this.connectedKey, this.controller?.signal);
      if (this.status.state !== 'connected') this.publish({ state: 'connected', serverUrl: this.server, deviceName: this.device, listenerUrl: this.deps.listenerUrl() });
    } catch {
      this.publish({ state: 'error', serverUrl: this.server, message: 'Robot could not renew its seat. Check Runway and reconnect; its stored key is preserved.' });
    } finally { this.busy = false; }
  }

  stop() { this.controller?.abort(); }
}
