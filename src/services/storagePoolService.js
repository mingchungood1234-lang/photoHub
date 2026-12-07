/**
 * PRIVATE SHARED STORAGE POOL SERVICE
 *
 * Allows a storage owner to share their quota capacity with invited friends/family while
 * keeping every member's media 100% private in their own isolated folder & HashIndex.
 * Persists pools & invite tokens atomically to `<dataDir>/storage-pools.json`.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const STORAGE_POOLS_FILE = 'storage-pools.json';

class StoragePoolService {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, STORAGE_POOLS_FILE);
    this.state = {
      pools: {}, // ownerId -> { ownerId, ownerName, ownerEmail, ownerFolder, members: [] }
      invites: {}, // token -> { token, ownerId, ownerName, ownerEmail, personalCapBytes, createdAt, expiresAt, usedBy }
    };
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

  async createInvite({ ownerId, ownerName = '', ownerEmail = '', ownerFolder = '', personalCapBytes = null, expiresInHours = 48 }) {
    const cleanOwnerId = String(ownerId || '').trim();
    if (!cleanOwnerId) throw new Error('Owner identity required to create a storage pool invite.');

    if (this.findPoolByMember(cleanOwnerId)) {
      throw new Error('Leave your current shared storage pool before inviting others.');
    }

    if (!this.state.pools[cleanOwnerId]) {
      this.state.pools[cleanOwnerId] = {
        ownerId: cleanOwnerId,
        ownerName: String(ownerName || '').trim() || ownerEmail || 'Owner',
        ownerEmail: String(ownerEmail || '').trim(),
        ownerFolder: String(ownerFolder || '').trim(),
        members: [],
        createdAt: new Date().toISOString(),
      };
    }

    const cap =
      personalCapBytes !== null && personalCapBytes !== undefined && Number(personalCapBytes) > 0
        ? Math.round(Number(personalCapBytes))
        : null;
    const hours = Math.min(168, Math.max(1, Number(expiresInHours) || 48));
    const token = crypto.randomBytes(20).toString('base64url');
    const now = Date.now();
    const expiresAt = new Date(now + hours * 3600 * 1000).toISOString();

    const invite = {
      token,
      ownerId: cleanOwnerId,
      ownerName: this.state.pools[cleanOwnerId].ownerName,
      ownerEmail: this.state.pools[cleanOwnerId].ownerEmail,
      personalCapBytes: cap,
      createdAt: new Date(now).toISOString(),
      expiresAt,
      usedBy: null,
    };

    this.state.invites[token] = invite;
    await this._persistAtomic();
    return invite;
  }

  getInviteByToken(token) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) return null;
    return this.state.invites[cleanToken] || null;
  }

  async joinByToken({ token, userId, name = '', email = '', folderName = '' }) {
    const cleanToken = String(token || '').trim();
    const cleanUserId = String(userId || '').trim();
    if (!cleanToken) throw new Error('Invite token is required.');
    if (!cleanUserId) throw new Error('Sign in required to join a storage pool.');

    const invite = this.state.invites[cleanToken];
    if (!invite) throw new Error('This invite link is invalid or has expired.');
    if (invite.usedBy && invite.usedBy !== cleanUserId) {
      throw new Error('This invite link has already been used.');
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
      ownerId: invite.ownerId,
      ownerName: invite.ownerName || 'Owner',
      ownerEmail: invite.ownerEmail || '',
      ownerFolder: '',
      members: [],
      createdAt: new Date().toISOString(),
    };
    this.state.pools[invite.ownerId] = pool;

    let member = pool.members.find((m) => m.userId === cleanUserId);
    if (!member) {
      member = {
        userId: cleanUserId,
        name: String(name || '').trim() || email || 'Member',
        email: String(email || '').trim(),
        folderName: String(folderName || '').trim(),
        personalCapBytes: invite.personalCapBytes,
        joinedAt: new Date().toISOString(),
      };
      pool.members.push(member);
    } else {
      member.personalCapBytes = invite.personalCapBytes;
    }

    invite.usedBy = cleanUserId;
    await this._persistAtomic();
    return { pool, member, invite };
  }

  async updateMemberCap({ ownerId, memberUserId, personalCapBytes }) {
    const pool = this.getOwnedPool(ownerId);
    if (!pool) throw new Error('Storage pool not found.');
    const member = pool.members.find((m) => m.userId === String(memberUserId || '').trim());
    if (!member) throw new Error('Member not found in your storage pool.');
    member.personalCapBytes =
      personalCapBytes !== null && personalCapBytes !== undefined && Number(personalCapBytes) > 0
        ? Math.round(Number(personalCapBytes))
        : null;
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
      (inv) =>
        inv.ownerId === cleanId &&
        !inv.usedBy &&
        (!inv.expiresAt || Date.parse(inv.expiresAt) > now)
    );
  }
}

module.exports = { StoragePoolService };
