// ============================================================
// api/admin/calls.js — Vercel Serverless Function
// ============================================================
// Admin endpoint for viewing call logs for a specific client.
//
// GET /api/admin/calls?client_id=XXX
//
// Requires header: x-admin-password
//
// Returns call logs sorted by created_at desc, plus stats:
//   total_calls, average_duration, lead_conversion_rate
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

  const headers = {
    'apikey': supabaseKey,
    'Authorization': `Bearer ${supabaseKey}`,
    'Accept': 'application/json',
  };

  try {
    // ---- Fetch call logs for this client ----
    const callsRes = await fetch(
      `${supabaseUrl}/rest/v1/call_logs?client_id=eq.${encodeURIComponent(client_id)}&order=created_at.desc&limit=${limit}&offset=${offset}`,
      { headers }
    );

    if (!callsRes.ok) {
      console.error('Supabase call_logs fetch error:', callsRes.status, await callsRes.text());
      return res.status(502).json({ error: 'Database error' });
    }

    const callLogs = await callsRes.json();

    // ---- Fetch leads for this client to compute conversion rate ----
    const leadsRes = await fetch(
      `${supabaseUrl}/rest/v1/leads?client_id=eq.${encodeURIComponent(client_id)}&select=id`,
      { headers }
    );

    let leadCount = 0;
    if (leadsRes.ok) {
      const leads = await leadsRes.json();
      leadCount = leads.length;
    }

    // ---- Compute stats ----
    const totalCalls = callLogs.length;

    // Average duration (assumes a `duration` column in seconds; skip nulls)
    const durationsValid = callLogs
      .map(c => c.duration)
      .filter(d => d != null && typeof d === 'number');

    const averageDuration = durationsValid.length > 0
      ? Math.round(durationsValid.reduce((sum, d) => sum + d, 0) / durationsValid.length)
      : 0;

    // Lead conversion rate: leads generated / total calls
    const leadConversionRate = totalCalls > 0
      ? Math.round((leadCount / totalCalls) * 10000) / 100  // two decimal places
      : 0;

    return res.status(200).json({
      success: true,
      stats: {
        total_calls: totalCalls,
        average_duration: averageDuration,
        lead_conversion_rate: leadConversionRate,
      },
      call_logs: callLogs,
    });
  } catch (error) {
    console.error('Admin calls error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
