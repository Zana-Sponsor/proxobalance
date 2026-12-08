-- A log of every balance credit or debit that failed, from the admin panel or the customer app
-- (panel → «لۆگی هەڵەکان» → «هەڵەکانی باڵانس»).
--
-- A failed database call rolls itself back, so it cannot leave a trace of its own: the servers behind the
-- panel (/api/admin) and the app (/api/orders, /api/balance, /api/error-log) record the failure afterwards
-- with ex_balance_failure_record. Nothing here moves money or changes an existing row.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table public.ex_balance_failures (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('panel', 'app')),
  action text not null check (action in (
    'manual_add', 'manual_refund', 'manual_deduct',                             -- panel: the balance itself
    'order_refund', 'order_full_refund', 'cancel_refund', 'approved_refund',    -- panel: refunds of an order
    'approval_credit', 'amount_correction', 'payout_release', 'payout_paid',    -- panel: approval, editing, payouts
    'balance_order', 'order_cancel', 'payout_request', 'payout_cancel')),       -- app
  direction text not null check (direction in ('credit', 'debit')),
  outcome text not null check (outcome in ('refused', 'error', 'unknown')),
  amount_iqd bigint check (amount_iqd > 0),
  user_id uuid references auth.users(id) on delete set null,
  actor_id uuid references auth.users(id) on delete set null,
  order_id uuid references public.ex_orders(id) on delete set null,
  order_code text check (char_length(order_code) <= 40),
  payout_id uuid references public.ex_payout_requests(id) on delete set null,
  available_iqd bigint,
  held_iqd bigint,
  reason_code text not null check (char_length(reason_code) between 1 and 120),
  message text not null check (char_length(message) between 1 and 1000),
  detail text check (char_length(detail) <= 2000),
  db_code text check (char_length(db_code) <= 20),
  http_status integer check (http_status between 100 and 599),
  request_key text check (char_length(request_key) <= 64),
  context jsonb not null default '{}'::jsonb check (jsonb_typeof(context) = 'object'),
  ip_address inet,
  browser text check (char_length(browser) <= 160),
  os text check (char_length(os) <= 160),
  device text check (char_length(device) <= 80),
  dedupe_key text not null,
  occurrences integer not null default 1 check (occurrences > 0),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users(id) on delete set null
);
comment on table public.ex_balance_failures is 'Balance credits and debits that did not happen: what was tried, by whom, for whom, how much, and why it failed.';
comment on column public.ex_balance_failures.outcome is 'refused: a rule said no. error: the system failed. unknown: no answer arrived, so check the balance before trying again.';
comment on column public.ex_balance_failures.user_id is 'Whose balance it was.';
comment on column public.ex_balance_failures.actor_id is 'Who tried: the admin, or the customer.';
comment on column public.ex_balance_failures.available_iqd is 'The account''s available balance when it failed.';
comment on column public.ex_balance_failures.message is 'What the person was shown.';
comment on column public.ex_balance_failures.detail is 'The database''s or server''s own words.';

create index ex_balance_failures_open_idx on public.ex_balance_failures (last_seen desc) where resolved_at is null;
create index ex_balance_failures_seen_idx on public.ex_balance_failures (last_seen desc);
create index ex_balance_failures_dedupe_idx on public.ex_balance_failures (dedupe_key, last_seen desc) where resolved_at is null;
create index ex_balance_failures_user_idx on public.ex_balance_failures (user_id);
create index ex_balance_failures_actor_idx on public.ex_balance_failures (actor_id, first_seen desc);
create index ex_balance_failures_order_idx on public.ex_balance_failures (order_id) where order_id is not null;
create index ex_balance_failures_payout_idx on public.ex_balance_failures (payout_id) where payout_id is not null;
create index ex_balance_failures_resolved_by_idx on public.ex_balance_failures (resolved_by) where resolved_by is not null;

-- The server reads the log and marks entries as resolved. Entries are only written by the function below,
-- and no one edits or deletes them.
alter table public.ex_balance_failures enable row level security;
revoke all on public.ex_balance_failures from public, anon, authenticated, service_role;
grant select, update (resolved_at, resolved_by) on public.ex_balance_failures to service_role;

-- Records one failure and returns its id, or null when the balance was never involved. The same failure again
-- within ten minutes counts on the same entry. The order, the account and its balance are read here, not trusted.
create function public.ex_balance_failure_record(p_failure jsonb) returns uuid
language plpgsql security definer set search_path = '' as $fn$
declare
  o public.ex_orders%rowtype; w public.ex_payout_requests%rowtype; b public.ex_customer_balances%rowtype;
  v_source text := p_failure->>'source';
  v_action text := p_failure->>'action';
  v_direction text := p_failure->>'direction';
  v_amount bigint := (p_failure->>'amount_iqd')::bigint;
  v_user uuid := (p_failure->>'user_id')::uuid;
  v_actor uuid := (p_failure->>'actor_id')::uuid;
  v_code text := upper(nullif(btrim(p_failure->>'order_code'), ''));
  v_reason text := left(coalesce(nullif(btrim(p_failure->>'reason_code'), ''), 'UNKNOWN'), 120);
  v_message text := left(coalesce(nullif(btrim(p_failure->>'message'), ''), v_reason), 1000);
  v_key text; v_id uuid;
begin
  select u.id into v_user from auth.users u where u.id = v_user;
  select u.id into v_actor from auth.users u where u.id = v_actor;
  if p_failure->>'order_id' is not null then
    select * into o from public.ex_orders where id = (p_failure->>'order_id')::uuid;
  elsif v_code is not null then
    select * into o from public.ex_orders where order_code = v_code and (v_user is null or user_id = v_user);
  end if;
  if p_failure->>'payout_id' is not null then
    select * into w from public.ex_payout_requests where id = (p_failure->>'payout_id')::uuid;
  end if;

  -- customers only ever report about their own order or payout
  if v_source = 'app' and (v_actor is null or (o.id is not null and o.user_id <> v_actor)
    or (w.id is not null and w.user_id <> v_actor)) then return null; end if;
  -- editing or cancelling an order moves the balance only when the order was paid from it
  if v_action in ('amount_correction', 'order_cancel') and o.from_method is distinct from 'AccountBalance' then return null; end if;
  if v_action = 'amount_correction' then
    v_amount := o.amount::bigint - (p_failure->>'new_amount_iqd')::bigint;
    if coalesce(v_amount, 0) = 0 then return null; end if;
    v_direction := case when v_amount > 0 then 'credit' else 'debit' end;
    v_amount := abs(v_amount);
  end if;

  v_user := coalesce(v_user, o.user_id, w.user_id);
  v_amount := coalesce(v_amount, w.amount_iqd,
    case when v_action in ('order_full_refund', 'cancel_refund', 'order_cancel') then trunc(o.amount)::bigint end);
  if v_amount <= 0 then v_amount := null; end if;
  select * into b from public.ex_customer_balances where user_id = v_user;

  v_key := md5(concat_ws('|', v_source, v_action, v_direction, coalesce(v_actor::text, '-'), coalesce(v_user::text, '-'),
    coalesce(o.id::text, v_code, '-'), coalesce(w.id::text, '-'), coalesce(v_amount::text, '-'), v_reason));
  perform pg_advisory_xact_lock(hashtextextended('ex-balance-failure:' || v_key, 0));
  update public.ex_balance_failures f
     set occurrences = f.occurrences + 1, last_seen = now(), outcome = p_failure->>'outcome', message = v_message,
         detail = left(p_failure->>'detail', 2000), db_code = left(p_failure->>'db_code', 20),
         http_status = (p_failure->>'http_status')::integer, request_key = left(p_failure->>'request_key', 64),
         available_iqd = case when v_user is null then null else coalesce(b.available_iqd, 0) end,
         held_iqd = case when v_user is null then null else coalesce(b.held_iqd, 0) end,
         context = coalesce(p_failure->'context', '{}'::jsonb)
   where f.id = (select x.id from public.ex_balance_failures x
      where x.dedupe_key = v_key and x.resolved_at is null and x.last_seen > now() - interval '10 minutes'
      order by x.last_seen desc limit 1)
  returning f.id into v_id;
  if v_id is not null then return v_id; end if;

  -- one account cannot flood the log
  if v_source = 'app' and (select count(*) from public.ex_balance_failures x where x.actor_id = v_actor
    and x.source = 'app' and x.first_seen > now() - interval '1 hour') >= 60 then return null; end if;

  insert into public.ex_balance_failures (source, action, direction, outcome, amount_iqd, user_id, actor_id, order_id, order_code,
    payout_id, available_iqd, held_iqd, reason_code, message, detail, db_code, http_status, request_key, context,
    ip_address, browser, os, device, dedupe_key)
  values (v_source, v_action, v_direction, p_failure->>'outcome', v_amount, v_user, v_actor, o.id, left(coalesce(o.order_code, v_code), 40),
    w.id, case when v_user is null then null else coalesce(b.available_iqd, 0) end,
    case when v_user is null then null else coalesce(b.held_iqd, 0) end,
    v_reason, v_message, left(p_failure->>'detail', 2000), left(p_failure->>'db_code', 20),
    (p_failure->>'http_status')::integer, left(p_failure->>'request_key', 64), coalesce(p_failure->'context', '{}'::jsonb),
    (p_failure->>'ip_address')::inet, left(p_failure->>'browser', 160), left(p_failure->>'os', 160), left(p_failure->>'device', 80), v_key)
  returning id into v_id;
  return v_id;
end $fn$;
comment on function public.ex_balance_failure_record(jsonb) is 'Writes one entry of ex_balance_failures. Called by the servers after a balance credit or debit failed.';
revoke all on function public.ex_balance_failure_record(jsonb) from public, anon, authenticated;
grant execute on function public.ex_balance_failure_record(jsonb) to service_role;
