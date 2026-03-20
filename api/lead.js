// ============================================================
// api/lead.js — Vercel Serverless Function
// ============================================================
// Accepts captured lead data and stores it in the leads table,
// then fires an optional webhook notification.
//
// POST /api/lead
// Body: { slug, name, phone, email, details }
//
// Environment variables required:
//   SUPABASE_URL         — your Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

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
  const { slug, name, phone, email, details } = req.body || {};

  if (!slug) {
    return res.status(400).json({ error: 'Missing required field: slug' });
  }

  if (!name && !phone && !email) {
    return res.status(400).json({ error: 'At least one of name, phone, or email is required' });
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('SUPABASE_URL or SUPABASE_SERVICE_KEY not configured');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    // ---- Look up client by slug ----
    const clientRes = await fetch(
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=id,webhook_url,business_name&limit=1`,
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
      return res.status(404).json({ error: 'Client not found' });
    }

    const client = clients[0];

    // ---- Insert lead ----
    const leadPayload = {
      client_id: client.id,
      name: name || null,
      phone: phone || null,
      email: email || null,
      details: details || null,
    };

    const insertRes = await fetch(
      `${supabaseUrl}/rest/v1/leads`,
      {
        method: 'POST',
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=representation',
        },
        body: JSON.stringify(leadPayload),
      }
    );

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('Lead insert error:', insertRes.status, errText);
      return res.status(502).json({ error: 'Failed to store lead' });
    }

    const insertedLeads = await insertRes.json();
    const lead = insertedLeads[0];

    // ---- Fire webhook if configured ----
    if (client.webhook_url) {
      try {
        await fetch(client.webhook_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business: client.business_name,
            lead: {
              id: lead.id,
              name: lead.name,
              phone: lead.phone,
              email: lead.email,
              details: lead.details,
            },
            timestamp: new Date().toISOString(),
          }),
        });
      } catch (webhookErr) {
        // Log but don't fail the request — the lead is already saved
        console.error('Webhook error:', webhookErr.message);
      }
    }

    return res.status(201).json({
      success: true,
      leadId: lead.id,
    });
  } catch (error) {
    console.error('Lead endpoint error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
