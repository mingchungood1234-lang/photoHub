/**
 * ENTRY POINT — HTTP / HTTPS Server Bootstrap
 *
 * Where this belongs: Top-level entry script (`npm start` / `node src/server.js`).
 * Where it connects: Imports `createApp()` from `./app`, wraps the Express app in
 * Node's built-in `http` or `https` server, and starts listening on `PORT`.
 * Also exports `{ createApp }` so `test/server.test.js` can spin up isolated test servers.
 */
const fs = require('fs');
const http = require('http');
const https = require('https');
// {} means grab function
const { createApp } = require('./app');
const { getCapabilities: getProxyCapabilities } = require('./services/proxyService');
const { logger } = require('./services/loggerService');

// `require.main === module` is true ONLY when you run `node src/server.js` directly
// (and false when another file like a test imports `./server` via `require`).

//only true when u run "node src/server.js" to prevent accidently start the server
if (require.main === module) {
  createApp()
    .then((app) => {
      const { port, webPort, protocol, sslCertPath, sslKeyPath, storageDir, userKeyMap } =
        app.locals.config;
      const scheme = protocol === 'https' ? 'https' : 'http';

      const createServerInstance = () => {
        let srv;
        if (protocol === 'https') {
          if (!sslCertPath || !sslKeyPath) {
            throw new Error(
              'PROTOCOL=https requires SSL_CERT_PATH and SSL_KEY_PATH in .env'
            );
          }
          srv = https.createServer(
            {
              cert: fs.readFileSync(sslCertPath),
              key: fs.readFileSync(sslKeyPath),
            },
            app
          );
        } else {
          srv = http.createServer(app);
        }
        // Keep TCP/TLS sockets warm longer (65s vs Node's 5s default), disable Nagle's algorithm
        // for snappy Range/keep-alive transfers, cap header counts against header-flood Slowloris,
        // and allow slow large-video uploads over Tailscale/WAN.
        srv.keepAliveTimeout = 65_000;
        srv.headersTimeout = 66_000;
        srv.requestTimeout = 0;
        srv.maxHeadersCount = 100;
        srv.maxRequestsPerSocket = 1000;
        srv.on('connection', (socket) => {
          socket.setNoDelay(true);
        });
        srv.on('clientError', (err, socket) => {
          if (err && err.code === 'ECONNRESET') return;
          if (socket && socket.writable && !socket.destroyed) {
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          }
        });
        return srv;
      };

      const servers = [];
      const apiServer = createServerInstance();
      servers.push(apiServer);

      const useSeparateWebPort = Number.isInteger(webPort) && webPort > 0 && webPort !== port;
      let webServer = null;
      if (useSeparateWebPort) {
        webServer = createServerInstance();
        servers.push(webServer);
      }

      let shuttingDown = false;
      const shutdown = (signal = 'SIGTERM') => {
        if (shuttingDown) return;
        shuttingDown = true;
        if (app.locals) {
          app.locals.isShuttingDown = true;
        }
        logger.info('Graceful shutdown initiated', { signal });

        const hardTimeout = setTimeout(() => {
          logger.warn('Graceful shutdown timed out; forcing exit', { signal });
          process.exit(0);
        }, 10_000);
        if (typeof hardTimeout.unref === 'function') hardTimeout.unref();

        Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))))
          .catch(() => {})
          .then(async () => {
            if (app.locals && typeof app.locals.stopBackgroundWorkers === 'function') {
              await app.locals.stopBackgroundWorkers(5000).catch(() => {});
            }
            if (app.locals && app.locals.proxyQueue && typeof app.locals.proxyQueue.waitForIdle === 'function') {
              await app.locals.proxyQueue.waitForIdle(5000).catch(() => {});
            }
            const flushFn = app.locals && app.locals.flushAllIndexes;
            if (typeof flushFn === 'function') {
              await flushFn({ close: true }).catch(() => {});
            }
          })
          .finally(() => {
            clearTimeout(hardTimeout);
            logger.info('Graceful shutdown complete', { signal });
            process.exit(0);
          });
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.on('unhandledRejection', (reason) => {
        logger.error('Unhandled promise rejection (kept alive)', {
          reason: reason instanceof Error ? reason.stack || reason.message : String(reason),
        });
      });
      process.on('uncaughtException', (err) => {
        logger.error('Uncaught exception (flushing indexes before exit)', {
          error: err && (err.stack || err.message || String(err)),
        });
        const flushFn = app.locals && app.locals.flushAllIndexes;
        Promise.resolve(typeof flushFn === 'function' ? flushFn({ close: true }) : null)
          .catch(() => {})
          .finally(() => process.exit(1));
        setTimeout(() => process.exit(1), 3000).unref();
      });

      apiServer.listen(port, '0.0.0.0', () => {
        console.log(`PhotoHub backend listening on ${scheme}://0.0.0.0:${port}`);
        console.log(`Base storage directory: ${storageDir}`);
        if (userKeyMap.size > 0) {
          console.log(
            `Multi-user folders active: ${Array.from(new Set(userKeyMap.values())).join(', ')}`
          );
        }
        getProxyCapabilities()
          .then((caps) => {
            if (caps.nvenc) {
              console.log(
                `Video transcoding: NVIDIA NVENC (h264_nvenc, preset=${caps.nvencPreset}, concurrency=${caps.ffmpegConcurrency})`
              );
            } else if (caps.ffmpeg) {
              console.log(
                `Video transcoding: CPU libx264 (mode=${caps.hwaccelMode}, concurrency=${caps.ffmpegConcurrency})`
              );
            }
          })
          .catch(() => {});
      });

      if (webServer) {
        webServer.listen(webPort, '0.0.0.0', () => {
          console.log(`PhotoHub webpage listening on ${scheme}://0.0.0.0:${webPort}`);
        });
      }
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
module.exports = { createApp };
