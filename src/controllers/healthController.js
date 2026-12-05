/**
 * HEALTH CHECK CONTROLLER
 *
 * Where this belongs: `src/controllers/healthController.js`.
 * Called by: `src/routes/publicRoutes.js` (`GET /api/health` — no login required).
 * Calls: `contextService.getTotalIndexedCount()` and `s3Service.isS3Configured(...)`.
 * Used by: Docker health checks and Android/iOS apps pre-warming TLS sockets before downloads.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const { isS3Configured, isPrimaryS3Backend } = require('../services/s3Service');
const { getCapabilities: getProxyCapabilities } = require('../services/proxyService');

function createHealthController({ config, contextService, nodeAllocationService = null }) {
  return {
    async getHealth(req, res) {
      const caps = await getProxyCapabilities().catch(() => null);
      res.json({
        success: true,
        status: 'ok',
        indexedPhotos: contextService.getTotalIndexedCount(),
        configuredUsers: contextService.folderContexts.size,
        storageDir: config.storageDir,
        storageBackend: isPrimaryS3Backend(config) ? 's3' : 'disk',
        indexEngine: (contextService.defaultHashIndex && contextService.defaultHashIndex.storageEngine) || 'json',
        s3Enabled: isS3Configured(config.s3),
        videoEncoder: caps ? caps.videoEncoder : null,
        nvencEnabled: Boolean(caps && caps.nvenc),
        heicSupported: Boolean(caps && caps.heicSupported),
        hdrTonemap: Boolean(caps && caps.hdrTonemap),
      });
    },

    async getClientConfig(req, res) {
      const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
      const gatewayUrl = config.clientGatewayUrl || config.publicUrl || reqBaseUrl;
      const serverUrl = config.publicUrl || reqBaseUrl;
      return res.json({
        success: true,
        gatewayUrl,
        fallbackGatewayUrls: Array.isArray(config.clientFallbackGatewayUrls)
          ? config.clientFallbackGatewayUrls
          : [],
        serverUrl,
        s3Enabled: isS3Configured(config.s3),
      });
    },

    async getReady(req, res) {
      if (req.app && req.app.locals && req.app.locals.isShuttingDown) {
        return res.status(503).json({
          success: false,
          ready: false,
          reason: 'shutting_down',
        });
      }

      const checks = {
        dataDir: false,
        storage: false,
        indexStore: false,
      };
      try {
        await fsp.access(config.dataDir, fs.constants.R_OK | fs.constants.W_OK);
        checks.dataDir = true;
      } catch {
        checks.dataDir = false;
      }

      const primaryS3 = isPrimaryS3Backend(config);
      if (primaryS3) {
        checks.storage = isS3Configured(config.s3);
      } else {
        try {
          await fsp.access(config.storageDir, fs.constants.R_OK | fs.constants.W_OK);
          checks.storage = true;
        } catch {
          checks.storage = false;
        }
      }

      const defaultIndex = contextService.defaultHashIndex;
      if (defaultIndex && defaultIndex.sqliteStore) {
        checks.indexStore = defaultIndex.sqliteStore.ping();
      } else {
        checks.indexStore = true;
      }

      const ready = checks.dataDir && checks.storage && checks.indexStore;
      return res.status(ready ? 200 : 503).json({
        success: ready,
        ready,
        indexEngine: (defaultIndex && defaultIndex.storageEngine) || 'json',
        storageBackend: primaryS3 ? 's3' : 'disk',
        uptimeSeconds: Math.round(process.uptime()),
        checks,
      });
    },

    async getNodeCapacity(req, res) {
      try {
        if (!nodeAllocationService) {
          return res.status(503).json({ success: false, error: 'Node telemetry unavailable.' });
        }
        const auth = nodeAllocationService.verifyNodeProbeAuth(req);
        if (!auth.authorized) {
          return res.status(401).json({ success: false, error: 'Unauthorized node capacity probe.' });
        }
        const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
        const requestedNodeId =
          auth.payload && auth.payload.targetNodeId ? String(auth.payload.targetNodeId) : null;
        const effectiveLocalNodeId =
          config.nodeId || requestedNodeId || nodeAllocationService.identifyLocalNodeId(reqBaseUrl);
        const capacity = await contextService.getServerCapacitySummary({
          localNodeId: effectiveLocalNodeId,
          publicBaseUrl: reqBaseUrl,
        });
        return res.json({
          success: true,
          instanceId: nodeAllocationService.instanceId,
          nodeId: effectiveLocalNodeId || 'primary',
          capacity,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = { createHealthController };
