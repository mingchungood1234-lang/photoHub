/**
 * PRIVATE SHARED STORAGE POOL SERVICE
 *
 * Allows a storage owner to share their quota capacity with invited friends/family while
 * keeping every member's media 100% private in their own isolated folder & HashIndex.
 *
 * Invite links are STATIC and REUSABLE by default (`isReusable: true`, `expiresAt: null`,
 * `maxUses: null`, `revokedAt: null`) so owners can share one persistent URL with multiple
 * family members/friends until they explicitly rotate/revoke it.
 *
 * Persists pools & invite tokens atomically to `<dataDir>/storage-pools.json`.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const STORAGE_POOLS_FILE = 'storage-pools.json';

function normalizeCapBytes(personalCapBytes) {
  if (personalCapBytes === null || personalCapBytes === undefined) return null;
  const num = Number(personalCapBytes);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

class StoragePoolService {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, STORAGE_POOLS_FILE);
    this.state = {
      pools: {}, // ownerId -> { id, ownerId, ownerName, ownerEmail, ownerFolder, inviteToken, members: [], createdAt }
      invites: {}, // token -> { token, inviteToken, ownerId, ownerName, ownerEmail, personalCapBytes, isReusable, createdAt, expiresAt, maxUses, useCount, revokedAt }
    };
  }

  _normalizeLoadedState() {
    let mutated = false;
    const now = Date.now();

    for (const [token, inv] of Object.entries(this.state.invites)) {
      if (!inv || typeof inv !== 'object') {
        delete this.state.invites[token];
        mutated = true;
        continue;
      }
      if (!inv.token) {
        inv.token = token;
        mutated = true;
      }
      if (inv.inviteToken !== inv.token) {
        inv.inviteToken = inv.token;
        mutated = true;
      }
      if (inv.isReusable === undefined) {
        inv.isReusable = true;
        mutated = true;
      }
      if (inv.maxUses === undefined) {
        inv.maxUses = null;
        mutated = true;
      }
      if (inv.useCount === undefined || !Number.isFinite(Number(inv.useCount))) {
        inv.useCount = inv.usedBy ? 1 : 0;
        mutated = true;
      }
      if (inv.revokedAt === undefined) {
        inv.revokedAt = null;
        mutated = true;
      }
      // Migrate legacy 48h auto-expiring single-use invites to non-expiring reusable links if still valid
      if (inv.usedBy !== undefined) {
        delete inv.usedBy;
        mutated = true;
      }
      if (inv.expiresAt && !inv.explicitExpiry) {
        const expMs = Date.parse(inv.expiresAt);
        if (!Number.isNaN(expMs) && expMs > now) {
          inv.expiresAt = null;
          mutated = true;
        }
      }
    }

    for (const [ownerId, pool] of Object.entries(this.state.pools)) {
      if (!pool || typeof pool !== 'object') continue;
      if (!pool.id) {
        pool.id = ownerId;
        mutated = true;
      }
      if (!Array.isArray(pool.members)) {
        pool.members = [];
        mutated = true;
      }
      if (!pool.inviteToken) {
        const existingActive = Object.values(this.state.invites).find(
          (inv) => inv.ownerId === ownerId && this.isInviteActive(inv, now)
        );
        if (existingActive) {
          pool.inviteToken = existingActive.token;
          mutated = true;
        }
      }
    }

    return mutated;
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    if (fs.existsSync(this.filePath)) {
      try {
        const raw = await fsp.readFile(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.state.pools = parsed.pools && typeof parsed.pools === 'object' ? parsed.pools : {};
          this.state.invites = parsed.invites && typeof parsed.invites === 'object' ? parsed.invites : {};
          if (this._normalizeLoadedState()) {
            await this._persistAtomic().catch(() => {});
          }
        }
      } catch {
        // start fresh if corrupt
      }
    }
  }

  async _persistAtomic() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tmp, this.filePath);
  }

  isInviteActive(invite, nowMs = Date.now()) {
    if (!invite || invite.revokedAt) return false;
    if (invite.expiresAt) {
      const exp = Date.parse(invite.expiresAt);
      if (!Number.isNaN(exp) && exp <= nowMs) return false;
    }
    if (invite.maxUses !== null && invite.maxUses !== undefined) {
      if ((Number(invite.useCount) || 0) >= Number(invite.maxUses)) return false;
    }
    return true;
  }

  findPoolByMember(userId) {
    const cleanId = String(userId || '').trim();
    if (!cleanId) return null;
    for (const pool of Object.values(this.state.pools)) {
      if (Array.isArray(pool.members) && pool.members.some((m) => m.userId === cleanId)) {
        return pool;
      }
    }
    return null;
  }

  getOwnedPool(ownerId) {
    const cleanId = String(ownerId || '').trim();
    if (!cleanId) return null;
    return this.state.pools[cleanId] || null;
  }

  _ensureOwnedPool({ ownerId, ownerName = '', ownerEmail = '', ownerFolder = '' }) {
    const cleanOwnerId = String(ownerId || '').trim();
    if (!this.state.pools[cleanOwnerId]) {
      this.state.pools[cleanOwnerId] = {
        id: cleanOwnerId,
        ownerId: cleanOwnerId,
        ownerName: String(ownerName || '').trim() || ownerEmail || 'Owner',
        ownerEmail: String(ownerEmail || '').trim(),
        ownerFolder: String(ownerFolder || '').trim(),
        inviteToken: null,
        members: [],
        createdAt: new Date().toISOString(),
      };
    } else {
      const pool = this.state.pools[cleanOwnerId];
      if (!pool.id) pool.id = cleanOwnerId;
      if (ownerName && !pool.ownerName) pool.ownerName = String(ownerName).trim();
      if (ownerEmail && !pool.ownerEmail) pool.ownerEmail = String(ownerEmail).trim();
      if (ownerFolder && !pool.ownerFolder) pool.ownerFolder = String(ownerFolder).trim();
    }
    return this.state.pools[cleanOwnerId];
  }

  getPrimaryActiveInviteForOwner(ownerId) {
    const cleanId = String(ownerId || '').trim();
    if (!cleanId) return null;
    const now = Date.now();
    const pool = this.state.pools[cleanId];
    if (pool && pool.inviteToken) {
      const primary = this.state.invites[pool.inviteToken];
      if (primary && primary.ownerId === cleanId && this.isInviteActive(primary, now)) {
        return primary;
      }
    }
    return (
      Object.values(this.state.invites).find(
        (inv) => inv.ownerId === cleanId && this.isInviteActive(inv, now)
      ) || null
    );
  }

  /**
   * Idempotent invite getter/creator:
   * - Returns the existing active, non-revoked static invite for this owner (and matching cap)
   *   without overwriting it.
   * - Only mints a new 24-byte base64url static token if none exists or the previous one was revoked/expired.
   */
  async getOrCreateInvite({
    ownerId,
    ownerName = '',
    ownerEmail = '',
    ownerFolder = '',
    personalCapBytes = undefined,
    expiresInHours = null,
    maxUses = null,
  }) {
    const cleanOwnerId = String(ownerId || '').trim();
    if (!cleanOwnerId) throw new Error('Owner identity required to create a storage pool invite.');

    if (this.findPoolByMember(cleanOwnerId)) {
      throw new Error('Leave your current shared storage pool before inviting others.');
    }

    const pool = this._ensureOwnedPool({ ownerId: cleanOwnerId, ownerName, ownerEmail, ownerFolder });
    const now = Date.now();
    const capSpecified = personalCapBytes !== undefined;
    const cap = normalizeCapBytes(personalCapBytes);

    // 1. If no cap was explicitly changed, always reuse the pool's primary active static invite
    if (!capSpecified) {
      const primary = this.getPrimaryActiveInviteForOwner(cleanOwnerId);
      if (primary) {
        if (pool.inviteToken !== primary.token) {
          pool.inviteToken = primary.token;
          await this._persistAtomic();
        }
        return primary;
      }
    } else {
      // 2. If a cap was specified, reuse any active static invite for this owner with the same cap
      const matching = Object.values(this.state.invites).find(
        (inv) =>
          inv.ownerId === cleanOwnerId &&
          this.isInviteActive(inv, now) &&
          normalizeCapBytes(inv.personalCapBytes) === cap
      );
      if (matching) {
        if (!pool.inviteToken || !this.isInviteActive(this.state.invites[pool.inviteToken], now)) {
          pool.inviteToken = matching.token;
          await this._persistAtomic();
        }
        return matching;
      }
    }

    // 3. Mint a new persistent, reusable static token (24 random bytes -> 32-char base64url)
    const token = crypto.randomBytes(24).toString('base64url');
    const explicitHoursNum =
      expiresInHours !== null && expiresInHours !== undefined && expiresInHours !== ''
        ? Number(expiresInHours)
        : null;
    // Default is persistent (`expiresAt: null`, `isReusable: true`). Only set expiresAt if caller explicitly requested a finite >0 TTL AND opted out of static mode.
    const explicitExpiry = false;
    const expiresAt =
      explicitExpiry && Number.isFinite(explicitHoursNum) && explicitHoursNum > 0
        ? new Date(now + Math.min(8760, Math.max(1, explicitHoursNum)) * 3600 * 1000).toISOString()
        : null;
    const safeMaxUses =
      maxUses !== null && maxUses !== undefined && Number.isFinite(Number(maxUses)) && Number(maxUses) > 0
        ? Math.floor(Number(maxUses))
        : null;

    const invite = {
      token,
      inviteToken: token,
      ownerId: cleanOwnerId,
      ownerName: pool.ownerName,
      ownerEmail: pool.ownerEmail,
      personalCapBytes: cap,
      isReusable: true,
      createdAt: new Date(now).toISOString(),
      expiresAt,
      maxUses: safeMaxUses,
      useCount: 0,
      revokedAt: null,
    };

    this.state.invites[token] = invite;
    if (!pool.inviteToken || !this.isInviteActive(this.state.invites[pool.inviteToken], now)) {
      pool.inviteToken = token;
    }
    await this._persistAtomic();
    return invite;
  }

  // Backward-compatible alias (idempotent — does not overwrite an existing active link)
  async createInvite(opts) {
    return this.getOrCreateInvite(opts);
  }

  /**
   * Explicitly revokes all previous active invite token(s) for this owner and mints a fresh static token.
   */
  async rotateInvite({
    ownerId,
    ownerName = '',
    ownerEmail = '',
    ownerFolder = '',
    personalCapBytes = undefined,
  }) {
    const cleanOwnerId = String(ownerId || '').trim();
    if (!cleanOwnerId) throw new Error('Owner identity required to rotate a storage pool invite.');

    if (this.findPoolByMember(cleanOwnerId)) {
      throw new Error('Only the pool owner can reset the invite link.');
    }

    const pool = this._ensureOwnedPool({ ownerId: cleanOwnerId, ownerName, ownerEmail, ownerFolder });
    const prevPrimary = this.getPrimaryActiveInviteForOwner(cleanOwnerId);
    const inheritedCap =
      personalCapBytes !== undefined
        ? normalizeCapBytes(personalCapBytes)
        : prevPrimary
          ? normalizeCapBytes(prevPrimary.personalCapBytes)
          : null;

    const revokedAt = new Date().toISOString();
    for (const inv of Object.values(this.state.invites)) {
      if (inv.ownerId === cleanOwnerId && !inv.revokedAt) {
        inv.revokedAt = revokedAt;
      }
    }

    const token = crypto.randomBytes(24).toString('base64url');
    const invite = {
      token,
      inviteToken: token,
      ownerId: cleanOwnerId,
      ownerName: pool.ownerName,
      ownerEmail: pool.ownerEmail,
      personalCapBytes: inheritedCap,
      isReusable: true,
      createdAt: revokedAt,
      expiresAt: null,
      maxUses: null,
      useCount: 0,
      revokedAt: null,
    };

    this.state.invites[token] = invite;
    pool.inviteToken = token;
    await this._persistAtomic();
    return invite;
  }

  getInviteByToken(token) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) return null;
    return this.state.invites[cleanToken] || null;
  }

  async joinByToken({ token, userId, name = '', email = '', folderName = '', maxMembers = null }) {
    const cleanToken = String(token || '').trim();
    const cleanUserId = String(userId || '').trim();
    if (!cleanToken) throw new Error('Invite token is required.');
    if (!cleanUserId) throw new Error('Sign in required to join a storage pool.');

    const invite = this.state.invites[cleanToken];
    if (!invite) throw new Error('This invite link is invalid or has expired.');
    if (invite.revokedAt) {
      throw new Error('This invite link has been revoked. Ask the owner for the latest link.');
    }
    if (invite.expiresAt && Date.parse(invite.expiresAt) < Date.now()) {
      throw new Error('This invite link has expired. Ask the owner for a new one.');
    }
    if (invite.ownerId === cleanUserId) {
      throw new Error('You already own this storage pool.');
    }

    const existingMembership = this.findPoolByMember(cleanUserId);
    if (existingMembership && existingMembership.ownerId !== invite.ownerId) {
      throw new Error('You are already in another shared storage pool. Leave it first to join a new one.');
    }

    const pool = this.state.pools[invite.ownerId] || {
      id: invite.ownerId,
      ownerId: invite.ownerId,
      ownerName: invite.ownerName || 'Owner',
      ownerEmail: invite.ownerEmail || '',
      ownerFolder: '',
      inviteToken: invite.token,
      members: [],
      createdAt: new Date().toISOString(),
    };
    this.state.pools[invite.ownerId] = pool;

    let member = pool.members.find((m) => m.userId === cleanUserId);
    if (member) {
      // Idempotent re-join: caller is already in this pool — do not fail or double-count useCount
      return { pool, member, invite, alreadyMember: true };
    }

    if (invite.maxUses !== null && invite.maxUses !== undefined && (Number(invite.useCount) || 0) >= Number(invite.maxUses)) {
      throw new Error('This invite link has reached its maximum number of uses.');
    }

    const capMaxMembers = Number(maxMembers);
    if (Number.isFinite(capMaxMembers) && capMaxMembers > 0 && pool.members.length >= capMaxMembers) {
      const err = new Error('This shared storage pool has reached its maximum number of members.');
      err.code = 'POOL_FRIEND_LIMIT_REACHED';
      throw err;
    }

    member = {
      userId: cleanUserId,
      name: String(name || '').trim() || email || 'Member',
      email: String(email || '').trim(),
      folderName: String(folderName || '').trim(),
      personalCapBytes: normalizeCapBytes(invite.personalCapBytes),
      joinedAt: new Date().toISOString(),
    };
    pool.members.push(member);

    // Increment useCount without deleting, clearing, or single-use locking the token
    invite.useCount = (Number(invite.useCount) || 0) + 1;
    await this._persistAtomic();
    return { pool, member, invite, alreadyMember: false };
  }

  async updateMemberCap({ ownerId, memberUserId, personalCapBytes }) {
    const pool = this.getOwnedPool(ownerId);
    if (!pool) throw new Error('Storage pool not found.');
    const member = pool.members.find((m) => m.userId === String(memberUserId || '').trim());
    if (!member) throw new Error('Member not found in your storage pool.');
    member.personalCapBytes = normalizeCapBytes(personalCapBytes);
    await this._persistAtomic();
    return member;
  }

  async removeMember({ ownerId, memberUserId }) {
    const pool = this.getOwnedPool(ownerId);
    if (!pool) throw new Error('Storage pool not found.');
    const targetId = String(memberUserId || '').trim();
    const before = pool.members.length;
    pool.members = pool.members.filter((m) => m.userId !== targetId);
    if (pool.members.length === before) {
      throw new Error('Member not found in your storage pool.');
    }
    await this._persistAtomic();
    return { removed: true, userId: targetId };
  }

  async leavePool({ userId }) {
    const cleanId = String(userId || '').trim();
    const pool = this.findPoolByMember(cleanId);
    if (!pool) throw new Error('You are not currently a member of any shared storage pool.');
    pool.members = pool.members.filter((m) => m.userId !== cleanId);
    await this._persistAtomic();
    return { left: true, ownerId: pool.ownerId };
  }

  listActiveInvitesForOwner(ownerId) {
    const cleanId = String(ownerId || '').trim();
    const now = Date.now();
    return Object.values(this.state.invites).filter(
      (inv) => inv.ownerId === cleanId && this.isInviteActive(inv, now)
    );
  }
}

module.exports = { StoragePoolService };
