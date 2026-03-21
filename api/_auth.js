// ============================================================
// api/_auth.js — JWT Auth Helper (pure JS, no dependencies)
// ============================================================
// Underscore prefix ensures Vercel does NOT treat this as an
// API endpoint. Import these helpers from sibling routes.
//
// Implements HS256 JWT creation and verification using only
// Node's built-in crypto module — zero npm packages.
//
// Environment variables:
//   JWT_SECRET       — secret for signing JWTs (falls back to ADMIN_PASSWORD)
//   ADMIN_PASSWORD   — shared admin password (used for backward compat)
// ============================================================

import crypto from 'crypto';

// ---- Base64url helpers ----

function base64urlEncode(data) {
  const str = typeof data === 'string' ? data : JSON.stringify(data);
  return Buffer.from(str)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64urlDecode(str) {
  // Restore padding
  const padded = str + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

// ---- JWT secret ----

function getSecret() {
  const secret = process.env.JWT_SECRET || process.env.ADMIN_PASSWORD;
  if (!secret) throw new Error('JWT_SECRET or ADMIN_PASSWORD must be set');
  return secret;
}

// ---- Timing-safe string comparison ----

function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// ---- JWT creation ----

/**
 * Create an HS256 JWT.
 * @param {object} payload — claims to include
 * @param {string} secret — HMAC signing key
 * @param {number} expiresInSeconds — token lifetime
 * @returns {string} signed JWT
 */
export function createToken(payload, secret, expiresInSeconds) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);

  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds,
  };

  const headerB64 = base64urlEncode(header);
  const payloadB64 = base64urlEncode(fullPayload);
  const signingInput = `${headerB64}.${payloadB64}`;

  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  return `${signingInput}.${signature}`;
}

// ---- JWT verification ----

/**
 * Verify an HS256 JWT and return its payload.
 * @param {string} token — the JWT string
 * @param {string} secret — HMAC signing key
 * @returns {object|null} decoded payload, or null if invalid/expired
 */
export function verifyToken(token, secret) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;

    // Recompute signature
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    // Timing-safe comparison
    if (expected.length !== signatureB64.length) return null;
    const a = Buffer.from(expected);
    const b = Buffer.from(signatureB64);
    if (!crypto.timingSafeEqual(a, b)) return null;

    // Decode payload
    const payload = JSON.parse(base64urlDecode(payloadB64));

    // Check expiry
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;

    return payload;
  } catch {
    return null;
  }
}

// ---- Password hashing helpers ----

/**
 * Hash a plaintext password using scrypt with a random salt.
 * @param {string} password — plaintext password
 * @returns {Promise<string>} salt:hash string
 */
export async function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err);
      resolve(salt + ':' + derivedKey.toString('hex'));
    });
  });
}

/**
 * Verify a plaintext password against a salt:hash string.
 * @param {string} password — plaintext password
 * @param {string} hash — salt:hash string from hashPassword()
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, hash) {
  return new Promise((resolve, reject) => {
    if (!hash || !password) return resolve(false);
    const [salt, key] = hash.split(':');
    if (!salt || !key) return resolve(false);
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err);
      resolve(crypto.timingSafeEqual(Buffer.from(key, 'hex'), derivedKey));
    });
  });
}

// ---- Token generators ----

/**
 * Generate an admin JWT if the password matches ADMIN_PASSWORD.
 * @param {string} adminPassword — password to validate
 * @returns {string|null} JWT string, or null if invalid
 */
export function generateAdminToken(adminPassword) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected || !timingSafeCompare(adminPassword, expected)) return null;

  return createToken({ role: 'admin' }, getSecret(), 86400);
}

/**
 * Generate a client JWT if the password is valid.
 * If passwordHash is provided, verifies against the hash (async).
 * Otherwise falls back to the legacy slug + "2026" check.
 * @param {string} slug — client slug
 * @param {string} password — password to validate
 * @param {string} [passwordHash] — stored scrypt hash (optional, for migration)
 * @returns {Promise<string|null>} JWT string, or null if invalid
 */
export async function generateClientToken(slug, password, passwordHash) {
  if (passwordHash) {
    const valid = await verifyPassword(password, passwordHash);
    if (!valid) return null;
  } else {
    // Legacy fallback: slug + "2026"
    const expectedPassword = slug + '2026';
    if (!timingSafeCompare(password, expectedPassword)) return null;
  }

  return createToken({ role: 'client', slug }, getSecret(), 86400);
}

// ---- Auth verification ----

/**
 * Verify admin authentication from a request.
 * Checks (in order):
 *   1. Authorization: Bearer <JWT> with role=admin
 *   2. x-admin-password header (backward compatible)
 *   3. ?key= query param (backward compatible)
 *
 * @param {object} req — Vercel request object
 * @returns {{ authenticated: boolean, error?: string }}
 */
export function verifyAdminAuth(req) {
  // 1. Bearer token
  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const payload = verifyToken(token, getSecret());
    if (payload && payload.role === 'admin') {
      return { authenticated: true };
    }
    // Token present but invalid — don't fall through silently
    if (token && token.includes('.')) {
      return { authenticated: false, error: 'Invalid or expired admin token' };
    }
  }

  // 2. x-admin-password header (backward compat)
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    return { authenticated: false, error: 'Server auth not configured' };
  }

  const headerPassword = req.headers['x-admin-password'];
  if (headerPassword && timingSafeCompare(headerPassword, adminPassword)) {
    return { authenticated: true };
  }

  // 3. ?key= query param (backward compat)
  const queryKey = req.query && req.query.key;
  if (queryKey && timingSafeCompare(queryKey, adminPassword)) {
    return { authenticated: true };
  }

  return { authenticated: false, error: 'Unauthorized — missing or invalid credentials' };
}

/**
 * Verify client authentication from a request.
 * Checks (in order):
 *   1. Authorization: Bearer <JWT> with role=client and matching slug
 *   2. password = slug + "2026" (backward compatible)
 *
 * @param {object} req — Vercel request object
 * @param {string} expectedSlug — the slug the client must match
 * @returns {{ authenticated: boolean, error?: string }}
 */
export function verifyClientAuth(req, expectedSlug) {
  // 1. Bearer token
  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const payload = verifyToken(token, getSecret());
    if (payload && payload.role === 'client' && payload.slug === expectedSlug) {
      return { authenticated: true };
    }
    // Also allow admin tokens to access client endpoints
    if (payload && payload.role === 'admin') {
      return { authenticated: true };
    }
    if (token && token.includes('.')) {
      return { authenticated: false, error: 'Invalid or expired client token' };
    }
  }

  // 2. Legacy password fallback (slug + "2026") from request body.
  //    Each endpoint should prefer DB-backed hash verification;
  //    this fallback exists only for callers that don't do their own check.
  const { password } = req.body || {};
  if (password && timingSafeCompare(password, expectedSlug + '2026')) {
    return { authenticated: true };
  }

  return { authenticated: false, error: 'Unauthorized — missing or invalid credentials' };
}

// ---- Base URL helper ----

/**
 * Derive the application base URL from the request or env.
 * @param {object} [req] — Vercel request object (optional)
 * @returns {string} base URL with protocol, no trailing slash
 */
export function getBaseUrl(req) {
  if (req && req.headers && req.headers.host) {
    const proto = req.headers['x-forwarded-proto'] || 'https';
    return `${proto}://${req.headers.host}`;
  }
  if (process.env.BASE_URL) {
    return process.env.BASE_URL.replace(/\/+$/, '');
  }
  return 'https://quickreplybot-pink.vercel.app';
}
