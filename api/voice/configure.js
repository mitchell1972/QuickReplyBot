// ============================================================
// api/voice/configure.js — Vercel Serverless Function
// ============================================================
// Convenience endpoint to configure a Twilio phone number's
// voice webhook so it points to /api/voice/incoming with a
// status callback to /api/voice/status.
//
// POST /api/voice/configure
// Body: { phone_number, slug, twilio_account_sid, twilio_auth_token }
//
// Requires header: x-admin-password
//
// Uses the Twilio REST API to:
//   1. List incoming phone numbers matching phone_number
//   2. Update the number's VoiceUrl and StatusCallback
//
// Environment variables:
//   ADMIN_PASSWORD       — password for admin access
//   SUPABASE_URL         — Supabase project URL
//   SUPABASE_SERVICE_KEY — service-role key (bypasses RLS)
// ============================================================

export default async function handler(req, res) {
  // ---- CORS ----
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-password');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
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

  // ---- Validate body ----
  const body = req.body || {};
  const { phone_number, slug, twilio_account_sid, twilio_auth_token } = body;

  if (!phone_number || !slug || !twilio_account_sid || !twilio_auth_token) {
    return res.status(400).json({
      error: 'Missing required fields: phone_number, slug, twilio_account_sid, twilio_auth_token',
    });
  }

  try {
    // ---- Determine the base URL for webhook endpoints ----
    // Use the request host to build absolute URLs
    const protocol = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const baseUrl = `${protocol}://${host}`;

    const voiceUrl = `${baseUrl}/api/voice/incoming`;
    const statusCallbackUrl = `${baseUrl}/api/voice/status`;

    // ---- Step 1: Find the phone number SID via Twilio API ----
    const twilioAuth = Buffer.from(`${twilio_account_sid}:${twilio_auth_token}`).toString('base64');

    const searchRes = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilio_account_sid)}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phone_number)}`,
      {
        headers: {
          'Authorization': `Basic ${twilioAuth}`,
          'Accept': 'application/json',
        },
      }
    );

    if (!searchRes.ok) {
      const errText = await searchRes.text();
      console.error('Twilio phone number search error:', searchRes.status, errText);
      return res.status(502).json({ error: 'Failed to look up phone number in Twilio' });
    }

    const searchData = await searchRes.json();

    if (!searchData.incoming_phone_numbers || searchData.incoming_phone_numbers.length === 0) {
      return res.status(404).json({
        error: `Phone number ${phone_number} not found in Twilio account`,
      });
    }

    const phoneSid = searchData.incoming_phone_numbers[0].sid;

    // ---- Step 2: Update the phone number's webhook URLs ----
    const updateParams = new URLSearchParams({
      VoiceUrl: voiceUrl,
      VoiceMethod: 'POST',
      StatusCallback: statusCallbackUrl,
      StatusCallbackMethod: 'POST',
    });

    const updateRes = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilio_account_sid)}/IncomingPhoneNumbers/${phoneSid}.json`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${twilioAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: updateParams.toString(),
      }
    );

    if (!updateRes.ok) {
      const errText = await updateRes.text();
      console.error('Twilio phone number update error:', updateRes.status, errText);
      return res.status(502).json({ error: 'Failed to update phone number webhooks in Twilio' });
    }

    const updatedNumber = await updateRes.json();

    return res.status(200).json({
      success: true,
      phone_number: updatedNumber.phone_number,
      phone_sid: updatedNumber.sid,
      voice_url: updatedNumber.voice_url,
      status_callback: updatedNumber.status_callback,
    });
  } catch (error) {
    console.error('Voice configure error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
