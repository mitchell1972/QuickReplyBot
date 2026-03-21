// ============================================================
// api/client/leads.js — Vercel Serverless Function
// ============================================================
// Client-facing leads endpoint. Returns all leads for an
// authenticated client, sorted by created_at desc, with
// summary stats (total, this_month, this_week).
//
// GET /api/client/leads?slug=mitssy-dental
//   Authorization: Bearer <JWT>
//   (or legacy: ?password=... query param)
//
// Environment variables required:
//   SUPABASE_URL         — your Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

import { verifyToken, verifyPassword } from '../_auth.js';

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Validate query params ----
  const { slug, password, limit: limitParam, offset: offsetParam } = req.query;
  const limit = Math.min(Math.max(parseInt(limitParam, 10) || 100, 1), 1000);
  const offset = Math.max(parseInt(offsetParam, 10) || 0, 0);

  if (!slug) {
    return res.status(400).json({ error: 'Missing required param: slug' });
  }

  // Sanitise slug — only allow alphanumeric, hyphens, underscores
  if (!/^[a-z0-9_-]+$/i.test(slug) || slug.length > 100) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  // ---- Auth: Bearer token or password fallback ----
  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  let authenticatedViaJwt = false;

  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const secret = process.env.JWT_SECRET || process.env.ADMIN_PASSWORD;
    if (secret) {
      const payload = verifyToken(token, secret);
      if (payload && ((payload.role === 'client' && payload.slug === slug) || payload.role === 'admin')) {
        authenticatedViaJwt = true;
      } else if (token && token.includes('.')) {
        return res.status(401).json({ error: 'Invalid or expired token' });
      }
    }
  }

  // If not authenticated via JWT, require password param
  if (!authenticatedViaJwt && !password) {
    return res.status(400).json({ error: 'Missing required params: slug and password (or use Authorization header)' });
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('SUPABASE_URL or SUPABASE_SERVICE_KEY not configured');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    // ---- Look up client by slug to get client_id (and hash for password auth) ----
    const selectCols = authenticatedViaJwt ? 'id' : 'id,client_password_hash';
    const clientRes = await fetch(
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=${selectCols}&limit=1`,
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

    const clientRow = clients[0];
    const clientId = clientRow.id;

    // ---- Verify password if not already authenticated via JWT ----
    if (!authenticatedViaJwt) {
      if (clientRow.client_password_hash) {
        const valid = await verifyPassword(password, clientRow.client_password_hash);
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
    }

    // ---- Fetch all leads for this client, sorted by created_at desc ----
    const leadsRes = await fetch(
      `${supabaseUrl}/rest/v1/leads?client_id=eq.${encodeURIComponent(clientId)}&select=id,name,phone,email,details,created_at&order=created_at.desc&limit=${limit}&offset=${offset}`,
      {
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Accept': 'application/json',
        },
      }
    );

    if (!leadsRes.ok) {
      console.error('Supabase leads fetch error:', leadsRes.status);
      return res.status(502).json({ error: 'Database error' });
    }

    const leads = await leadsRes.json();

    // ---- Compute stats ----
    const now = new Date();

    // Start of this month (UTC)
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    // Start of this week (Monday, UTC)
    const dayOfWeek = now.getUTCDay(); // 0 = Sunday
    const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const weekStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysToMonday));

    let thisMonth = 0;
    let thisWeek = 0;

    for (const lead of leads) {
      const createdAt = new Date(lead.created_at);
      if (createdAt >= monthStart) thisMonth++;
      if (createdAt >= weekStart) thisWeek++;
    }

    return res.status(200).json({
      success: true,
      stats: {
        total: leads.length,
        this_month: thisMonth,
        this_week: thisWeek,
      },
      leads,
    });
  } catch (error) {
    console.error('Client leads error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
