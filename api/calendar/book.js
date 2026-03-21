// ============================================================
// api/calendar/book.js — Vercel Serverless Function
// ============================================================
// Books an appointment on the client's connected calendar
// (Google or Microsoft) and saves the lead to Supabase.
//
// POST /api/calendar/book
// Body: { slug, date, time, duration, customer_name,
//         customer_phone, customer_email, service }
//
// Environment variables required:
//   GOOGLE_CLIENT_ID        — Google OAuth2 client ID
//   GOOGLE_CLIENT_SECRET    — Google OAuth2 client secret
//   MICROSOFT_CLIENT_ID     — Microsoft OAuth2 client ID
//   MICROSOFT_CLIENT_SECRET — Microsoft OAuth2 client secret
//   SUPABASE_URL            — Supabase project URL
//   SUPABASE_SERVICE_KEY    — service-role key (bypasses RLS)
// ============================================================

import { refreshAccessToken } from './_google-auth.js';
import { refreshMicrosoftAccessToken } from './_microsoft-auth.js';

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

  // ---- Validate body ----
  const {
    slug,
    date,
    time,
    duration: durationParam,
    customer_name,
    customer_phone,
    customer_email,
    service,
  } = req.body || {};

  if (!slug) {
    return res.status(400).json({ error: 'Missing required field: slug' });
  }

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Missing or invalid date (expected YYYY-MM-DD)' });
  }

  if (!time || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'Missing or invalid time (expected HH:MM)' });
  }

  if (!customer_name && !customer_phone && !customer_email) {
    return res.status(400).json({ error: 'At least one of customer_name, customer_phone, or customer_email is required' });
  }

  const duration = parseInt(durationParam, 10) || 30;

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
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=id,business_name,google_refresh_token,google_access_token,google_token_expiry,microsoft_refresh_token,microsoft_access_token,microsoft_token_expiry,calendar_provider,calendar_connected,timezone&limit=1`,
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

    if (!client.calendar_connected) {
      return res.status(400).json({ error: 'Calendar is not connected for this client' });
    }

    // ---- Determine calendar provider ----
    const provider = resolveProvider(client);

    if (!provider) {
      return res.status(400).json({ error: 'No calendar provider connected. Please connect Google or Microsoft Calendar.' });
    }

    // ---- Build event times ----
    const timezone = client.timezone || 'Europe/London';
    const startDateTime = `${date}T${time}:00`;

    const startDate = new Date(`${startDateTime}Z`);
    const endDate = new Date(startDate.getTime() + duration * 60 * 1000);
    const endTime = endDate.toISOString().slice(11, 16);
    const endDateTime = `${date}T${endTime}:00`;

    // ---- Check availability before booking ----
    const accessToken = provider === 'microsoft'
      ? await refreshMicrosoftAccessToken(client, supabaseUrl, supabaseKey)
      : await refreshAccessToken(client, supabaseUrl, supabaseKey);

    const isAvailable = await checkSlotAvailable(provider, accessToken, date, time, duration, timezone);

    if (!isAvailable) {
      return res.status(409).json({
        error: 'This time slot is already booked. Please choose a different time.',
        date,
        time,
        duration,
      });
    }

    // ---- Build event details ----
    const summary = service
      ? `${service} - ${customer_name || 'Customer'}`
      : customer_name || 'Appointment';

    const descriptionParts = ['Booked via QuickReply AI'];
    if (customer_name) descriptionParts.push(`Customer: ${customer_name}`);
    if (customer_phone) descriptionParts.push(`Phone: ${customer_phone}`);
    if (customer_email) descriptionParts.push(`Email: ${customer_email}`);

    // ---- Create calendar event ----
    let event;

    if (provider === 'microsoft') {
      event = await createMicrosoftEvent(accessToken, {
        summary,
        description: descriptionParts.join('\n'),
        startDateTime,
        endDateTime,
        timezone,
        customer_email,
      });
    } else {
      event = await createGoogleEvent(accessToken, {
        summary,
        description: descriptionParts.join('\n'),
        startDateTime,
        endDateTime,
        timezone,
        customer_email,
      });
    }

    // ---- Save lead to Supabase ----
    const leadPayload = {
      client_id: client.id,
      name: customer_name || null,
      phone: customer_phone || null,
      email: customer_email || null,
      details: service
        ? `Appointment: ${service} on ${date} at ${time}`
        : `Appointment on ${date} at ${time}`,
    };

    const leadRes = await fetch(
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

    if (!leadRes.ok) {
      // Log but don't fail — the calendar event is already created
      const errText = await leadRes.text();
      console.error('Lead insert error:', leadRes.status, errText);
    }

    return res.status(201).json({
      success: true,
      event_id: event.id,
      start: `${date}T${time}`,
      end: `${date}T${endTime}`,
    });
  } catch (error) {
    console.error('Book endpoint error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}

// ---- Availability check before booking ----

async function checkSlotAvailable(provider, accessToken, date, time, duration, timezone) {
  const startDT = `${date}T${time}:00`;
  const startMs = new Date(`${startDT}Z`).getTime();
  const endMs = startMs + duration * 60 * 1000;
  const endDT = new Date(endMs).toISOString().replace('.000Z', '');

  let events = [];

  if (provider === 'google') {
    const timeMin = encodeURIComponent(`${date}T${time}:00Z`);
    const timeMax = encodeURIComponent(new Date(endMs).toISOString());

    const res = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true&orderBy=startTime&timeZone=${encodeURIComponent(timezone)}`,
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Accept': 'application/json',
        },
      }
    );

    if (res.ok) {
      const data = await res.json();
      events = data.items || [];
    }
  } else if (provider === 'microsoft') {
    const startDateTime = encodeURIComponent(`${date}T${time}:00`);
    const endDateTime = encodeURIComponent(endDT);

    const res = await fetch(
      `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${startDateTime}&endDateTime=${endDateTime}&$select=start,end,subject`,
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Accept': 'application/json',
          'Prefer': `outlook.timezone="${timezone}"`,
        },
      }
    );

    if (res.ok) {
      const data = await res.json();
      events = data.value || [];
    }
  }

  // If there are any events in that time window, the slot is taken
  return events.length === 0;
}

// ---- Provider resolution ----

/**
 * Determine which calendar provider to use based on the client record.
 * @param {object} client — row from clients table
 * @returns {'google'|'microsoft'|null}
 */
function resolveProvider(client) {
  if (client.calendar_provider === 'microsoft') return 'microsoft';
  if (client.calendar_provider === 'google') return 'google';

  // Fallback: infer from available tokens
  if (client.microsoft_refresh_token && !client.google_refresh_token) return 'microsoft';
  if (client.google_refresh_token) return 'google';

  return null;
}

// ---- Google Calendar helpers ----

async function createGoogleEvent(accessToken, details) {
  const eventPayload = {
    summary: details.summary,
    description: details.description,
    start: {
      dateTime: details.startDateTime,
      timeZone: details.timezone,
    },
    end: {
      dateTime: details.endDateTime,
      timeZone: details.timezone,
    },
  };

  if (details.customer_email) {
    eventPayload.attendees = [{ email: details.customer_email }];
  }

  const calRes = await fetch(
    'https://www.googleapis.com/calendar/v3/calendars/primary/events',
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(eventPayload),
    }
  );

  if (!calRes.ok) {
    const errText = await calRes.text();
    console.error('Google Calendar event creation error:', calRes.status, errText);
    throw new Error('Failed to create calendar event');
  }

  return await calRes.json();
}

// ---- Microsoft Calendar helpers ----

async function createMicrosoftEvent(accessToken, details) {
  const eventPayload = {
    subject: details.summary,
    body: {
      contentType: 'text',
      content: details.description,
    },
    start: {
      dateTime: details.startDateTime,
      timeZone: details.timezone,
    },
    end: {
      dateTime: details.endDateTime,
      timeZone: details.timezone,
    },
  };

  if (details.customer_email) {
    eventPayload.attendees = [
      {
        emailAddress: { address: details.customer_email },
        type: 'required',
      },
    ];
  }

  const calRes = await fetch(
    'https://graph.microsoft.com/v1.0/me/events',
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(eventPayload),
    }
  );

  if (!calRes.ok) {
    const errText = await calRes.text();
    console.error('Microsoft Calendar event creation error:', calRes.status, errText);
    throw new Error('Failed to create calendar event');
  }

  return await calRes.json();
}
