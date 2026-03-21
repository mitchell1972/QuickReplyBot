// ============================================================
// api/auth/login.js — Vercel Serverless Function
// ============================================================
// Login endpoint that issues JWT tokens for admin and client
// authentication.
//
// POST /api/auth/login
// Body: { type: "admin", password: "..." }
//   or: { type: "client", slug: "...", password: "..." }
//
// Returns: { token: "jwt...", expiresIn: 86400 }
//
// Environment variables:
//   ADMIN_PASSWORD — shared admin password
//   JWT_SECRET     — JWT signing key (falls back to ADMIN_PASSWORD)
// ============================================================

import { generateAdminToken, generateClientToken } from '../_auth.js';
import { checkRateLimit } from '../_cache.js';

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Rate limiting (per IP) ----
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const rateCheck = await checkRateLimit(`login:${clientIp}`, 5, 60);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: 'Too many login attempts. Please try again later.' });
  }

  // ---- Validate body ----
  const { type, password, slug } = req.body || {};

  if (!type || !password) {
    return res.status(400).json({ error: 'Missing required fields: type and password' });
  }

  // ---- Admin login ----
  if (type === 'admin') {
    const token = generateAdminToken(password);
    if (!token) {
      return res.status(401).json({ error: 'Invalid admin credentials' });
    }

    return res.status(200).json({
      token,
      expiresIn: 86400,
    });
  }

  // ---- Client login ----
  if (type === 'client') {
    if (!slug) {
      return res.status(400).json({ error: 'Missing required field: slug' });
    }

    // Sanitise slug
    if (!/^[a-z0-9_-]+$/i.test(slug) || slug.length > 100) {
      return res.status(400).json({ error: 'Invalid slug format' });
    }

    const token = await generateClientToken(slug, password);
    if (!token) {
      return res.status(401).json({ error: 'Invalid client credentials' });
    }

    return res.status(200).json({
      token,
      slug,
      expiresIn: 86400,
    });
  }

  return res.status(400).json({ error: 'Invalid login type. Use "admin" or "client".' });
}
