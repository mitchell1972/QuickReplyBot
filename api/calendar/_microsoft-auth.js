// ============================================================
// api/calendar/_microsoft-auth.js — Shared Microsoft OAuth helpers
// ============================================================
// Underscore prefix ensures Vercel does NOT treat this as an
// API endpoint. Import these helpers from sibling routes.
//
// Environment variables required:
//   MICROSOFT_CLIENT_ID     — Microsoft OAuth2 client ID
//   MICROSOFT_CLIENT_SECRET — Microsoft OAuth2 client secret
//   SUPABASE_URL            — Supabase project URL
//   SUPABASE_SERVICE_KEY    — service-role key (bypasses RLS)
// ============================================================

import { getBaseUrl } from '../_auth.js';

/**
 * Build the Microsoft OAuth2 redirect URI dynamically.
 * @param {object} [req] — Vercel request object (optional)
 * @returns {string} redirect URI
 */
export function getMicrosoftRedirectUri(req) {
  return `${getBaseUrl(req)}/api/calendar/microsoft-callback`;
}

// Keep static export for backward compat (used where req is unavailable)
const MICROSOFT_REDIRECT_URI = `${process.env.BASE_URL || 'https://quickreplybot-pink.vercel.app'}/api/calendar/microsoft-callback`;

const SCOPES = 'openid profile offline_access Calendars.ReadWrite';

/**
 * Build the Microsoft OAuth2 authorization URL.
 * @param {string} slug — client slug passed as OAuth `state`
 * @returns {string} full authorization URL
 */
export function getMicrosoftAuthUrl(slug) {
  const clientId = process.env.MICROSOFT_CLIENT_ID;

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: MICROSOFT_REDIRECT_URI,
    response_type: 'code',
    scope: SCOPES,
    prompt: 'consent',
    state: slug,
  });

  return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params.toString()}`;
}

/**
 * Refresh the Microsoft access token if expired or about to expire.
 * Updates the clients table in Supabase with the new token.
 *
 * @param {object} client — row from clients table (must include
 *   id, microsoft_refresh_token, microsoft_access_token, microsoft_token_expiry)
 * @param {string} supabaseUrl
 * @param {string} supabaseKey
 * @returns {Promise<string>} valid access token
 */
export async function refreshMicrosoftAccessToken(client, supabaseUrl, supabaseKey) {
  // If the current token is still valid (with 5-minute buffer), return it
  if (client.microsoft_access_token && client.microsoft_token_expiry) {
    const expiresAt = new Date(client.microsoft_token_expiry).getTime();
    const bufferMs = 5 * 60 * 1000;
    if (Date.now() < expiresAt - bufferMs) {
      return client.microsoft_access_token;
    }
  }

  // Token expired or about to expire — refresh it
  if (!client.microsoft_refresh_token) {
    throw new Error('No refresh token available. Client must re-connect Microsoft Calendar.');
  }

  const tokenRes = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.MICROSOFT_CLIENT_ID,
      client_secret: process.env.MICROSOFT_CLIENT_SECRET,
      refresh_token: client.microsoft_refresh_token,
      grant_type: 'refresh_token',
    }),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    console.error('Microsoft token refresh error:', tokenRes.status, errText);
    throw new Error('Failed to refresh Microsoft access token');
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
        microsoft_access_token: newAccessToken,
        microsoft_token_expiry: newExpiry,
      }),
    }
  );

  if (!updateRes.ok) {
    console.error('Failed to persist refreshed Microsoft token:', updateRes.status);
  }

  return newAccessToken;
}

export { MICROSOFT_REDIRECT_URI };
