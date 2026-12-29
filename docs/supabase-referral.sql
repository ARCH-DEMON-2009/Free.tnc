-- Referral program migration for TNC Nursing.
-- Run this once in the Supabase SQL Editor.
-- Grants the referrer 1 week ads-free premium (or extends existing premium by 1 week)
-- when a referred user purchases premium.

create table if not exists public.referral_codes (
  id bigserial primary key,
  user_id text not null unique,
  code text not null unique,
  created_at timestamptz not null default now(),
  is_active boolean not null default true
);

create table if not exists public.referral_uses (
  id bigserial primary key,
  code_id bigint not null references public.referral_codes(id) on delete cascade,
  referrer_user_id text not null,
  referred_user_id text not null unique,
  used_at timestamptz not null default now(),
  reward_granted boolean not null default false,
  reward_type text check (reward_type in ('premium_extension', 'ads_free_premium')),
  reward_expires_at timestamptz
);

create index if not exists idx_referral_codes_user_id on public.referral_codes(user_id);
create index if not exists idx_referral_codes_code on public.referral_codes(code);
create index if not exists idx_referral_uses_referrer on public.referral_uses(referrer_user_id);
create index if not exists idx_referral_uses_referred on public.referral_uses(referred_user_id);

alter table public.referral_codes enable row level security;
alter table public.referral_uses enable row level security;

revoke all on table public.referral_codes from anon, authenticated;
revoke all on table public.referral_uses from anon, authenticated;
grant all on table public.referral_codes to service_role;
grant all on table public.referral_uses to service_role;

comment on table public.referral_codes is 'One referral code per user; accessed only server-side with the service-role key';
comment on table public.referral_uses is 'Tracks which users used which referral code and whether the referrer reward was granted';
