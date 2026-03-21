// ============================================================
// api/voice/respond.js — Vercel Serverless Function
// ============================================================
// Handles the voice conversation loop. Receives transcribed
// speech from Twilio, sends it to Claude with the client's
// system prompt (adapted for voice), and responds with TwiML.
//
// Conversation history is stored in Supabase in the
// voice_conversations table (keyed by CallSid).
//
// POST /api/voice/respond?CallSid=xxx&slug=yyy  (called by Twilio)
//
// Environment variables required:
//   SUPABASE_URL
//   SUPABASE_SERVICE_KEY
//   CLAUDE_API_KEY
// ============================================================

import { getCached, setCached } from '../_cache.js';
import { getBaseUrl } from '../_auth.js';
import { validateTwilioSignature } from '../_twilio.js';

// In-memory fallback for conversation history (survives warm invocations)
const conversationCache = new Map();

const VOICE_SYSTEM_ADDENDUM = `

You are speaking on a phone call. Keep responses short (1-3 sentences). Be conversational and natural. Don't use markdown, bullet points, or formatting — speak naturally. When you've captured the caller's name and phone/email, include the [LEAD_CAPTURED] JSON block exactly like this:
[LEAD_CAPTURED]{"name":"...","phone":"...","email":"...","details":"..."}[/LEAD_CAPTURED]
Continue speaking naturally after the block — the caller will not see it.

If the caller wants to book an appointment, ask them: 1) What service they need, 2) Their preferred date, 3) Their preferred time. Once you have all three, include a booking tag at the end of your message:
[BOOK_APPOINTMENT]{"service":"Teeth cleaning","date":"2026-03-25","time":"14:00","duration":30,"customer_name":"...","customer_phone":"...","customer_email":"..."}[/BOOK_APPOINTMENT]
The system will check availability and create the booking. If the slot is taken, you'll be informed and can suggest alternatives. Continue speaking naturally after the block — the caller will not see it.

If the caller asks to speak to a real person, a human, someone in charge, the manager, or the business owner, respond with exactly [TRANSFER_CALL] at the end of your message. Say something like "Of course, let me put you through now." before the tag. The caller will not see the tag.`;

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
    console.warn('WARNING: Twilio signature validation failed for /api/voice/respond');
    res.setHeader('Content-Type', 'text/xml');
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
  const apiKey = process.env.CLAUDE_API_KEY;

  if (!supabaseUrl || !supabaseKey || !apiKey) {
    console.error('Missing required env vars: SUPABASE_URL, SUPABASE_SERVICE_KEY, or CLAUDE_API_KEY');
    res.setHeader('Content-Type', 'text/xml');
    return res.status(500).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, we are experiencing technical difficulties. Please try again later.</Say></Response>'
    );
  }

  // ---- Extract params ----
  const CallSid = req.query.CallSid || req.body.CallSid;
  const slug = req.query.slug || req.body.slug;
  const SpeechResult = req.body.SpeechResult || '';

  if (!CallSid || !slug) {
    console.error('Missing CallSid or slug');
    res.setHeader('Content-Type', 'text/xml');
    return res.status(400).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, something went wrong.</Say><Hangup/></Response>'
    );
  }

  // ---- Handle empty speech (timeout / silence) ----
  if (!SpeechResult.trim()) {
    const actionUrl = `/api/voice/respond?CallSid=${encodeURIComponent(CallSid)}&slug=${encodeURIComponent(slug)}`;
    res.setHeader('Content-Type', 'text/xml');
    return res.status(200).send(
      `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Amy">I didn't quite catch that. Could you please repeat?</Say>
  <Gather input="speech" action="${escapeXml(actionUrl)}" method="POST" speechTimeout="auto" language="en-GB" />
  <Say voice="Polly.Amy">I still didn't hear anything. Goodbye.</Say>
  <Hangup/>
</Response>`
    );
  }

  try {
    // ---- Fetch conversation history from Supabase ----
    let messages = [];

    const convRes = await fetch(
      `${supabaseUrl}/rest/v1/voice_conversations?call_sid=eq.${encodeURIComponent(CallSid)}&select=messages&limit=1`,
      {
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Accept': 'application/json',
        },
      }
    );

    if (convRes.ok) {
      const rows = await convRes.json();
      if (rows && rows.length > 0 && Array.isArray(rows[0].messages)) {
        messages = rows[0].messages;
      }
    } else {
      // Fall back to in-memory cache
      console.error('Failed to fetch conversation from Supabase, using in-memory fallback');
      messages = conversationCache.get(CallSid) || [];
    }

    // ---- Add user message ----
    messages.push({ role: 'user', content: SpeechResult });

    // Limit conversation length to prevent token overflow
    if (messages.length > 30) {
      messages = messages.slice(-20);
    }

    // ---- Fetch client system prompt (cached 5 min) ----
    let client = getCached(`client:${slug}`);

    if (!client) {
      const clientRes = await fetch(
        `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=system_prompt,business_name,email,transfer_phone,voice_name,voice_language&limit=1`,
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
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, we are experiencing technical difficulties.</Say><Hangup/></Response>'
        );
      }

      const clients = await clientRes.json();

      if (!clients || clients.length === 0) {
        res.setHeader('Content-Type', 'text/xml');
        return res.status(200).send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, this service is no longer available. Goodbye.</Say><Hangup/></Response>'
        );
      }

      client = clients[0];

      // Cache only the fields needed for voice responses
      setCached(`client:${slug}`, {
        system_prompt: client.system_prompt,
        business_name: client.business_name,
        email: client.email,
        transfer_phone: client.transfer_phone,
        voice_name: client.voice_name,
        voice_language: client.voice_language,
      }, 300);
    }
    const systemPrompt = (client.system_prompt || '') + VOICE_SYSTEM_ADDENDUM;

    // ---- Call Claude API ----
    const claudeResponse = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 300,
        system: systemPrompt,
        messages: messages,
      }),
    });

    if (!claudeResponse.ok) {
      const errorData = await claudeResponse.json().catch(() => ({}));
      console.error('Claude API error:', claudeResponse.status, errorData);
      res.setHeader('Content-Type', 'text/xml');
      return res.status(502).send(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, I\'m having trouble thinking right now. Could you call back in a moment?</Say><Hangup/></Response>'
      );
    }

    const data = await claudeResponse.json();
    const rawReply = (data.content && data.content[0] && data.content[0].text) || '';

    // ---- Parse lead capture block ----
    const leadMatch = rawReply.match(/\[LEAD_CAPTURED\](.*?)\[\/LEAD_CAPTURED\]/s);

    if (leadMatch) {
      try {
        const leadData = JSON.parse(leadMatch[1]);

        // Save lead to Supabase (fire-and-forget)
        saveLead(slug, leadData, supabaseUrl, supabaseKey).catch((err) => {
          console.error('Failed to save voice lead:', err.message);
        });
      } catch (parseErr) {
        console.error('Failed to parse lead JSON:', parseErr.message);
      }
    }

    // ---- Parse appointment booking block ----
    const bookingMatch = rawReply.match(/\[BOOK_APPOINTMENT\](.*?)\[\/BOOK_APPOINTMENT\]/s);
    let bookingResultMessage = '';

    if (bookingMatch) {
      try {
        const bookingData = JSON.parse(bookingMatch[1]);
        const baseUrl = getBaseUrl(req);
        const bookingRes = await fetch(`${baseUrl}/api/calendar/book`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slug: slug,
            service: bookingData.service || '',
            date: bookingData.date || '',
            time: bookingData.time || '',
            duration: bookingData.duration || 30,
            customer_name: bookingData.customer_name || '',
            customer_phone: bookingData.customer_phone || '',
            customer_email: bookingData.customer_email || '',
          }),
        });

        if (bookingRes.ok) {
          const bookingResult = await bookingRes.json();
          bookingResultMessage = ` Your appointment has been confirmed for ${bookingData.date} at ${bookingData.time}.`;
        } else {
          const bookingErr = await bookingRes.json().catch(() => ({}));
          console.error('Booking API error:', bookingRes.status, bookingErr);
          bookingResultMessage = ` Unfortunately that time slot isn't available. Could you try another date or time?`;
        }
      } catch (bookingParseErr) {
        console.error('Failed to parse booking JSON:', bookingParseErr.message);
        bookingResultMessage = ` I'm sorry, there was an issue processing the booking. Could you repeat the details?`;
      }
    }

    // ---- Detect transfer request ----
    const wantsTransfer = rawReply.includes('[TRANSFER_CALL]');

    // ---- Clean response for speech ----
    let cleanReply = rawReply
      .replace(/\[LEAD_CAPTURED\].*?\[\/LEAD_CAPTURED\]/gs, '')
      .replace(/\[BOOK_APPOINTMENT\].*?\[\/BOOK_APPOINTMENT\]/gs, '')
      .replace(/\[TRANSFER_CALL\]/g, '')
      .trim();

    // Append booking result to spoken response
    if (bookingResultMessage) {
      cleanReply += bookingResultMessage;
    }

    // ---- Add assistant message to conversation ----
    messages.push({ role: 'assistant', content: rawReply });

    // ---- Persist conversation to Supabase (fire-and-forget) ----
    updateConversation(CallSid, slug, messages, supabaseUrl, supabaseKey).catch((err) => {
      console.error('Failed to update conversation:', err.message);
    });

    // Also update in-memory fallback
    conversationCache.set(CallSid, messages);

    // Evict old entries from in-memory cache to prevent memory leaks
    if (conversationCache.size > 5000) {
      const oldest = conversationCache.keys().next().value;
      conversationCache.delete(oldest);
    }

    // Use client's chosen voice and language
    const voiceName = client.voice_name || 'Polly.Amy';
    const voiceLang = client.voice_language || 'en-GB';

    // ---- Handle transfer to human ----
    if (wantsTransfer && client.transfer_phone) {
      res.setHeader('Content-Type', 'text/xml');
      return res.status(200).send(
        `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${escapeXml(voiceName)}">${escapeXml(cleanReply)}</Say>
  <Dial callerId="${escapeXml(req.body.To || '')}" timeout="30">
    ${escapeXml(client.transfer_phone)}
  </Dial>
  <Say voice="${escapeXml(voiceName)}">Sorry, no one was available to take your call. We'll get back to you as soon as possible. Goodbye.</Say>
  <Hangup/>
</Response>`
      );
    }

    if (wantsTransfer && !client.transfer_phone) {
      // No transfer number configured — apologise
      const actionUrl = `/api/voice/respond?CallSid=${encodeURIComponent(CallSid)}&slug=${encodeURIComponent(slug)}`;
      res.setHeader('Content-Type', 'text/xml');
      return res.status(200).send(
        `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${escapeXml(voiceName)}">I'm sorry, there's no one available to take your call right now. But I've got your details and someone will call you back as soon as possible. Is there anything else I can help with?</Say>
  <Gather input="speech" action="${escapeXml(actionUrl)}" method="POST" speechTimeout="auto" language="${escapeXml(voiceLang)}" />
  <Say voice="${escapeXml(voiceName)}">Goodbye.</Say>
  <Hangup/>
</Response>`
      );
    }

    // ---- Determine if conversation is ending ----
    const lowerReply = cleanReply.toLowerCase();
    const isGoodbye = lowerReply.includes('goodbye') ||
      lowerReply.includes('good bye') ||
      lowerReply.includes('take care') ||
      lowerReply.includes('have a great day') ||
      lowerReply.includes('have a nice day') ||
      lowerReply.includes('talk to you soon');

    // ---- Build TwiML response ----
    if (isGoodbye) {
      res.setHeader('Content-Type', 'text/xml');
      return res.status(200).send(
        `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${escapeXml(voiceName)}">${escapeXml(cleanReply)}</Say>
  <Hangup/>
</Response>`
      );
    }

    const actionUrl = `/api/voice/respond?CallSid=${encodeURIComponent(CallSid)}&slug=${encodeURIComponent(slug)}`;

    res.setHeader('Content-Type', 'text/xml');
    return res.status(200).send(
      `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${escapeXml(voiceName)}">${escapeXml(cleanReply)}</Say>
  <Gather input="speech" action="${escapeXml(actionUrl)}" method="POST" speechTimeout="auto" language="${escapeXml(voiceLang)}" />
  <Say voice="${escapeXml(voiceName)}">Are you still there? Goodbye.</Say>
  <Hangup/>
</Response>`
    );

  } catch (error) {
    console.error('Voice respond error:', error.message);
    res.setHeader('Content-Type', 'text/xml');
    return res.status(500).send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Amy">Sorry, something went wrong. Please try again later.</Say><Hangup/></Response>'
    );
  }
}

// ---- Helper: Save lead to Supabase ----
async function saveLead(slug, leadData, supabaseUrl, supabaseKey) {
  // Look up client ID
  const clientRes = await fetch(
    `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=id,business_name,email,webhook_url&limit=1`,
    {
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`,
        'Accept': 'application/json',
      },
    }
  );

  if (!clientRes.ok) {
    throw new Error(`Client lookup failed: ${clientRes.status}`);
  }

  const clients = await clientRes.json();
  if (!clients || clients.length === 0) {
    throw new Error('Client not found for lead save');
  }

  const client = clients[0];

  const leadPayload = {
    client_id: client.id,
    name: leadData.name || null,
    phone: leadData.phone || null,
    email: leadData.email || null,
    details: leadData.details || null,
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
    throw new Error(`Lead insert failed: ${insertRes.status} ${errText}`);
  }

  const insertedLeads = await insertRes.json();
  const lead = insertedLeads[0];

  // ---- Send email notification via Resend (if configured) ----
  if (client.email && process.env.RESEND_API_KEY) {
    try {
      const leadName = lead.name || 'Someone';
      const capturedAt = new Date().toLocaleString('en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
      });

      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Mitoba Consulting <leads@mitobaconsulting.com>',
          reply_to: 'hello@mitobaconsulting.com',
          to: [client.email],
          subject: `${leadName} called and enquired via phone`,
          text: `New phone lead for ${client.business_name || 'your business'}:\n\nName: ${lead.name || 'Not provided'}\nEmail: ${lead.email || 'Not provided'}\nPhone: ${lead.phone || 'Not provided'}\nInterested in: ${lead.details || 'Not specified'}\nReceived: ${capturedAt}\n\nThis lead was captured during a phone call with your AI assistant.\n\n— QuickReply from Mitoba Consulting`,
        }),
      });
    } catch (emailErr) {
      console.error('Voice lead email notification error:', emailErr.message);
    }
  }

  // ---- Fire webhook if configured ----
  if (client.webhook_url) {
    try {
      await fetch(client.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business: client.business_name,
          source: 'phone_call',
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
      console.error('Voice lead webhook error:', webhookErr.message);
    }
  }
}

// ---- Helper: Update conversation in Supabase ----
async function updateConversation(callSid, slug, messages, supabaseUrl, supabaseKey) {
  // Upsert — update if exists, insert if not
  const upsertRes = await fetch(
    `${supabaseUrl}/rest/v1/voice_conversations?call_sid=eq.${encodeURIComponent(callSid)}`,
    {
      method: 'PATCH',
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal',
      },
      body: JSON.stringify({
        messages: messages,
        updated_at: new Date().toISOString(),
      }),
    }
  );

  if (!upsertRes.ok) {
    const errText = await upsertRes.text();
    throw new Error(`Conversation update failed: ${upsertRes.status} ${errText}`);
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
