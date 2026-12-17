-- TNC Nursing: Membership + Verification system migration.
-- Safe to run more than once (idempotent).
--
-- Design notes:
--   * `site_access.status` remains the approval source of truth
--     (pending / approved / denied / blocked) so existing rows and the
--     existing admin dashboard keep working unchanged.
--   * `account_status` is added as an INDEPENDENT ban flag so a ban never
--     destroys the underlying approval decision (status_before_block is
--     still honoured for backwards compatibility).
--   * `membership_type` defaults to 'free'. No existing user is upgraded.
--   * All new tables are service-role only (RLS enabled, revoked from
--     anon/authenticated). Normal users can never write these tables.

-- ---------------------------------------------------------------------------
-- 1. Extend site_access with membership + account status
-- ---------------------------------------------------------------------------
alter table public.site_access
  add column if not exists membership_type text not null default 'free'
    check (membership_type in ('free', 'premium')),
  add column if not exists premium_expires_at timestamptz,
  add column if not exists account_status text not null default 'active'
    check (account_status in ('active', 'banned'));

-- Backfill: users currently blocked become account_status='banned'.
-- Their approval decision stays in status_before_block, untouched.
update public.site_access
set account_status = 'banned'
where status = 'blocked' and account_status = 'active';

create index if not exists site_access_membership_idx
  on public.site_access (membership_type);
create index if not exists site_access_account_status_idx
  on public.site_access (account_status);

-- ---------------------------------------------------------------------------
-- 2. Verification tiers (admin-editable, stored in DB)
-- ---------------------------------------------------------------------------
create table if not exists public.verification_tiers (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text not null default '',
  duration_hours integer not null check (duration_hours between 1 and 8760),
  shortening_steps integer not null check (shortening_steps between 1 and 20),
  is_active boolean not null default true,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Only one default tier at a time.
create unique index if not exists verification_tiers_one_default_idx
  on public.verification_tiers ((is_default)) where is_default;

insert into public.verification_tiers (name, description, duration_hours, shortening_steps, is_active, is_default)
values
  ('Basic', 'Quick verification for short-term access.', 12, 2, true, true),
  ('Extended', 'Balanced verification with a full day of access.', 24, 4, true, false),
  ('Advanced', 'Longest access window with the most steps.', 48, 6, true, false)
on conflict (name) do nothing;

-- ---------------------------------------------------------------------------
-- 3. Verification sessions
-- ---------------------------------------------------------------------------
create table if not exists public.verification_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.site_access(user_id) on delete cascade,
  tier_id uuid not null references public.verification_tiers(id) on delete restrict,
  token_hash text not null,
  required_steps integer not null check (required_steps between 1 and 20),
  completed_steps integer not null default 0 check (completed_steps >= 0),
  current_step integer not null default 1 check (current_step >= 1),
  status text not null default 'in_progress'
    check (status in ('in_progress', 'completed', 'expired', 'revoked')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  completed_at timestamptz
);

create index if not exists verification_sessions_user_idx
  on public.verification_sessions (user_id, created_at desc);
create index if not exists verification_sessions_status_idx
  on public.verification_sessions (status);

-- ---------------------------------------------------------------------------
-- 4. Verification step events
-- ---------------------------------------------------------------------------
create table if not exists public.verification_step_events (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.verification_sessions(id) on delete cascade,
  step_number integer not null check (step_number >= 1),
  step_token_hash text not null unique,
  status text not null default 'pending'
    check (status in ('pending', 'completed', 'failed', 'expired')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (session_id, step_number)
);

create index if not exists verification_step_events_session_idx
  on public.verification_step_events (session_id);

-- ---------------------------------------------------------------------------
-- 5. User bans (audit trail of ban/unban)
-- ---------------------------------------------------------------------------
create table if not exists public.user_bans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.site_access(user_id) on delete cascade,
  reason text not null default '',
  banned_by text,
  banned_at timestamptz not null default now(),
  unbanned_at timestamptz
);

create index if not exists user_bans_user_idx
  on public.user_bans (user_id, banned_at desc);

-- ---------------------------------------------------------------------------
-- 6. Membership audit logs
-- ---------------------------------------------------------------------------
create table if not exists public.membership_audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.site_access(user_id) on delete set null,
  admin_id text,
  action text not null,
  old_value text,
  new_value text,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists membership_audit_logs_user_idx
  on public.membership_audit_logs (user_id, created_at desc);
create index if not exists membership_audit_logs_created_idx
  on public.membership_audit_logs (created_at desc);

-- ---------------------------------------------------------------------------
-- 7. Access entitlements (granted by completed verification)
-- ---------------------------------------------------------------------------
create table if not exists public.user_access_entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.site_access(user_id) on delete cascade,
  verification_session_id uuid references public.verification_sessions(id) on delete set null,
  starts_at timestamptz not null default now(),
  expires_at timestamptz not null,
  status text not null default 'active'
    check (status in ('active', 'revoked', 'expired')),
  created_at timestamptz not null default now()
);

create index if not exists user_access_entitlements_user_idx
  on public.user_access_entitlements (user_id, expires_at desc);

-- ---------------------------------------------------------------------------
-- 8. Atomic verification redemption helper
-- ---------------------------------------------------------------------------
-- Redeems a completed session into an entitlement. Runs as a single atomic
-- statement set so duplicate redemption is impossible: the session can only
-- be flipped from 'in_progress' to 'completed' once.
create or replace function public.redeem_verification_session(
  p_session_id uuid,
  p_user_id uuid
) returns table (
  entitlement_id uuid,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session record;
  v_tier record;
  v_entitlement_id uuid;
  v_expires_at timestamptz;
begin
  select * into v_session
  from public.verification_sessions
  where id = p_session_id and user_id = p_user_id
  for update;

  if not found then
    raise exception 'SESSION_NOT_FOUND';
  end if;

  if v_session.status <> 'in_progress' then
    raise exception 'SESSION_NOT_REDEEMABLE';
  end if;

  if v_session.expires_at <= now() then
    update public.verification_sessions set status = 'expired' where id = p_session_id;
    raise exception 'SESSION_EXPIRED';
  end if;

  if v_session.completed_steps < v_session.required_steps then
    raise exception 'SESSION_INCOMPLETE';
  end if;

  select * into v_tier from public.verification_tiers where id = v_session.tier_id;

  v_expires_at := now() + make_interval(hours => v_tier.duration_hours);

  update public.verification_sessions
  set status = 'completed', completed_at = now()
  where id = p_session_id and status = 'in_progress';

  if not found then
    raise exception 'SESSION_NOT_REDEEMABLE';
  end if;

  -- Only read back the id. v_expires_at is already known. Referencing the
  -- expires_at column in RETURNING would be ambiguous with the OUT parameter
  -- of the same name created by RETURNS TABLE(..., expires_at).
  insert into public.user_access_entitlements (user_id, verification_session_id, starts_at, expires_at, status)
  values (p_user_id, p_session_id, now(), v_expires_at, 'active')
  returning id into v_entitlement_id;

  return query select v_entitlement_id, v_expires_at;
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Security: RLS + revoke from browser roles
-- ---------------------------------------------------------------------------
alter table public.verification_tiers enable row level security;
alter table public.verification_sessions enable row level security;
alter table public.verification_step_events enable row level security;
alter table public.user_bans enable row level security;
alter table public.membership_audit_logs enable row level security;
alter table public.user_access_entitlements enable row level security;

revoke all on table public.verification_tiers from anon, authenticated;
revoke all on table public.verification_sessions from anon, authenticated;
revoke all on table public.verification_step_events from anon, authenticated;
revoke all on table public.user_bans from anon, authenticated;
revoke all on table public.membership_audit_logs from anon, authenticated;
revoke all on table public.user_access_entitlements from anon, authenticated;
revoke all on function public.redeem_verification_session(uuid, uuid) from anon, authenticated;

grant all on table public.verification_tiers to service_role;
grant all on table public.verification_sessions to service_role;
grant all on table public.verification_step_events to service_role;
grant all on table public.user_bans to service_role;
grant all on table public.membership_audit_logs to service_role;
grant all on table public.user_access_entitlements to service_role;
grant execute on function public.redeem_verification_session(uuid, uuid) to service_role;

comment on table public.verification_tiers is 'Admin-configurable verification tiers; service-role only.';
comment on table public.verification_sessions is 'Multi-step verification sessions; service-role only.';
comment on table public.user_access_entitlements is 'Free-access entitlements granted by completed verification; service-role only.';
