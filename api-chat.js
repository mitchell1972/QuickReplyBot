// ============================================================
// api/chat.js — Vercel Serverless Function
// ============================================================
// This sits between your chat widget and Claude's API.
// Your API key stays on the server — never exposed to browsers.
//
// Environment variable required:
//   CLAUDE_API_KEY = your Anthropic API key
//
// Optional environment variables:
//   ALLOWED_ORIGINS = comma-separated list of allowed domains
//                     e.g. "https://smithsplumbing.co.uk,https://riverside-dental.co.uk"
//                     If not set, allows all origins (fine for testing)
//
//   RATE_LIMIT_PER_MINUTE = max requests per IP per minute (default: 20)
// ============================================================

// Simple in-memory rate limiter (resets when function cold-starts)
const rateLimitMap = new Map();

function isRateLimited(ip, maxPerMinute = 20) {
  const now = Date.now();
  const windowMs = 60 * 1000;

  if (!rateLimitMap.has(ip)) {
    rateLimitMap.set(ip, []);
  }

  const timestamps = rateLimitMap.get(ip).filter(t => now - t < windowMs);
  timestamps.push(now);
  rateLimitMap.set(ip, timestamps);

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

  // Handle preflight
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Only POST allowed
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Rate limiting ----
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || 'unknown';

  const maxPerMinute = parseInt(process.env.RATE_LIMIT_PER_MINUTE || '20', 10);

  if (isRateLimited(clientIp, maxPerMinute)) {
    return res.status(429).json({
      error: 'Too many requests. Please wait a moment and try again.',
    });
  }

  // ---- Validate request body ----
  const { system, messages } = req.body || {};

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Messages array is required' });
  }

  // Cap conversation length to prevent abuse
  if (messages.length > 50) {
    return res.status(400).json({ error: 'Conversation too long. Please start a new chat.' });
  }

  // Validate each message has role and content
  for (const msg of messages) {
    if (!msg.role || !msg.content) {
      return res.status(400).json({ error: 'Each message must have role and content' });
    }
    if (!['user', 'assistant'].includes(msg.role)) {
      return res.status(400).json({ error: 'Message role must be user or assistant' });
    }
    // Prevent prompt injection via extremely long messages
    if (typeof msg.content === 'string' && msg.content.length > 5000) {
      return res.status(400).json({ error: 'Message too long' });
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
        system: system || '',
        messages: messages,
      }),
    });

    if (!claudeResponse.ok) {
      const errorData = await claudeResponse.json().catch(() => ({}));
      console.error('Claude API error:', claudeResponse.status, errorData);

      // Don't expose internal API errors to the client
      if (claudeResponse.status === 429) {
        return res.status(429).json({ error: 'AI service is busy. Please try again in a moment.' });
      }
      return res.status(502).json({ error: 'AI service temporarily unavailable' });
    }

    const data = await claudeResponse.json();

    // Return only the content — don't leak usage stats or internal metadata
    return res.status(200).json({
      content: data.content,
    });

  } catch (error) {
    console.error('Proxy error:', error.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
