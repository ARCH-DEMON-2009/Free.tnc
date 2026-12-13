-- ----------------------------------------------------------------------------
-- Leaderboard periods: Daily / Weekly / Monthly / All time
--
-- All windows use Indian Standard Time (Asia/Kolkata, UTC+05:30):
--   * daily   -> today 00:00 IST  -> resets at 00:00 IST
--   * weekly  -> Monday 00:00 IST  -> resets Monday 00:00 IST
--   * monthly -> 1st 00:00 IST     -> resets on the 1st at 00:00 IST
--   * alltime -> lifetime totals (existing `study_leaderboard` view, unchanged)
--
-- The daily rollup table stores study seconds per participant per IST calendar
-- day, so the daily/weekly/monthly leaderboards reset exactly at IST midnight.
--
-- Run this once in the Supabase SQL Editor (safe to re-run).
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- 1. Daily rollup table
-- ----------------------------------------------------------------------------
create table if not exists public.study_daily_totals (
  participant_id text   not null,
  study_date     date   not null,
  first_name     text   not null default 'Student',
  username       text,
  avatar_url     text,
  seconds        bigint not null default 0,
  session_ids    text[] not null default '{}',
  updated_at     timestamptz not null default now(),
  primary key (participant_id, study_date)
);

create index if not exists study_daily_totals_date_idx
  on public.study_daily_totals (study_date desc);

create index if not exists study_daily_totals_seconds_idx
  on public.study_daily_totals (seconds desc);

alter table public.study_daily_totals enable row level security;
revoke all on table public.study_daily_totals from anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. RPC: append study time to the IST daily rollup
--
--    participant_id is normalised to the same value the all-time
--    `study_leaderboard` view produces (raw id, 'telegram_<id>' or
--    'web_<id>'), so a user keeps the same row key across every leaderboard
--    tab. The deployed format is detected from the existing data.
-- ----------------------------------------------------------------------------
drop function if exists public.record_study_daily(text, text, text, text, text, integer, boolean);

create or replace function public.record_study_daily(
  p_participant_id text,
  p_first_name     text,
  p_username       text,
  p_avatar_url     text,
  p_session_id     text,
  p_seconds        integer,
  p_is_telegram    boolean default false
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_raw        text;
  v_pid        text;
  v_name       text;
  v_username   text;
  v_avatar     text;
  v_session    text;
  v_date       date := (now() at time zone 'Asia/Kolkata')::date;
  v_sample     text;
  v_web_prefix text := '';
  v_tg_prefix  text := '';
begin
  if p_seconds is null or p_seconds <= 0 then
    return;
  end if;

  v_raw := left(trim(coalesce(p_participant_id, '')), 120);
  if v_raw = '' then
    return;
  end if;

  -- 1) Reuse the exact participant id already used by study_sessions so the
  --    daily rows match the all-time leaderboard rows.
  v_pid := null;
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'study_sessions'
       and column_name = 'participant_id'
  ) then
    select s.participant_id into v_sample
      from public.study_sessions s
     where s.participant_id = v_raw
        or s.participant_id = 'telegram_' || v_raw
        or s.participant_id = 'web_' || v_raw
     limit 1;
    v_pid := v_sample;
  end if;

  -- 2) Otherwise derive the prefix convention from the existing rows.
  if v_pid is null then
    if exists (
      select 1 from information_schema.columns
       where table_schema = 'public'
         and table_name = 'study_sessions'
         and column_name = 'participant_id'
    ) then
      select s.participant_id into v_sample
        from public.study_sessions s
       where s.participant_id like 'web\_%' escape '\'
       limit 1;
      if v_sample is not null then
        v_web_prefix := 'web_';
      end if;

      select s.participant_id into v_sample
        from public.study_sessions s
       where s.participant_id like 'telegram\_%' escape '\'
       limit 1;
      if v_sample is not null then
        v_tg_prefix := 'telegram_';
      end if;
    else
      v_web_prefix := 'web_';
      v_tg_prefix  := 'telegram_';
    end if;

    if coalesce(p_is_telegram, false) then
      v_pid := v_tg_prefix || v_raw;
    else
      v_pid := v_web_prefix || v_raw;
    end if;
  end if;

  v_name     := left(trim(coalesce(p_first_name, '')), 80);
  v_username := left(trim(coalesce(p_username, '')), 120);
  v_avatar   := nullif(left(trim(coalesce(p_avatar_url, '')), 2048), '');
  v_session  := left(trim(coalesce(p_session_id, '')), 200);

  -- Telegram participants: resolve the display name from bot_users when the
  -- caller did not provide one.
  if coalesce(p_is_telegram, false) and (v_name = '' or v_name = 'Student') then
    select b.first_name, b.username
      into v_name, v_username
      from public.bot_users b
     where b.telegram_id = v_raw::bigint
     limit 1;
  end if;

  if v_name is null or trim(v_name) = '' then
    v_name := 'Student';
  end if;

  insert into public.study_daily_totals
    (participant_id, study_date, first_name, username, avatar_url, seconds, session_ids)
  values
    (v_pid, v_date, v_name, nullif(v_username, ''), v_avatar,
     least(p_seconds, 300), array[v_session])
  on conflict (participant_id, study_date) do update
    set seconds = public.study_daily_totals.seconds + least(excluded.seconds, 300),
        session_ids = (
          select coalesce(array_agg(distinct s), '{}'::text[])
            from unnest(public.study_daily_totals.session_ids || excluded.session_ids) as s
        ),
        first_name = case
          when excluded.first_name <> 'Student' then excluded.first_name
          else public.study_daily_totals.first_name
        end,
        username    = coalesce(excluded.username, public.study_daily_totals.username),
        avatar_url  = coalesce(excluded.avatar_url, public.study_daily_totals.avatar_url),
        updated_at  = now();
end;
$$;

revoke all on function public.record_study_daily(text, text, text, text, text, integer, boolean) from anon, authenticated;
grant execute on function public.record_study_daily(text, text, text, text, text, integer, boolean) to service_role;

-- ----------------------------------------------------------------------------
-- 3. One-time backfill from existing study sessions (history before this table)
--    Each session is attributed to the IST day it was started on.
--    The modern schema (study_sessions.participant_id / created_at) is used
--    when available, otherwise the legacy schema is used.
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'study_sessions'
       and column_name = 'participant_id'
  ) and exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'study_sessions'
       and column_name = 'created_at'
  ) then
    insert into public.study_daily_totals
      (participant_id, study_date, first_name, username, avatar_url, seconds, session_ids)
    select
      s.participant_id,
      (s.created_at at time zone 'Asia/Kolkata')::date,
      coalesce(nullif(max(s.first_name), ''), 'Student'),
      max(s.username),
      max(s.avatar_url),
      sum(s.seconds)::bigint,
      array_agg(distinct s.session_id)
    from public.study_sessions s
    where s.created_at is not null
    group by s.participant_id, (s.created_at at time zone 'Asia/Kolkata')::date
    on conflict (participant_id, study_date) do update
      set seconds = greatest(public.study_daily_totals.seconds, excluded.seconds),
          session_ids = (
            select coalesce(array_agg(distinct s), '{}'::text[])
              from unnest(public.study_daily_totals.session_ids || excluded.session_ids) as s
          ),
          updated_at = now();
  elsif exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'study_sessions'
       and column_name = 'study_date'
  ) then
    insert into public.study_daily_totals
      (participant_id, study_date, first_name, username, avatar_url, seconds, session_ids)
    select
      'telegram_' || s.telegram_id::text,
      s.study_date,
      coalesce(nullif(max(b.first_name), ''), 'Student'),
      max(b.username),
      null::text,
      sum(s.seconds)::bigint,
      array_agg(distinct s.session_id)
    from public.study_sessions s
    left join public.bot_users b on b.telegram_id = s.telegram_id
    group by 'telegram_' || s.telegram_id::text, s.study_date
    on conflict (participant_id, study_date) do update
      set seconds = greatest(public.study_daily_totals.seconds, excluded.seconds),
          updated_at = now();
  end if;

  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'website_study_sessions'
       and column_name = 'study_date'
  ) then
    insert into public.study_daily_totals
      (participant_id, study_date, first_name, username, avatar_url, seconds, session_ids)
    select
      'web_' || w.visitor_id,
      w.study_date,
      coalesce(nullif(max(w.visitor_name), ''), 'Student'),
      null::text,
      max(w.avatar_url),
      sum(w.seconds)::bigint,
      array_agg(distinct w.session_id)
    from public.website_study_sessions w
    group by 'web_' || w.visitor_id, w.study_date
    on conflict (participant_id, study_date) do update
      set seconds = greatest(public.study_daily_totals.seconds, excluded.seconds),
          updated_at = now();
  end if;
end $$;
