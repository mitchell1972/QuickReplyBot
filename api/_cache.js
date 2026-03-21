// ============================================================
// api/_cache.js — Shared caching helper (Vercel skips _ prefix)
// ============================================================
// Provides a simple in-memory cache with TTL that works across
// warm Vercel function invocations. Falls back gracefully if
// Vercel KV env vars (KV_REST_API_URL, KV_REST_API_TOKEN)
// are not set — in that case, only the in-memory layer is used.
//
// Usage:
//   import { getCached, setCached, deleteCached } from './_cache.js';
//
//   const hit = getCached('config:my-slug');
//   if (!hit) { /* fetch from DB, then: */ setCached(key, data, 300); }
// ============================================================

// ---- In-memory layer ----
const memCache = new Map();

// ---- Vercel KV env vars (optional) ----
const KV_URL = process.env.KV_REST_API_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || '';
const kvEnabled = Boolean(KV_URL && KV_TOKEN);

// ---- Helpers ----

/**
 * Evict the oldest entry when the map exceeds maxSize.
 */
function evictIfNeeded(maxSize = 10000) {
  if (memCache.size > maxSize) {
    const oldest = memCache.keys().next().value;
    memCache.delete(oldest);
  }
}

/**
 * Fire a KV REST request. Returns parsed JSON result or null.
 * Silently fails — KV is a nice-to-have, not a requirement.
 */
async function kvRequest(command) {
  if (!kvEnabled) return null;
  try {
    const resp = await fetch(KV_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${KV_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data.result ?? null;
  } catch {
    return null;
  }
}

// ---- Public API ----

/**
 * Get a cached value by key.
 * Checks in-memory first, then Vercel KV (if available).
 * Returns the parsed value or null.
 */
export function getCached(key) {
  // In-memory check
  const entry = memCache.get(key);
  if (entry) {
    if (Date.now() < entry.expiry) {
      return entry.value;
    }
    memCache.delete(key);
  }
  return null;
}

/**
 * Async version that also checks Vercel KV on in-memory miss.
 */
export async function getCachedAsync(key) {
  // In-memory check first
  const mem = getCached(key);
  if (mem !== null) return mem;

  // Try KV
  const raw = await kvRequest(['GET', key]);
  if (raw != null) {
    try {
      const value = JSON.parse(raw);
      // Populate in-memory so subsequent calls are fast
      memCache.set(key, { value, expiry: Date.now() + 5 * 60 * 1000 });
      return value;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Store a value in cache with a TTL (seconds, default 300 = 5 min).
 * Writes to in-memory immediately and to KV in the background.
 */
export function setCached(key, value, ttlSeconds = 300) {
  memCache.set(key, { value, expiry: Date.now() + ttlSeconds * 1000 });
  evictIfNeeded();

  // Fire-and-forget KV write
  if (kvEnabled) {
    const encoded = JSON.stringify(value);
    kvRequest(['SET', key, encoded, 'EX', ttlSeconds]).catch(() => {});
  }
}

/**
 * Delete a key from both caches.
 */
export function deleteCached(key) {
  memCache.delete(key);

  if (kvEnabled) {
    kvRequest(['DEL', key]).catch(() => {});
  }
}

// ---- Rate limiting helper ----
// Uses KV if available, in-memory Map otherwise
const rateLimitMap = new Map();

export async function checkRateLimit(key, maxRequests, windowSeconds) {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;

  // Try KV first
  if (kvEnabled) {
    try {
      const kvKey = `rl:${key}`;
      const cached = await getCachedAsync(kvKey);
      const requests = cached ? JSON.parse(cached) : [];

      // Filter to only requests within the window
      const recent = requests.filter(t => now - t < windowMs);

      if (recent.length >= maxRequests) {
        return { allowed: false, remaining: 0, resetIn: Math.ceil((recent[0] + windowMs - now) / 1000) };
      }

      recent.push(now);
      setCached(kvKey, JSON.stringify(recent), windowSeconds);
      return { allowed: true, remaining: maxRequests - recent.length };
    } catch (e) {
      // Fall through to in-memory
    }
  }

  // In-memory fallback
  const entry = rateLimitMap.get(key) || { requests: [], windowStart: now };
  entry.requests = entry.requests.filter(t => now - t < windowMs);

  if (entry.requests.length >= maxRequests) {
    return { allowed: false, remaining: 0, resetIn: Math.ceil((entry.requests[0] + windowMs - now) / 1000) };
  }

  entry.requests.push(now);
  rateLimitMap.set(key, entry);

  // Cleanup old entries
  if (rateLimitMap.size > 50000) {
    const oldest = rateLimitMap.keys().next().value;
    rateLimitMap.delete(oldest);
  }

  return { allowed: true, remaining: maxRequests - entry.requests.length };
}
