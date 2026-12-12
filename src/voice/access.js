// Who may use /voiceorder.
// - The bot's owner (the Discord account that owns the app, or its team) always may, with no limit.
// - Accounts listed in VOICE_FREE_USER_IDS always may, with no limit.
// - Everyone else needs the subscriber role (given by Patreon) in YOUR server, and is capped per month.
// The role is checked in your server only, so admins of other servers cannot grant themselves access.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROLE_CACHE_MS = 5 * 60 * 1000;

export const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

export class VoiceAccess {
  /**
   * @param {object} opts
   * @param {ReturnType<import('../config.js').loadConfig>['paywall']} opts.paywall
   * @param {string} opts.dataDir
   * @param {(guildId: string, userId: string) => Promise<string[] | null>} [opts.fetchRoles] role ids, or null if not a member
   */
  constructor({ paywall, dataDir, fetchRoles = async () => null }) {
    this.cfg = paywall;
    this.file = path.join(dataDir, 'voice-usage.json');
    this.dataDir = dataDir;
    this.fetchRoles = fetchRoles;
    this.owners = new Set(paywall.freeUserIds);
    this.roleCache = new Map(); // userId -> { roles, at }
    this.usage = null; // { [month]: { [userId]: count } }
    this.writing = Promise.resolve();
  }

  /** Adds the app owner (or every member of the owning team) to the free list. */
  setOwners(ids) {
    for (const id of ids) if (id) this.owners.add(String(id));
  }

  isFree(userId) {
    return this.owners.has(String(userId));
  }

  async load() {
    if (this.usage) return;
    try {
      this.usage = JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      this.usage = {};
    }
  }

  async used(userId, month = monthKey()) {
    await this.load();
    return this.usage[month]?.[userId] ?? 0;
  }

  async hasSubscriberRole(userId) {
    const { guildId, roleId } = this.cfg;
    if (!guildId || !roleId) return false;
    const hit = this.roleCache.get(userId);
    if (hit && Date.now() - hit.at < ROLE_CACHE_MS) return hit.roles.includes(roleId);
    let roles = null;
    try {
      roles = await this.fetchRoles(guildId, userId);
    } catch (err) {
      console.warn(`[paywall] could not read roles for ${userId}: ${err.message}`);
    }
    this.roleCache.set(userId, { roles: roles || [], at: Date.now() });
    return Boolean(roles?.includes(roleId));
  }

  /**
   * @returns {Promise<{ ok: true, unlimited: boolean, remaining: number | null } | { ok: false, reason: 'subscribe' | 'limit', limit?: number }>}
   */
  async check(userId) {
    if (this.isFree(userId)) return { ok: true, unlimited: true, remaining: null };
    if (this.cfg.mode === 'paid' && !(await this.hasSubscriberRole(userId))) return { ok: false, reason: 'subscribe' };
    const limit = this.cfg.monthlyLimit;
    if (limit > 0) {
      const n = await this.used(userId);
      if (n >= limit) return { ok: false, reason: 'limit', limit };
      return { ok: true, unlimited: false, remaining: limit - n };
    }
    return { ok: true, unlimited: true, remaining: null };
  }

  /** Counts one voice order session for the user (free accounts are not counted). */
  async record(userId) {
    if (this.isFree(userId)) return;
    await this.load();
    const m = monthKey();
    this.usage[m] ||= {};
    this.usage[m][userId] = (this.usage[m][userId] || 0) + 1;
    for (const key of Object.keys(this.usage)) if (key < m) delete this.usage[key]; // keep only this month
    const snapshot = JSON.stringify(this.usage);
    this.writing = this.writing.then(async () => {
      await mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, this.file);
    });
    return this.writing;
  }
}
