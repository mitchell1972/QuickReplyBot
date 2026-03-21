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
//   RESEND_API_KEY       — Resend API key for email notifications
// ============================================================

import { checkRateLimit } from './_cache.js';

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#x27;');
}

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

  // ---- Rate limiting (per IP) ----
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const rateCheck = await checkRateLimit(`lead:${clientIp}`, 10, 60);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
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
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=id,webhook_url,business_name,email&limit=1`,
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

    // ---- Send email notification via Resend ----
    if (client.email && process.env.RESEND_API_KEY) {
      try {
        const leadName = lead.name || 'Someone';
        const capturedAt = new Date().toLocaleString('en-US', {
          dateStyle: 'medium',
          timeStyle: 'short',
        });

        const htmlBody = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin:0;padding:0;background-color:#F9FAFB;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#F9FAFB;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="100%" style="max-width:560px;background-color:#FFFFFF;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1);">
          <!-- Header -->
          <tr>
            <td style="background-color:#0D9488;padding:24px 32px;">
              <h1 style="margin:0;color:#FFFFFF;font-size:20px;font-weight:600;">New Lead Captured</h1>
              <p style="margin:4px 0 0;color:#CCFBF1;font-size:14px;">${escapeHtml(client.business_name) || 'Your Website'}</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:24px 32px;">
              <p style="margin:0 0 20px;color:#374151;font-size:15px;line-height:1.5;">
                A new visitor just submitted their information on your website. Here are the details:
              </p>
              <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:6px;overflow:hidden;">
                ${lead.name ? `<tr>
                  <td style="padding:12px 16px;background-color:#F9FAFB;border-bottom:1px solid #E5E7EB;font-size:13px;color:#6B7280;font-weight:600;width:120px;">Name</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #E5E7EB;font-size:14px;color:#111827;">${escapeHtml(lead.name)}</td>
                </tr>` : ''}
                ${lead.phone ? `<tr>
                  <td style="padding:12px 16px;background-color:#F9FAFB;border-bottom:1px solid #E5E7EB;font-size:13px;color:#6B7280;font-weight:600;width:120px;">Phone</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #E5E7EB;font-size:14px;color:#111827;">${escapeHtml(lead.phone)}</td>
                </tr>` : ''}
                ${lead.email ? `<tr>
                  <td style="padding:12px 16px;background-color:#F9FAFB;border-bottom:1px solid #E5E7EB;font-size:13px;color:#6B7280;font-weight:600;width:120px;">Email</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #E5E7EB;font-size:14px;color:#111827;"><a href="mailto:${escapeHtml(lead.email)}" style="color:#0D9488;text-decoration:none;">${escapeHtml(lead.email)}</a></td>
                </tr>` : ''}
                ${lead.details ? `<tr>
                  <td style="padding:12px 16px;background-color:#F9FAFB;border-bottom:1px solid #E5E7EB;font-size:13px;color:#6B7280;font-weight:600;width:120px;">Interested In</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #E5E7EB;font-size:14px;color:#111827;">${escapeHtml(lead.details)}</td>
                </tr>` : ''}
                <tr>
                  <td style="padding:12px 16px;background-color:#F9FAFB;font-size:13px;color:#6B7280;font-weight:600;width:120px;">Received</td>
                  <td style="padding:12px 16px;font-size:14px;color:#111827;">${capturedAt}</td>
                </tr>
              </table>
              <p style="margin:20px 0 0;color:#6B7280;font-size:13px;line-height:1.5;">
                Follow up quickly to maximize your chances of converting this lead.
              </p>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:16px 32px;background-color:#F9FAFB;border-top:1px solid #E5E7EB;text-align:center;">
              <p style="margin:0;color:#9CA3AF;font-size:12px;">Powered by <span style="color:#0D9488;font-weight:600;">QuickReply</span> from Mitoba Consulting</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

        const emailRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: 'Mitoba Consulting <leads@mitobaconsulting.com>',
            reply_to: 'hello@mitobaconsulting.com',
            to: [client.email],
            subject: `${escapeHtml(leadName)} enquired via your website`,
            html: htmlBody,
            text: `New lead for ${client.business_name || 'your business'}:\n\nName: ${lead.name || 'Not provided'}\nEmail: ${lead.email || 'Not provided'}\nPhone: ${lead.phone || 'Not provided'}\nInterested in: ${lead.details || 'Not specified'}\nReceived: ${capturedAt}\n\nFollow up quickly to maximise your chances of converting this lead.\n\n— QuickReply from Mitoba Consulting`,
            headers: {
              'List-Unsubscribe': '<mailto:hello@mitobaconsulting.com?subject=Unsubscribe>',
            },
          }),
        });

        if (!emailRes.ok) {
          const errText = await emailRes.text();
          console.error('Resend email error:', emailRes.status, errText);
        }
      } catch (emailErr) {
        // Log but don't fail — the lead is already saved
        console.error('Email notification error:', emailErr.message);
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
