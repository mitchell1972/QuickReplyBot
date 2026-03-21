// ============================================================
// api/calendar/callback.js — Vercel Serverless Function
// ============================================================
// Handles the OAuth2 callback from Google after the user grants
// calendar access. Exchanges the authorisation code for tokens
// and stores them against the client in Supabase.
//
// GET /api/calendar/callback?code=xxx&state=slug
//
// Environment variables required:
//   GOOGLE_CLIENT_ID     — Google OAuth2 client ID
//   GOOGLE_CLIENT_SECRET — Google OAuth2 client secret
//   SUPABASE_URL         — Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

import { REDIRECT_URI, getRedirectUri } from './_google-auth.js';
import { getBaseUrl } from '../_auth.js';

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Validate query params ----
  const { code, state: slug, error: oauthError } = req.query;

  if (oauthError) {
    console.error('OAuth error from Google:', oauthError);
    return res.status(400).json({ error: `Google OAuth error: ${oauthError}` });
  }

  if (!code || !slug) {
    return res.status(400).json({ error: 'Missing code or state parameter' });
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!supabaseUrl || !supabaseKey || !clientId || !clientSecret) {
    console.error('Missing required environment variables for calendar callback');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    // ---- Exchange authorisation code for tokens ----
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: getRedirectUri(req),
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error('Google token exchange error:', tokenRes.status, errText);
      return res.status(502).json({ error: 'Failed to exchange authorisation code' });
    }

    const tokens = await tokenRes.json();
    const expiresInMs = (tokens.expires_in || 3600) * 1000;
    const tokenExpiry = new Date(Date.now() + expiresInMs).toISOString();

    // ---- Look up client by slug ----
    const clientRes = await fetch(
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&select=id&limit=1`,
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

    // ---- Save tokens to the clients table ----
    const updatePayload = {
      google_access_token: tokens.access_token,
      google_token_expiry: tokenExpiry,
      calendar_connected: true,
    };

    // refresh_token is only returned on the initial consent
    if (tokens.refresh_token) {
      updatePayload.google_refresh_token = tokens.refresh_token;
    }

    const updateRes = await fetch(
      `${supabaseUrl}/rest/v1/clients?id=eq.${client.id}`,
      {
        method: 'PATCH',
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(updatePayload),
      }
    );

    if (!updateRes.ok) {
      const errText = await updateRes.text();
      console.error('Failed to save Google tokens:', updateRes.status, errText);
      return res.status(502).json({ error: 'Failed to save calendar tokens' });
    }

    // ---- Redirect to success page ----
    const successUrl = `${getBaseUrl(req)}/admin.html?calendar=connected&slug=${encodeURIComponent(slug)}`;
    return res.redirect(302, successUrl);
  } catch (error) {
    console.error('Callback error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
