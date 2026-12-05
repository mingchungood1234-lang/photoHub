/**
 * GOOGLE OAUTH PKCE & NODE ROUTING CONTROLLER
 *
 * Where this belongs: `src/controllers/authController.js`.
 * Called by:
 *   - `src/routes/publicRoutes.js`: `getConfig`, `startGoogleAuth`, `handleGoogleCallback`, `exchangeCode`
 *   - `src/routes/accountRoutes.js`: `resolveNode` (authenticated)
 * Calls: `models/userModel.js` (JWT tokens, PKCE check, consistent node selection),
 *        `services/googleOAuthService.js` (exchanges Google's auth code for user email/sub),
 *        and `services/contextService.js` (resolves public base URL).
 *
 * Step-by-step Google PKCE login flow:
 *   1. Mobile app creates a random `codeVerifier`, hashes it into `codeChallenge`, and opens `/api/auth/google/start`.
 *   2. Server redirects browser to Google -> Google redirects back to `/api/auth/google/callback`.
 *   3. Server creates/updates the user in `UserDirectory`, mints a signed JWT session token, stores it behind
 *      a 1-time code, and redirects to `photohub://auth/callback?code=...`.
 *   4. App POSTs `{ code, codeVerifier }` to `/api/auth/exchange` -> gets `{ token, serverUrl, user }`.
 */

const crypto = require('crypto');
const {
  signToken,
  verifyToken,
  isAllowedAppRedirectUri,
  selectNodeForUser,
  sameHttpOrigin,
  isAssignedNodeLocal,
} = require('../models/userModel');
const { isS3Configured, isPrimaryS3Backend } = require('../services/s3Service');
const { verifyAppleIdentityToken } = require('../services/appleAuthService');
const {
  parseCookieHeader,
  isHttpsRequest,
  buildSessionCookieHeaders,
  buildClearSessionCookieHeaders,
  REFRESH_COOKIE_NAME,
} = require('../services/sessionStoreService');
const { getClientIp } = require('../middleware/securityMiddleware');

function buildAllowedWebOrigins(baseUrl, config, req = null) {
  const origins = new Set();
  const addUrl = (raw) => {
    if (!raw) return;
    try {
      const parsed = new URL(raw);
      origins.add(parsed.origin);
      if (config && config.webPort > 0) {
        origins.add(`${parsed.protocol}//${parsed.hostname}:${config.webPort}`);
        if (parsed.protocol === 'https:') {
          origins.add(`http://${parsed.hostname}:${config.webPort}`);
        }
      }
    } catch {
      // ignore invalid URL
    }
  };
  addUrl(baseUrl);
  addUrl(config && config.publicUrl);
  addUrl(config && config.publicWebUrl);
  addUrl(config && config.gatewayUrl);
  for (const rawOrigin of (config && config.corsAllowedOrigins) || []) {
    addUrl(rawOrigin);
  }
  for (const node of (config && config.storageNodes) || []) {
    addUrl(node && node.url);
  }
  if (req && req.headers && req.headers.host) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
      .split(',')[0]
      .trim();
    addUrl(`${proto}://${req.headers.host}`);
  }
  return Array.from(origins);
}

function createAuthController({
  config,
  sessionSecret,
  userDirectory,
  exchangeStore,
  googleExchangeFn,
  appleVerifyFn = null,
  sessionStore = null,
  contextService,
  nodeAllocationService = null,
}) {
  function getExternalGatewayUrl(reqBaseUrl = '') {
    const gw = String((config && config.gatewayUrl) || '').trim().replace(/\/+$/, '');
    if (!gw) return null;
    if (reqBaseUrl && sameHttpOrigin(gw, reqBaseUrl)) return null;
    if (config && config.publicUrl && sameHttpOrigin(gw, config.publicUrl)) return null;
    return gw;
  }

  function computeIsLocalForThisHost({ nodeId, serverUrl, reqBaseUrl }) {
    const localNodeId = contextService.resolveEffectiveLocalNodeId(null, reqBaseUrl);
    if (
      isAssignedNodeLocal({
        nodeId,
        serverUrl,
        localNodeId,
        publicBaseUrl: reqBaseUrl,
      })
    ) {
      return true;
    }
    if (
      config &&
      config.publicUrl &&
      isAssignedNodeLocal({
        nodeId,
        serverUrl,
        localNodeId,
        publicBaseUrl: config.publicUrl,
      })
    ) {
      return true;
    }
    return false;
  }

  return {
    async getConfig(req, res) {
      const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
      const externalGateway = getExternalGatewayUrl(reqBaseUrl);
      let remoteCfg = null;
      if (externalGateway) {
        try {
          const upstream = await fetch(`${externalGateway}/api/auth/config`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(2500),
          });
          if (upstream.ok) {
            remoteCfg = await upstream.json().catch(() => null);
          }
        } catch {
          remoteCfg = null;
        }
      }

      const localGoogleEnabled = Boolean(config.googleClientId && config.googleClientSecret);
      const googleEnabled = Boolean(
        localGoogleEnabled || (remoteCfg && remoteCfg.googleEnabled)
      );
      const localAppleEnabled = Boolean(Array.isArray(config.appleClientIds) && config.appleClientIds.length > 0);
      const appleEnabled = Boolean(
        localAppleEnabled || (remoteCfg && remoteCfg.appleEnabled)
      );
      const apiKeyEnabled = Boolean(config.userKeyMap.size > 0 || config.apiKey);
      const authRequired = Boolean(
        apiKeyEnabled ||
          Boolean(config.googleClientId) ||
          localAppleEnabled ||
          Boolean(externalGateway) ||
          config.requireAuth
      );
      return res.json({
        success: true,
        googleEnabled,
        appleEnabled,
        apiKeyEnabled,
        authRequired,
        storageBackend: isPrimaryS3Backend(config) ? 's3' : 'disk',
        s3Enabled: isS3Configured(config.s3),
        hasStorageNodes: Boolean(
          config.storageNodes.length > 0 || (remoteCfg && remoteCfg.hasStorageNodes)
        ),
        nodeCount: Math.max(
          config.storageNodes.length || 1,
          Number(remoteCfg && remoteCfg.nodeCount) || 1
        ),
        nodeAllocationMode:
          (remoteCfg && remoteCfg.nodeAllocationMode) || config.nodeAllocationMode || 'ordered',
        directNodeMedia: config.directNodeMedia !== false,
        gatewayUrl: externalGateway || null,
        hasExternalGateway: Boolean(externalGateway),
        ...(externalGateway ? { gatewayReachable: Boolean(remoteCfg && remoteCfg.success) } : {}),
        localNodeId: contextService.resolveEffectiveLocalNodeId(null, reqBaseUrl) || null,
      });
    },

    startGoogleAuth(req, res) {
      if (!config.googleClientId || !config.googleClientSecret) {
        return res.status(501).json({
          success: false,
          error:
            'Google Login is not configured on this server. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.',
        });
      }

      const codeChallenge = String(req.query.code_challenge || '').trim();
      const redirectUri = String(
        req.query.redirect_uri || 'photohub://auth/callback'
      ).trim();
      const baseUrl = contextService.resolveRequestBaseUrl(req);
      const allowedWebOrigins = buildAllowedWebOrigins(baseUrl, config, req);

      if (
        !codeChallenge ||
        codeChallenge.length < 32 ||
        !isAllowedAppRedirectUri(redirectUri, allowedWebOrigins)
      ) {
        return res.status(400).json({
          success: false,
          error: 'Valid PKCE code_challenge and allowed redirect_uri are required.',
        });
      }

      let validatedWebOrigin = null;
      if (/^https?:/i.test(redirectUri)) {
        try {
          validatedWebOrigin = new URL(redirectUri).origin;
        } catch {
          validatedWebOrigin = null;
        }
      }

      const state = signToken(
        {
          typ: 'oauth_state',
          nonce: crypto.randomBytes(16).toString('hex'),
          codeChallenge,
          redirectUri,
          baseUrl,
          webOrigin: validatedWebOrigin,
        },
        sessionSecret,
        600
      );

      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', config.googleClientId);
      authUrl.searchParams.set('redirect_uri', `${baseUrl}/api/auth/google/callback`);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'openid email profile');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('prompt', 'select_account');

      return res.redirect(authUrl.toString());
    },

    async handleGoogleCallback(req, res) {
      const rawState = String(req.query.state || '');
      const statePayload = verifyToken(rawState, sessionSecret);
      const allowedWebOrigins = statePayload
        ? buildAllowedWebOrigins(statePayload.baseUrl, config, req)
        : [];
      if (statePayload && statePayload.webOrigin && !allowedWebOrigins.includes(statePayload.webOrigin)) {
        allowedWebOrigins.push(statePayload.webOrigin);
      }
      if (
        !statePayload ||
        statePayload.typ !== 'oauth_state' ||
        !isAllowedAppRedirectUri(statePayload.redirectUri, allowedWebOrigins)
      ) {
        console.warn(
          '[Auth] OAuth callback rejected:',
          !statePayload
            ? 'state token invalid, expired (>10m), or signed with a different AUTH_SESSION_SECRET'
            : `redirect_uri not allowed (${statePayload.redirectUri})`
        );
        return res.status(400).send('Invalid or expired OAuth state.');
      }

      const appRedirect = new URL(statePayload.redirectUri);
      const oauthError = req.query.error;
      if (oauthError) {
        appRedirect.searchParams.set('error', String(oauthError));
        return res.redirect(appRedirect.toString());
      }

      const googleCode = String(req.query.code || '').trim();
      if (!googleCode) {
        appRedirect.searchParams.set('error', 'Missing authorization code from Google.');
        return res.redirect(appRedirect.toString());
      }

      try {
        const profile = await googleExchangeFn({
          code: googleCode,
          redirectUri: `${statePayload.baseUrl}/api/auth/google/callback`,
          config,
        });

        const allocation = nodeAllocationService
          ? await nodeAllocationService.resolveNodeAndCapacityForLogin({
              sub: profile.sub,
              email: profile.email,
              publicBaseUrl: statePayload.baseUrl,
            })
          : await contextService.checkNewUserSignupCapacity({
              sub: profile.sub,
              email: profile.email,
              publicBaseUrl: statePayload.baseUrl,
            });
        if (!allocation.allowed) {
          appRedirect.searchParams.set(
            'error',
            allocation.reason || 'Server assigned storage is full. New sign-ins are closed.'
          );
          return res.redirect(appRedirect.toString());
        }

        const user = await userDirectory.upsertGoogleUser({
          ...profile,
          publicBaseUrl: statePayload.baseUrl,
          config,
          preferredNodeId: allocation.preferredNodeId || null,
        });

        const createdSession = sessionStore
          ? await sessionStore.createSession({
              sub: user.sub,
              email: user.email,
              name: user.name,
              folderName: user.folderName || null,
              nodeId: user.nodeId,
              userAgent: req.headers['user-agent'] || '',
              ip: getClientIp(req),
            })
          : null;

        const sessionToken = signToken(
          {
            typ: 'session',
            ...(createdSession ? { sid: createdSession.sid } : {}),
            sub: user.sub,
            email: user.email,
            name: user.name,
            folderName: user.folderName ?? '__ROOT__',
            nodeId: user.nodeId,
          },
          sessionSecret,
          config.sessionTtlSeconds
        );

        const localNodeId = contextService.resolveEffectiveLocalNodeId(
          null,
          statePayload.baseUrl
        );
        const assignedUrl = user.assignedUrl || statePayload.baseUrl;
        const isLocalNode = isAssignedNodeLocal({
          nodeId: user.nodeId,
          serverUrl: assignedUrl,
          localNodeId,
          publicBaseUrl: statePayload.baseUrl,
        });

        const oneTimeCode = exchangeStore.issue({
          codeChallenge: statePayload.codeChallenge,
          sessionPayload: {
            token: sessionToken,
            ...(createdSession ? { refreshToken: createdSession.refreshToken, sid: createdSession.sid } : {}),
            serverUrl: assignedUrl,
            nodeId: user.nodeId,
            isLocalNode,
            user: {
              email: user.email,
              name: user.name,
              folderName: user.folderName || '',
              quotaBytes: user.quotaBytes > 0 ? user.quotaBytes : null,
            },
          },
        });

        appRedirect.searchParams.set('code', oneTimeCode);
        return res.redirect(appRedirect.toString());
      } catch (err) {
        appRedirect.searchParams.set('error', err.message || 'Google login failed');
        return res.redirect(appRedirect.toString());
      }
    },

    async exchangeCode(req, res) {
      const { code, codeVerifier } = req.body || {};
      const session = exchangeStore.consume({ code, codeVerifier });
      if (session) {
        res.setHeader(
          'Set-Cookie',
          buildSessionCookieHeaders({
            token: session.token,
            refreshToken: session.refreshToken || null,
            secure: isHttpsRequest(req),
            accessMaxAge: config.sessionTtlSeconds,
          })
        );
        const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
        const authoritativeGatewayUrl = config.clientGatewayUrl || config.publicUrl || reqBaseUrl;
        return res.json({
          success: true,
          token: session.token,
          ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
          ...(session.sid ? { sid: session.sid } : {}),
          gatewayUrl: authoritativeGatewayUrl,
          serverUrl: session.serverUrl || config.publicUrl || reqBaseUrl,
          nodeId: session.nodeId,
          isLocalNode: session.isLocalNode !== false,
          user: session.user,
        });
      }

      const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
      const externalGateway = getExternalGatewayUrl(reqBaseUrl);
      if (externalGateway && code && codeVerifier) {
        try {
          const upstream = await fetch(`${externalGateway}/api/auth/exchange`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ code, codeVerifier }),
            signal: AbortSignal.timeout(8000),
          });
          const body = await upstream.json().catch(() => null);
          if (!upstream.ok || !body || !body.success || !body.token) {
            return res.status(upstream.status || 401).json(
              body || {
                success: false,
                error: 'Invalid, expired, or mismatched authorization code.',
              }
            );
          }
          const assignedUrl = String(body.serverUrl || externalGateway).replace(/\/+$/, '');
          const resolvedNodeId = body.nodeId || 'primary';
          const isLocalNode = computeIsLocalForThisHost({
            nodeId: resolvedNodeId,
            serverUrl: assignedUrl,
            reqBaseUrl,
          });
          res.setHeader(
            'Set-Cookie',
            buildSessionCookieHeaders({
              token: body.token,
              refreshToken: body.refreshToken || null,
              secure: isHttpsRequest(req),
              accessMaxAge: config.sessionTtlSeconds,
            })
          );
          return res.json({
            success: true,
            token: body.token,
            ...(body.refreshToken ? { refreshToken: body.refreshToken } : {}),
            ...(body.sid ? { sid: body.sid } : {}),
            gatewayUrl: body.gatewayUrl || config.clientGatewayUrl || externalGateway || reqBaseUrl,
            serverUrl: assignedUrl,
            nodeId: resolvedNodeId,
            isLocalNode,
            resolvedViaGateway: true,
            user: body.user || null,
          });
        } catch (err) {
          return res.status(502).json({
            success: false,
            error: `Could not reach user backend (${externalGateway}): ${err.message || 'network error'}`,
          });
        }
      }

      return res.status(401).json({
        success: false,
        error: 'Invalid, expired, or mismatched authorization code.',
      });
    },

    async resolveNode(req, res) {
      const baseUrl = contextService.resolveRequestBaseUrl(req);
      const externalGateway = getExternalGatewayUrl(baseUrl);

      // When running on a storage node / standalone webpage host with GATEWAY_URL configured,
      // delegate live node lookup to the existing user backend and recompute `isLocalNode` for THIS host.
      if (externalGateway && req.userContext.authType === 'google_session') {
        const authHeader = String(req.headers.authorization || '').trim();
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const token = String(bearer || req.query.apiKey || '').trim();
        if (token) {
          try {
            const upstream = await fetch(`${externalGateway}/api/auth/resolve`, {
              method: 'GET',
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
              },
              signal: AbortSignal.timeout(5000),
            });
            if (upstream.status === 401) {
              return res.status(401).json({
                success: false,
                error: 'Session expired on user backend.',
              });
            }
            const remote = await upstream.json().catch(() => null);
            if (upstream.ok && remote && remote.success && remote.serverUrl) {
              const assignedUrl = String(remote.serverUrl).replace(/\/+$/, '');
              const resolvedNodeId = remote.nodeId || 'primary';
              const isLocalNode = computeIsLocalForThisHost({
                nodeId: resolvedNodeId,
                serverUrl: assignedUrl,
                reqBaseUrl: baseUrl,
              });
              return res.json({
                success: true,
                gatewayUrl: remote.gatewayUrl || config.clientGatewayUrl || externalGateway || baseUrl,
                serverUrl: assignedUrl,
                nodeId: resolvedNodeId,
                isLocalNode,
                resolvedViaGateway: true,
                ...(remote.refreshedToken ? { refreshedToken: remote.refreshedToken } : {}),
                user: remote.user || {
                  email: req.userContext.email || null,
                  name: req.userContext.name || null,
                  folderName: req.userContext.folderName || '',
                },
              });
            }
          } catch {
            // Gateway temporarily unreachable -> fall through to local resolution gracefully
          }
        }
      }

      const { folderName, email, name, sub, nodeId } = req.userContext;
      const existingUser =
        (sub && userDirectory.getBySub(sub)) ||
        (email && userDirectory.getByEmail(email)) ||
        null;
      const hasClusterNodes =
        (Array.isArray(config.storageNodes) && config.storageNodes.length > 0) ||
        (config.userNodeMap instanceof Map && config.userNodeMap.size > 0);
      const effectiveBaseUrl = config.publicUrl || baseUrl;
      const resolved =
        hasClusterNodes && (email || sub)
          ? selectNodeForUser({
              sub: sub || existingUser?.sub,
              email: email || existingUser?.email,
              publicBaseUrl: effectiveBaseUrl,
              config,
              existingNodeId: existingUser?.nodeId || nodeId,
              existingAssignedUrl: existingUser?.assignedUrl || null,
            })
          : { nodeId: 'primary', serverUrl: effectiveBaseUrl };

      const assignedUrl = resolved.serverUrl || effectiveBaseUrl;
      const authoritativeGatewayUrl = config.clientGatewayUrl || effectiveBaseUrl;
      const isLocalNode = computeIsLocalForThisHost({
        nodeId: resolved.nodeId,
        serverUrl: assignedUrl,
        reqBaseUrl: baseUrl,
      });

      // Keep users.json in sync when an admin updates USER_NODE_MAP or STORAGE_NODES
      if (existingUser && (existingUser.nodeId !== resolved.nodeId || existingUser.assignedUrl !== assignedUrl)) {
        await userDirectory
          .updateAssignedNode(existingUser.sub, { nodeId: resolved.nodeId, assignedUrl })
          .catch(() => {});
      }

      // If the user's allocated node changed since this JWT was minted, issue an updated session token
      let refreshedToken = null;
      if (req.userContext.authType === 'google_session' && resolved.nodeId !== nodeId) {
        refreshedToken = signToken(
          {
            typ: 'session',
            sub: sub || existingUser?.sub,
            email: email || existingUser?.email,
            name: name || existingUser?.name,
            folderName: folderName ?? existingUser?.folderName ?? '__ROOT__',
            nodeId: resolved.nodeId,
          },
          sessionSecret,
          config.sessionTtlSeconds
        );
      }

      return res.json({
        success: true,
        gatewayUrl: authoritativeGatewayUrl,
        serverUrl: assignedUrl,
        nodeId: resolved.nodeId,
        isLocalNode,
        ...(refreshedToken ? { refreshedToken } : {}),
        user: {
          email: email || null,
          name: name || null,
          folderName: folderName || '',
        },
      });
    },

    async signInWithApple(req, res) {
      const allowedAudiences = Array.isArray(config.appleClientIds) ? config.appleClientIds : [];
      if (allowedAudiences.length === 0 && typeof appleVerifyFn !== 'function') {
        return res.status(503).json({
          success: false,
          error: 'Sign in with Apple is not configured on this server (set APPLE_CLIENT_ID in .env).',
        });
      }
      const body = req.body || {};
      const identityToken = String(body.identityToken || '').trim();
      if (!identityToken) {
        return res.status(400).json({ success: false, error: 'Missing Apple identityToken.' });
      }
      try {
        const verifier = typeof appleVerifyFn === 'function' ? appleVerifyFn : verifyAppleIdentityToken;
        const verified = await verifier({ identityToken, allowedAudiences });
        const displayName = String(body.fullName || body.name || '').trim() || verified.email.split('@')[0];
        const baseUrl = contextService.resolveRequestBaseUrl(req);

        const allocation = nodeAllocationService
          ? await nodeAllocationService.resolveNodeAndCapacityForLogin({
              sub: verified.sub,
              email: verified.email,
              publicBaseUrl: baseUrl,
            })
          : await contextService.checkNewUserSignupCapacity({
              sub: verified.sub,
              email: verified.email,
              publicBaseUrl: baseUrl,
            });
        if (!allocation.allowed) {
          return res.status(507).json({
            success: false,
            error: allocation.reason || 'Server assigned storage is full. New sign-ins are closed.',
          });
        }

        const user = await userDirectory.upsertGoogleUser({
          sub: verified.sub,
          email: verified.email,
          name: displayName,
          picture: null,
          publicBaseUrl: baseUrl,
          config,
          preferredNodeId: allocation.preferredNodeId || null,
        });

        const createdSession = sessionStore
          ? await sessionStore.createSession({
              sub: user.sub,
              email: user.email,
              name: user.name,
              folderName: user.folderName || null,
              nodeId: user.nodeId,
              deviceName: body.deviceName || 'Apple Device',
              userAgent: req.headers['user-agent'] || '',
              ip: getClientIp(req),
            })
          : null;

        const sessionToken = signToken(
          {
            typ: 'session',
            ...(createdSession ? { sid: createdSession.sid } : {}),
            sub: user.sub,
            email: user.email,
            name: user.name,
            folderName: user.folderName ?? '__ROOT__',
            nodeId: user.nodeId,
          },
          sessionSecret,
          config.sessionTtlSeconds
        );
        const hasClusterNodes =
          (Array.isArray(config.storageNodes) && config.storageNodes.length > 0) ||
          (config.userNodeMap instanceof Map && config.userNodeMap.size > 0);
        const effectiveBaseUrl = config.publicUrl || baseUrl;
        const assignedUrl = hasClusterNodes ? (user.assignedUrl || effectiveBaseUrl) : effectiveBaseUrl;
        const authoritativeGatewayUrl = config.clientGatewayUrl || effectiveBaseUrl;
        const isLocalNode = computeIsLocalForThisHost({
          nodeId: hasClusterNodes ? user.nodeId : 'primary',
          serverUrl: assignedUrl,
          reqBaseUrl: baseUrl,
        });

        res.setHeader(
          'Set-Cookie',
          buildSessionCookieHeaders({
            token: sessionToken,
            refreshToken: createdSession ? createdSession.refreshToken : null,
            secure: isHttpsRequest(req),
            accessMaxAge: config.sessionTtlSeconds,
          })
        );
        return res.json({
          success: true,
          token: sessionToken,
          ...(createdSession ? { refreshToken: createdSession.refreshToken, sid: createdSession.sid } : {}),
          gatewayUrl: authoritativeGatewayUrl,
          serverUrl: assignedUrl,
          nodeId: hasClusterNodes ? user.nodeId : 'primary',
          isLocalNode,
          user: {
            email: user.email,
            name: user.name,
            folderName: user.folderName || '',
            quotaBytes: user.quotaBytes > 0 ? user.quotaBytes : null,
          },
        });
      } catch (err) {
        return res.status(401).json({
          success: false,
          error: err.message || 'Sign in with Apple verification failed.',
        });
      }
    },

    async refreshSession(req, res) {
      if (!sessionStore) {
        return res.status(503).json({ success: false, error: 'Session refresh store unavailable.' });
      }
      const cookies = parseCookieHeader(req.headers.cookie);
      const rawRefresh = String((req.body && req.body.refreshToken) || cookies[REFRESH_COOKIE_NAME] || '').trim();
      if (!rawRefresh) {
        return res.status(400).json({ success: false, error: 'Missing refreshToken.' });
      }
      const rotated = await sessionStore.rotateRefreshToken(rawRefresh, {
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'] || '',
      });
      if (!rotated) {
        res.setHeader('Set-Cookie', buildClearSessionCookieHeaders({ secure: isHttpsRequest(req) }));
        return res.status(401).json({ success: false, error: 'Refresh token is invalid, expired, or revoked.' });
      }

      const { session, refreshToken } = rotated;
      const existingUser =
        (session.sub && userDirectory.getBySub(session.sub)) ||
        (session.email && userDirectory.getByEmail(session.email)) ||
        null;
      const nodeId = (existingUser && existingUser.nodeId) || session.nodeId || 'primary';
      const folderName =
        existingUser && existingUser.folderName !== undefined
          ? existingUser.folderName
          : session.folderName;

      const nextToken = signToken(
        {
          typ: 'session',
          sid: session.sid,
          sub: session.sub,
          email: session.email,
          name: (existingUser && existingUser.name) || session.name,
          folderName: folderName ?? '__ROOT__',
          nodeId,
        },
        sessionSecret,
        config.sessionTtlSeconds
      );

      res.setHeader(
        'Set-Cookie',
        buildSessionCookieHeaders({
          token: nextToken,
          refreshToken,
          secure: isHttpsRequest(req),
          accessMaxAge: config.sessionTtlSeconds,
        })
      );
      return res.json({
        success: true,
        token: nextToken,
        refreshToken,
        sid: session.sid,
        expiresInSeconds: config.sessionTtlSeconds,
      });
    },

    async logout(req, res) {
      const authHeader = String(req.headers.authorization || '').trim();
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const cookies = parseCookieHeader(req.headers.cookie);
      const token = bearer || String(cookies.photohub_session || '').trim();
      const payload = token ? verifyToken(token, sessionSecret) : null;
      if (sessionStore && payload && payload.sid) {
        await sessionStore.revokeSession(payload.sid).catch(() => {});
      }
      res.setHeader('Set-Cookie', buildClearSessionCookieHeaders({ secure: isHttpsRequest(req) }));
      return res.json({ success: true });
    },

    async listSessions(req, res) {
      if (!sessionStore) {
        return res.json({ success: true, sessions: [] });
      }
      const sessions = sessionStore.listActiveForUser(
        {
          sub: req.userContext.sub,
          email: req.userContext.email,
          folderName: req.userContext.folderName,
        },
        req.userContext.sid || null
      );
      return res.json({
        success: true,
        total: sessions.length,
        sessions,
      });
    },

    async revokeSessions(req, res) {
      if (!sessionStore) {
        return res.json({ success: true, revokedCount: 0 });
      }
      const body = req.body || {};
      const owner = {
        sub: req.userContext.sub,
        email: req.userContext.email,
        folderName: req.userContext.folderName,
      };
      let revokedCount = 0;
      if (body.all) {
        revokedCount = await sessionStore.revokeAllForUser(owner);
        res.setHeader('Set-Cookie', buildClearSessionCookieHeaders({ secure: isHttpsRequest(req) }));
      } else if (body.sid) {
        const ok = await sessionStore.revokeSession(String(body.sid), owner);
        revokedCount = ok ? 1 : 0;
        if (ok && req.userContext.sid && String(body.sid) === String(req.userContext.sid)) {
          res.setHeader('Set-Cookie', buildClearSessionCookieHeaders({ secure: isHttpsRequest(req) }));
        }
      } else if (req.userContext.sid) {
        const ok = await sessionStore.revokeSession(req.userContext.sid, owner);
        revokedCount = ok ? 1 : 0;
        res.setHeader('Set-Cookie', buildClearSessionCookieHeaders({ secure: isHttpsRequest(req) }));
      }
      return res.json({ success: true, revokedCount });
    },
  };
}

module.exports = { createAuthController };
