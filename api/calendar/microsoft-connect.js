// ============================================================
// api/calendar/microsoft-connect.js — Vercel Serverless Function
// ============================================================
// Starts the Microsoft OAuth flow so a client can connect their
// Outlook / Office 365 Calendar for appointment booking.
//
// GET /api/calendar/microsoft-connect?slug=xxx
// Requires: x-admin-password header OR ?key= query param
//
// Environment variables required:
//   MICROSOFT_CLIENT_ID — Microsoft OAuth2 client ID
//   ADMIN_PASSWORD      — shared admin password
// ============================================================

import { getMicrosoftAuthUrl } from './_microsoft-auth.js';

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-password');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Validate slug ----
  const { slug } = req.query;

  if (!slug || typeof slug !== 'string' || slug.length > 100) {
    return res.status(400).json({ error: 'Missing or invalid slug' });
  }

  if (!/^[a-z0-9_-]+$/i.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  // ---- Auth check ----
  // Allow connect via browser with ?key= query param or admin header
  const adminPassword = process.env.ADMIN_PASSWORD;
  const providedPassword = req.headers['x-admin-password'] || req.query.key;

  if (!adminPassword || providedPassword !== adminPassword) {
    return res.status(401).json({ error: 'Unauthorised' });
  }

  // ---- Env check ----
  if (!process.env.MICROSOFT_CLIENT_ID) {
    console.error('MICROSOFT_CLIENT_ID not configured');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // ---- Redirect to Microsoft OAuth ----
  try {
    const authUrl = getMicrosoftAuthUrl(slug);
    return res.redirect(302, authUrl);
  } catch (error) {
    console.error('Microsoft connect error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
