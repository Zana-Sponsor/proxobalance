import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {payoutPlan} from '../api-handlers/_lib/payout-rounding.js';

// The log of balance credits and debits that failed: what the servers record, and what the panel shows.
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
process.env.SUPABASE_SERVICE_ROLE_KEY='service-test-key';process.env.SECURITY_FINGERPRINT_SALT='salt';process.env.TRUSTED_PROXY='direct';
const U='11111111-1111-4111-8111-111111111111',A='22222222-2222-4222-8222-222222222222',O='33333333-3333-4333-8333-333333333333',
  K='44444444-4444-4444-8444-444444444444',LOG='55555555-5555-4555-8555-555555555555';
const MIGRATION='20261208121826_balance_failure_log.sql';
const at='2026-12-08T10:00:00.123456+00:00',why='هۆکارێکی تەواو درێژ بۆ تاقیکردنەوە';
const {panelAttempt,deviceAttempt,failureReason,databaseProblem}=await import('../api-handlers/_lib/balance-failures.js');
const {default:orders}=await import('../api-handlers/orders.js');
const {default:balance}=await import('../api-handlers/balance.js');
const {default:errorLog}=await import('../api-handlers/error-log.js');
const security=await import('../api-handlers/_lib/security.js');

// ── a stand-in for Supabase's REST API ──
let logged=[],generic=[],logAnswer=LOG,answers={};
globalThis.fetch=async(input,options={})=>{
  const u=new URL(String(input)),reply=(status,body)=>new Response(body===undefined?null:JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  const path=u.pathname.replace('/rest/v1/','');
  if(path==='rpc/ex_balance_failure_record'){
    logged.push(JSON.parse(options.body).p_failure);
    return logAnswer instanceof Error?reply(500,{message:'down'}):reply(200,logAnswer);
  }
  if(path==='ex_error_logs'){if(options.method==='POST')generic.push(JSON.parse(options.body));return reply(200,options.method==='POST'?[{id:'g'}]:[]);}
  if(u.pathname==='/auth/v1/user')return reply(200,{id:U,email:'c@x.co'});
  if(Object.hasOwn(answers,path)){const [status,body]=answers[path];return reply(status,body);}
  if(path==='rpc/ex_ip_check')return reply(200,[{banned:false}]);
  if(path==='ex_rates')return reply(200,[{rate_type:'fee_percent',rate_value:2}]);
  if(path==='ex_wallets')return reply(200,[{key:'AccountBalance',allow_from:true,is_locked:false},{key:'FastPay',allow_from:true,allow_receive:true,is_locked:false},{key:'FIB',allow_from:true,allow_receive:true,is_locked:false}]);
  if(path==='ex_profiles')return reply(200,[{id:U,is_banned:false}]);
  if(path==='rpc/security_record_order_attempt')return reply(200,{banned:false});
  return reply(200,[]);
};
test.beforeEach(()=>{logged=[];generic=[];logAnswer=LOG;answers={};security.resetSectionPauseCache();});
async function call(handler,url,body,method='POST'){
  const headers={},res={statusCode:0,setHeader(k,v){headers[k.toLowerCase()]=v;},end(v){try{this.body=v?JSON.parse(v):null;}catch{this.body=v;}}};
  await handler({method,url,headers:{authorization:'Bearer t','user-agent':'Mozilla/5.0 (Linux; Android 14; K) Chrome/130.0 Mobile'},body,socket:{remoteAddress:'10.1.2.3'}},res);
  return {status:res.statusCode,body:res.body,headers};
}
const order=p=>({from_method:'AccountBalance',to_method:'FastPay',amount:50000,phone:'07700000001',request_key:K,...p});

// ── the app ──
test('a balance order the database refuses: the customer\'s answer is unchanged and the log has the whole story',async()=>{
  answers['rpc/ex_balance_create_order']=[400,{code:'23514',message:'INSUFFICIENT_BALANCE',details:'Failing row contains (secret)',hint:null}];
  const r=await call(orders,'/api/orders',order());
  assert.equal(r.status,409);assert.deepEqual(r.body,{error:'باڵانسی بەردەست بەشی ئەم بڕە ناکات'});
  assert.equal(r.headers['x-balance-failure'],LOG);
  assert.equal(logged.length,1);const f=logged[0];
  assert.deepEqual({source:f.source,action:f.action,direction:f.direction,outcome:f.outcome,amount:f.amount_iqd,user:f.user_id,actor:f.actor_id,reason:f.reason_code,
    message:f.message,detail:f.detail,db:f.db_code,http:f.http_status,key:f.request_key,context:f.context,ip:f.ip_address,device:f.device},
  {source:'app',action:'balance_order',direction:'debit',outcome:'refused',amount:50000,user:U,actor:U,reason:'INSUFFICIENT_BALANCE',
    message:'باڵانسی بەردەست بەشی ئەم بڕە ناکات',detail:'INSUFFICIENT_BALANCE',db:'23514',http:409,key:K,context:{to_method:'FastPay',recipient:'07700000001'},ip:'10.1.2.3',device:'Mobile'});
  assert.doesNotMatch(JSON.stringify(f),/secret/);
});
test('every other way a balance order can fail is logged with its own reason',async()=>{
  const cases=[[{amount:10000.5},422,'AMOUNT_NOT_WHOLE'],[{amount:500},422,'INVALID_AMOUNT'],[{amount:'abc'},422,'INVALID_AMOUNT'],[{request_key:'no'},422,'INVALID_BALANCE_REQUEST'],
    [{to_method:'AccountBalance'},422,'INVALID_ROUTE'],[{phone:'123'},422,'INVALID_RECIPIENT']];
  for(const [patch,status,code] of cases){logged=[];
    const r=await call(orders,'/api/orders',order(patch));
    assert.equal(r.status,status,code);assert.equal(logged.length,1,code);assert.equal(logged[0].reason_code,code);assert.equal(logged[0].outcome,'refused');
  }
  assert.equal(logged[0].context.recipient,'123');
  for(const [path,answer,status,code] of [['ex_rates',[200,[]],409,'ROUTE_CLOSED'],['ex_profiles',[200,[{id:U,is_banned:true}]],404,'ACCOUNT_BANNED'],
    ['rpc/security_record_order_attempt',[200,{banned:true}],404,'TOO_MANY_ORDERS'],['ex_site_controls',[200,[{key:'balance',paused:true,message:null}]],423,'SECTION_PAUSED']]){
    logged=[];answers={[path]:answer};security.resetSectionPauseCache();
    assert.equal((await call(orders,'/api/orders',order())).status,status,code);
    assert.equal(logged.length,1,code);assert.equal(logged[0].reason_code,code);
  }
  // an amount that is not a number is kept as it was sent
  logged=[];answers={};security.resetSectionPauseCache();await call(orders,'/api/orders',order({amount:'abc'}));
  assert.equal(logged[0].amount_iqd,null);assert.equal(logged[0].context.entered_amount,'abc');
});
test('the system failing, and no answer at all, are told apart from a refusal',async()=>{
  answers['rpc/ex_balance_create_order']=[500,{code:'XX000',message:'internal error'}];
  await call(orders,'/api/orders',order());
  assert.equal(logged[0].outcome,'error');assert.equal(logged[0].reason_code,'DATABASE_ERROR');assert.equal(logged[0].detail,'internal error');
  logged=[];answers['rpc/ex_balance_create_order']=[504,undefined];
  await call(orders,'/api/orders',order());
  assert.equal(logged[0].outcome,'unknown');assert.equal(logged[0].reason_code,'NO_ANSWER');
  // an unexpected error on the way: logged, and still the general answer
  logged=[];answers={ex_wallets:[503,{message:'down'}]};
  const r=await call(orders,'/api/orders',order());
  assert.equal(r.status,503);assert.equal(logged[0].outcome,'error');assert.equal(r.headers['x-balance-failure'],LOG);
});
test('orders that never touch the balance are not in this log, and neither is a success',async()=>{
  await call(orders,'/api/orders',order({from_method:'FIB',amount:500}));
  await call(orders,'/api/orders',order({from_method:'FIB',receipt_url:null}));
  answers['rpc/ex_balance_create_order']=[200,{id:O,total:49000,to_method:'FastPay'}];
  assert.equal((await call(orders,'/api/orders',order())).status,201);
  assert.deepEqual(logged,[]);
});
test('a log that cannot be written never changes the answer',async()=>{
  logAnswer=new Error('down');answers['rpc/ex_balance_create_order']=[400,{code:'23514',message:'INSUFFICIENT_BALANCE'}];
  const error=console.error;console.error=()=>{};
  const r=await call(orders,'/api/orders',order());console.error=error;
  assert.equal(r.status,409);assert.deepEqual(r.body,{error:'باڵانسی بەردەست بەشی ئەم بڕە ناکات'});
  assert.equal(r.headers['x-balance-failure'],undefined);   // so the app reports it itself
});
test('payout requests and their cancelling',async()=>{
  answers['rpc/ex_balance_request_payout']=[403,{code:'42501',message:'PAYOUTS_NOT_ENABLED'}];
  let r=await call(balance,'/api/balance',{action:'request_payout',request_key:K,amount_iqd:20000,destination_wallet:'FIB',destination_number:'07700000001'});
  assert.equal(r.status,403);assert.equal(r.body.error,'Payout requests are not enabled yet');
  assert.deepEqual([logged[0].action,logged[0].direction,logged[0].amount_iqd,logged[0].reason_code],['payout_request','debit',20000,'PAYOUTS_NOT_ENABLED']);
  logged=[];answers['rpc/ex_balance_cancel_payout']=[400,{code:'22023',message:'PAYOUT_ALREADY_FINAL'}];
  r=await call(balance,'/api/balance',{action:'cancel_payout',payout_id:O});
  assert.equal(r.status,409);assert.deepEqual([logged[0].action,logged[0].direction,logged[0].payout_id,logged[0].reason_code],['payout_cancel','credit',O,'PAYOUT_ALREADY_FINAL']);
});
test('what only the customer\'s device knows is reported by the app, about the signed-in customer only',async()=>{
  const base={operation:'order_submission',message:'ORDER_NETWORK_ERROR',code:'ORDER_NETWORK_ERROR',balance:{action:'balance_order',amount_iqd:50000,request_key:K,to_method:'FIB',user_id:A,occurred_at:'2026-12-08T09:00:00Z'}};
  const r=await call(errorLog,'/api/error-log',base);
  assert.equal(r.status,202);assert.equal(generic.length,0);
  assert.deepEqual([logged[0].user_id,logged[0].actor_id,logged[0].outcome,logged[0].reason_code,logged[0].amount_iqd],[U,U,'unknown','NO_ANSWER',50000]);
  assert.equal(logged[0].context.device_report,true);assert.equal(logged[0].context.occurred_at,'2026-12-08T09:00:00.000Z');
  // nothing was sent without a session, so nothing can have happened
  logged=[];await call(errorLog,'/api/error-log',{...base,message:'SESSION_NETWORK_ERROR',code:'SESSION_NETWORK_ERROR'});
  assert.deepEqual([logged[0].outcome,logged[0].reason_code],['error','SESSION_NETWORK_ERROR']);
  // the form stopped it: more than the balance, or the balance never loaded
  logged=[];const form={operation:'order_submission',message:'بڕەکە لە باڵانسی بەردەست زیاترە',code:'INSUFFICIENT_BALANCE',balance:{action:'balance_order',amount_iqd:90000,blocked:true}};
  await call(errorLog,'/api/error-log',form);
  assert.deepEqual([logged[0].outcome,logged[0].reason_code,logged[0].message,logged[0].context.blocked],['refused','INSUFFICIENT_BALANCE',form.message,true]);
  logged=[];await call(errorLog,'/api/error-log',{...form,code:'BALANCE_NOT_LOADED',balance:{...form.balance,blocked:false}});
  assert.deepEqual([logged[0].outcome,logged[0].reason_code],['error','BALANCE_NOT_LOADED']);
  // cancelling an order: the database's own refusal
  logged=[];await call(errorLog,'/api/error-log',{operation:'order_cancel',message:'ORDER_UNDER_REVIEW',code:'P0001',balance:{action:'order_cancel',order_id:O}});
  assert.deepEqual([logged[0].action,logged[0].direction,logged[0].order_id,logged[0].outcome,logged[0].reason_code],['order_cancel','credit',O,'refused','ORDER_UNDER_REVIEW']);
  // not about a balance after all (the database answers null): the ordinary error log
  logAnswer=null;await call(errorLog,'/api/error-log',{operation:'order_cancel',message:'X failed',code:'X',balance:{action:'order_cancel',order_id:O}});
  assert.equal(generic.length,1);
  logged=[];await call(errorLog,'/api/error-log',{operation:'client_runtime',message:'x is not defined'});
  await call(errorLog,'/api/error-log',{operation:'client_runtime',message:'x is not defined',balance:{action:'manual_add',amount_iqd:1}});
  assert.equal(logged.length,0);
});

// ── the panel ──
function server({profile={role:'super_admin',staff_permissions:null},rpc=()=>({data:null,error:null}),table=()=>({data:[],error:null,count:0})}={}){
  const calls=[];
  const db={auth:{getUser:async()=>({data:{user:{id:A,email:'a@x.co'}},error:null})},rpc:async(n,a)=>{calls.push({rpc:n,args:a});return rpc(n,a);},
    from:name=>{const ops=[];const q=new Proxy({},{get:(_,k)=>k==='then'?(ok,no)=>{calls.push({table:name,ops});
      return Promise.resolve(name==='ex_profiles'&&ops.some(o=>o[0]==='single')?{data:{id:A,is_admin:true,is_banned:false,...profile},error:null}:table(name,ops)).then(ok,no);}
      :(...args)=>{ops.push([k,...args]);return q;}});return q;}};
  const file=fileURLToPath(new URL('../api-handlers/admin.js',import.meta.url));
  const source=read('api-handlers/admin.js')
    .replace("import { createClient } from '@supabase/supabase-js';",'const createClient=globalThis.createClient;')
    .replace("import { payoutPlan } from './_lib/payout-rounding.js';",'const payoutPlan=globalThis.payoutPlan;')
    .replace("import { extractExpectedReference } from './_lib/receipt-verification.js';",'const extractExpectedReference=()=>null;')
    .replace('export function assertStaffAction','function assertStaffAction').replace('export default async function handler','async function handler');
  const c=vm.createContext({Buffer,URL,Date,console:{error(){}},createClient:()=>db,payoutPlan,process:{env:{SUPABASE_SERVICE_ROLE_KEY:'x'}}});
  vm.runInContext(source+'\nglobalThis.handler=handler;',c,{filename:file,importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  return {calls,async request(action,payload){
    let status,body;const res={status(v){status=v;return res;},setHeader(){return res;},send(v){body=JSON.parse(v);return res;}};
    await c.handler({method:'POST',url:'/api/admin',headers:{authorization:'Bearer t','user-agent':'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0'},body:{action,payload},socket:{remoteAddress:'10.9.8.7'}},res);return {status,body};
  }};
}
const adjust={user_id:U,mode:'deduct',amount_iqd:900000,note:why,request_key:K,confirmed:true};
test('a manual deduction the database refuses: the admin\'s answer is unchanged, and the log names admin, account, amount and cause',async()=>{
  const s=server({rpc:()=>({data:null,error:{code:'23514',message:'INSUFFICIENT_BALANCE',details:null,hint:null}})});
  const r=await s.request('balance_manual_adjust',adjust);
  assert.deepEqual(r,{status:409,body:{ok:false,error:'باڵانسی ئەم هەژمارە بەشی ئەم بڕە ناکات',code:'insufficient_balance'}});
  assert.equal(logged.length,1);const f=logged[0];
  assert.deepEqual([f.source,f.action,f.direction,f.outcome,f.amount_iqd,f.user_id,f.actor_id,f.reason_code,f.db_code,f.http_status,f.request_key,f.context.note,f.ip_address,f.os],
    ['panel','manual_deduct','debit','refused',900000,U,A,'INSUFFICIENT_BALANCE','23514',409,K,why,'10.9.8.7','Windows 10/11']);
  assert.equal(generic.length,0);
});
test('what never reaches the database is logged too: bad input, and an admin without the right',async()=>{
  let s=server();await s.request('balance_manual_adjust',{...adjust,amount_iqd:0});
  assert.deepEqual([logged[0].reason_code,logged[0].outcome,logged[0].context.entered_amount],['INVALID_AMOUNT','refused','0']);
  logged=[];s=server({profile:{role:'admin',staff_permissions:['view']}});
  assert.equal((await s.request('balance_manual_adjust',adjust)).status,403);
  assert.deepEqual([logged[0].reason_code,logged[0].outcome,logged[0].actor_id],['STAFF_PERMISSION_REQUIRED','refused',A]);
});
test('a system failure of a balance action is in the balance log, not twice; if that cannot be written, the ordinary log has it',async()=>{
  const rpc=()=>({data:null,error:{code:'57014',message:'canceling statement due to statement timeout'}});
  await server({rpc}).request('balance_manual_adjust',adjust);
  assert.deepEqual([logged[0].outcome,logged[0].reason_code,logged[0].detail],['error','DATABASE_ERROR','canceling statement due to statement timeout']);assert.equal(generic.length,0);
  logAnswer=null;await server({rpc}).request('balance_manual_adjust',adjust);assert.equal(generic.length,1);
  // the answer got lost between the server and the database: it may have happened
  logged=[];logAnswer=LOG;await server({rpc:()=>({data:null,error:{code:'',message:'TypeError: fetch failed'}})}).request('balance_manual_adjust',adjust);
  assert.deepEqual([logged[0].outcome,logged[0].reason_code],['unknown','NO_ANSWER']);
  logged=[];await server().request('balance_manual_adjust',adjust);
  assert.deepEqual([logged[0].outcome,logged[0].reason_code],['unknown','MANUAL_RESULT_MISSING']);
});
test('other panel actions are not in the balance log',async()=>{
  const s=server({rpc:()=>({data:null,error:{message:'ORDER_NOT_FOUND'}})});
  await s.request('order_set_status',{order_id:O,status:'ڕەتکرا'});
  await s.request('order_update',{order_id:O,fields:{phone:'07700000002'},reason:why,request_key:K,expected_updated_at:at});
  await s.request('balance_claim_payout',{payout_id:O,verification:'x'});
  assert.deepEqual(logged,[]);
});
test('each panel action says what it would have done to the balance',()=>{
  const of=(a,p)=>{const x=panelAttempt(a,p);return x&&[x.action,x.direction,x.amount??null];};
  assert.deepEqual(of('balance_manual_adjust',{mode:'add',amount_iqd:5}),['manual_add','credit',5]);
  assert.deepEqual(of('balance_manual_adjust',{mode:'refund',amount_iqd:5}),['manual_refund','credit',5]);
  assert.equal(of('balance_manual_adjust',{mode:'toString'}),null);
  assert.deepEqual(of('order_refund',{refund_iqd:5500}),['order_refund','credit',5500]);
  assert.deepEqual(of('balance_credit_shortfall',{amount_iqd:150}),['approved_refund','credit',150]);
  assert.deepEqual(of('balance_credit_refund',{}),['order_full_refund','credit',null]);
  assert.deepEqual(of('order_cancel_refund',{}),['cancel_refund','credit',null]);
  assert.deepEqual(of('approve_order',{expected_total:245490,confirmed_payout_iqd:245000}),['approval_credit','credit',490]);
  assert.equal(of('approve_order',{expected_total:245490,confirmed_payout_iqd:245490}),null);   // nothing goes to the balance
  assert.equal(of('approve_order',{}),null);
  assert.deepEqual(of('approve_order_refund',{expected_total:245490,confirmed_payout_iqd:240000}),['approval_credit','credit',5490]);
  assert.equal(panelAttempt('order_update',{fields:{amount:300000}}).new_amount,300000);
  assert.deepEqual(of('balance_abort_processing',{}),['payout_release','credit',null]);
  assert.deepEqual(of('balance_mark_payout_paid',{}),['payout_paid','debit',null]);
  for(const bad of [null,'x',[],7])assert.equal(panelAttempt('order_refund',bad),null);
  for(const a of ['ping','constructor','__proto__'])assert.equal(panelAttempt(a,{}),null);
  assert.equal(deviceAttempt({action:'toString'}),null);
});
test('the reason is the database\'s own code; private details of the database never enter the log',()=>{
  const of=p=>{const r=failureReason(p);return [r.outcome,r.reason_code];};
  assert.deepEqual(of({status:409,code:'23514',message:'x',db:{code:'23514',message:'INSUFFICIENT_BALANCE'}}),['refused','INSUFFICIENT_BALANCE']);
  assert.deepEqual(of({status:409,code:'23505',message:'x',db:{code:'23505',message:'duplicate key value violates unique constraint "x"'}}),['error','DATABASE_ERROR']);
  assert.deepEqual(of({status:400,code:'invalid_amount',message:'x'}),['refused','INVALID_AMOUNT']);
  assert.deepEqual(of(new TypeError('Cannot read properties of undefined')),['error','SERVER_ERROR']);
  assert.deepEqual(of({code:'42P01',message:'relation does not exist'}),['error','DATABASE_ERROR']);   // thrown as the database gave it
  assert.deepEqual(of(null),['error','SERVER_ERROR']);
  assert.deepEqual(databaseProblem(Object.assign(new Error('x'),{status:502,details:'<html>'})).network,true);
  assert.deepEqual(databaseProblem(Object.assign(new Error('x'),{status:400,details:{code:'P0001'}})),{db:{message:'x',code:'P0001'},network:false});
});
test('only a super admin reads and resolves the log; the panel\'s own report needs no more than being staff',async()=>{
  const staff=server({profile:{role:'admin',staff_permissions:null}});
  for(const a of ['balance_failure_list','balance_failure_resolve','balance_failure_resolve_all'])assert.equal((await staff.request(a,{id:LOG,before:at})).status,403,a);
  const limited=server({profile:{role:'admin',staff_permissions:['view']}});
  const r=await limited.request('balance_failure_report',{action:'approve_order_refund',payload:{order_id:O,expected_total:245490,confirmed_payout_iqd:240000},code:'22023',message:'REFUND_AMOUNT_OFF',status:400,occurred_at:'2026-12-08T09:00:00Z'});
  assert.deepEqual(r,{status:200,body:{ok:true,data:{logged:true}}});
  assert.deepEqual([logged[0].source,logged[0].action,logged[0].amount_iqd,logged[0].actor_id,logged[0].outcome,logged[0].reason_code,logged[0].order_id],['panel','approval_credit',5490,A,'refused','REFUND_AMOUNT_OFF',O]);
  logged=[];await limited.request('balance_failure_report',{action:'order_refund',payload:{order_id:O,refund_iqd:1000},network:true,message:'Failed to fetch',occurred_at:'2026-12-08T09:00:00Z'});
  assert.deepEqual([logged[0].outcome,logged[0].reason_code,logged[0].context.device_report],['unknown','NO_ANSWER',true]);
  logged=[];await limited.request('balance_failure_report',{action:'balance_manual_adjust',payload:adjust,blocked:true,code:'INSUFFICIENT_BALANCE',message:'باڵانس بەش ناکات',occurred_at:'2026-12-08T09:00:00Z'});
  assert.deepEqual([logged[0].outcome,logged[0].reason_code,logged[0].amount_iqd,logged[0].user_id,logged[0].message,logged[0].context.blocked],['refused','INSUFFICIENT_BALANCE',900000,U,'باڵانس بەش ناکات',true]);
  assert.deepEqual((await limited.request('balance_failure_report',{action:'ping',payload:{}})).body,{ok:true,data:{logged:false}});
});
test('reading and resolving: names beside the ids, only open entries, only those already on screen',async()=>{
  const row={id:LOG,user_id:U,actor_id:A,resolved_by:null,dedupe_key:'x',action:'manual_deduct'};
  const s=server({table:(name,ops)=>name==='ex_balance_failures'?{data:ops[0][0]==='select'?[row]:ops.some(o=>o[0]==='maybeSingle')?{id:LOG}:[{id:LOG}],error:null}
    :name==='ex_profiles'?{data:[{id:U,full_name:'ئاری'},{id:A,full_name:'Zana'}],error:null}:{data:null,error:null}});
  const list=(await s.request('balance_failure_list',{})).body.data;
  assert.equal(list[0].user.full_name,'ئاری');assert.equal(list[0].actor.full_name,'Zana');assert.equal(list[0].resolver,null);assert.equal('dedupe_key' in list[0],false);
  assert.equal((await s.request('balance_failure_resolve',{id:LOG})).body.data.resolved,true);
  assert.equal((await s.request('balance_failure_resolve',{id:'x'})).status,400);
  assert.equal((await s.request('balance_failure_resolve_all',{before:at})).body.data.resolved,1);
  assert.equal((await s.request('balance_failure_resolve_all',{})).status,400);
  const updates=s.calls.filter(c=>c.table==='ex_balance_failures'&&c.ops[0][0]==='update');
  assert.deepEqual(updates.map(c=>Object.keys(c.ops[0][1]).sort().join()),['resolved_at,resolved_by','resolved_at,resolved_by']);
  assert.ok(updates.every(c=>c.ops.some(o=>o[0]==='is'&&o[1]==='resolved_at'&&o[2]===null)));
  assert.ok(updates[1].ops.some(o=>o[0]==='lte'&&o[1]==='last_seen'&&o[2]===at));
});

// ── the screen ──
function panelLog(store={}){
  const sent=[];
  const c=vm.createContext({window:{addEventListener(){}},document:{getElementById:()=>null,visibilityState:'visible'},setTimeout:f=>f(),setInterval(){},
    localStorage:{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=v;}},adminApiRequest:async(a,p)=>{sent.push([a,p]);if(c.offline)throw Object.assign(new Error('Failed to fetch'));return {};}});
  vm.runInContext(read('assets/js/exchange-balance-log.js'),c);
  return {log:c.window.ProxoBalanceLog,sent,store,c};
}
test('panel: without an answer a balance action is kept on the device and reported when the connection is back',async()=>{
  const {log,sent,store,c}=panelLog();c.offline=true;
  log.noAnswer('order_refund',{order_id:O,refund_iqd:1000,reason:why,payout_receipt_url:'secret'},new Error('Failed to fetch'));
  log.noAnswer('order_set_status',{order_id:O},new Error('x'));log.noAnswer('balance_failure_report',{},new Error('x'));
  await new Promise(r=>setImmediate(r));
  const queue=()=>JSON.parse(store.zex_admin_balance_failures_v1);
  assert.equal(queue().length,1);assert.equal(queue()[0].network,true);assert.doesNotMatch(JSON.stringify(queue()),/secret/);
  c.offline=false;sent.length=0;await log.flush();
  assert.equal(sent.length,1);assert.equal(sent[0][0],'balance_failure_report');assert.equal(sent[0][1].payload.refund_iqd,1000);assert.equal(queue().length,0);
});
test('panel: an approval with a refund reports the function\'s real answer',async()=>{
  const {log,sent}=panelLog();
  await log.approvalRefund({order_id:O,expected_total:245490,confirmed_payout_iqd:240000},{message:'Edge Function returned a non-2xx status code',context:{status:400,clone(){return this;},json:async()=>({error:'REFUND_AMOUNT_OFF',code:'22023'})}});
  assert.deepEqual([sent[0][1].action,sent[0][1].message,sent[0][1].code,sent[0][1].status,sent[0][1].network],['approve_order_refund','REFUND_AMOUNT_OFF','22023',400,false]);
});
test('panel: every action and reason has plain words; an unknown one still shows what is known',()=>{
  const {log}=panelLog(),sql=read('supabase/migrations/'+MIGRATION);
  const actions=[...sql.slice(sql.indexOf("check (action in ("),sql.indexOf('direction text not null')).matchAll(/'([a-z_]+)'/g)].map(m=>m[1]);
  assert.deepEqual(Object.keys(log._actions).sort(),actions.sort());
  for(const a of log._panelActions)assert.notEqual(panelAttempt(a,{mode:'add',fields:{amount:20000},expected_total:2,confirmed_payout_iqd:1}),null,a);
  for(const code of ['INSUFFICIENT_BALANCE','DAILY_LIMIT_EXCEEDED','ORDER_REFUNDED_LOCKED','ORDER_CORRECTION_PROTECTED_STATE','NO_ANSWER','DATABASE_ERROR','SECTION_PAUSED','STAFF_PERMISSION_REQUIRED','ORDER_UNDER_REVIEW'])
    assert.match(log._reason({reason_code:code,message:'x'}),/[؀-ۿ]/,code);
  assert.equal(log._reason({reason_code:'NEW_RULE',message:'پەیامی کوردی'}),'پەیامی کوردی');
  assert.match(log._reason({reason_code:'NEW_RULE',message:'english'}),/تۆمارنەکراو/);
  assert.match(log._reason({reason_code:'ORDER_HTTP_502'}),/HTTP 502/);
});
test('the section is in the panel\'s logs, for super admins, and the app reports only what the server has not logged',()=>{
  const html=read('exchange-admin.html'),pane=html.slice(html.indexOf('id="pgErrors"'),html.indexOf('id="pgActivity"'));
  for(const id of ['errSitePane','errBalancePane','bfList','bfSearch','errTabBalance'])assert.ok(pane.includes(`id="${id}"`),id);
  assert.match(html,/exchange-balance-log\.js\?v=\d+/);assert.match(html,/exchange-balance-log\.css\?v=\d+/);
  const app=read('assets/js/app.js');
  assert.match(app,/balance:from==='AccountBalance'&&orderStage!=='saved'&&!e\?\.balanceLogged/);
  assert.match(app,/if\(!cancelled&&paidFromBalance\)/);
  // and what the forms themselves stop
  assert.match(app,/if\(!_validateOrderFields\(\)\)\{ reportBalanceShort\(\); return; \}/);
  assert.match(read('assets/js/exchange-balance-manual.js'),/ProxoBalanceLog\.blocked\('balance_manual_adjust',fields\(\),'INSUFFICIENT_BALANCE',bad\)/);
  // the standalone balance page goes through the same server, so its failures are logged too
  const page=read('assets/js/exchange-admin-balance.js');
  assert.match(page,/action:'balance_manual_adjust'/);assert.doesNotMatch(page,/sb\.rpc\('ex_admin_adjust_balance'/);
});
test('database: entries are written by one function only and closed to browsers',()=>{
  const sql=read('supabase/migrations/'+MIGRATION);
  assert.match(sql,/enable row level security;\nrevoke all on public\.ex_balance_failures from public, anon, authenticated, service_role;\ngrant select, update \(resolved_at, resolved_by\) on public\.ex_balance_failures to service_role;/);
  assert.match(sql,/revoke all on function public\.ex_balance_failure_record\(jsonb\) from public, anon, authenticated;/);
  assert.doesNotMatch(sql,/ex_balance_post|update public\.ex_(orders|customer_balances)|insert into public\.ex_balance_(journal|entries)/);
});
