// ============================================================
// api/calendar/_google-auth.js — Shared Google OAuth helpers
// ============================================================
// Underscore prefix ensures Vercel does NOT treat this as an
// API endpoint. Import these helpers from sibling routes.
//
// Environment variables required:
//   GOOGLE_CLIENT_ID     — Google OAuth2 client ID
//   GOOGLE_CLIENT_SECRET — Google OAuth2 client secret
//   SUPABASE_URL         — Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

import { getBaseUrl } from '../_auth.js';

/**
 * Build the Google OAuth2 redirect URI dynamically.
 * @param {object} [req] — Vercel request object (optional)
 * @returns {string} redirect URI
 */
export function getRedirectUri(req) {
  return `${getBaseUrl(req)}/api/calendar/callback`;
}

// Keep static export for backward compat (used where req is unavailable)
const REDIRECT_URI = `${process.env.BASE_URL || 'https://quickreplybot-pink.vercel.app'}/api/calendar/callback`;

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events',
].join(' ');

/**
 * Build the Google OAuth2 authorization URL.
 * @param {string} slug — client slug passed as OAuth `state`
 * @returns {string} full authorization URL
 */
export function getGoogleAuthUrl(slug) {
  const clientId = process.env.GOOGLE_CLIENT_ID;

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state: slug,
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/**
 * Refresh the Google access token if expired or about to expire.
 * Updates the clients table in Supabase with the new token.
 *
 * @param {object} client — row from clients table (must include
 *   id, google_refresh_token, google_access_token, google_token_expiry)
 * @param {string} supabaseUrl
 * @param {string} supabaseKey
 * @returns {Promise<string>} valid access token
 */
export async function refreshAccessToken(client, supabaseUrl, supabaseKey) {
  // If the current token is still valid (with 5-minute buffer), return it
  if (client.google_access_token && client.google_token_expiry) {
    const expiresAt = new Date(client.google_token_expiry).getTime();
    const bufferMs = 5 * 60 * 1000;
    if (Date.now() < expiresAt - bufferMs) {
      return client.google_access_token;
    }
  }

  // Token expired or about to expire — refresh it
  if (!client.google_refresh_token) {
    throw new Error('No refresh token available. Client must re-connect Google Calendar.');
  }

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: client.google_refresh_token,
      grant_type: 'refresh_token',
    }),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    console.error('Google token refresh error:', tokenRes.status, errText);
    throw new Error('Failed to refresh Google access token');
  }

  const tokens = await tokenRes.json();
  const newAccessToken = tokens.access_token;
  const expiresInMs = (tokens.expires_in || 3600) * 1000;
  const newExpiry = new Date(Date.now() + expiresInMs).toISOString();

  // Persist the new token back to Supabase
  const updateRes = await fetch(
    `${supabaseUrl}/rest/v1/clients?id=eq.${client.id}`,
    {
      method: 'PATCH',
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        google_access_token: newAccessToken,
        google_token_expiry: newExpiry,
      }),
    }
  );

  if (!updateRes.ok) {
    console.error('Failed to persist refreshed token:', updateRes.status);
  }

  return newAccessToken;
}

export { REDIRECT_URI };
