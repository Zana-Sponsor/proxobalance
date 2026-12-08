import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {payoutPlan} from '../api-handlers/_lib/payout-rounding.js';

// Refund / reject from the order with a custom amount, and the «بڕی گەڕێندراو» switch (ex_site_controls.refund_amount).
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const sql=read('supabase/migrations/20261208114430_order_refunds_amount_edit_refund_switch.sql');
const helper=read('assets/js/exchange-payout-rounding.js'),app=read('assets/js/app.js'),panel=read('assets/js/exchange-order-refund.js');
const PENDING='چاوەڕوانە',APPROVED='پەسەندکرا',REJECTED='ڕەتکرا',CANCELLED='هەڵوەشێنرایەوە';
const orderId='11111111-1111-4111-8111-111111111111',adminId='22222222-2222-4222-8222-222222222222',
  key='33333333-3333-4333-8333-333333333333',settlement='44444444-4444-4444-8444-444444444444';

// ── server ──
function server(profile={role:'admin',staff_permissions:['view','refunds']},rpc){
  const calls=[];
  const db={auth:{getUser:async()=>({data:{user:{id:adminId}},error:null})},
    async rpc(name,args){calls.push({name,args:JSON.parse(JSON.stringify(args))});return rpc?rpc(name,args):{data:{order:{id:orderId},refund:{id:key}},error:null};},
    from:()=>{const q={select:()=>q,eq:()=>q,insert:async()=>({error:null}),single:async()=>({data:{id:adminId,is_admin:true,is_banned:false,...profile},error:null})};return q;}};
  const source=read('api-handlers/admin.js')
    .replace("import { createClient } from '@supabase/supabase-js';",'const createClient=globalThis.createClient;')
    .replace("import { payoutPlan } from './_lib/payout-rounding.js';",'const payoutPlan=globalThis.payoutPlan;')
    .replace("import { extractExpectedReference } from './_lib/receipt-verification.js';",'const extractExpectedReference=()=>null;')
    .replace('export function assertStaffAction','function assertStaffAction').replace('export default async function handler','async function handler');
  const c=vm.createContext({Buffer,URL,Date,console:{error(){}},createClient:()=>db,payoutPlan,process:{env:{SUPABASE_SERVICE_ROLE_KEY:'x'}}});
  vm.runInContext(source+'\nglobalThis.handler=handler;',c);
  return {calls,async request(action,payload){
    let status,body;const res={status(v){status=v;return res;},setHeader(){return res;},send(v){body=JSON.parse(v);return res;}};
    await c.handler({method:'POST',headers:{authorization:'Bearer t'},body:{action,payload}},res);return {status,body};
  }};
}
const refund={order_id:orderId,refund_iqd:5500,reason:'پسووڵەکە بڕی کەمتر پیشان دەدات',request_key:key,expected_updated_at:'2026-12-08T10:00:00.123456+00:00',confirmed_received:true};

test('order_refund passes the custom amount, the verified admin and the exact revision into one database call',async()=>{
  const s=server();const r=await s.request('order_refund',{...refund,order_id:orderId.toUpperCase(),p_admin_id:'forged',user_id:'forged'});
  assert.equal(r.status,200);
  assert.deepEqual(s.calls,[{name:'ex_admin_order_refund',args:{p_order_id:orderId,p_admin_id:adminId,p_amount_iqd:5500,
    p_reason:refund.reason,p_request_key:key,p_expected_updated_at:'2026-12-08T10:00:00.123456+00:00'}}]);
});
test('order_refund refuses bad amounts, short reasons, missing confirmation and staff without the refunds right',async()=>{
  for(const patch of [{refund_iqd:0},{refund_iqd:-1},{refund_iqd:1.5},{refund_iqd:'5500'},{refund_iqd:1000000001},{reason:'کورت'},{reason:'x'.repeat(501)},
    {confirmed_received:false},{confirmed_received:undefined},{request_key:'no'},{order_id:'no'},{expected_updated_at:'yesterday'}]){
    const s=server();const r=await s.request('order_refund',{...refund,...patch});
    assert.equal(r.status,400,JSON.stringify(patch));assert.equal(s.calls.length,0);
  }
  const s=server({role:'admin',staff_permissions:['view','approve_orders']});
  assert.equal((await s.request('order_refund',refund)).status,403);assert.equal(s.calls.length,0);
});
test('database refusals reach the admin as their own message, never as a success',async()=>{
  for(const [message,status,code] of [['REFUND_EXCEEDS_AMOUNT',400,'refund_exceeds_amount'],['ORDER_REFUNDED_LOCKED',409,'order_refunded_locked'],
    ['ORDER_CORRECTION_STALE',409,'order_correction_stale'],['ORDER_NOT_REFUNDABLE',409,'order_not_refundable'],['anything else',500,'order_admin_failed']]){
    const r=await server(undefined,()=>({data:null,error:{message}})).request('order_refund',refund);
    assert.equal(r.status,status,message);assert.equal(r.body.code,code);
  }
  assert.equal((await server(undefined,()=>({data:null,error:null})).request('order_refund',refund)).status,500);
});
test('only a super admin moves the switch; it takes no message and cannot have working hours',async()=>{
  const s=server({role:'super_admin',staff_permissions:null},()=>({data:{},error:null}));
  assert.equal((await s.request('site_control_set',{key:'refund_amount',paused:true,message:'x'})).status,200);
  assert.deepEqual(s.calls[0].args,{p_key:'refund_amount',p_paused:true,p_message:null,p_admin:adminId});
  assert.equal((await s.request('site_schedule_save',{key:'refund_amount',open_at:'09:00',close_at:'17:00',days:[1]})).status,400);
  assert.equal((await server({role:'admin',staff_permissions:null}).request('site_control_set',{key:'refund_amount',paused:true})).status,403);
});

// ── database ──
test('database: the rule is set from the switch when an order arrives and never changes after that',()=>{
  assert.match(sql,/new\.payout_policy := case when public\.ex_refund_amount_on\(\) then 'iqd_1000_v1' else 'iqd_exact_v1' end;/);
  assert.match(sql,/raise exception 'PAYOUT_POLICY_IMMUTABLE'/);
  assert.match(sql,/insert into public\.ex_site_controls \(key\) values \('refund_amount'\)/);
  for(const fn of ['ex_admin_approve_order_settlement','ex_admin_approve_order_with_refund','ex_admin_payout_receipt_start','ex_order_quote_preview','ex_notify_order_status'])
    assert.match(sql,new RegExp("'public\\."+fn+'\\('),fn);
});
test('database: one refund per order, never more than was sent, all in one transaction, server only',()=>{
  const fn=sql.slice(sql.indexOf('create function public.ex_admin_order_refund('),sql.indexOf('-- ── 3. amount correction'));
  assert.match(fn,/'refunds' = any\(a\.staff_permissions\)/);
  assert.match(fn,/for update;/);
  assert.match(fn,/raise exception 'ORDER_REFUNDED_LOCKED'/);
  assert.match(fn,/if p_amount_iqd > o\.amount then raise exception 'REFUND_EXCEEDS_AMOUNT'/);
  assert.match(fn,/ex_balance_post\(o\.user_id, p_amount_iqd, 0, 'verified_refund', 'refund:' \|\| o\.id::text,/);
  assert.match(fn,/revoke all on function public\.ex_admin_order_refund[\s\S]*from public, anon, authenticated;\ngrant execute[\s\S]*to service_role;/);
});

// ── shared rules ──
function rules(store={}){
  const c=vm.createContext({localStorage:{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=v;},removeItem:k=>{delete store[k];}}});
  vm.runInContext(helper,c);return {r:c.ProxoPayoutRounding,store};
}
test('exact orders are paid in full with a refunded amount of 0, in the browser and on the server',()=>{
  const {r}=rules();
  for(const plan of [r.plan,payoutPlan]){
    const exact=plan(245490,'FIB','iqd_exact_v1');
    assert.equal(exact.payout_iqd,245490);assert.equal(exact.remainder_iqd,0);
    for(const policy of ['iqd_1000_v1',undefined,null]){const p=plan(245490,'FIB',policy);assert.equal(p.payout_iqd,245000);assert.equal(p.remainder_iqd,490);}
  }
  const settled={to_method:'FIB',total:245490,status:APPROVED,payout_settlement_id:settlement,payout_iqd:245490,payout_rounding_iqd:0,payout_policy:'iqd_exact_v1',shortfall_refunded_iqd:0};
  assert.equal(r.forOrder(settled).settled,true);assert.equal(r.forOrder(settled).display_amount,245490);
  // the same numbers under the other rule are not a valid settlement
  assert.equal(r.forOrder({...settled,payout_policy:'iqd_1000_v1'}).valid,false);
});
test('the switch: new orders follow it, saved orders keep their own rule, the last state survives a reload',()=>{
  const {r,store}=rules();
  assert.equal(r.refundsShown(),true);assert.equal(r.newOrderPolicy(),'iqd_1000_v1');
  assert.equal(r.setRefundsShown(true),false);
  assert.equal(r.setRefundsShown(false),true);assert.equal(r.newOrderPolicy(),'iqd_exact_v1');
  assert.equal(r.forOrder({to_method:'FIB',total:245490,status:PENDING,payout_policy:'iqd_1000_v1'}).remainder_iqd,490);
  assert.equal(rules(store).r.refundsShown(),false);
  assert.equal(r.setRefundsShown(true),true);assert.equal(rules(store).r.refundsShown(),true);
});
test('refunds made with or after an approval are counted once: recipient + returned = total',()=>{
  const {r}=rules(),base={to_method:'FIB',total:245490,status:APPROVED,payout_settlement_id:settlement,payout_rounding_iqd:490};
  for(const [patch,recipient,back] of [
    [{payout_iqd:245000,shortfall_refunded_iqd:490},245000,490],
    [{payout_iqd:200000,shortfall_refunded_iqd:45490},200000,45490],      // refunded with the approval
    [{payout_iqd:245000,shortfall_refunded_iqd:100490},145000,100490]]){  // refunded later
    const p=r.forOrder({...base,...patch});
    assert.equal(p.settled,true);assert.equal(p.display_amount,recipient);assert.equal(p.returned_iqd,back);assert.equal(recipient+back,base.total);
  }
  for(const patch of [{payout_iqd:200000,shortfall_refunded_iqd:490},{payout_iqd:244500,shortfall_refunded_iqd:990}])
    assert.equal(r.forOrder({...base,...patch}).valid,false);
});

// ── app ──
function appContext(){
  const c=vm.createContext({formatNum:v=>Number(v).toLocaleString('en-US'),escHtml:String,methodLabel:k=>k,methodIconHTML:()=>'',kycFmtDate:v=>v,ICON:{arrowLeftLong:''}});
  vm.runInContext(helper,c);
  vm.runInContext(app.slice(app.indexOf('function orderCodeOf('),app.indexOf('// ── transaction details')),c);
  return c;
}
const base={id:'o1',order_code:'PQ7K2M4R9T1X',from_method:'FastPay',to_method:'FIB',amount:60000,total:59100,fee:900,created_at:'2026-11-21T12:00:00Z'};
test('switched off, no refunded amount is shown on any transaction; switched on again, it is back',()=>{
  const c=appContext(),orders=[{...base,status:PENDING},{...base,status:CANCELLED},{...base,status:REJECTED,balance_refunded_at:'2026-11-21T13:00:00Z'},
    {...base,status:APPROVED,payout_settlement_id:settlement,payout_iqd:59000,payout_rounding_iqd:100,shortfall_refunded_iqd:100}];
  const shown=()=>orders.map(o=>/بڕی گەڕێندراو/.test(c.tfPriceHTML(o)+c.orderCardHTML(o)));
  assert.deepEqual(shown(),[true,true,true,true]);
  c.ProxoPayoutRounding.setRefundsShown(false);assert.deepEqual(shown(),[false,false,false,false]);
  c.ProxoPayoutRounding.setRefundsShown(true);assert.deepEqual(shown(),[true,true,true,true]);
});
test('a part refund shows the amount that came back, not the amount that was sent',()=>{
  const c=appContext(),o={...base,status:REJECTED,balance_refunded_at:'2026-11-21T13:00:00Z',balance_refund_iqd:25000};
  assert.match(c.orderCardHTML(o),/<strong class="tx-item-amount" dir="rtl">25,000 د\.ع<\/strong>/);
  assert.match(c.tfPriceHTML(o),/بڕی گەڕێندراو<\/span><span class="tf-price-v" dir="rtl">25,000 د\.ع/);
  // an admin's refund is not the part under a whole thousand: no «!»
  assert.doesNotMatch(c.tfPriceHTML({...base,status:APPROVED,payout_settlement_id:settlement,payout_iqd:59000,payout_rounding_iqd:100,shortfall_refunded_iqd:20100}),/tf-price-info/);
});
test('the app reads the switch with the pause switches, and never as a paused section',()=>{
  const pause=read('assets/js/site-pause.js');
  assert.match(pause,/refundAmount\(!data\.refund_amount\);\n\s+delete data\.refund_amount;/);
  assert.match(app,/function onRefundAmountSwitch\(\)/);
});

// ── panel ──
function panelContext(order,{permissions=['approve_orders','refunds'],answer=()=>({})}={}){
  const els={},calls=[],toasts=[];
  const el=id=>els[id]||(els[id]={id,value:'',textContent:'',innerHTML:'',hidden:false,disabled:false,checked:false,className:'',dataset:{},attributes:{},
    classList:{toggle(){}},setAttribute(){},addEventListener(){},setSelectionRange(){}});
  const c=vm.createContext({document:{getElementById:el,querySelectorAll:()=>[],querySelector:()=>null,addEventListener(){}},allOrders:[order],
    staffCan:p=>permissions.includes(p),REVIEWABLE_ORDER_STATUSES:new Set([PENDING,'ڕاستکراوەتەوە','لەژێر پێداچوونەوەدایە']),
    showToast:(...a)=>toasts.push(a),openMo(){},closeMo(){},esc:String,orderCodeOf:o=>o.order_code,refreshOrdersEverywhere(){},
    crypto:{randomUUID:(()=>{let n=0;return()=>'key-'+(++n);})()},adminApiRequest:async(action,payload)=>{if(action!=='account_balances')calls.push({action,payload:JSON.parse(JSON.stringify(payload))});
      if(action==='account_balances')return [{available_iqd:1000}];return answer(action,payload);}});
  c.window=c;vm.runInContext(panel,c);
  return {c,el,calls,toasts,r:c.ProxoOrderRefund};
}
const row={id:orderId,user_id:adminId,order_code:'PQ7K2M4R9T1X',from_method:'FIB',to_method:'FastPay',amount:60000,total:58800,receipt_url:'u',shortfall_refunded_iqd:0,updated_at:'2026-12-08T10:00:00.123456+00:00',status:PENDING};
test('what can be refunded: the amount sent before approval, what is left of the payout after it, nothing twice',()=>{
  const {r}=panelContext(row),plan=p=>{const x=r.plan({...row,...p});return x&&x.kind+':'+x.max;};
  assert.equal(plan({}),'open:60000');
  assert.equal(plan({status:REJECTED}),'closed:60000');assert.equal(plan({status:CANCELLED}),'closed:60000');
  assert.equal(plan({status:APPROVED}),'approved:58800');assert.equal(plan({status:APPROVED,shortfall_refunded_iqd:800}),'approved:58000');
  for(const p of [{balance_refunded_at:'x'},{receipt_url:null},{from_method:'USDT'},{to_method:'USDT'},{payout_receipt_url:'x'},{status:APPROVED,shortfall_refunded_iqd:58800},{from_method:'AccountBalance',balance_debit_journal_id:null}])
    assert.equal(plan(p),null,JSON.stringify(p));
  assert.equal(r.whole('٦٠,٠٠٠'),60000);assert.equal(r.whole('۵۵۰۰'),5500);for(const bad of ['','1.5','-5','12a'])assert.equal(r.whole(bad),null);
});
test('reject alone, reject with a part refund, and a refund after approval each send their own request',async()=>{
  let t=panelContext({...row});t.r.open(orderId,'reject');t.el('orReason').value='هۆکار';await t.r.submit();
  assert.deepEqual(t.calls,[{action:'reject_order',payload:{order_id:orderId,reason:'هۆکار'}}]);

  t=panelContext({...row});t.r.open(orderId,'refund');
  assert.equal(t.el('orAmount').value,'60,000');
  t.el('orAmount').value='25,000';t.el('orReason').value=refund.reason;await t.r.submit();
  assert.deepEqual(t.calls,[],'the received money has to be confirmed first');
  t.el('orConfirm').checked=true;await t.r.submit();
  assert.deepEqual(t.calls,[{action:'order_refund',payload:{order_id:orderId,refund_iqd:25000,reason:refund.reason,expected_updated_at:row.updated_at,confirmed_received:true,request_key:'key-1'}}]);

  t=panelContext({...row,status:APPROVED,shortfall_refunded_iqd:800});t.r.open(orderId,'refund');
  assert.equal(t.el('orAmount').value,'');
  t.el('orAmount').value='58001';t.el('orReason').value=refund.reason;t.el('orConfirm').checked=true;await t.r.submit();
  assert.deepEqual(t.calls,[],'more than is left');
  t.el('orAmount').value='10000';await t.r.submit();
  assert.equal(t.calls[0].action,'balance_credit_shortfall');assert.equal(t.calls[0].payload.amount_iqd,10000);assert.equal(t.calls[0].payload.expected_refunded_iqd,800);
});
test('a lost answer is asked for again with the same key; a changed amount gets a new one',async()=>{
  let fail=true;const t=panelContext({...row},{answer:()=>{if(fail)throw new Error('هێڵ پچڕا');return {order:{...row,status:REJECTED}};}});
  t.r.open(orderId,'refund');t.el('orAmount').value='25000';t.el('orReason').value=refund.reason;t.el('orConfirm').checked=true;
  await t.r.submit();assert.match(t.el('orError').textContent,/هێڵ پچڕا/);
  await t.r.submit();t.el('orAmount').value='26000';await t.r.submit();fail=false;await t.r.submit();
  assert.deepEqual(t.calls.map(x=>x.payload.request_key),['key-1','key-1','key-2','key-2']);
});
test('staff see only what they may do',()=>{
  let t=panelContext({...row},{permissions:['approve_orders']});t.r.open(orderId,'refund');assert.equal(t.toasts.length,1);
  t=panelContext({...row},{permissions:['refunds']});t.r.open(orderId,'reject');assert.equal(t.toasts.length,1);
  const staff=read('assets/js/exchange-staff.js');assert.match(staff,/openOrderRefundModal:'refunds',refundCancelledOrder:'refunds'/);
});
test('the approval window drops its refund section while the switch is off',()=>{
  const admin=read('assets/js/admin.js');
  assert.match(admin,/document\.getElementById\('apRefundWrap'\)\.hidden=!refundOpen;\n\s+if\(!refundOpen\)\{document\.getElementById\('apRefundAmount'\)\.value='';/);
  assert.match(sql,/raise exception ''REFUND_AMOUNT_OFF''/);
});
