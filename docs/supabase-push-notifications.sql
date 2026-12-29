-- Web Push notifications migration for TNC Nursing.
-- Run this once in the Supabase SQL Editor.
-- Stores push subscriptions so admins can send exam reminders and new batch alerts.

create table if not exists public.push_subscriptions (
  id bigserial primary key,
  user_id text not null,
  endpoint text not null unique,
  p256dh_key text not null,
  auth_key text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_push_subscriptions_user_id on public.push_subscriptions(user_id);
create index if not exists idx_push_subscriptions_endpoint on public.push_subscriptions(endpoint);

alter table public.push_subscriptions enable row level security;

revoke all on table public.push_subscriptions from anon, authenticated;
grant all on table public.push_subscriptions to service_role;

comment on table public.push_subscriptions is 'Web Push subscriptions per user; accessed only server-side with the service-role key';
