// ============================================================
// api/voice/status.js — Vercel Serverless Function
// ============================================================
// Receives call status callbacks from Twilio (completed, failed,
// busy, no-answer, etc.). Logs the event and cleans up the
// voice_conversations table when a call ends.
//
// POST /api/voice/status  (called by Twilio)
//
// Environment variables required:
//   SUPABASE_URL
//   SUPABASE_SERVICE_KEY
// ============================================================

import { validateTwilioSignature } from '../_twilio.js';

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // ---- Twilio signature validation (optional — enabled when TWILIO_AUTH_TOKEN is set) ----
  const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;
  if (twilioAuthToken && !validateTwilioSignature(req, twilioAuthToken)) {
    console.warn('WARNING: Twilio signature validation failed for /api/voice/status');
    return res.status(403).json({ error: 'Request validation failed' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Extract Twilio status params ----
  const {
    CallSid,
    CallStatus,
    CallDuration,
    From,
    To,
    Direction,
    Timestamp,
  } = req.body || {};

  console.log('Voice status callback:', {
    CallSid,
    CallStatus,
    CallDuration: CallDuration ? `${CallDuration}s` : 'N/A',
    From,
    To,
    Direction,
    Timestamp: Timestamp || new Date().toISOString(),
  });

  // ---- Clean up conversation on call completion ----
  const terminalStatuses = ['completed', 'failed', 'busy', 'no-answer', 'canceled'];

  if (CallSid && terminalStatuses.includes(CallStatus)) {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

    if (supabaseUrl && supabaseKey) {
      try {
        const deleteRes = await fetch(
          `${supabaseUrl}/rest/v1/voice_conversations?call_sid=eq.${encodeURIComponent(CallSid)}`,
          {
            method: 'DELETE',
            headers: {
              'apikey': supabaseKey,
              'Authorization': `Bearer ${supabaseKey}`,
              'Prefer': 'return=minimal',
            },
          }
        );

        if (!deleteRes.ok) {
          const errText = await deleteRes.text();
          console.error('Failed to clean up voice conversation:', deleteRes.status, errText);
        } else {
          console.log('Cleaned up voice conversation for CallSid:', CallSid);
        }
      } catch (cleanupErr) {
        // Log but don't fail — this is best-effort cleanup
        console.error('Voice conversation cleanup error:', cleanupErr.message);
      }
    }
  }

  // Always return 200 to Twilio so it doesn't retry
  return res.status(200).json({ received: true });
}
