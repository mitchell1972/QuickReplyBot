// ============================================================
// api/admin/leads.js — Vercel Serverless Function
// ============================================================
// Returns leads for a specific client.
//
// GET /api/admin/leads?client_id=XXX
//
// Requires header: x-admin-password
//
// Environment variables:
//   ADMIN_PASSWORD       — password for admin access
//   SUPABASE_URL         — Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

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

  // ---- Auth ----
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    console.error('ADMIN_PASSWORD env var not set');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  const providedPassword = req.headers['x-admin-password'];
  if (!providedPassword || providedPassword !== adminPassword) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // ---- Validate params ----
  const { client_id, limit: limitParam, offset: offsetParam } = req.query;
  const limit = Math.min(Math.max(parseInt(limitParam, 10) || 100, 1), 1000);
  const offset = Math.max(parseInt(offsetParam, 10) || 0, 0);

  if (!client_id) {
    return res.status(400).json({ error: 'Missing required query parameter: client_id' });
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('SUPABASE_URL or SUPABASE_SERVICE_KEY not configured');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    const response = await fetch(
      `${supabaseUrl}/rest/v1/leads?client_id=eq.${encodeURIComponent(client_id)}&order=created_at.desc&limit=${limit}&offset=${offset}`,
      {
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Accept': 'application/json',
        },
      }
    );

    if (!response.ok) {
      console.error('Supabase leads fetch error:', response.status, await response.text());
      return res.status(502).json({ error: 'Database error' });
    }

    const leads = await response.json();
    return res.status(200).json(leads);
  } catch (error) {
    console.error('Admin leads error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
