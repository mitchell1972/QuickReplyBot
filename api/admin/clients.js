// ============================================================
// api/admin/clients.js — Vercel Serverless Function
// ============================================================
// Admin CRUD for clients table.
//
// GET    /api/admin/clients          — list all clients with lead counts
// POST   /api/admin/clients          — create or update a client (upsert)
// DELETE  /api/admin/clients?id=XXX  — soft-delete (set is_active = false)
//
// All requests require header: x-admin-password
//
// Environment variables:
//   ADMIN_PASSWORD       — password for admin access
//   SUPABASE_URL         — Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

import { hashPassword } from '../_auth.js';

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-password');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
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
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };

  try {
    // ================================================================
    // GET — List all clients with lead counts
    // ================================================================
    if (req.method === 'GET') {
      // Fetch all clients (including inactive)
      const safeColumns = 'id,slug,business_name,business_type,location,phone,email,theme_primary_color,theme_bot_name,theme_bot_avatar,theme_welcome_message,theme_input_placeholder,theme_header_subtitle,quick_replies,system_prompt,webhook_url,plan,rate_limit_per_minute,max_conversations_per_month,is_active,created_at,updated_at,voice_enabled,twilio_phone,voice_greeting,voice_language,voice_name,transfer_phone,calendar_connected,calendar_provider,business_hours_start,business_hours_end,timezone,lead_count,conversation_count,client_password_hash';
      const clientsRes = await fetch(
        `${supabaseUrl}/rest/v1/clients?select=${safeColumns}&order=created_at.desc`,
        { headers }
      );

      if (!clientsRes.ok) {
        console.error('Supabase clients fetch error:', clientsRes.status, await clientsRes.text());
        return res.status(502).json({ error: 'Database error' });
      }

      const clients = await clientsRes.json();

      // Replace raw hash with status indicator — never expose the hash
      for (const client of clients) {
        client.password_status = client.client_password_hash ? 'Set' : 'Not set';
        delete client.client_password_hash;
      }

      return res.status(200).json(clients);
    }

    // ================================================================
    // POST — Create or update a client (upsert by id)
    // ================================================================
    if (req.method === 'POST') {
      const body = req.body || {};

      if (!body.business_name || !body.slug || !body.system_prompt) {
        return res.status(400).json({
          error: 'Missing required fields: business_name, slug, system_prompt',
        });
      }

      // Hash client password if provided (plaintext is never stored)
      let clientPasswordHash = undefined;
      if (body.client_password) {
        clientPasswordHash = await hashPassword(body.client_password);
      }

      // Build the payload matching the DB columns
      const payload = {
        slug: body.slug,
        business_name: body.business_name,
        business_type: body.business_type || null,
        location: body.location || null,
        phone: body.phone || null,
        email: body.email || null,
        theme_primary_color: body.theme_primary_color || '#0D9488',
        theme_bot_name: body.theme_bot_name || 'QuickReply',
        theme_bot_avatar: body.theme_bot_avatar || '\uD83D\uDCAC',
        theme_welcome_message: body.theme_welcome_message || null,
        theme_input_placeholder: body.theme_input_placeholder || 'Type your message...',
        theme_header_subtitle: body.theme_header_subtitle || 'Usually replies in seconds',
        quick_replies: body.quick_replies || [],
        system_prompt: body.system_prompt,
        supabase_url: body.supabase_url || null,
        supabase_key: body.supabase_key || null,
        webhook_url: body.webhook_url || null,
        is_active: body.is_active !== undefined ? body.is_active : true,
      };

      // Only include hash in payload when a new password was provided
      if (clientPasswordHash !== undefined) {
        payload.client_password_hash = clientPasswordHash;
      }

      let url, method;

      if (body.id) {
        // Update existing
        url = `${supabaseUrl}/rest/v1/clients?id=eq.${encodeURIComponent(body.id)}`;
        method = 'PATCH';
      } else {
        // Create new
        url = `${supabaseUrl}/rest/v1/clients`;
        method = 'POST';
      }

      const upsertRes = await fetch(url, {
        method,
        headers: {
          ...headers,
          'Prefer': 'return=representation',
        },
        body: JSON.stringify(payload),
      });

      if (!upsertRes.ok) {
        const errText = await upsertRes.text();
        console.error('Client upsert error:', upsertRes.status, errText);

        // Check for unique constraint on slug
        if (errText.includes('duplicate') || errText.includes('unique')) {
          return res.status(409).json({ error: 'A client with this slug already exists' });
        }

        return res.status(502).json({ error: 'Database error' });
      }

      const result = await upsertRes.json();
      return res.status(body.id ? 200 : 201).json(result[0] || result);
    }

    // ================================================================
    // DELETE — Soft-delete (set is_active = false)
    // ================================================================
    if (req.method === 'DELETE') {
      const { id } = req.query;

      if (!id) {
        return res.status(400).json({ error: 'Missing required query parameter: id' });
      }

      const deleteRes = await fetch(
        `${supabaseUrl}/rest/v1/clients?id=eq.${encodeURIComponent(id)}`,
        {
          method: 'PATCH',
          headers: {
            ...headers,
            'Prefer': 'return=representation',
          },
          body: JSON.stringify({ is_active: false }),
        }
      );

      if (!deleteRes.ok) {
        console.error('Client soft-delete error:', deleteRes.status, await deleteRes.text());
        return res.status(502).json({ error: 'Database error' });
      }

      const result = await deleteRes.json();
      return res.status(200).json({ success: true, client: result[0] });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Admin clients error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
