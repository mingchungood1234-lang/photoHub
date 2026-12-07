/**
 * PRIVATE SHARED STORAGE POOL CONTROLLER
 *
 * Exposes `/api/storage-pool` endpoints for owners and invited members.
 * Only storage capacity is shared; every member's photos remain 100% private.
 */

const { canUseHomeNode } = require('../config/env');

function createStoragePoolController({ config, storagePoolService, contextService, userDirectory }) {
  const maxFriends = Math.max(1, Number(config && config.maxStoragePoolFriends) || 5);

  function resolveCallerIdentity(req) {
    const uc = req.userContext || {};
    const sub = uc.sub || uc.userSub || '';
    const emailRaw = uc.email || uc.userEmail || '';
    const userId = String(sub || emailRaw || uc.folderName || 'default').trim();
    const userRec =
      (sub && userDirectory && userDirectory.getBySub(sub)) ||
      (emailRaw && userDirectory && userDirectory.getByEmail(emailRaw)) ||
      null;
    const displayName =
      (userRec && userRec.name) ||
      uc.name ||
      uc.userName ||
      emailRaw ||
      uc.folderName ||
      'User';
    return {
      userId,
      name: displayName,
      displayName,
      email: (userRec && userRec.email) || emailRaw || '',
      folderName: uc.folderName || '',
      apiKey: uc.apiKey || null,
    };
  }

  async function resolveUserUsageBytes(folderName) {
    if (!folderName) {
      const usage = contextService.defaultHashIndex.getStorageUsage();
      return Math.max(0, Number(usage.usedBytes) || 0);
    }
    const ctx = await contextService.getOrCreateFolderContext(folderName);
    const usage = ctx.hashIndex.getStorageUsage();
    return Math.max(0, Number(usage.usedBytes) || 0);
  }

  function resolveEffectiveUserQuota(userId, email, folderName, apiKey = null) {
    // Use the exact same quota source of truth as GET /api/whoami, GET /api/me, and Plan & Storage.
    if (contextService && typeof contextService.getQuotaBytesForContext === 'function') {
      const resolved = contextService.getQuotaBytesForContext({
        sub: userId || null,
        email: email || null,
        folderName: folderName || null,
        apiKey: apiKey || null,
      });
      if (Number.isFinite(resolved) && resolved > 0) {
        return Math.floor(resolved);
      }
    }
    const userRec =
      (userId && userDirectory && userDirectory.getBySub(userId)) ||
      (email && userDirectory && userDirectory.getByEmail(email)) ||
      null;
    if (userRec && userRec.quotaBytesOverride !== undefined && userRec.quotaBytesOverride !== null && Number(userRec.quotaBytesOverride) > 0) {
      return Number(userRec.quotaBytesOverride);
    }
    if (userRec && userRec.quotaBytes && Number(userRec.quotaBytes) > 0) {
      return Number(userRec.quotaBytes);
    }
    if (config.defaultQuotaBytes && config.defaultQuotaBytes > 0) {
      return config.defaultQuotaBytes;
    }
    if (config.freeTierQuotaBytes && config.freeTierQuotaBytes > 0) {
      return config.freeTierQuotaBytes;
    }
    return 0;
  }

  async function buildPoolPayload(caller) {
    const memberPool = storagePoolService.findPoolByMember(caller.userId);
    const ownedPool = storagePoolService.getOwnedPool(caller.userId);
    const activePool = memberPool || ownedPool;

    if (!activePool) {
      const selfUsedBytes = await resolveUserUsageBytes(caller.folderName);
      const totalQuotaBytes = resolveEffectiveUserQuota(caller.userId, caller.email, caller.folderName, caller.apiKey);
      const poolUsedBytes = selfUsedBytes;
      const poolFreeBytes = Math.max(0, totalQuotaBytes - poolUsedBytes);
      const maxAllocatableCapBytes = Math.max(0, totalQuotaBytes - selfUsedBytes);
      return {
        role: 'owner',
        ownerId: caller.userId,
        ownerName: caller.displayName,
        ownerEmail: caller.email,
        totalQuotaBytes,
        selfUsedBytes,
        othersUsedBytes: 0,
        poolUsedBytes,
        poolFreeBytes,
        maxAllocatableCapBytes,
        friendCount: 0,
        maxFriends,
        remainingFriendSlots: maxFriends,
        // Legacy aliases kept for backwards compatibility
        totalUsedBytes: poolUsedBytes,
        yourUsedBytes: selfUsedBytes,
        otherMembersUsedBytes: 0,
        personalCapBytes: null,
        members: [],
        activeInvites: storagePoolService.listActiveInvitesForOwner(caller.userId),
      };
    }

    const isOwner = activePool.ownerId === caller.userId;
    const ownerUsed = await resolveUserUsageBytes(activePool.ownerFolder || (isOwner ? caller.folderName : ''));
    const totalQuotaBytes = resolveEffectiveUserQuota(
      activePool.ownerId,
      activePool.ownerEmail,
      activePool.ownerFolder,
      isOwner ? caller.apiKey : null
    );

    let totalMembersUsed = 0;
    const membersOut = [];
    for (const m of activePool.members || []) {
      const mUsed = await resolveUserUsageBytes(m.folderName);
      totalMembersUsed += mUsed;
      membersOut.push({
        userId: m.userId,
        displayName: m.name || m.email || 'Member',
        name: m.name || m.email || 'Member',
        email: m.email || '',
        usedBytes: mUsed,
        personalCapBytes: m.personalCapBytes ?? null,
        joinedAt: m.joinedAt,
      });
    }

    const poolUsedBytes = ownerUsed + totalMembersUsed;
    const selfMember = membersOut.find((m) => m.userId === caller.userId) || null;
    const selfUsedBytes = isOwner ? ownerUsed : (selfMember ? selfMember.usedBytes : 0);
    const othersUsedBytes = Math.max(0, poolUsedBytes - selfUsedBytes);
    const poolFreeBytes = Math.max(0, totalQuotaBytes - poolUsedBytes);
    const maxAllocatableCapBytes = Math.max(0, totalQuotaBytes - selfUsedBytes);
    const friendCount = membersOut.length;
    const remainingFriendSlots = Math.max(0, maxFriends - friendCount);

    // Privacy gate: for role === 'member', NEVER return members array or other users' emails/names!
    if (!isOwner) {
      return {
        role: 'member',
        totalQuotaBytes,
        selfUsedBytes,
        othersUsedBytes,
        poolUsedBytes,
        poolFreeBytes,
        maxAllocatableCapBytes,
        friendCount,
        maxFriends,
        remainingFriendSlots,
        totalUsedBytes: poolUsedBytes,
        yourUsedBytes: selfUsedBytes,
        otherMembersUsedBytes: othersUsedBytes,
        personalCapBytes: selfMember ? selfMember.personalCapBytes : null,
      };
    }

    return {
      role: 'owner',
      ownerId: activePool.ownerId,
      ownerName: activePool.ownerName,
      ownerEmail: activePool.ownerEmail,
      totalQuotaBytes,
      selfUsedBytes,
      othersUsedBytes,
      poolUsedBytes,
      poolFreeBytes,
      maxAllocatableCapBytes,
      friendCount,
      maxFriends,
      remainingFriendSlots,
      totalUsedBytes: poolUsedBytes,
      yourUsedBytes: selfUsedBytes,
      otherMembersUsedBytes: othersUsedBytes,
      personalCapBytes: null,
      members: membersOut,
      activeInvites: storagePoolService.listActiveInvitesForOwner(caller.userId),
    };
  }

  return {
    async getStoragePool(req, res) {
      try {
        const caller = resolveCallerIdentity(req);
        const pool = await buildPoolPayload(caller);
        return res.json({ success: true, pool });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async createInvite(req, res) {
      try {
        const caller = resolveCallerIdentity(req);
        const callerUser = {
          id: caller.userId,
          sub: caller.userId,
          email: caller.email,
          folderName: caller.folderName,
        };
        if (config && config.blockHomeNodePoolSharing && canUseHomeNode(callerUser, config)) {
          return res.status(403).json({
            success: false,
            error: 'ADMIN_ONLY_STORAGE_NODE',
            message: 'You cannot share an admin-only storage node pool.',
          });
        }
        const body = req.body || {};
        const livePool = await buildPoolPayload(caller);
        if (livePool.role === 'owner' && livePool.remainingFriendSlots <= 0) {
          return res.status(400).json({
            success: false,
            error: 'POOL_FRIEND_LIMIT_REACHED',
            maxFriends: livePool.maxFriends,
          });
        }
        const hasCap = body.personalCapBytes !== null && body.personalCapBytes !== undefined;
        let validatedCap = null;
        if (hasCap) {
          const cap = Number(body.personalCapBytes);
          const maxAllowedBytes = livePool.poolFreeBytes;
          if (!Number.isFinite(cap) || cap <= 0 || cap > maxAllowedBytes) {
            return res.status(400).json({
              success: false,
              error: 'CAP_EXCEEDS_AVAILABLE_STORAGE',
              maxAllowedBytes,
            });
          }
          validatedCap = Math.round(cap);
        }

        const invite = await storagePoolService.createInvite({
          ownerId: caller.userId,
          ownerName: caller.displayName,
          ownerEmail: caller.email,
          ownerFolder: caller.folderName,
          personalCapBytes: validatedCap,
          expiresInHours: body.expiresInHours ?? 48,
        });
        const baseUrl = (config.clientGatewayUrl || config.publicUrl || 'https://page.mingchun.us.ci').replace(/\/+$/, '');
        return res.json({
          success: true,
          invite: {
            ...invite,
            shareUrl: `${baseUrl}/join-storage?token=${encodeURIComponent(invite.token)}`,
          },
        });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
      }
    },

    async joinPool(req, res) {
      try {
        const caller = resolveCallerIdentity(req);
        const token = String((req.body && req.body.token) || '').trim();

        // Guard: non-home-node users cannot join a pool owned by an admin-only Home Storage Node account.
        // Checked BEFORE joinByToken so the invite token is NOT consumed and the user is NOT added.
        const invitePreview =
          typeof storagePoolService.getInviteByToken === 'function'
            ? storagePoolService.getInviteByToken(token)
            : null;
        if (invitePreview) {
          const ownedPool = storagePoolService.getOwnedPool(invitePreview.ownerId);
          const ownerRec =
            (invitePreview.ownerId && userDirectory && userDirectory.getBySub(invitePreview.ownerId)) ||
            (invitePreview.ownerEmail && userDirectory && userDirectory.getByEmail(invitePreview.ownerEmail)) ||
            null;
          const poolOwner = {
            id: invitePreview.ownerId,
            sub: invitePreview.ownerId,
            email:
              (ownerRec && ownerRec.email) ||
              (ownedPool && ownedPool.ownerEmail) ||
              invitePreview.ownerEmail ||
              '',
            folderName: (ownedPool && ownedPool.ownerFolder) || '',
          };
          const callerUser = {
            id: caller.userId,
            sub: caller.userId,
            email: caller.email,
            folderName: caller.folderName,
          };
          if (canUseHomeNode(poolOwner, config) && !canUseHomeNode(callerUser, config)) {
            return res.status(403).json({
              success: false,
              error: 'ADMIN_ONLY_STORAGE_NODE',
              message: 'You cannot access admin-only storage node.',
            });
          }
        }

        const oldQuotaBytes = resolveEffectiveUserQuota(caller.userId, caller.email, caller.folderName);

        const { pool: rawPool, member } = await storagePoolService.joinByToken({
          token,
          userId: caller.userId,
          name: caller.displayName,
          email: caller.email,
          folderName: caller.folderName,
        });

        const ownerQuotaBytes = resolveEffectiveUserQuota(rawPool.ownerId, rawPool.ownerEmail, rawPool.ownerFolder);
        const newQuotaBytes =
          member.personalCapBytes && member.personalCapBytes > 0
            ? Math.min(ownerQuotaBytes, member.personalCapBytes)
            : ownerQuotaBytes;

        const pool = await buildPoolPayload(caller);
        return res.json({
          success: true,
          joined: true,
          ownerName: rawPool.ownerName,
          oldQuotaBytes,
          newQuotaBytes,
          personalCapBytes: member.personalCapBytes ?? null,
          pool,
        });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
      }
    },

    async updateMemberCap(req, res) {
      try {
        const caller = resolveCallerIdentity(req);
        const memberUserId = decodeURIComponent(String(req.params.userId || '').trim());
        const hasCap =
          req.body &&
          req.body.personalCapBytes !== undefined &&
          req.body.personalCapBytes !== null;

        let validatedCap = null;
        if (hasCap) {
          const livePool = await buildPoolPayload(caller);
          const targetMember = (livePool.members || []).find((m) => m.userId === memberUserId);
          const memberCurrentUsedBytes = targetMember ? Math.max(0, Number(targetMember.usedBytes) || 0) : 0;
          const maxAllowedBytes = livePool.poolFreeBytes + memberCurrentUsedBytes;
          const cap = Number(req.body.personalCapBytes);
          if (!Number.isFinite(cap) || cap <= 0 || cap > maxAllowedBytes) {
            return res.status(400).json({
              success: false,
              error: 'CAP_EXCEEDS_AVAILABLE_STORAGE',
              maxAllowedBytes,
            });
          }
          validatedCap = Math.round(cap);
        }

        const member = await storagePoolService.updateMemberCap({
          ownerId: caller.userId,
          memberUserId,
          personalCapBytes: validatedCap,
        });
        const pool = await buildPoolPayload(caller);
        return res.json({ success: true, member, pool });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
      }
    },

    async removeMember(req, res) {
      try {
        const caller = resolveCallerIdentity(req);
        const memberUserId = decodeURIComponent(String(req.params.userId || '').trim());
        await storagePoolService.removeMember({
          ownerId: caller.userId,
          memberUserId,
        });
        const pool = await buildPoolPayload(caller);
        return res.json({ success: true, removed: true, pool });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
      }
    },

    async leavePool(req, res) {
      try {
        const caller = resolveCallerIdentity(req);
        await storagePoolService.leavePool({ userId: caller.userId });
        const pool = await buildPoolPayload(caller);
        return res.json({ success: true, left: true, pool });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = { createStoragePoolController };
