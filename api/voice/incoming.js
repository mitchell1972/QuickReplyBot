// ============================================================
// api/voice/incoming.js — Vercel Serverless Function
// ============================================================
// Handles incoming Twilio voice calls. Looks up the client by
// matching the dialled number (To) against the twilio_phone
// column in the clients table, then responds with TwiML to
// greet the caller and gather speech input.
//
// POST /api/voice/incoming  (called by Twilio)
//
// Environment variables required:
//   SUPABASE_URL
//   SUPABASE_SERVICE_KEY
// ============================================================

import { getCached, setCached } from '../_cache.js';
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
    console.warn('WARNING: Twilio signature validation failed for /api/voice/incoming');
    return res.status(403).send('<Response><Say>Request validation failed.</Say></Response>');
  }

  if (req.method !== 'POST') {
    res.setHeader('Content-Type', 'text/xml');
    return res.status(405).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Method not allowed.</Say></Response>'
    );
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('SUPABASE_URL or SUPABASE_SERVICE_KEY not configured');
    res.setHeader('Content-Type', 'text/xml');
    return res.status(500).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, we are experiencing technical difficulties. Please try again later.</Say></Response>'
    );
  }

  // ---- Extract Twilio POST params ----
  const { From, To, CallSid } = req.body || {};

  if (!To || !CallSid) {
    console.error('Missing required Twilio params: To or CallSid');
    res.setHeader('Content-Type', 'text/xml');
    return res.status(400).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, something went wrong.</Say></Response>'
    );
  }

  try {
    // ---- Look up client by Twilio phone number ----
    // Normalise the To number (strip spaces/dashes) for matching
    const normalisedTo = To.replace(/[\s-]/g, '');

    // Check cache first
    let client = getCached(`phone:${normalisedTo}`);

    if (!client) {
      const clientRes = await fetch(
        `${supabaseUrl}/rest/v1/clients?twilio_phone=eq.${encodeURIComponent(normalisedTo)}&is_active=eq.true&select=slug,business_name,theme_welcome_message&limit=1`,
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
        res.setHeader('Content-Type', 'text/xml');
        return res.status(502).send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, we are experiencing technical difficulties. Please try again later.</Say></Response>'
        );
      }

      const clients = await clientRes.json();

      if (!clients || clients.length === 0) {
        console.error('No client found for Twilio number:', normalisedTo);
        res.setHeader('Content-Type', 'text/xml');
        return res.status(200).send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, this number is not configured. Goodbye.</Say><Hangup/></Response>'
        );
      }

      client = clients[0];
      setCached(`phone:${normalisedTo}`, client, 300);
    }

    // ---- Build voice welcome message ----
    const businessName = client.business_name || 'our office';
    const welcomeMessage = `Hello, you've reached ${businessName}. I'm the AI assistant. How can I help you today?`;

    // ---- Initialise conversation in Supabase ----
    const initRes = await fetch(
      `${supabaseUrl}/rest/v1/voice_conversations`,
      {
        method: 'POST',
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal',
        },
        body: JSON.stringify({
          call_sid: CallSid,
          slug: client.slug,
          messages: [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }),
      }
    );

    if (!initRes.ok) {
      // Log but don't fail — conversation can still work
      const errText = await initRes.text();
      console.error('Failed to init voice conversation:', initRes.status, errText);
    }

    // ---- Build TwiML response ----
    const actionUrl = `/api/voice/respond?CallSid=${encodeURIComponent(CallSid)}&slug=${encodeURIComponent(client.slug)}`;

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Amy">${escapeXml(welcomeMessage)}</Say>
  <Gather input="speech" action="${escapeXml(actionUrl)}" method="POST" speechTimeout="auto" language="en-GB">
    <Say voice="Polly.Amy">Please go ahead.</Say>
  </Gather>
  <Say voice="Polly.Amy">I didn't catch that. Goodbye.</Say>
  <Hangup/>
</Response>`;

    res.setHeader('Content-Type', 'text/xml');
    return res.status(200).send(twiml);

  } catch (error) {
    console.error('Voice incoming error:', error.message);
    res.setHeader('Content-Type', 'text/xml');
    return res.status(500).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, something went wrong. Please try again later.</Say></Response>'
    );
  }
}

// Escape special XML characters to prevent injection in TwiML
function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
