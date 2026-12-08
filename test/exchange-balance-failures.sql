-- Verification of the balance failure log (supabase/migrations/*_balance_failure_log.sql) against the real
-- database rules. Synthetic accounts and orders; the block always rolls itself back, and any failed check is
-- an error. Run it as the last statement of the migration, or on its own.
do $verify$
declare
  cu uuid := gen_random_uuid(); other uuid := gen_random_uuid(); su uuid := gen_random_uuid();
  wt text := 'vt' || substr(md5(random()::text), 1, 8); wf text := 'vf' || substr(md5(random()::text), 1, 8);
  wallet_order public.ex_orders%rowtype; paid public.ex_orders%rowtype; f public.ex_balance_failures%rowtype;
  a uuid; c uuid; n bigint; journals bigint; base jsonb;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  insert into auth.users(id, email, raw_user_meta_data)
    select u, 'verify-' || u || '@example.invalid', '{"full_name":"Verify Fixture"}'::jsonb from unnest(array[cu, other, su]) u;
  insert into public.ex_profiles(id, email, full_name)
    select u, 'verify-' || u || '@example.invalid', 'Verify Fixture' from unnest(array[cu, other, su]) u
    on conflict (id) do update set full_name = excluded.full_name;
  update public.ex_profiles set role = 'super_admin' where id = su;
  insert into public.ex_wallets(key, name, allow_from, allow_receive) values (wf, 'Verify from', true, true), (wt, 'Verify to', true, true);
  insert into public.ex_rates(from_method, to_method, rate_type, rate_value) values (wf, wt, 'fee_percent', 2), ('AccountBalance', wt, 'fee_percent', 2);
  perform public.ex_balance_post(cu, 200000, 0, 'admin_credit', 'verify:' || cu, null, null, su, 'verify');
  insert into public.ex_orders(user_id, from_method, to_method, amount, total, phone, receipt_url)
    values (cu, wf, wt, 250000, 0, '07700000001', 'https://example.invalid/r.png') returning * into wallet_order;
  perform set_config('ex_balance.order_authorized', cu::text, true);
  insert into public.ex_orders(user_id, from_method, to_method, amount, total, phone, balance_request_key)
    values (cu, 'AccountBalance', wt, 50000, 0, '07700000001', gen_random_uuid()) returning * into paid;
  perform set_config('ex_balance.order_authorized', '', true);
  select * into paid from public.ex_orders where id = paid.id;
  select count(*) into journals from public.ex_balance_journal;

  -- an admin's deduction is refused: who, whose, how much, the balance at the time, why
  base := jsonb_build_object('source', 'panel', 'action', 'manual_deduct', 'direction', 'debit', 'outcome', 'refused', 'amount_iqd', 900000,
    'user_id', cu, 'actor_id', su, 'reason_code', 'INSUFFICIENT_BALANCE', 'message', 'shown', 'detail', 'INSUFFICIENT_BALANCE', 'db_code', '23514',
    'http_status', 409, 'request_key', gen_random_uuid(), 'context', '{"note":"x"}'::jsonb, 'ip_address', '10.0.0.1', 'browser', 'B', 'os', 'O', 'device', 'D');
  a := public.ex_balance_failure_record(base);
  select * into f from public.ex_balance_failures where id = a;
  assert f.user_id = cu and f.actor_id = su and f.amount_iqd = 900000 and f.direction = 'debit' and f.available_iqd = 150000 and f.held_iqd = 0
    and f.reason_code = 'INSUFFICIENT_BALANCE' and f.http_status = 409 and f.db_code = '23514' and f.order_id is null and f.occurrences = 1, 'deduction ' || to_jsonb(f)::text;
  -- again at once: the same entry; after it was resolved, or with another amount: a new one
  c := public.ex_balance_failure_record(base);
  assert c = a and (select occurrences = 2 from public.ex_balance_failures where id = a), 'repeat';
  assert public.ex_balance_failure_record(base || '{"amount_iqd":900001}') <> a, 'other amount';
  update public.ex_balance_failures set resolved_at = now(), resolved_by = su where id = a;
  assert public.ex_balance_failure_record(base) <> a, 'after resolving';

  -- a refund from an order finds the customer and the order by itself
  a := public.ex_balance_failure_record(jsonb_build_object('source', 'panel', 'action', 'order_refund', 'direction', 'credit', 'outcome', 'error',
    'amount_iqd', 5500, 'actor_id', su, 'order_id', wallet_order.id, 'reason_code', 'X_Y', 'message', 'm'));
  select * into f from public.ex_balance_failures where id = a;
  assert f.user_id = cu and f.order_id = wallet_order.id and f.order_code = wallet_order.order_code and f.amount_iqd = 5500, 'order refund';
  -- a full refund is the whole amount of the order
  a := public.ex_balance_failure_record(jsonb_build_object('source', 'panel', 'action', 'order_full_refund', 'direction', 'credit', 'outcome', 'refused',
    'actor_id', su, 'order_id', wallet_order.id, 'reason_code', 'X_Y', 'message', 'm'));
  assert (select amount_iqd = 250000 from public.ex_balance_failures where id = a), 'full refund';
  -- an order code typed for the wrong account is kept as text and never linked to somebody else's order
  a := public.ex_balance_failure_record(base || jsonb_build_object('user_id', other, 'order_code', lower(wallet_order.order_code), 'reason_code', 'ORDER_NOT_FOUND'));
  select * into f from public.ex_balance_failures where id = a;
  assert f.user_id = other and f.order_id is null and f.order_code = wallet_order.order_code and f.available_iqd = 0, 'wrong account';

  -- correcting an amount: only an order paid from the balance moves it, up is a debit, down is a credit
  base := jsonb_build_object('source', 'panel', 'action', 'amount_correction', 'outcome', 'refused', 'actor_id', su, 'reason_code', 'INSUFFICIENT_BALANCE', 'message', 'm');
  assert public.ex_balance_failure_record(base || jsonb_build_object('order_id', wallet_order.id, 'new_amount_iqd', 300000)) is null, 'wallet order';
  assert public.ex_balance_failure_record(base || jsonb_build_object('order_id', paid.id, 'new_amount_iqd', 50000)) is null, 'same amount';
  a := public.ex_balance_failure_record(base || jsonb_build_object('order_id', paid.id, 'new_amount_iqd', 60000));
  c := public.ex_balance_failure_record(base || jsonb_build_object('order_id', paid.id, 'new_amount_iqd', 35000));
  assert (select direction = 'debit' and amount_iqd = 10000 from public.ex_balance_failures where id = a)
     and (select direction = 'credit' and amount_iqd = 15000 from public.ex_balance_failures where id = c), 'correction';

  -- the app: a customer's own cancel, never another customer's
  base := jsonb_build_object('source', 'app', 'action', 'order_cancel', 'direction', 'credit', 'outcome', 'refused', 'user_id', cu, 'actor_id', cu, 'reason_code', 'ORDER_UNDER_REVIEW', 'message', 'm');
  a := public.ex_balance_failure_record(base || jsonb_build_object('order_id', paid.id));
  assert (select amount_iqd = 50000 and user_id = cu and order_code = paid.order_code from public.ex_balance_failures where id = a), 'cancel';
  assert public.ex_balance_failure_record(base || jsonb_build_object('order_id', wallet_order.id)) is null, 'cancel wallet order';
  assert public.ex_balance_failure_record(base || jsonb_build_object('order_id', paid.id, 'user_id', other, 'actor_id', other)) is null, 'other customer';
  -- sixty different failures in an hour, then no more
  for n in 1..70 loop
    c := public.ex_balance_failure_record(jsonb_build_object('source', 'app', 'action', 'balance_order', 'direction', 'debit', 'outcome', 'refused',
      'amount_iqd', 10000 + n, 'user_id', other, 'actor_id', other, 'reason_code', 'INVALID_RECIPIENT', 'message', 'm'));
  end loop;
  assert c is null and (select count(*) = 60 from public.ex_balance_failures where actor_id = other), 'flood';

  -- closed to browsers; the server reads and resolves, nothing more; no money moved
  assert not has_table_privilege('anon', 'public.ex_balance_failures', 'select') and not has_table_privilege('authenticated', 'public.ex_balance_failures', 'select, insert, update, delete')
     and not has_function_privilege('anon', 'public.ex_balance_failure_record(jsonb)', 'execute') and not has_function_privilege('authenticated', 'public.ex_balance_failure_record(jsonb)', 'execute')
     and has_table_privilege('service_role', 'public.ex_balance_failures', 'select') and not has_table_privilege('service_role', 'public.ex_balance_failures', 'insert, delete, truncate')
     and has_column_privilege('service_role', 'public.ex_balance_failures', 'resolved_at', 'update') and not has_column_privilege('service_role', 'public.ex_balance_failures', 'amount_iqd', 'update')
     and has_function_privilege('service_role', 'public.ex_balance_failure_record(jsonb)', 'execute'), 'rights';
  assert (select count(*) = journals from public.ex_balance_journal) and (select available_iqd = 150000 from public.ex_customer_balances where user_id = cu), 'no money moved';
  raise exception 'VERIFY_OK';
exception when others then
  if sqlerrm <> 'VERIFY_OK' then raise; end if;
end $verify$;
