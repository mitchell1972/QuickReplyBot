// ============================================================
// api/_twilio.js — Twilio Request Signature Validation Helper
// ============================================================
// Underscore prefix ensures Vercel does NOT treat this as an
// API endpoint. Import from sibling routes.
//
// Validates the X-Twilio-Signature header using HMAC-SHA1 per
// https://www.twilio.com/docs/usage/security#validating-requests
//
// Environment variables:
//   TWILIO_AUTH_TOKEN — Twilio Auth Token (optional; skips validation if unset)
// ============================================================

import crypto from 'crypto';

/**
 * Validate a Twilio request signature.
 *
 * @param {object} req — Vercel/Express request object
 * @param {string} authToken — Twilio Auth Token
 * @returns {boolean} true if signature is valid
 */
export function validateTwilioSignature(req, authToken) {
  if (!authToken) return true; // Skip validation if no auth token configured

  const twilioSignature = req.headers['x-twilio-signature'];
  if (!twilioSignature) return false;

  // Build the full URL
  const protocol = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers.host;
  const url = `${protocol}://${host}${req.url.split('?')[0]}`;

  // Sort POST params and append to URL
  const params = req.body || {};
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  sortedKeys.forEach(key => { data += key + params[key]; });

  // HMAC-SHA1
  const computed = crypto.createHmac('sha1', authToken).update(data).digest('base64');

  // Timing-safe comparison — pad to equal length if needed
  try {
    return crypto.timingSafeEqual(Buffer.from(twilioSignature), Buffer.from(computed));
  } catch {
    // Buffers differ in length — signature is invalid
    return false;
  }
}
