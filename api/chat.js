// ============================================================
// api/chat.js — Vercel Serverless Function (10K scale)
// ============================================================
// Proxies chat messages to Claude API with per-client rate
// limiting and usage tracking.
//
// Environment variables required:
//   CLAUDE_API_KEY
//   SUPABASE_URL (optional — for usage tracking)
//   SUPABASE_SERVICE_KEY (optional — for usage tracking)
//   ALLOWED_ORIGINS (optional — global fallback)
// ============================================================

import { getCached, setCached } from './_cache.js';

// Per-IP rate limiter (resets on cold start)
const rateLimitMap = new Map();

function isRateLimited(key, maxPerMinute = 20) {
  const now = Date.now();
  const windowMs = 60 * 1000;

  if (!rateLimitMap.has(key)) {
    rateLimitMap.set(key, []);
  }

  // Evict map entries if too many keys (prevent memory leak at scale)
  if (rateLimitMap.size > 50000) {
    const keys = rateLimitMap.keys();
    for (let i = 0; i < 10000; i++) {
      rateLimitMap.delete(keys.next().value);
    }
  }

  const timestamps = rateLimitMap.get(key).filter(t => now - t < windowMs);
  timestamps.push(now);
  rateLimitMap.set(key, timestamps);

  return timestamps.length > maxPerMinute;
}

export default async function handler(req, res) {
  // ---- CORS ----
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : null;

  const origin = req.headers.origin || req.headers.referer || '';

  if (allowedOrigins) {
    const isAllowed = allowedOrigins.some(allowed => origin.startsWith(allowed));
    if (isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    } else {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigins[0]);
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }

  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Rate limiting (per IP + slug combo for multi-tenant) ----
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || 'unknown';

  const { system, messages, slug } = req.body || {};

  const rateLimitKey = slug ? `${clientIp}:${slug}` : clientIp;
  const maxPerMinute = parseInt(process.env.RATE_LIMIT_PER_MINUTE || '20', 10);

  if (isRateLimited(rateLimitKey, maxPerMinute)) {
    return res.status(429).json({
      error: 'Too many requests. Please wait a moment and try again.',
    });
  }

  // ---- Validate request body ----
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Messages array is required' });
  }

  if (messages.length > 50) {
    return res.status(400).json({ error: 'Conversation too long. Please start a new chat.' });
  }

  for (const msg of messages) {
    if (!msg.role || !msg.content) {
      return res.status(400).json({ error: 'Each message must have role and content' });
    }
    if (!['user', 'assistant'].includes(msg.role)) {
      return res.status(400).json({ error: 'Message role must be user or assistant' });
    }
    if (typeof msg.content === 'string' && msg.content.length > 5000) {
      return res.status(400).json({ error: 'Message too long' });
    }
  }

  // ---- Resolve system prompt (prefer DB over client-supplied) ----
  let systemPrompt = system || '';
  if (slug && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
    const cacheKey = `system_prompt:${slug}`;
    let cached = getCached(cacheKey);
    if (!cached) {
      try {
        const spRes = await fetch(
          `${process.env.SUPABASE_URL}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=system_prompt&limit=1`,
          {
            headers: {
              'apikey': process.env.SUPABASE_SERVICE_KEY,
              'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
              'Accept': 'application/json',
            },
          }
        );
        if (spRes.ok) {
          const rows = await spRes.json();
          if (rows && rows.length > 0 && rows[0].system_prompt) {
            cached = rows[0].system_prompt;
            setCached(cacheKey, cached, 300);
          }
        }
      } catch (e) {
        // Fall back to client-supplied prompt
      }
    }
    if (cached) {
      systemPrompt = cached;
    }
  }

  // ---- Call Claude API ----
  const apiKey = process.env.CLAUDE_API_KEY;

  if (!apiKey) {
    console.error('CLAUDE_API_KEY environment variable is not set');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    const claudeResponse = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 500,
        system: systemPrompt,
        messages: messages,
      }),
    });

    if (!claudeResponse.ok) {
      const errorData = await claudeResponse.json().catch(() => ({}));
      console.error('Claude API error:', claudeResponse.status, errorData);

      if (claudeResponse.status === 429) {
        return res.status(429).json({ error: 'AI service is busy. Please try again in a moment.' });
      }
      return res.status(502).json({ error: 'AI service temporarily unavailable' });
    }

    const data = await claudeResponse.json();

    // ---- Track usage async (fire-and-forget) ----
    if (slug && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
      trackUsage(slug, process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY).catch(() => {});
    }

    return res.status(200).json({
      content: data.content,
    });

  } catch (error) {
    console.error('Proxy error:', error.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

// Fire-and-forget usage tracking
async function trackUsage(slug, supabaseUrl, supabaseKey) {
  try {
    await fetch(
      `${supabaseUrl}/rest/v1/rpc/increment_conversation_count`,
      {
        method: 'POST',
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ slug_param: slug }),
      }
    );
  } catch (e) {
    // Silent fail — usage tracking should never break chat
  }
}
