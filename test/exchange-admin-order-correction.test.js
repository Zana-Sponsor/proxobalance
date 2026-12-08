import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const api=readFileSync(new URL('../api-handlers/admin.js',import.meta.url),'utf8');
const sql=readFileSync(new URL('../supabase/migrations/20261208114430_order_refunds_amount_edit_refund_switch.sql',import.meta.url),'utf8');
const update=sql.slice(sql.indexOf('create or replace function public.ex_admin_order_update_atomic('),sql.indexOf('-- The customer\'s balance history'));

test('order_update is explicitly restricted to active super_admins and validates retry/revision inputs',()=>{
  assert.match(api,/\['set_ban','account_set_password','account_contact_update','order_update'\][\s\S]*profile\.role!=='super_admin'/);
  assert.match(api,/ctx\.profile\?\.role!=='super_admin'/);
  assert.match(api,/isUuid\(request_key\)/);
  assert.match(api,/validApprovalTimestamp\(expected_updated_at\)/);
  assert.match(api,/ex_admin_order_update_atomic/);
  assert.match(update,/a\.role is distinct from 'super_admin' or a\.is_admin is distinct from true or a\.is_banned is distinct from false/);
});
test('a balance order is re-debited: the first debit comes back, the corrected amount is taken, the order points at it',()=>{
  assert.match(update,/v_delta := o\.amount::bigint - v_amount::bigint;/);
  assert.match(update,/ex_balance_post\(o\.user_id, o\.amount::bigint, 0, 'order_correction'/);
  assert.match(update,/v_debit := public\.ex_balance_post\(o\.user_id, -\(v_amount::bigint\), 0, 'order_debit'/);
  // approval, cancel and refund all prove this debit against the order's amount
  assert.match(update,/update public\.ex_orders set balance_debit_journal_id = v_debit where id = o\.id;/);
  assert.match(update,/select b\.available_iqd into v_balance/);
});
test('same request key is payload-bound; stale revisions and protected financial states reject',()=>{
  assert.match(update,/c\.payload is distinct from v_payload/);
  assert.match(sql,/request_key uuid not null unique/);
  assert.match(update,/o\.updated_at is distinct from p_expected_updated_at/);
  assert.match(update,/o\.status = 'پەسەندکرا' or o\.payout_settlement_id is not null or o\.balance_refunded_at is not null/);
  assert.match(update,/ex_order_shortfall_refunds/);
  assert.match(update,/if v_total > v_amount then raise exception 'INVALID_TOTAL'/);
});
test('corrections are append only and reachable only through the server',()=>{
  assert.match(sql,/before update or delete on public\.ex_order_amount_corrections\s+for each row execute function public\.ex_balance_deny_journal_mutation\(\)/);
  assert.match(sql,/alter table public\.ex_order_amount_corrections enable row level security;\nrevoke all on public\.ex_order_amount_corrections from public, anon, authenticated, service_role;/);
  assert.match(update,/insert into public\.ex_order_amount_corrections/);
  assert.match(update,/revoke all on function public\.ex_admin_order_update_atomic[\s\S]*grant execute[\s\S]*to service_role/);
  assert.doesNotMatch(sql,/update\s+public\.ex_balance_journal|delete\s+from\s+public\.ex_balance_journal/i);
});
test('live AccountBalance guard remains intact except for order/actor-bound active super-admin corrections',()=>{
  assert.match(sql,/create or replace function public\.ex_balance_order_guard\(\)/);
  assert.match(sql,/ex_balance\.order_authorized/);
  assert.match(sql,/ex_order_correction\.order_id/);
  assert.match(sql,/ex_order_correction\.admin_id/);
  assert.match(sql,/p\.role='super_admin' and p\.is_admin and not p\.is_banned/);
  assert.match(sql,/BALANCE_ORDER_FINANCIALS_IMMUTABLE/);
});
