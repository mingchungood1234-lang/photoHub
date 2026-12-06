/**
 * PRIVATE SHARED STORAGE POOL CONTROLLER
 *
 * Exposes `/api/storage-pool` endpoints for owners and invited members.
 * Only storage capacity is shared; every member's photos remain 100% private.
 */

function createStoragePoolController({ config, storagePoolService, contextService, userDirectory }) {
  function resolveCallerIdentity(req) {
    const uc = req.userContext || {};
    const userId = String(uc.userSub || uc.userEmail || uc.folderName || 'default').trim();
    const userRec =
      (uc.userSub && userDirectory && userDirectory.getBySub(uc.userSub)) ||
      (uc.userEmail && userDirectory && userDirectory.getByEmail(uc.userEmail)) ||
      null;
    return {
      userId,
      name: (userRec && userRec.name) || uc.userName || uc.userEmail || uc.folderName || 'User',
      email: (userRec && userRec.email) || uc.userEmail || '',
      folderName: uc.folderName || '',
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

  function resolveEffectiveUserQuota(userId, email, folderName) {
    const userRec =
      (userId && userDirectory && userDirectory.getBySub(userId)) ||
      (email && userDirectory && userDirectory.getByEmail(email)) ||
      null;
    if (userRec && userRec.quotaBytes && Number(userRec.quotaBytes) > 0) {
      return Number(userRec.quotaBytes);
    }
    if (config.freeTierQuotaBytes && config.freeTierQuotaBytes > 0) {
      return config.freeTierQuotaBytes;
    }
    if (config.defaultQuotaBytes && config.defaultQuotaBytes > 0) {
      return config.defaultQuotaBytes;
    }
    return 20 * 1024 * 1024 * 1024; // 20 GiB default
  }

  async function buildPoolPayload(caller) {
    const memberPool = storagePoolService.findPoolByMember(caller.userId);
    const ownedPool = storagePoolService.getOwnedPool(caller.userId);
    const activePool = memberPool || ownedPool;

    if (!activePool) {
      const yourUsed = await resolveUserUsageBytes(caller.folderName);
      const yourQuota = resolveEffectiveUserQuota(caller.userId, caller.email, caller.folderName);
      return {
        role: 'owner',
        ownerId: caller.userId,
        ownerName: caller.name,
        ownerEmail: caller.email,
        totalQuotaBytes: yourQuota,
        totalUsedBytes: yourUsed,
        yourUsedBytes: yourUsed,
        otherMembersUsedBytes: 0,
        personalCapBytes: null,
        members: [],
        activeInvites: storagePoolService.listActiveInvitesForOwner(caller.userId),
      };
    }

    const isOwner = activePool.ownerId === caller.userId;
    const ownerUsed = await resolveUserUsageBytes(activePool.ownerFolder || (isOwner ? caller.folderName : ''));
    const ownerQuota = resolveEffectiveUserQuota(activePool.ownerId, activePool.ownerEmail, activePool.ownerFolder);

    let totalMembersUsed = 0;
    const membersOut = [];
    for (const m of activePool.members || []) {
      const mUsed = await resolveUserUsageBytes(m.folderName);
      totalMembersUsed += mUsed;
      membersOut.push({
        userId: m.userId,
        name: m.name,
        email: m.email,
        usedBytes: mUsed,
        personalCapBytes: m.personalCapBytes ?? null,
        joinedAt: m.joinedAt,
      });
    }

    const totalUsedBytes = ownerUsed + totalMembersUsed;
    const selfMember = membersOut.find((m) => m.userId === caller.userId) || null;
    const yourUsedBytes = isOwner ? ownerUsed : (selfMember ? selfMember.usedBytes : 0);
    const otherMembersUsedBytes = Math.max(0, totalUsedBytes - yourUsedBytes);

    return {
      role: isOwner ? 'owner' : 'member',
      ownerId: activePool.ownerId,
      ownerName: activePool.ownerName,
      ownerEmail: activePool.ownerEmail,
      totalQuotaBytes: ownerQuota,
      totalUsedBytes,
      yourUsedBytes,
      otherMembersUsedBytes,
      personalCapBytes: selfMember ? selfMember.personalCapBytes : null,
      members: membersOut,
      activeInvites: isOwner ? storagePoolService.listActiveInvitesForOwner(caller.userId) : [],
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
        const body = req.body || {};
        const invite = await storagePoolService.createInvite({
          ownerId: caller.userId,
          ownerName: caller.name,
          ownerEmail: caller.email,
          ownerFolder: caller.folderName,
          personalCapBytes: body.personalCapBytes ?? null,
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
        const oldQuotaBytes = resolveEffectiveUserQuota(caller.userId, caller.email, caller.folderName);

        const { pool: rawPool, member } = await storagePoolService.joinByToken({
          token,
          userId: caller.userId,
          name: caller.name,
          email: caller.email,
          folderName: caller.folderName,
        });

        const ownerQuotaBytes = resolveEffectiveUserQuota(rawPool.ownerId, rawPool.ownerEmail, rawPool.ownerFolder);
        const newQuotaBytes =
          member.personalCapBytes && member.personalCapBytes > 0
            ? Math.min(ownerQuotaBytes, member.personalCapBytes)
            : ownerQuotaBytes;

        // Reflect upgraded quota in UserDirectory so /api/whoami immediately sees it
        if (userDirectory && caller.email) {
          await userDirectory.setQuotaOverride({
            email: caller.email,
            quotaBytes: newQuotaBytes,
          }).catch(() => {});
        }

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
        const personalCapBytes = req.body && req.body.personalCapBytes !== undefined
          ? req.body.personalCapBytes
          : null;
        const member = await storagePoolService.updateMemberCap({
          ownerId: caller.userId,
          memberUserId,
          personalCapBytes,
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
