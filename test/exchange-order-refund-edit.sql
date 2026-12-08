-- Trusted-operator check of 20261208114430_order_refunds_amount_edit_refund_switch.sql against the real rules.
-- Everything is synthetic and undone: the block rolls itself back (VERIFY_OK), so it can run on its own or as
-- the last statement of the migration, where any failed check cancels the migration too.
create or replace function pg_temp.fails(p_sql text, p_message text) returns void language plpgsql as $fn$
begin
  begin execute p_sql;
  exception when others then
    if sqlerrm like p_message || '%' then return; end if;
    raise exception 'GOT "%" INSTEAD OF "%" FOR %', sqlerrm, p_message, p_sql;
  end;
  raise exception 'NO ERROR "%" FOR %', p_message, p_sql;
end $fn$;

do $verify$
declare
  cu uuid := gen_random_uuid(); su uuid := gen_random_uuid(); st uuid := gen_random_uuid(); ap uuid := gen_random_uuid();
  wf text := 'vf' || substr(md5(random()::text), 1, 8); wt text := 'vt' || substr(md5(random()::text), 1, 8);
  o public.ex_orders%rowtype; old_rule public.ex_orders%rowtype; r jsonb; b bigint; k uuid;
  ins text := 'insert into public.ex_orders(user_id,from_method,to_method,amount,total,phone,receipt_url) values($1,$2,$3,250000,0,''07700000001'',''https://example.invalid/r.png'') returning *';
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  insert into auth.users(id, email, raw_user_meta_data)
    select u, 'verify-' || u || '@example.invalid', '{"full_name":"Verify Fixture"}'::jsonb from unnest(array[cu, su, st, ap]) u;
  insert into public.ex_profiles(id, email, full_name)
    select u, 'verify-' || u || '@example.invalid', 'Verify Fixture' from unnest(array[cu, su, st, ap]) u
    on conflict (id) do update set full_name = excluded.full_name;
  update public.ex_profiles set role = 'super_admin' where id = su;
  update public.ex_profiles set role = 'admin' where id in (st, ap);
  update public.ex_profiles set staff_permissions = array['view', 'refunds'] where id = st;
  update public.ex_profiles set staff_permissions = array['view', 'approve_orders'] where id = ap;
  insert into public.ex_wallets(key, name, allow_from, allow_receive) values (wf, 'Verify from', true, true), (wt, 'Verify to', true, true);
  insert into public.ex_rates(from_method, to_method, rate_type, rate_value) values (wf, wt, 'fee_percent', 1.804), ('AccountBalance', wt, 'fee_percent', 2);
  perform public.ex_balance_post(cu, 200000, 0, 'admin_credit', 'verify:' || cu, null, null, su, 'verify');

  -- switch on: whole thousands, the rest to the balance
  update public.ex_site_controls set paused = false where key = 'refund_amount';
  execute ins into o using cu, wf, wt;
  assert o.total = 245490 and o.payout_policy = 'iqd_1000_v1', 'on: rule';
  perform pg_temp.fails(format('select public.ex_admin_approve_order_settlement(%L,%L,%L,%L,245490,245490,true,true,null,null)', o.id, ap, gen_random_uuid(), o.updated_at), 'PAYOUT_AMOUNT_MISMATCH');
  r := public.ex_admin_approve_order_settlement(o.id, ap, gen_random_uuid(), o.updated_at, 245490, 245000, true, true, null, null);
  set constraints all immediate; set constraints all deferred;
  assert (r->'order'->>'payout_iqd')::int = 245000 and (r->'order'->>'shortfall_refunded_iqd')::int = 490 and r->'settlement'->>'policy' = 'iqd_1000_v1', 'on: approval';
  execute ins into old_rule using cu, wf, wt;

  -- switch off: new orders are paid in full, refunded amount 0, no word of it to the customer
  update public.ex_site_controls set paused = true where key = 'refund_amount';
  perform set_config('request.jwt.claim.sub', cu::text, true);
  r := public.ex_order_quote_preview(wf, wt, 250000);
  perform set_config('request.jwt.claim.sub', '', true);
  assert (r->>'payout_iqd')::int = 245490 and (r->>'remainder_iqd')::int = 0, 'off: quote ' || r::text;
  execute ins into o using cu, wf, wt;
  assert o.payout_policy = 'iqd_exact_v1' and o.shortfall_refunded_iqd = 0, 'off: rule';
  perform pg_temp.fails(format('select public.ex_admin_payout_receipt_start(%L,%L,''https://x'',0,245490,245000,null,null)', o.id, ap), 'SMART_RECEIPT_AMOUNT_MISMATCH');
  perform pg_temp.fails(format('select public.ex_admin_payout_receipt_start(%L,%L,''https://x'',0,245490,245490,null,null)', o.id, ap), 'INVALID_PAYOUT_RECEIPT');
  perform pg_temp.fails(format('select public.ex_admin_approve_order_settlement(%L,%L,%L,%L,245490,245000,true,true,null,null)', o.id, ap, gen_random_uuid(), o.updated_at), 'PAYOUT_AMOUNT_MISMATCH');
  perform pg_temp.fails(format('select public.ex_admin_approve_order_with_refund(%L,%L,%L,%L,245490,240490,true,true,null,null,5000,''x'')', o.id, su, gen_random_uuid(), o.updated_at), 'REFUND_AMOUNT_OFF');
  r := public.ex_admin_approve_order_settlement(o.id, ap, gen_random_uuid(), o.updated_at, 245490, 245490, true, true, null, null);
  set constraints all immediate; set constraints all deferred;
  assert (r->'order'->>'payout_iqd')::int = 245490 and (r->'order'->>'payout_rounding_iqd')::int = 0 and (r->'order'->>'shortfall_refunded_iqd')::int = 0
    and r->>'refund' is null and r->'settlement'->>'policy' = 'iqd_exact_v1', 'off: approval';
  assert (select count(*) = 1 and bool_and(message not like '%پاشماوە%') from public.ex_notifications where order_id = o.id and type = 'order_approved'), 'off: notice';
  -- an order made before the switch keeps its own rule
  r := public.ex_admin_approve_order_settlement(old_rule.id, ap, gen_random_uuid(), old_rule.updated_at, 245490, 245000, true, true, null, null);
  set constraints all immediate; set constraints all deferred;
  assert (r->'order'->>'shortfall_refunded_iqd')::int = 490, 'off: earlier order';
  execute ins into o using cu, wf, wt;
  update public.ex_site_controls set paused = false where key = 'refund_amount';
  r := public.ex_admin_approve_order_with_refund(o.id, su, gen_random_uuid(), o.updated_at, 245490, 240490, true, true, null, null, 5000, 'verify');
  set constraints all immediate; set constraints all deferred;
  assert (r->'order'->>'payout_iqd')::int = 240490 and (r->'order'->>'shortfall_refunded_iqd')::int = 5000, 'exact order with a refund';

  -- reject with a custom refund
  execute ins into o using cu, wf, wt;
  select available_iqd into b from public.ex_customer_balances where user_id = cu; k := gen_random_uuid();
  perform pg_temp.fails(format('select public.ex_admin_order_refund(%L,%L,1000,''verify the refund'',%L,%L)', o.id, ap, k, o.updated_at), 'ADMIN_REQUIRED');
  perform pg_temp.fails(format('select public.ex_admin_order_refund(%L,%L,250001,''verify the refund'',%L,%L)', o.id, st, k, o.updated_at), 'REFUND_EXCEEDS_AMOUNT');
  r := public.ex_admin_order_refund(o.id, st, 5500, 'verify the refund', k, o.updated_at);
  assert r->'order'->>'status' = 'ڕەتکرا' and (r->'order'->>'balance_refund_iqd')::int = 5500, 'refund: order';
  assert (public.ex_admin_order_refund(o.id, st, 5500, 'verify the refund', k, o.updated_at)->>'idempotent')::boolean, 'refund: replay';
  perform pg_temp.fails(format('select public.ex_admin_order_refund(%L,%L,6000,''verify the refund'',%L,%L)', o.id, st, gen_random_uuid(), o.updated_at), 'ORDER_REFUNDED_LOCKED');
  assert (select available_iqd from public.ex_customer_balances where user_id = cu) = b + 5500, 'refund: balance';

  -- amount correction, then the normal approval
  execute ins into o using cu, wf, wt;
  perform pg_temp.fails(format('select public.ex_admin_order_update_atomic(%L,''{"amount":300000}'',''verify'',%L,%L,%L)', o.id, ap, gen_random_uuid(), o.updated_at), 'SUPER_ADMIN_REQUIRED');
  r := public.ex_admin_order_update_atomic(o.id, '{"amount":300000}', 'verify the amount', su, gen_random_uuid(), o.updated_at);
  assert (r->'order'->>'total')::int = 294588 and (r->'order'->>'fee')::int = 5412, 'edit: price ' || r::text;
  select * into o from public.ex_orders where id = o.id;
  perform public.ex_admin_approve_order_settlement(o.id, ap, gen_random_uuid(), o.updated_at, 294588, 294000, true, true, null, null);
  set constraints all immediate; set constraints all deferred;
  select * into o from public.ex_orders where id = o.id;
  perform pg_temp.fails(format('select public.ex_admin_order_update_atomic(%L,''{"amount":310000}'',''verify'',%L,%L,%L)', o.id, su, gen_random_uuid(), o.updated_at), 'ORDER_CORRECTION_PROTECTED_STATE');

  -- an order paid from the balance: corrected down and approved, corrected up and refunded
  for k in select gen_random_uuid() from generate_series(1, 2) loop
    select available_iqd into b from public.ex_customer_balances where user_id = cu;
    perform set_config('ex_balance.order_authorized', cu::text, true);
    insert into public.ex_orders(user_id, from_method, to_method, amount, total, phone, balance_request_key) values (cu, 'AccountBalance', wt, 50000, 0, '07700000001', k) returning * into o;
    perform set_config('ex_balance.order_authorized', '', true);
    select * into o from public.ex_orders where id = o.id;
    perform pg_temp.fails(format('update public.ex_orders set amount=40000 where id=%L', o.id), 'BALANCE_ORDER_FINANCIALS_IMMUTABLE');
    if not exists (select 1 from public.ex_orders where user_id = cu and from_method = 'AccountBalance' and id <> o.id) then
      r := public.ex_admin_order_update_atomic(o.id, '{"amount":40000}', 'verify the amount', su, gen_random_uuid(), o.updated_at);
      assert (r->>'balance_delta')::int = 10000 and (r->>'balance_after_iqd')::bigint = b - 40000, 'balance edit down ' || r::text;
      select * into o from public.ex_orders where id = o.id;
      perform public.ex_admin_approve_order_settlement(o.id, ap, gen_random_uuid(), o.updated_at, 39200, 39000, true, true, null, null);
      set constraints all immediate; set constraints all deferred;
    else
      r := public.ex_admin_order_update_atomic(o.id, '{"amount":60000}', 'verify the amount', su, gen_random_uuid(), o.updated_at);
      assert (r->>'balance_delta')::int = -10000 and (r->>'balance_after_iqd')::bigint = b - 60000, 'balance edit up ' || r::text;
      perform public.ex_admin_reject_and_refund(o.id, su, 'verify-ref', 'verify the full refund', true);
      assert (select available_iqd from public.ex_customer_balances where user_id = cu) = b, 'balance edit up: refund';
    end if;
  end loop;

  -- the whole ledger still adds up
  r := public.ex_admin_balance_reconcile(su);
  assert (r->>'unbalanced_journals')::int + (r->>'balance_mismatches')::int + (r->>'unlinked_refunds')::int + (r->>'unlinked_shortfalls')::int
    + (r->>'shortfall_amount_mismatches')::int + (r->>'rounding_settlement_mismatches')::int = 0 and not (r->>'clearing_mismatch')::boolean, 'ledger ' || r::text;
  raise exception 'VERIFY_OK';
exception when others then
  if sqlerrm <> 'VERIFY_OK' then raise; end if;
end $verify$;
