// ============================================================
// api/config.js — Vercel Serverless Function (10K scale)
// ============================================================
// Returns client configuration by slug with in-memory caching.
// At 10K clients, this endpoint handles ~100K+ requests/day.
//
// Caching strategy:
//   1. In-memory Map (survives across warm invocations, ~5min TTL)
//   2. Vercel Edge Cache (s-maxage=300, stale-while-revalidate)
//   3. Supabase as source of truth (hit only on cache miss)
//
// GET /api/config?slug=mitssy-dental
// ============================================================

// In-memory cache — persists across warm function invocations
const configCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function getCached(slug) {
  const entry = configCache.get(slug);
  if (entry && Date.now() - entry.timestamp < CACHE_TTL_MS) {
    return entry.data;
  }
  configCache.delete(slug);
  return null;
}

function setCache(slug, data) {
  // Evict oldest entries if cache grows too large (prevent memory leaks)
  if (configCache.size > 2000) {
    const oldest = configCache.keys().next().value;
    configCache.delete(oldest);
  }
  configCache.set(slug, { data, timestamp: Date.now() });
}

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

  // ---- Validate slug ----
  const { slug } = req.query;

  if (!slug || typeof slug !== 'string' || slug.length > 100) {
    return res.status(400).json({ error: 'Missing or invalid slug' });
  }

  // Sanitise slug — only allow alphanumeric, hyphens, underscores
  if (!/^[a-z0-9_-]+$/i.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  // ---- Check in-memory cache first ----
  const cached = getCached(slug);
  if (cached) {
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=60');
    res.setHeader('X-Cache', 'HIT');
    return res.status(200).json(cached);
  }

  // ---- Env check ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('SUPABASE_URL or SUPABASE_SERVICE_KEY not configured');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // ---- Fetch from Supabase ----
  try {
    const response = await fetch(
      `${supabaseUrl}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&select=business_name,business_type,location,phone,email,theme_primary_color,theme_bot_name,theme_bot_avatar,theme_welcome_message,theme_input_placeholder,theme_header_subtitle,quick_replies,system_prompt,webhook_url,rate_limit_per_minute,allowed_origins&limit=1`,
      {
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`,
          'Accept': 'application/json',
        },
      }
    );

    if (!response.ok) {
      console.error('Supabase error:', response.status);
      return res.status(502).json({ error: 'Database error' });
    }

    const rows = await response.json();

    if (!rows || rows.length === 0) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const client = rows[0];

    // ---- Build CONFIG object matching widget shape ----
    const config = {
      businessName: client.business_name,
      businessType: client.business_type || '',
      location: client.location || '',
      phone: client.phone || '',
      email: client.email || '',

      theme: {
        primaryColor: client.theme_primary_color || '#0D9488',
        botName: client.theme_bot_name || 'QuickReply',
        botAvatar: client.theme_bot_avatar || '\uD83D\uDCAC',
        welcomeMessage: client.theme_welcome_message || '',
        inputPlaceholder: client.theme_input_placeholder || 'Type your message...',
        headerSubtitle: client.theme_header_subtitle || 'Usually replies in seconds',
      },

      quickReplies: client.quick_replies || [],
      systemPrompt: client.system_prompt,

      apiEndpoint: '/api/chat',
      webhookUrl: client.webhook_url || '',
      rateLimitPerMinute: client.rate_limit_per_minute || 20,
    };

    // ---- Cache it ----
    setCache(slug, config);

    // ---- Edge cache ----
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=60');
    res.setHeader('X-Cache', 'MISS');

    return res.status(200).json(config);
  } catch (error) {
    console.error('Config fetch error:', error.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
