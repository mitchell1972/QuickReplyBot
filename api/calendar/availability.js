// ============================================================
// api/calendar/availability.js — Vercel Serverless Function
// ============================================================
// Returns available appointment slots for a given date by
// querying the client's connected calendar (Google or Microsoft)
// and subtracting existing events from business hours.
//
// GET /api/calendar/availability?slug=xxx&date=2025-06-15&duration=30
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
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Validate query params ----
  const { slug, date, duration: durationParam } = req.query;

  if (!slug || typeof slug !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid slug' });
  }

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Missing or invalid date (expected YYYY-MM-DD)' });
  }

  const duration = parseInt(durationParam, 10) || 30;

  if (duration < 5 || duration > 480) {
    return res.status(400).json({ error: 'Duration must be between 5 and 480 minutes' });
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
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=id,google_refresh_token,google_access_token,google_token_expiry,microsoft_refresh_token,microsoft_access_token,microsoft_token_expiry,calendar_provider,calendar_connected,business_hours_start,business_hours_end,timezone&limit=1`,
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

    // ---- Build time range for the requested date ----
    const timezone = client.timezone || 'Europe/London';
    const businessStart = client.business_hours_start || '09:00';
    const businessEnd = client.business_hours_end || '17:00';

    const dayStart = `${date}T00:00:00`;
    const dayEnd = `${date}T23:59:59`;

    // ---- Fetch events from the appropriate calendar ----
    let busySlots;

    if (provider === 'microsoft') {
      const accessToken = await refreshMicrosoftAccessToken(client, supabaseUrl, supabaseKey);
      busySlots = await fetchMicrosoftEvents(accessToken, date, dayStart, dayEnd, timezone);
    } else {
      const accessToken = await refreshAccessToken(client, supabaseUrl, supabaseKey);
      busySlots = await fetchGoogleEvents(accessToken, dayStart, dayEnd, date, timezone);
    }

    // ---- Compute available slots ----
    const startMinutes = parseTime(businessStart);
    const endMinutes = parseTime(businessEnd);
    const available = [];

    for (let slotStart = startMinutes; slotStart + duration <= endMinutes; slotStart += duration) {
      const slotEnd = slotStart + duration;
      const overlaps = busySlots.some(
        (busy) => slotStart < busy.end && slotEnd > busy.start
      );
      if (!overlaps) {
        available.push({
          start: formatMinutes(slotStart),
          end: formatMinutes(slotEnd),
        });
      }
    }

    return res.status(200).json({
      date,
      timezone,
      duration,
      business_hours: { start: businessStart, end: businessEnd },
      available_slots: available,
    });
  } catch (error) {
    console.error('Availability error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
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

async function fetchGoogleEvents(accessToken, dayStart, dayEnd, date, timezone) {
  // Convert to ISO strings with timezone offset for Google API
  const timeMin = new Date(toTimezoneISO(dayStart, timezone)).toISOString();
  const timeMax = new Date(toTimezoneISO(dayEnd, timezone)).toISOString();

  const calParams = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: 'true',
    orderBy: 'startTime',
  });

  const calRes = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${calParams.toString()}`,
    {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Accept': 'application/json',
      },
    }
  );

  if (!calRes.ok) {
    const errText = await calRes.text();
    console.error('Google Calendar API error:', calRes.status, errText);
    throw new Error('Failed to fetch calendar events');
  }

  const calData = await calRes.json();
  const events = calData.items || [];

  return events
    .filter((e) => e.status !== 'cancelled')
    .map((e) => ({
      start: toMinutesSinceMidnight(e.start.dateTime || `${date}T00:00:00`, timezone),
      end: toMinutesSinceMidnight(e.end.dateTime || `${date}T23:59:59`, timezone),
    }));
}

// ---- Microsoft Calendar helpers ----

async function fetchMicrosoftEvents(accessToken, date, dayStart, dayEnd, timezone) {
  // Microsoft Graph expects ISO 8601 datetime strings
  const startDateTime = new Date(toTimezoneISO(dayStart, timezone)).toISOString();
  const endDateTime = new Date(toTimezoneISO(dayEnd, timezone)).toISOString();

  const calParams = new URLSearchParams({
    startDateTime,
    endDateTime,
    '$select': 'start,end,subject',
  });

  const calRes = await fetch(
    `https://graph.microsoft.com/v1.0/me/calendarView?${calParams.toString()}`,
    {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Accept': 'application/json',
        'Prefer': `outlook.timezone="${timezone}"`,
      },
    }
  );

  if (!calRes.ok) {
    const errText = await calRes.text();
    console.error('Microsoft Calendar API error:', calRes.status, errText);
    throw new Error('Failed to fetch calendar events');
  }

  const calData = await calRes.json();
  const events = calData.value || [];

  return events.map((e) => ({
    start: toMinutesSinceMidnight(e.start.dateTime || `${date}T00:00:00`, timezone),
    end: toMinutesSinceMidnight(e.end.dateTime || `${date}T23:59:59`, timezone),
  }));
}

// ---- Utility helpers ----

/** Parse "HH:MM" into minutes since midnight */
function parseTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + (m || 0);
}

/** Format minutes since midnight back to "HH:MM" */
function formatMinutes(mins) {
  const h = String(Math.floor(mins / 60)).padStart(2, '0');
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
}

/**
 * Convert a dateTime string to minutes since midnight in the given timezone.
 * Falls back to parsing the time portion directly.
 */
function toMinutesSinceMidnight(dateTimeStr, timezone) {
  try {
    const d = new Date(dateTimeStr);
    const parts = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone,
    }).formatToParts(d);
    const hour = parseInt(parts.find((p) => p.type === 'hour').value, 10);
    const minute = parseInt(parts.find((p) => p.type === 'minute').value, 10);
    return hour * 60 + minute;
  } catch {
    // Fallback: parse time portion directly
    const match = dateTimeStr.match(/T(\d{2}):(\d{2})/);
    if (match) return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
    return 0;
  }
}

/**
 * Build an ISO-ish datetime string that Date() can parse,
 * approximating the given IANA timezone. Used for calendar API timeMin/timeMax.
 */
function toTimezoneISO(localDatetime, timezone) {
  // Create a date object and format it in the target timezone
  // This is a simple approach — for production you might use a library
  const d = new Date(localDatetime + 'Z');
  try {
    const formatted = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d);
    return formatted.replace(' ', 'T') + 'Z';
  } catch {
    return localDatetime + 'Z';
  }
}
