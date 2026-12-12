// Stores one Careem token set per Discord user, encrypted at rest with AES-256-GCM.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class TokenStore {
  /**
   * @param {{ dataDir: string, encryptionKey: string }} opts
   *   encryptionKey: 32 bytes, base64. When empty (sandbox mode) a random key is used and tokens live only until restart.
   */
  constructor({ dataDir, encryptionKey }) {
    this.file = path.join(dataDir, 'tokens.json');
    this.dataDir = dataDir;
    const key = encryptionKey ? Buffer.from(encryptionKey, 'base64') : null;
    this.persist = Boolean(key && key.length === 32);
    this.key = this.persist ? key : randomBytes(32);
    this.records = null; // userId -> encrypted record
    this.writing = Promise.resolve();
  }

  async load() {
    if (this.records) return;
    this.records = {};
    if (!this.persist) return;
    try {
      this.records = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  encrypt(obj) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
    return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  }

  decrypt(rec) {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(rec.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(rec.tag, 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(rec.data, 'base64')), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  }

  async get(userId) {
    await this.load();
    const rec = this.records[userId];
    if (!rec) return null;
    try {
      return this.decrypt(rec);
    } catch {
      return null; // key changed or record corrupted: treat as not linked
    }
  }

  async set(userId, tokens) {
    await this.load();
    this.records[userId] = this.encrypt(tokens);
    await this.flush();
  }

  async delete(userId) {
    await this.load();
    const existed = Boolean(this.records[userId]);
    delete this.records[userId];
    await this.flush();
    return existed;
  }

  async flush() {
    if (!this.persist) return;
    const snapshot = JSON.stringify(this.records);
    this.writing = this.writing.then(async () => {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    return this.writing;
  }
}
