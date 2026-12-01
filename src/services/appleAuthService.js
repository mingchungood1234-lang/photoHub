/**
 * SIGN IN WITH APPLE IDENTITY TOKEN VERIFIER (Zero External Dependencies)
 *
 * Where this belongs: `src/services/appleAuthService.js`.
 * Called by: `src/controllers/authController.js` (`POST /api/auth/apple`).
 *
 * Verifies Apple's RS256 `identityToken` JWT against Apple's official JWKS endpoint
 * (`https://appleid.apple.com/auth/keys`) using Node's built-in `crypto.createPublicKey({ format: 'jwk' })`.
 */

const crypto = require('crypto');

const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
const APPLE_ISSUER = 'https://appleid.apple.com';
const JWKS_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

let cachedJwks = null;
let cachedJwksFetchedAt = 0;

function decodeBase64UrlJson(part) {
  const raw = Buffer.from(String(part || ''), 'base64url').toString('utf8');
  return JSON.parse(raw);
}

async function fetchAppleJwks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedJwks && now - cachedJwksFetchedAt < JWKS_CACHE_TTL_MS) {
    return cachedJwks;
  }
  const resp = await fetch(APPLE_JWKS_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch Apple JWKS (HTTP ${resp.status})`);
  }
  const data = await resp.json();
  if (!data || !Array.isArray(data.keys) || data.keys.length === 0) {
    throw new Error('Apple JWKS response contained no keys');
  }
  cachedJwks = data.keys;
  cachedJwksFetchedAt = now;
  return cachedJwks;
}

async function verifyAppleIdentityToken({ identityToken, allowedAudiences = [], jwksKeys = null }) {
  const token = String(identityToken || '').trim();
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid Apple identity token format.');
  }

  let header;
  let payload;
  try {
    header = decodeBase64UrlJson(parts[0]);
    payload = decodeBase64UrlJson(parts[1]);
  } catch {
    throw new Error('Malformed Apple identity token payload.');
  }

  if (!header || header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported Apple identity token signing algorithm.');
  }

  let keys = Array.isArray(jwksKeys) ? jwksKeys : await fetchAppleJwks(false);
  let jwk = keys.find((k) => k && k.kid === header.kid);
  if (!jwk && !Array.isArray(jwksKeys)) {
    keys = await fetchAppleJwks(true);
    jwk = keys.find((k) => k && k.kid === header.kid);
  }
  if (!jwk) {
    throw new Error('Matching Apple signing key (kid) not found.');
  }

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const signature = Buffer.from(parts[2], 'base64url');
  const validSig = crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
  if (!validSig) {
    throw new Error('Apple identity token signature verification failed.');
  }

  if (payload.iss !== APPLE_ISSUER) {
    throw new Error('Invalid Apple identity token issuer.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < nowSec - 30) {
    throw new Error('Apple identity token has expired.');
  }
  const audiences = allowedAudiences.map((a) => String(a || '').trim()).filter(Boolean);
  if (audiences.length > 0 && !audiences.includes(String(payload.aud || ''))) {
    throw new Error('Apple identity token audience (aud) does not match APPLE_CLIENT_ID.');
  }
  if (!payload.sub) {
    throw new Error('Apple identity token is missing subject (sub).');
  }

  const email = payload.email ? String(payload.email).trim().toLowerCase() : `${payload.sub}@privaterelay.appleid.com`;
  return {
    sub: `apple_${String(payload.sub).trim()}`,
    email,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
  };
}

module.exports = {
  verifyAppleIdentityToken,
  APPLE_ISSUER,
};
