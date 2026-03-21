-- ============================================================
-- QuickReplyBot Multi-Tenant Schema — 10K+ Scale
-- Supabase / PostgreSQL Migration
-- ============================================================

-- Enable required extensions
create extension if not exists "pgcrypto";
create extension if not exists "pg_trgm";  -- for fast text search

-- -----------------------------------------------------------
-- clients — one row per customer of the QuickReplyBot SaaS
-- Designed for 10,000+ businesses
-- -----------------------------------------------------------
create table clients (
  id                    uuid        primary key default gen_random_uuid(),
  slug                  text        unique not null,
  business_name         text        not null,
  business_type         text,
  location              text,
  phone                 text,
  email                 text,

  -- Theme / UI
  theme_primary_color   text        default '#0D9488',
  theme_bot_name        text        default 'QuickReply',
  theme_bot_avatar      text        default '💬',
  theme_welcome_message text,
  theme_input_placeholder text      default 'Type your message...',
  theme_header_subtitle text        default 'Usually replies in seconds',

  -- Chat behaviour
  quick_replies         jsonb,          -- array of {text, prompt} objects
  system_prompt         text        not null,

  -- Optional integrations
  supabase_url          text,
  supabase_key          text,
  webhook_url           text,

  -- Rate limiting & billing (per-client controls)
  plan                  text        default 'starter',   -- starter, professional, premium
  rate_limit_per_minute int         default 20,
  max_conversations_per_month int   default 500,
  allowed_origins       text[],     -- array of allowed domains for this client

  -- Usage tracking
  conversation_count    int         default 0,
  lead_count            int         default 0,
  last_conversation_at  timestamptz,

  -- Housekeeping
  is_active             boolean     default true,
  created_at            timestamptz default now(),
  updated_at            timestamptz default now()
);

-- Primary lookup — slug is used on every single widget load
create unique index idx_clients_slug on clients (slug) where is_active = true;

-- Admin dashboard queries
create index idx_clients_business_name_trgm on clients using gin (business_name gin_trgm_ops);
create index idx_clients_plan on clients (plan) where is_active = true;
create index idx_clients_created_at on clients (created_at desc);

-- -----------------------------------------------------------
-- leads — captured contact info from chat conversations
-- Partitioned by month for scale (millions of leads)
-- -----------------------------------------------------------
create table leads (
  id          uuid        default gen_random_uuid(),
  client_id   uuid        not null references clients (id) on delete cascade,
  name        text,
  phone       text,
  email       text,
  details     text,
  source_url  text,        -- which page the lead came from
  ip_hash     text,        -- hashed IP for dedup, not raw IP
  created_at  timestamptz default now() not null,
  primary key (id, created_at)
) partition by range (created_at);

-- Create partitions for next 12 months (run monthly via cron)
create table leads_2026_03 partition of leads
  for values from ('2026-03-01') to ('2026-04-01');
create table leads_2026_04 partition of leads
  for values from ('2026-04-01') to ('2026-05-01');
create table leads_2026_05 partition of leads
  for values from ('2026-05-01') to ('2026-06-01');
create table leads_2026_06 partition of leads
  for values from ('2026-06-01') to ('2026-07-01');
create table leads_2026_07 partition of leads
  for values from ('2026-07-01') to ('2026-08-01');
create table leads_2026_08 partition of leads
  for values from ('2026-08-01') to ('2026-09-01');
create table leads_2026_09 partition of leads
  for values from ('2026-09-01') to ('2026-10-01');
create table leads_2026_10 partition of leads
  for values from ('2026-10-01') to ('2026-11-01');
create table leads_2026_11 partition of leads
  for values from ('2026-11-01') to ('2026-12-01');
create table leads_2026_12 partition of leads
  for values from ('2026-12-01') to ('2027-01-01');
create table leads_2027_01 partition of leads
  for values from ('2027-01-01') to ('2027-02-01');
create table leads_2027_02 partition of leads
  for values from ('2027-02-01') to ('2027-03-01');

-- Indexes on partitioned table
create index idx_leads_client_id on leads (client_id, created_at desc);
create index idx_leads_created_at on leads (created_at desc);

-- -----------------------------------------------------------
-- conversations — track usage per client for billing
-- -----------------------------------------------------------
create table conversations (
  id          uuid        primary key default gen_random_uuid(),
  client_id   uuid        not null references clients (id) on delete cascade,
  started_at  timestamptz default now(),
  message_count int       default 0,
  source_url  text,
  ip_hash     text
);

create index idx_conversations_client_id on conversations (client_id, started_at desc);
create index idx_conversations_monthly on conversations (client_id, started_at)
  where started_at >= date_trunc('month', now());

-- -----------------------------------------------------------
-- Row-Level Security
-- -----------------------------------------------------------
alter table clients       enable row level security;
alter table leads         enable row level security;
alter table conversations enable row level security;

create policy "Authenticated users can read clients"
  on clients for select to authenticated using (true);

create policy "Authenticated users can read leads"
  on leads for select to authenticated using (true);

create policy "Authenticated users can read conversations"
  on conversations for select to authenticated using (true);

-- -----------------------------------------------------------
-- Auto-update updated_at on clients
-- -----------------------------------------------------------
create or replace function update_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

create trigger trg_clients_updated_at
  before update on clients
  for each row
  execute function update_updated_at();

-- -----------------------------------------------------------
-- Auto-increment lead_count on clients when lead is inserted
-- -----------------------------------------------------------
create or replace function increment_lead_count()
returns trigger as $$
begin
  update clients set lead_count = lead_count + 1 where id = new.client_id;
  return new;
end;
$$ language plpgsql;

create trigger trg_leads_increment_count
  after insert on leads
  for each row
  execute function increment_lead_count();

-- -----------------------------------------------------------
-- Monthly partition creation function (run via pg_cron)
-- -----------------------------------------------------------
create or replace function create_leads_partition()
returns void as $$
declare
  next_month date := date_trunc('month', now() + interval '2 months');
  partition_name text := 'leads_' || to_char(next_month, 'YYYY_MM');
  start_date text := to_char(next_month, 'YYYY-MM-DD');
  end_date text := to_char(next_month + interval '1 month', 'YYYY-MM-DD');
begin
  execute format(
    'create table if not exists %I partition of leads for values from (%L) to (%L)',
    partition_name, start_date, end_date
  );
end;
$$ language plpgsql;

-- Schedule monthly (requires pg_cron extension in Supabase)
-- select cron.schedule('create-leads-partition', '0 0 15 * *', 'select create_leads_partition()');

-- -----------------------------------------------------------
-- RPC: Increment conversation count (called fire-and-forget)
-- -----------------------------------------------------------
create or replace function increment_conversation_count(slug_param text)
returns void as $$
begin
  update clients
  set conversation_count = conversation_count + 1,
      last_conversation_at = now()
  where slug = slug_param and is_active = true;
end;
$$ language plpgsql security definer;

-- -----------------------------------------------------------
-- Materialized view: Client stats for admin dashboard
-- Refreshed periodically to avoid expensive joins at query time
-- -----------------------------------------------------------
create materialized view client_stats as
select
  c.id,
  c.slug,
  c.business_name,
  c.plan,
  c.is_active,
  c.conversation_count,
  c.lead_count,
  c.last_conversation_at,
  c.created_at,
  count(l.id) as leads_this_month
from clients c
left join leads l on l.client_id = c.id
  and l.created_at >= date_trunc('month', now())
group by c.id;

create unique index idx_client_stats_id on client_stats (id);

-- Refresh every hour via pg_cron:
-- select cron.schedule('refresh-client-stats', '0 * * * *', 'refresh materialized view concurrently client_stats');

-- ============================================================
-- Voice AI / Twilio Support
-- ============================================================

-- -----------------------------------------------------------
-- Add voice columns to clients table
-- -----------------------------------------------------------
alter table clients add column twilio_phone    text;
alter table clients add column voice_enabled   boolean     default false;
alter table clients add column voice_greeting  text;
alter table clients add column voice_language  text        default 'en-GB';
alter table clients add column voice_name      text        default 'Polly.Amy';

-- Index for looking up a client by their Twilio phone number
create index idx_clients_twilio_phone on clients (twilio_phone) where twilio_phone is not null;

-- -----------------------------------------------------------
-- voice_conversations — full conversation log for each call
-- -----------------------------------------------------------
create table voice_conversations (
  call_sid          text        primary key,
  client_id         uuid        not null references clients (id) on delete cascade,
  caller_phone      text        not null,
  messages          jsonb       default '[]'::jsonb,
  duration_seconds  integer,
  status            text,        -- completed, failed, busy, no-answer, etc.
  lead_captured     boolean     default false,
  created_at        timestamptz default now(),
  updated_at        timestamptz default now()
);

create index idx_voice_conversations_client_id on voice_conversations (client_id, created_at desc);

-- Auto-update updated_at (reuses existing trigger function)
create trigger trg_voice_conversations_updated_at
  before update on voice_conversations
  for each row
  execute function update_updated_at();

-- -----------------------------------------------------------
-- call_logs — lightweight per-call record for reporting
-- -----------------------------------------------------------
create table call_logs (
  id                uuid        primary key default gen_random_uuid(),
  client_id         uuid        not null references clients (id) on delete cascade,
  call_sid          text,
  caller_phone      text,
  duration_seconds  integer,
  status            text,
  transcript        text,
  lead_captured     boolean     default false,
  created_at        timestamptz default now()
);

create index idx_call_logs_client_id on call_logs (client_id, created_at desc);
create index idx_call_logs_call_sid  on call_logs (call_sid) where call_sid is not null;

-- -----------------------------------------------------------
-- Row-Level Security for voice tables
-- -----------------------------------------------------------
alter table voice_conversations enable row level security;
alter table call_logs            enable row level security;

create policy "Authenticated users can read voice_conversations"
  on voice_conversations for select to authenticated using (true);

create policy "Authenticated users can insert voice_conversations"
  on voice_conversations for insert to authenticated with check (true);

create policy "Authenticated users can update voice_conversations"
  on voice_conversations for update to authenticated using (true);

create policy "Authenticated users can read call_logs"
  on call_logs for select to authenticated using (true);

create policy "Authenticated users can insert call_logs"
  on call_logs for insert to authenticated with check (true);

-- ============================================================
-- Calendar Integration Columns
-- ============================================================
ALTER TABLE clients ADD COLUMN IF NOT EXISTS google_refresh_token text;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS google_access_token text;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS google_token_expiry timestamptz;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS microsoft_refresh_token text;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS microsoft_access_token text;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS microsoft_token_expiry timestamptz;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS calendar_provider text DEFAULT 'google';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS calendar_connected boolean DEFAULT false;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS business_hours_start text DEFAULT '09:00';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS business_hours_end text DEFAULT '17:00';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS timezone text DEFAULT 'Europe/London';

-- Voice — transfer phone (supplements existing voice columns)
ALTER TABLE clients ADD COLUMN IF NOT EXISTS transfer_phone text;

-- Per-client hashed password (replaces trivially guessable slug+2026 scheme)
ALTER TABLE clients ADD COLUMN IF NOT EXISTS client_password_hash text;

-- ============================================================
-- Tighten RLS policies — deny anon key access (defense-in-depth)
-- All API access goes through the service key which bypasses RLS.
-- These policies ensure the anon key cannot read/write any data.
-- ============================================================

-- Leads
DROP POLICY IF EXISTS "Authenticated users can read leads" ON leads;

CREATE POLICY "Deny anon read leads" ON leads
  FOR SELECT USING (false);

CREATE POLICY "Deny anon insert leads" ON leads
  FOR INSERT WITH CHECK (false);

-- Clients
DROP POLICY IF EXISTS "Authenticated users can read clients" ON clients;

CREATE POLICY "Deny anon read clients" ON clients
  FOR SELECT USING (false);

-- Call logs
DROP POLICY IF EXISTS "Authenticated users can read call_logs" ON call_logs;
DROP POLICY IF EXISTS "Authenticated users can insert call_logs" ON call_logs;

CREATE POLICY "Deny anon read call_logs" ON call_logs
  FOR SELECT USING (false);

CREATE POLICY "Deny anon insert call_logs" ON call_logs
  FOR INSERT WITH CHECK (false);

-- Voice conversations
DROP POLICY IF EXISTS "Authenticated users can read voice_conversations" ON voice_conversations;
DROP POLICY IF EXISTS "Authenticated users can insert voice_conversations" ON voice_conversations;
DROP POLICY IF EXISTS "Authenticated users can update voice_conversations" ON voice_conversations;

CREATE POLICY "Deny anon read voice_conversations" ON voice_conversations
  FOR SELECT USING (false);

CREATE POLICY "Deny anon insert voice_conversations" ON voice_conversations
  FOR INSERT WITH CHECK (false);

CREATE POLICY "Deny anon update voice_conversations" ON voice_conversations
  FOR UPDATE USING (false);

-- Conversations
DROP POLICY IF EXISTS "Authenticated users can read conversations" ON conversations;

CREATE POLICY "Deny anon read conversations" ON conversations
  FOR SELECT USING (false);
