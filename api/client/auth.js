// ============================================================
// api/client/auth.js — Vercel Serverless Function
// ============================================================
// Client-facing authentication endpoint. Validates a client's
// slug + password and returns basic client profile info.
//
// POST /api/client/auth
// Body: { slug, password }
//
// Environment variables required:
//   SUPABASE_URL         — your Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

import { generateClientToken, verifyPassword } from '../_auth.js';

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

  // ---- Validate body ----
  const { slug, password } = req.body || {};

  if (!slug || !password) {
    return res.status(400).json({ error: 'Missing required fields: slug and password' });
  }

  // Sanitise slug — only allow alphanumeric, hyphens, underscores
  if (!/^[a-z0-9_-]+$/i.test(slug) || slug.length > 100) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('SUPABASE_URL or SUPABASE_SERVICE_KEY not configured');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    // ---- Look up client by slug (include password hash) ----
    const clientRes = await fetch(
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=business_name,slug,theme_primary_color,client_password_hash&limit=1`,
      {
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Accept': 'application/json',
        },
      }
    );

    if (!clientRes.ok) {
      console.error('Supabase client lookup error:', clientRes.status);
      return res.status(502).json({ error: 'Database error' });
    }

    const clients = await clientRes.json();

    if (!clients || clients.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const client = clients[0];

    // ---- Validate password (hash-based or legacy fallback) ----
    if (client.client_password_hash) {
      const valid = await verifyPassword(password, client.client_password_hash);
      if (!valid) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
    } else {
      // Legacy fallback: slug + "2026"
      const expectedPassword = slug + '2026';
      if (password !== expectedPassword) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
    }

    // Generate a JWT token for the client session
    let token = null;
    try {
      token = await generateClientToken(slug, password, client.client_password_hash);
    } catch (e) {
      // JWT generation is best-effort; dashboard still works without it
      console.error('JWT generation failed:', e.message);
    }

    return res.status(200).json({
      success: true,
      token,
      expiresIn: token ? 86400 : undefined,
      client: {
        business_name: client.business_name,
        slug: client.slug,
        theme_primary_color: client.theme_primary_color || '#0D9488',
      },
    });
  } catch (error) {
    console.error('Client auth error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
