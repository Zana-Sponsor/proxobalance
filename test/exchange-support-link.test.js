import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// The Telegram support button of the customer app, and its link in the admin panel.
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const A='22222222-2222-4222-8222-222222222222',MIGRATION='supabase/migrations/20261208165647_support_link.sql';
const admin=read('api-handlers/admin.js'),index=read('index.html'),script=read('assets/js/support-link.js'),sql=read(MIGRATION);

function server({role='super_admin',rpc=()=>({data:{},error:null})}={}){
  const calls=[];let url='https://t.me/proxo_exchange',by=null;
  const db={auth:{getUser:async()=>({data:{user:{id:A,email:'a@x.co'}},error:null})},
    rpc:async(name,args)=>{calls.push([name,args]);const r=rpc(name,args);if(!r.error){url=args.p_url;by=A;}return r;},
    from:table=>{const q=new Proxy({},{get:(_,k)=>k==='then'?(ok,no)=>Promise.resolve(table==='ex_support_links'?{data:{key:'telegram',url,updated_at:'2026-12-08T10:00:00Z',updated_by:by},error:null}
      :{data:{id:A,full_name:'Zana',is_admin:true,is_banned:false,role,staff_permissions:null},error:null}).then(ok,no):()=>q});return q;}};
  const source=admin.replace("import { createClient } from '@supabase/supabase-js';",'const createClient=globalThis.createClient;')
    .replace("import { payoutPlan } from './_lib/payout-rounding.js';",'const payoutPlan=null;')
    .replace("import { extractExpectedReference } from './_lib/receipt-verification.js';",'const extractExpectedReference=()=>null;')
    .replace('export function assertStaffAction','function assertStaffAction').replace('export default async function handler','async function handler');
  const c=vm.createContext({Buffer,URL,Date,console:{error(){}},createClient:()=>db,process:{env:{SUPABASE_SERVICE_ROLE_KEY:'x'}}});
  vm.runInContext(source+'\nglobalThis.handler=handler;globalThis.telegramLink=telegramLink;',c);
  return {calls,link:c.telegramLink,async request(action,payload){
    let status,body;const res={status(v){status=v;return res;},setHeader(){return res;},send(v){body=JSON.parse(v);return res;}};
    await c.handler({method:'POST',url:'/api/admin',headers:{authorization:'Bearer t'},body:{action,payload},socket:{}},res);return {status,body};
  }};
}

test('a Telegram address is understood in every form people copy, and saved in one',()=>{
  const {link}=server();
  for(const form of ['https://t.me/proxo_help','http://t.me/proxo_help','t.me/proxo_help','www.t.me/proxo_help/','https://telegram.me/proxo_help','T.ME/proxo_help','t.me/@proxo_help',
    '@proxo_help','proxo_help',' proxo_help ','‏https://t.me/proxo_help‎','https://proxo_help.t.me','tg://resolve?domain=proxo_help'])
    assert.equal(link(form),'https://t.me/proxo_help',form);
  assert.equal(link('https://t.me/proxo_help/?start=app'),'https://t.me/proxo_help?start=app');
  assert.equal(link('https://t.me/+AbC_d-123'),'https://t.me/+AbC_d-123');
  assert.equal(link('t.me/joinchat/AbCd1234'),'https://t.me/joinchat/AbCd1234');
  assert.equal(link('https://t.me/m/AbCd1234'),'https://t.me/m/AbCd1234');
  assert.equal(link('+964 770 123 4567'),'https://t.me/+9647701234567');
});
test('nothing but Telegram is accepted',()=>{
  const {link}=server();
  for(const bad of ['','   ','@','abc','https://t.me/','https://t.me','https://evil.example/t.me/support','https://t.me.evil.example/support','https://evil.example','https://support_name','javascript:alert(1)',
    'https://t.me/support"onclick="x','support team','https://t.me/a b','https://t.me/support\nhttps://x.co','07701234567','https://wa.me/9647701234567','t.me/'+'a'.repeat(40),'x'.repeat(500),null,undefined,7,{}])
    assert.equal(link(bad),null,String(bad));
});
test('saving: the clean link, the admin, and the answer the panel shows',async()=>{
  const s=server(),r=await s.request('support_link_set',{url:'@proxo_help'});
  assert.equal(r.status,200);assert.equal(JSON.stringify(s.calls),JSON.stringify([['ex_admin_support_link_set',{p_key:'telegram',p_url:'https://t.me/proxo_help',p_admin:A}]]));
  assert.deepEqual(r.body.data,{key:'telegram',url:'https://t.me/proxo_help',updated_at:'2026-12-08T10:00:00Z',updated_by_name:'Zana'});
  const first=await s.request('support_link_get',{});assert.equal(first.body.data.url,'https://t.me/proxo_help');
});
test('a wrong link is refused in words before the database; a failure there says so',async()=>{
  let s=server(),r=await s.request('support_link_set',{url:'https://wa.me/1'});
  assert.equal(r.status,400);assert.match(r.body.error,/تیلیگرام/);assert.equal(s.calls.length,0);
  assert.equal((await s.request('support_link_set',{})).status,400);
  s=server({rpc:()=>({data:null,error:{code:'57014',message:'timeout'}})});r=await s.request('support_link_set',{url:'@proxo_help'});
  assert.equal(r.status,500);assert.doesNotMatch(r.body.error,/timeout/);
});
test('only a super admin reads or changes it',async()=>{
  const s=server({role:'admin'});
  for(const a of ['support_link_get','support_link_set'])assert.equal((await s.request(a,{url:'@proxo_help'})).status,403,a);
  assert.equal(s.calls.length,0);
});
test('the app, the server and the database keep the same rule',()=>{
  const js=s=>/\/(\^https:.*\$)\//.exec(s.split('\n').find(l=>/TELEGRAM(_LINK)? = /.test(l)))[1];
  assert.equal(js(script),js(admin));
  const db=/url ~ '(.*)'\)/.exec(sql)[1];
  assert.equal(js(admin).replaceAll('\\/','/').replaceAll('(?:','('),db);
  assert.match(sql,/revoke all on public\.ex_support_links from public, anon, authenticated, service_role;\ngrant select on public\.ex_support_links to service_role;/);
  assert.match(sql,/grant execute on function public\.ex_support_contact\(\) to anon, authenticated, service_role;/);
});

// ── the app ──
function app({stored=null,answer={telegram:'https://t.me/new_support'}}={}){
  const links=[{href:'https://t.me/proxo_exchange'},{href:'https://t.me/proxo_exchange'}].map(a=>({...a,getAttribute(){return this.href;},setAttribute(_,v){this.href=v;}})),on={},store={px_support_link_v1:stored};
  let calls=0;
  const c=vm.createContext({SB_URL:'https://x.test',SB_KEY:'k',Date,Promise,setInterval(){},
    document:{visibilityState:'visible',body:{classList:{contains:()=>false}},querySelectorAll:()=>links,addEventListener:(n,f)=>{on[n]=f;}},
    localStorage:{getItem:k=>store[k],setItem:(k,v)=>{store[k]=v;}}});
  c.window=c;c.addEventListener=()=>{};
  c.fetch=async u=>{calls++;assert.equal(u,'https://x.test/rest/v1/rpc/ex_support_contact');if(answer instanceof Error)throw answer;return {ok:true,json:async()=>answer};};
  vm.runInContext(script,c);
  return {c,links,on,store,calls:()=>calls,settle:()=>new Promise(r=>setImmediate(r))};
}
test('the app: the saved link at once, then the fresh one, on every support link, kept for next time',async()=>{
  const a=app({stored:'https://t.me/last_seen'});
  assert.ok(a.links.every(l=>l.href==='https://t.me/last_seen'));
  await a.settle();
  assert.ok(a.links.every(l=>l.href==='https://t.me/new_support'));assert.equal(a.store.px_support_link_v1,'https://t.me/new_support');
  // a screen drawn later is put right as it is tapped
  const late={href:'https://t.me/proxo_exchange',setAttribute(_,v){this.href=v;}};a.on.click({target:{closest:()=>late}});assert.equal(late.href,'https://t.me/new_support');
  await a.c.pxSupportLink.load();assert.equal(a.calls(),2);
});
test('the app: without an answer, or with a wrong one, the link in the page stays',async()=>{
  for(const answer of [new Error('offline'),null,{},{telegram:'javascript:alert(1)'},{telegram:'https://evil.example'},{telegram:['https://t.me/new_support']}]){
    const a=app({answer,stored:'javascript:alert(1)'});await a.settle();
    assert.ok(a.links.every(l=>l.href==='https://t.me/proxo_exchange'),JSON.stringify(answer));
  }
});
test('the button is on every screen, named for screen readers, and every support link follows the panel',()=>{
  const button=/<a class="tg-support"[\s\S]*?<\/a>/.exec(index)[0];
  assert.match(button,/target="_blank" rel="noopener" data-support-link/);assert.match(button,/alt=""/);assert.match(button,/<span class="tg-support-lbl">تیلیگرامی پشتگیری<\/span>/);
  const anchors=[...index.matchAll(/<a [^>]*href="https:\/\/t\.me\/[^>]*>/g)].map(m=>m[0]).filter(a=>!/closeModal/.test(a));   // the old promo window is disabled
  assert.equal(anchors.length,3);assert.ok(anchors.every(a=>a.includes('data-support-link')));
  for(const f of ['assets/js/app.js','assets/js/site-pause.js','ip-blocked.html'])for(const m of read(f).matchAll(/href="https:\/\/t\.me\/[^>]*>/g))assert.match(m[0],/data-support-link/,f);
  assert.match(read('assets/js/banners.js'),/key === 'support_links' && window\.pxSupportLink\) window\.pxSupportLink\.load\(\)/);
  assert.ok(index.indexOf('/assets/js/support-link.js')>index.indexOf('/assets/js/app.js'));
});
test('the panel: the card is in the support cases, hidden until a super admin opens it',()=>{
  const html=read('exchange-admin.html'),page=html.slice(html.indexOf('id="pgCases"'),html.indexOf('id="pgBanners"'));
  assert.match(page,/<form class="sl-card" id="slCard"[^>]* hidden>/);
  for(const id of ['slUrl','slSave','slErr','slInfo','slOpen'])assert.ok(page.includes(`id="${id}"`),id);
  assert.match(read('assets/js/exchange-support-link.js'),/card\.hidden=!\(typeof isSuperAdmin==='function'&&isSuperAdmin\(\)\)/);
});
