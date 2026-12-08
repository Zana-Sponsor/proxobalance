-- Orders: custom refunds, amount correction, and a switch for «بڕی گەڕێندراو» (the refunded amount).
--
-- 1. ex_site_controls.refund_amount   the panel's switch. Off: the app shows no refunded amount and every
--    NEW order is paid out in full, so its refunded amount is 0. On: whole thousands are paid and the rest
--    goes back to the balance, as before. An order keeps the rule it was created under (payout_policy).
-- 2. ex_admin_order_refund            reject an undecided order (or finish a rejected / cancelled one) and
--    return a custom amount to the customer's balance. One refund per order, never more than was sent.
-- 3. ex_admin_order_update_atomic     a super admin corrects an order's amounts. /api/admin already called
--    this function but it was never installed (20261123010000 was repository-only, and an order corrected
--    by that version could no longer be approved, cancelled or refunded). This version replaces it.
--
-- No existing order, balance or settlement changes. The switch starts ON.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Edits one exact place in a live function and refuses anything but a single match.
create function pg_temp.patch_fn(p_fn regprocedure, p_old text, p_new text) returns void
language plpgsql as $fn$
declare d text := pg_get_functiondef(p_fn); n integer;
begin
  n := (length(d) - length(replace(d, p_old, ''))) / length(p_old);
  if n <> 1 then raise exception 'PATCH_MISMATCH % (% matches): %', p_fn, n, left(p_old, 90); end if;
  execute replace(d, p_old, p_new);
end $fn$;

-- ── 1. the switch ────────────────────────────────────────────────────────────────────────────────
alter table public.ex_site_controls drop constraint ex_site_controls_key_check;
alter table public.ex_site_controls add constraint ex_site_controls_key_check
  check (key in ('site', 'home', 'exchange', 'transactions', 'correction', 'rating', 'balance', 'balance_history',
                 'support', 'verify', 'whatsapp', 'changes', 'rules', 'profile', 'signup', 'login',
                 'name', 'phone', 'email', 'password', 'delete', 'refund_amount'));
insert into public.ex_site_controls (key) values ('refund_amount') on conflict (key) do nothing;

create function public.ex_refund_amount_on() returns boolean
language sql stable security definer set search_path = '' as $fn$
  select not coalesce((select c.paused from public.ex_site_controls c where c.key = 'refund_amount'), false);
$fn$;
comment on function public.ex_refund_amount_on() is 'Is the refunded-amount section (key refund_amount) switched on?';
revoke all on function public.ex_refund_amount_on() from public;
grant execute on function public.ex_refund_amount_on() to anon, authenticated, service_role;

-- what is sent to the recipient out of an order's total, by the rule the order was created under
create function public.ex_payout_base_iqd(p_total numeric, p_policy text) returns bigint
language sql immutable set search_path = '' as $fn$
  select case when p_policy = 'iqd_exact_v1' then trunc(p_total) else trunc(p_total / 1000) * 1000 end::bigint;
$fn$;
revoke all on function public.ex_payout_base_iqd(numeric, text) from public, anon, authenticated;
grant execute on function public.ex_payout_base_iqd(numeric, text) to service_role;

alter table public.ex_orders
  add column payout_policy text not null default 'iqd_1000_v1',
  add column balance_refund_iqd bigint,
  add constraint ex_orders_payout_policy_check check (payout_policy in ('iqd_1000_v1', 'iqd_exact_v1')),
  add constraint ex_orders_balance_refund_check check (balance_refund_iqd is null or balance_refund_iqd between 1 and 1000000000),
  drop constraint ex_orders_payout_snapshot_complete,
  add constraint ex_orders_payout_snapshot_complete check (
    (payout_settlement_id is null and payout_iqd is null and payout_rounding_iqd is null)
    or (payout_settlement_id is not null and payout_iqd is not null and payout_rounding_iqd is not null
      and payout_iqd between 0 and 1000000000 and payout_rounding_iqd between 0 and 999
      and case payout_policy when 'iqd_exact_v1' then payout_rounding_iqd = 0 else payout_iqd % 1000 = 0 end));
comment on column public.ex_orders.payout_policy is
  'Set when the order is created: iqd_1000_v1 pays whole thousands and returns the rest to the balance; iqd_exact_v1 pays the whole total, refunded amount 0.';
comment on column public.ex_orders.balance_refund_iqd is
  'What a rejected or cancelled order returned to the balance; always copied from its ex_refund_cases row.';

alter table public.ex_order_payout_settlements
  drop constraint ex_order_payout_settlements_policy_check,
  add constraint ex_order_payout_settlements_policy_check check (policy in ('iqd_1000_v1', 'iqd_exact_v1')),
  drop constraint ex_order_payout_settlements_payout_iqd_check,
  add constraint ex_order_payout_settlements_payout_iqd_check check (
    payout_iqd between 0 and 1000000000
    and case policy when 'iqd_exact_v1' then rounding_iqd = 0 else payout_iqd % 1000 = 0 end);

-- an approval refund on an order paid in full has no remainder of its own
alter table public.ex_order_shortfall_refunds
  drop constraint ex_shortfall_rounding_source_matches,
  add constraint ex_shortfall_rounding_source_matches check (
    (refund_source = 'manual_shortfall' and payout_settlement_id is null)
    or (refund_source = 'payout_rounding' and payout_settlement_id is not null
      and amount_iqd between 1 and 999 and refunded_before_iqd = 0
      and refunded_after_iqd = amount_iqd and expected_iqd % 1000 = amount_iqd)
    or (refund_source = 'approval_refund' and payout_settlement_id is not null
      and amount_iqd >= 1000 and amount_iqd <= expected_iqd and refunded_before_iqd = 0
      and refunded_after_iqd = amount_iqd and amount_iqd % 1000 in (0, expected_iqd % 1000)));

-- Nobody chooses these two columns: the rule comes from the switch, the amount from the refund record.
create function public.ex_order_refund_fields() returns trigger
language plpgsql security definer set search_path = '' as $fn$
begin
  if tg_op = 'INSERT' then
    new.payout_policy := case when public.ex_refund_amount_on() then 'iqd_1000_v1' else 'iqd_exact_v1' end;
    new.balance_refund_iqd := null;
    return new;
  end if;
  if new.payout_policy is distinct from old.payout_policy then
    raise exception 'PAYOUT_POLICY_IMMUTABLE' using errcode = '23514';
  end if;
  new.balance_refund_iqd := case when new.balance_refund_case_id is null then null
    else (select r.amount_iqd from public.ex_refund_cases r where r.id = new.balance_refund_case_id) end;
  return new;
end $fn$;
revoke all on function public.ex_order_refund_fields() from public, anon, authenticated, service_role;
create trigger trg_ex_orders_refund_fields before insert or update on public.ex_orders
  for each row execute function public.ex_order_refund_fields();

-- approval, receipt check, price preview and the approval notice follow the order's own rule
select pg_temp.patch_fn(f, ' or mod(p_confirmed_payout_iqd,1000) <> 0', '')
  from unnest(array[
    'public.ex_admin_approve_order_settlement(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text)'::regprocedure,
    'public.ex_admin_approve_order_with_refund(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text,numeric,text)'::regprocedure]) f;
select pg_temp.patch_fn(f, 'insert into public.ex_order_payout_settlements(order_id,request_key,',
    'insert into public.ex_order_payout_settlements(policy,order_id,request_key,')
  from unnest(array[
    'public.ex_admin_approve_order_settlement(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text)'::regprocedure,
    'public.ex_admin_approve_order_with_refund(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text,numeric,text)'::regprocedure]) f;
select pg_temp.patch_fn(f, 'values(o.id,p_request_key,o.order_code,', 'values(o.payout_policy,o.id,p_request_key,o.order_code,')
  from unnest(array[
    'public.ex_admin_approve_order_settlement(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text)'::regprocedure,
    'public.ex_admin_approve_order_with_refund(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text,numeric,text)'::regprocedure]) f;
select pg_temp.patch_fn('public.ex_admin_approve_order_settlement(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text)',
  'v_payout := (trunc(o.total / 1000) * 1000)::bigint;', 'v_payout := public.ex_payout_base_iqd(o.total,o.payout_policy);');
select pg_temp.patch_fn('public.ex_admin_approve_order_with_refund(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text,numeric,text)',
  'v_base := (trunc(o.total / 1000) * 1000)::bigint;', 'v_base := public.ex_payout_base_iqd(o.total,o.payout_policy);');
-- switched off: no refund together with an approval
select pg_temp.patch_fn('public.ex_admin_approve_order_with_refund(uuid,uuid,uuid,timestamptz,numeric,numeric,boolean,boolean,text,text,numeric,text)',
  '  if p_approval_refund_iqd > 0 and o.from_method = ''USDT'' then',
  '  if p_approval_refund_iqd > 0 and not public.ex_refund_amount_on() then
    raise exception ''REFUND_AMOUNT_OFF'' using errcode = ''22023'';
  end if;
  if p_approval_refund_iqd > 0 and o.from_method = ''USDT'' then');
select pg_temp.patch_fn('public.ex_admin_payout_receipt_start(uuid,uuid,text,bigint,numeric,bigint,text,text)',
  'v_expected_payout := (trunc(v_order.total/1000)*1000)::bigint;',
  'v_expected_payout := public.ex_payout_base_iqd(v_order.total,v_order.payout_policy);');
select pg_temp.patch_fn('public.ex_order_quote_preview(text,text,numeric)',
  'v_payout := case when v_split then trunc(v_total / 1000) * 1000 else v_total end;',
  'v_payout := case when v_split and public.ex_refund_amount_on() then trunc(v_total / 1000) * 1000 else v_total end;');
select pg_temp.patch_fn('public.ex_notify_order_status()',
  'case when new.payout_rounding_iqd > 0 then',
  'case when new.payout_policy = ''iqd_exact_v1'' or not public.ex_refund_amount_on() then ''''
          when new.payout_rounding_iqd > 0 then');

-- ── 2. refund with a custom amount ───────────────────────────────────────────────────────────────
alter table public.ex_refund_cases
  drop constraint ex_refund_cases_amount_iqd_check,
  add constraint ex_refund_cases_amount_iqd_check check (amount_iqd between 1 and 1000000000);
alter table public.ex_order_admin_actions
  drop constraint ex_order_admin_actions_action_check,
  add constraint ex_order_admin_actions_action_check check (action in ('status', 'edit', 'hide', 'unhide', 'delete', 'refund'));

-- Rejects an undecided order and returns p_amount_iqd to the customer's balance; an order that is already
-- rejected or cancelled keeps its state and only gets its refund. Approved orders use ex_admin_credit_shortfall.
create function public.ex_admin_order_refund(
  p_order_id uuid, p_admin_id uuid, p_amount_iqd bigint, p_reason text, p_request_key uuid, p_expected_updated_at timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare
  a public.ex_profiles%rowtype; o public.ex_orders%rowtype; n public.ex_orders%rowtype;
  c public.ex_refund_cases%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_evidence text; v_journal uuid; v_rejects boolean;
begin
  select * into a from public.ex_profiles where id = p_admin_id for share;
  if not found or a.is_admin is distinct from true or a.is_banned is distinct from false
    or not coalesce(a.role = 'super_admin' or a.staff_permissions is null or 'refunds' = any(a.staff_permissions), false) then
    raise exception 'ADMIN_REQUIRED' using errcode = '42501';
  end if;
  if p_order_id is null or p_request_key is null or p_expected_updated_at is null
    or p_amount_iqd is null or p_amount_iqd < 1 or p_amount_iqd > 1000000000
    or char_length(v_reason) not between 10 and 500 then
    raise exception 'INVALID_REFUND_REQUEST' using errcode = '22023';
  end if;
  select * into o from public.ex_orders where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002'; end if;
  v_evidence := case when o.from_method = 'AccountBalance' then 'balance-debit:' || o.balance_debit_journal_id::text
    else 'order-refund:' || p_request_key::text end;

  -- one refund per order: the same request again answers the same, anything else is refused
  select * into c from public.ex_refund_cases where order_id = o.id;
  if found then
    if c.amount_iqd = p_amount_iqd and c.verified_by = p_admin_id and c.failure_reason = v_reason
      and c.bank_verification_reference = v_evidence then
      return jsonb_build_object('order', to_jsonb(o), 'refund', to_jsonb(c), 'idempotent', true);
    end if;
    raise exception 'ORDER_REFUNDED_LOCKED' using errcode = '23514';
  end if;
  if o.updated_at is distinct from p_expected_updated_at then
    raise exception 'ORDER_CORRECTION_STALE' using errcode = 'P0001';
  end if;
  if o.status = 'پەسەندکرا' or o.payout_settlement_id is not null or o.shortfall_refunded_iqd > 0
    or o.balance_refunded_at is not null or o.balance_refund_case_id is not null
    or nullif(btrim(o.payout_receipt_url), '') is not null
    or o.from_method = 'USDT' or o.to_method = 'USDT' or o.amount <> trunc(o.amount)
    or (o.from_method <> 'AccountBalance' and nullif(btrim(o.receipt_url), '') is null) then
    raise exception 'ORDER_NOT_REFUNDABLE' using errcode = '22023';
  end if;
  if p_amount_iqd > o.amount then raise exception 'REFUND_EXCEEDS_AMOUNT' using errcode = '22023'; end if;
  if o.receipt_hash is not null and exists (
    select 1 from public.ex_orders x where x.receipt_hash = o.receipt_hash and x.id <> o.id) then
    raise exception 'RECEIPT_HAS_MULTIPLE_ORDERS' using errcode = '23505';
  end if;
  if o.from_method = 'AccountBalance' and not exists (
    select 1 from public.ex_balance_journal j join public.ex_balance_entries e on e.journal_id = j.id
     where j.id = o.balance_debit_journal_id and j.order_id = o.id and j.user_id = o.user_id and j.kind = 'order_debit'
       and e.account = 'customer_available' and e.user_id = o.user_id and e.delta_iqd = -o.amount) then
    raise exception 'BALANCE_DEBIT_PROOF_REQUIRED' using errcode = '22023';
  end if;

  v_rejects := o.status not in ('ڕەتکرا', 'هەڵوەشێنرایەوە');
  if v_rejects then
    update public.ex_orders set status = 'ڕەتکرا', admin_note = v_reason, decided_at = now(), handled_by = p_admin_id,
      review_started_at = null, review_by = null where id = o.id;
  end if;
  v_journal := public.ex_balance_post(o.user_id, p_amount_iqd, 0, 'verified_refund', 'refund:' || o.id::text,
    o.id, null, p_admin_id, v_reason, v_evidence);
  insert into public.ex_refund_cases (order_id, user_id, amount_iqd, receipt_url, bank_verification_reference,
    failure_reason, verified_by, confirmed_funds_received, confirmed_payout_failed, journal_id, refund_kind)
  values (o.id, o.user_id, p_amount_iqd, o.receipt_url, v_evidence, v_reason, p_admin_id, true, false, v_journal, 'admin_rejection')
  returning * into c;
  update public.ex_orders set balance_refund_case_id = c.id, balance_refunded_at = now() where id = o.id returning * into n;

  insert into public.ex_order_admin_actions (order_id, order_code, user_id, admin_id, action, reason, notified, old_data, new_data)
  values (o.id, o.order_code, o.user_id, p_admin_id, 'refund', v_reason, true,
    jsonb_build_object('status', o.status, 'balance_refund_iqd', null),
    jsonb_build_object('status', n.status, 'balance_refund_iqd', n.balance_refund_iqd));
  insert into public.ex_admin_audit_log (admin_id, action, target_user_id, detail)
  values (p_admin_id, 'order_refund', o.user_id,
    'refund:' || c.id || ' order:' || o.order_code || ' IQD:' || p_amount_iqd || ' of ' || o.amount || ' ' || o.status || ' -> ' || n.status);
  insert into public.ex_notifications (user_id, order_id, type, title, message)
  values (o.user_id, o.id, 'admin', 'پارەکەت گەڕێندرایەوە',
    'بڕی ' || to_char(p_amount_iqd, 'FM999,999,999,999') || ' دینار لە داواکاری ' || chr(8296) || o.order_code || chr(8297)
    || ' بۆ باڵانسی هەژمارەکەت زیاد کرا.');
  return jsonb_build_object('order', to_jsonb(n), 'refund', to_jsonb(c), 'idempotent', false);
end $fn$;
revoke all on function public.ex_admin_order_refund(uuid, uuid, bigint, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.ex_admin_order_refund(uuid, uuid, bigint, text, uuid, timestamptz) to service_role;

-- ── 3. amount correction ─────────────────────────────────────────────────────────────────────────
-- An order paid from the balance gets its first debit returned and a new one posted for the corrected
-- amount, so the ledger, the customer's balance and the order always say the same number.
alter table public.ex_balance_journal
  drop constraint ex_balance_journal_kind_check,
  add constraint ex_balance_journal_kind_check check (kind in ('verified_refund', 'payout_hold', 'payout_cancel', 'payout_paid',
    'order_debit', 'shortfall_refund', 'admin_credit', 'admin_refund', 'admin_debit', 'order_correction'));
select pg_temp.patch_fn('public.ex_balance_post(uuid,bigint,bigint,text,text,uuid,uuid,uuid,text,text)',
  '''admin_credit'',''admin_refund'',''admin_debit'')', '''admin_credit'',''admin_refund'',''admin_debit'',''order_correction'')');

-- every correction, once per request (append only; the order itself may later be deleted)
create table if not exists public.ex_order_amount_corrections (
  id uuid primary key default gen_random_uuid(),
  request_key uuid not null unique,
  order_id uuid not null,
  admin_id uuid not null references public.ex_profiles(id) on delete restrict,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  old_snapshot jsonb not null,
  new_snapshot jsonb not null,
  balance_delta bigint not null default 0,
  journal_id uuid references public.ex_balance_journal(id) on delete restrict,
  available_iqd_after bigint,
  created_at timestamptz not null default now()
);
create index if not exists ex_order_amount_corrections_order_idx on public.ex_order_amount_corrections (order_id, created_at desc);
create index if not exists ex_order_amount_corrections_admin_idx on public.ex_order_amount_corrections (admin_id);
create index if not exists ex_order_amount_corrections_journal_idx on public.ex_order_amount_corrections (journal_id);
alter table public.ex_order_amount_corrections enable row level security;
revoke all on public.ex_order_amount_corrections from public, anon, authenticated, service_role;
drop trigger if exists ex_order_amount_corrections_immutable on public.ex_order_amount_corrections;
create trigger ex_order_amount_corrections_immutable before update or delete on public.ex_order_amount_corrections
  for each row execute function public.ex_balance_deny_journal_mutation();

-- The balance-order rules stay as they are. Only inside ex_admin_order_update_atomic, for that one order and
-- an active super admin, may the amount, its price and the debit that pays for it change.
create or replace function public.ex_balance_order_guard() returns trigger
language plpgsql security definer set search_path = '' as $fn$
begin
 if tg_op='INSERT' then
  if new.to_method='AccountBalance' then raise exception 'BALANCE_IS_SEND_ONLY' using errcode='22023';end if;
  if new.from_method='AccountBalance' then
   if current_setting('ex_balance.order_authorized',true) is distinct from new.user_id::text
      or new.balance_request_key is null or new.amount<>trunc(new.amount)
      or new.to_method='USDT' then
    raise exception 'ATOMIC_BALANCE_ORDER_REQUIRED' using errcode='42501';end if;
   new.receipt_url:=null;new.receipt_hash:=null;new.transaction_reference:=null;
   new.balance_debit_journal_id:=null;
  elsif new.balance_request_key is not null or new.balance_debit_journal_id is not null then
   raise exception 'INVALID_BALANCE_ORDER_FIELDS' using errcode='22023';
  end if;
 elsif old.from_method='AccountBalance' or new.from_method='AccountBalance' then
  if current_setting('ex_order_correction.order_id',true) is not distinct from old.id::text
    and exists(select 1 from public.ex_profiles p where p.id::text=current_setting('ex_order_correction.admin_id',true)
      and p.role='super_admin' and p.is_admin and not p.is_banned) then
   if new.user_id is distinct from old.user_id or new.from_method is distinct from old.from_method
     or new.to_method is distinct from old.to_method or new.reward_id is distinct from old.reward_id
     or new.balance_request_key is distinct from old.balance_request_key
     or new.amount<>trunc(new.amount) or new.total<>trunc(new.total)
     or (new.balance_debit_journal_id is distinct from old.balance_debit_journal_id and not exists(
       select 1 from public.ex_balance_journal j where j.id=new.balance_debit_journal_id
         and j.kind='order_debit' and j.order_id=old.id and j.user_id=old.user_id)) then
    raise exception 'BALANCE_ORDER_CORRECTION_SCOPE_VIOLATION' using errcode='23514';end if;
  elsif new.user_id is distinct from old.user_id or new.from_method is distinct from old.from_method
    or new.to_method is distinct from old.to_method or new.amount is distinct from old.amount
    or new.total is distinct from old.total or new.fee is distinct from old.fee
    or new.reward_id is distinct from old.reward_id or new.balance_request_key is distinct from old.balance_request_key
    or (old.balance_debit_journal_id is not null and new.balance_debit_journal_id is distinct from old.balance_debit_journal_id) then
   raise exception 'BALANCE_ORDER_FINANCIALS_IMMUTABLE' using errcode='23514';end if;
 end if;
 return new;
end $fn$;

create or replace function public.ex_admin_order_update_atomic(
  p_order_id uuid, p_fields jsonb, p_reason text, p_admin_id uuid, p_request_key uuid, p_expected_updated_at timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare
  a public.ex_profiles%rowtype; o public.ex_orders%rowtype; n public.ex_orders%rowtype;
  c public.ex_order_amount_corrections%rowtype; r public.ex_rates%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_fields jsonb := p_fields; v_payload jsonb;
  v_amount numeric; v_total numeric; v_delta bigint := 0; v_debit uuid; v_balance bigint;
begin
  if p_order_id is null or p_admin_id is null or p_request_key is null or p_expected_updated_at is null
    or p_fields is null or jsonb_typeof(p_fields) <> 'object' or char_length(v_reason) not between 5 and 500 then
    raise exception 'INVALID_ORDER_CORRECTION' using errcode = '22023';
  end if;
  select * into a from public.ex_profiles where id = p_admin_id for share;
  if not found or a.role is distinct from 'super_admin' or a.is_admin is distinct from true or a.is_banned is distinct from false then
    raise exception 'SUPER_ADMIN_REQUIRED' using errcode = '42501';
  end if;
  if p_fields = '{}'::jsonb then raise exception 'NO_CHANGES' using errcode = '22023'; end if;
  if exists (select 1 from jsonb_object_keys(p_fields) k where k not in ('amount', 'total', 'phone', 'sender_name', 'sender_phone',
    'receipt_url', 'receipt_hash', 'payout_receipt_url', 'transaction_reference', 'extra_info', 'admin_note',
    'order_code', 'created_at', 'decided_at')) then
    raise exception 'FIELD_NOT_ALLOWED' using errcode = '22023';
  end if;

  -- the same request again answers the same; the same key with other contents is refused
  v_payload := jsonb_build_object('order_id', p_order_id, 'fields', p_fields, 'reason', v_reason,
    'admin_id', p_admin_id, 'expected_updated_at', extract(epoch from p_expected_updated_at));
  perform pg_advisory_xact_lock(hashtextextended('ex-order-correction:' || p_request_key::text, 0));
  select * into c from public.ex_order_amount_corrections where request_key = p_request_key;
  if found then
    if c.payload is distinct from v_payload then
      raise exception 'ORDER_CORRECTION_REQUEST_KEY_CONFLICT' using errcode = '23505';
    end if;
    select * into o from public.ex_orders where id = p_order_id;
    return jsonb_build_object('order', to_jsonb(o), 'correction_id', c.id, 'journal_id', c.journal_id,
      'balance_delta', c.balance_delta, 'balance_after_iqd', c.available_iqd_after, 'idempotent', true);
  end if;

  select * into o from public.ex_orders where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002'; end if;
  if o.updated_at is distinct from p_expected_updated_at then
    raise exception 'ORDER_CORRECTION_STALE' using errcode = 'P0001';
  end if;
  v_amount := o.amount; v_total := o.total;

  if p_fields ? 'amount' or p_fields ? 'total' then
    -- money that already moved is corrected with a refund, never by rewriting the order
    if o.status = 'پەسەندکرا' or o.payout_settlement_id is not null or o.balance_refunded_at is not null
      or o.balance_refund_case_id is not null or o.shortfall_refunded_iqd > 0
      or exists (select 1 from public.ex_refund_cases f where f.order_id = o.id)
      or exists (select 1 from public.ex_order_shortfall_refunds f where f.order_id = o.id) then
      raise exception 'ORDER_CORRECTION_PROTECTED_STATE' using errcode = '23514';
    end if;
    if o.from_method = 'USDT' or o.to_method = 'USDT' then
      raise exception 'USDT_AMOUNT_EDIT_DENIED' using errcode = '22023';
    end if;
    if p_fields ? 'amount' then
      if coalesce(p_fields->>'amount', '') !~ '^[0-9]{5,10}$' then raise exception 'INVALID_AMOUNT' using errcode = '22023'; end if;
      v_amount := (p_fields->>'amount')::numeric;
      if v_amount < 10000 or v_amount > 1000000000 then raise exception 'INVALID_AMOUNT' using errcode = '22023'; end if;
    end if;
    if p_fields ? 'total' then
      if coalesce(p_fields->>'total', '') !~ '^[0-9]{1,10}$' then raise exception 'INVALID_TOTAL' using errcode = '22023'; end if;
      v_total := (p_fields->>'total')::numeric;
    elsif v_amount <> o.amount then
      -- priced as a new order of this amount is priced now (ex_orders_apply_pricing)
      select * into r from public.ex_rates where from_method = o.from_method and to_method = o.to_method and is_active limit 1;
      if not found then raise exception 'EXCHANGE_RATE_NOT_AVAILABLE' using errcode = '22023'; end if;
      v_total := (public.ex_order_quote(v_amount, r.rate_type, public.ex_effective_rate_value_b(r.rate_type, r.rate_value,
        r.fee_tier_enabled, r.fee_tier_limit_iqd, r.fee_tier_low_percent, r.fee_tier_high_percent, r.fee_brackets, v_amount))->>'total')::numeric;
      v_fields := v_fields || jsonb_build_object('total', v_total);
    end if;
    if v_total > v_amount then raise exception 'INVALID_TOTAL' using errcode = '22023'; end if;
  end if;

  if o.from_method = 'AccountBalance' and (v_amount <> o.amount or v_total <> o.total) then
    perform set_config('ex_order_correction.order_id', o.id::text, true);
    perform set_config('ex_order_correction.admin_id', p_admin_id::text, true);
    if v_amount <> o.amount then
      if not exists (select 1 from public.ex_balance_journal j join public.ex_balance_entries e on e.journal_id = j.id
        where j.id = o.balance_debit_journal_id and j.order_id = o.id and j.user_id = o.user_id and j.kind = 'order_debit'
          and e.account = 'customer_available' and e.user_id = o.user_id and e.delta_iqd = -o.amount) then
        raise exception 'BALANCE_DEBIT_PROOF_REQUIRED' using errcode = '22023';
      end if;
      v_delta := o.amount::bigint - v_amount::bigint;
      perform public.ex_balance_post(o.user_id, o.amount::bigint, 0, 'order_correction', 'order-correction-credit:' || p_request_key::text,
        o.id, null, p_admin_id, v_reason, 'order-correction:' || p_request_key::text);
      v_debit := public.ex_balance_post(o.user_id, -(v_amount::bigint), 0, 'order_debit', 'order-correction-debit:' || p_request_key::text,
        o.id, null, p_admin_id, v_reason, 'order-correction:' || p_request_key::text);
      update public.ex_orders set balance_debit_journal_id = v_debit where id = o.id;
    end if;
  end if;

  -- checks, applies and records every field (silent: the customer is not notified)
  perform public.ex_admin_order_update(o.id, v_fields, v_reason, p_admin_id);
  perform set_config('ex_order_correction.order_id', '', true);
  perform set_config('ex_order_correction.admin_id', '', true);

  if v_amount <> o.amount then
    update public.ex_receipt_reads set amount_matches = (amount = v_amount)
     where order_id = o.id and status = 'ok' and amount is not null;
  end if;
  select * into n from public.ex_orders where id = o.id;
  select b.available_iqd into v_balance from public.ex_customer_balances b where b.user_id = o.user_id;
  insert into public.ex_order_amount_corrections (request_key, order_id, admin_id, payload, old_snapshot, new_snapshot,
    balance_delta, journal_id, available_iqd_after)
  values (p_request_key, o.id, p_admin_id, v_payload, to_jsonb(o), to_jsonb(n), v_delta, v_debit, v_balance) returning * into c;
  return jsonb_build_object('order', to_jsonb(n), 'correction_id', c.id, 'journal_id', v_debit,
    'balance_delta', v_delta, 'balance_after_iqd', v_balance, 'idempotent', false);
end $fn$;
revoke all on function public.ex_admin_order_update_atomic(uuid, jsonb, text, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.ex_admin_order_update_atomic(uuid, jsonb, text, uuid, uuid, timestamptz) to service_role;

-- The customer's balance history: a correction shows once, as what came back (first debit − new debit).
create or replace function public.ex_my_balance_activity(p_limit integer default 30, p_before timestamptz default null)
returns table(id uuid, kind text, delta_iqd bigint, note text, order_code text, created_at timestamptz)
language plpgsql security definer set search_path = '' as $fn$
begin
  if auth.uid() is null then raise exception 'AUTH_REQUIRED' using errcode='42501'; end if;
  return query
    select j.id,
           case when j.kind='admin_credit' then 'added' else 'refund' end,
           e.delta_iqd + coalesce(de.delta_iqd,0),
           case when j.kind in ('admin_credit','admin_refund') then j.note else null end,
           o.order_code, j.created_at
      from public.ex_balance_journal j
      join public.ex_balance_entries e on e.journal_id=j.id and e.account='customer_available' and e.delta_iqd>0
      left join public.ex_balance_journal dj on j.kind='order_correction'
        and dj.operation_key=replace(j.operation_key,'order-correction-credit:','order-correction-debit:')
      left join public.ex_balance_entries de on de.journal_id=dj.id and de.account='customer_available'
      left join public.ex_orders o on o.id=j.order_id
     where j.user_id=auth.uid()
       and (j.kind in ('admin_credit','admin_refund','verified_refund','shortfall_refund')
         or (j.kind='order_correction' and e.delta_iqd + coalesce(de.delta_iqd,0) > 0))
       and (p_before is null or j.created_at<p_before)
     order by j.created_at desc
     limit least(greatest(coalesce(p_limit,30),1),100);
end $fn$;
