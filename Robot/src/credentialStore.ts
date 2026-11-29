import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PrivateRecord } from './pairing.js';

type Encryption = { isEncryptionAvailable: () => boolean; getSelectedStorageBackend?: () => string; encryptString: (value: string) => Buffer; decryptString: (value: Buffer) => string };
export function encryptedStore(file: string, encryption: Encryption, platform = process.platform) {
  function available() {
    if (!encryption.isEncryptionAvailable() || (platform === 'linux' && encryption.getSelectedStorageBackend?.() === 'basic_text')) throw new Error('OS credential encryption is unavailable.');
  }
  function read(): Record<string, string> {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid credential store.');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new Error('Stored credentials could not be read. Existing credentials were preserved.');
    }
  }
  return {
    load(server: string): PrivateRecord | null {
      available();
      const encrypted = read()[server];
      if (!encrypted) return null;
      const value = JSON.parse(encryption.decryptString(Buffer.from(encrypted, 'base64'))) as PrivateRecord;
      if (!value || typeof value.deviceName !== 'string' || (value.apiKey && typeof value.apiKey !== 'string')) throw new Error('Stored credentials are invalid.');
      return value;
    },
    save(server: string, record: PrivateRecord) {
      available();
      const records = read();
      records[server] = encryption.encryptString(JSON.stringify(record)).toString('base64');
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(records), 'utf8'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      // Failed writes leave the original intact. Private temporary files are retained
      // for recovery rather than replacing a valid credential with incomplete data.
      fs.renameSync(tmp, file);
    },
  };
}
