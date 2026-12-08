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

// ── dragging it along its edge (support-button.js) ──
// a screen on which the edge runs from top 76 (highest) to top 716 (lowest); untouched, the button is at 632
function button({stored=null,high=76,low=716,calm=false,fps=60}={}){
  const on={btn:{},doc:{}},store=new Map(stored==null?[]:[['px_support_place_v1',stored]]),classes=new Set(),vars={};let frame=null,timers=[],keyboard=true,now=1000;
  const home=()=>classes.has('is-placed')?low-(low-high)*Number(vars['--tg-lift']||0):632,shift=()=>Number(/,(-?[\d.]+)px,/.exec(btn.style.transform)?.[1]||0);
  const btn={style:{transform:'',setProperty:(k,v)=>{if(v==='')delete vars[k];else vars[k]=v;},getPropertyValue:k=>vars[k]||''},
    classList:{add:c=>classes.add(c),remove:c=>classes.delete(c),contains:c=>classes.has(c),toggle:(c,v)=>v?classes.add(c):classes.delete(c)},
    getBoundingClientRect:()=>({top:home()+shift()}),
    matches:()=>keyboard,setPointerCapture(){},addEventListener:(t,f)=>{on.btn[t]=f;}};
  const document={getElementById:()=>btn,addEventListener:(t,f)=>{on.doc[t]=f;},removeEventListener:(t,f)=>{if(on.doc[t]===f)delete on.doc[t];}};
  vm.runInNewContext(read('assets/js/support-button.js'),{document,window:{matchMedia:()=>({matches:calm})},localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)},
    requestAnimationFrame:f=>{assert.equal(frame,null,'one frame at a time');frame=f;return 1;},setTimeout:f=>timers.push(f)});
  const ev=(type,y,o={})=>({type,pointerId:1,isPrimary:true,button:0,pointerType:'touch',clientX:20,clientY:y,timeStamp:now,...o}),top=()=>btn.getBoundingClientRect().top;
  const stopped=()=>{const e={prevented:false,preventDefault(){e.prevented=true;},stopImmediatePropagation(){},stopPropagation(){e.stopped=true;}};return e;};
  // the screen draws for so many ms; answers where the button was in each frame
  const draw=ms=>{const seen=[];for(const end=now+ms;now<end;){now+=1000/fps;const f=frame;frame=null;f?.(now);seen.push(top());}return seen;};
  return {classes,on,top:()=>Math.round(top()),draw,busy:()=>frame!==null,transform:()=>btn.style.transform,saved:()=>store.get('px_support_place_v1'),
    down:(y,o)=>on.btn.pointerdown(ev('pointerdown',y,o)),move:(y,o)=>on.doc.pointermove?.(ev('pointermove',y,o)),up:(y,o)=>on.doc.pointerup?.(ev('pointerup',y,o)),cancel:()=>on.doc.pointercancel?.(ev('pointercancel',0)),
    // a whole drag: the finger takes its time, stops, and lets go
    drag(from,to){const seen=[];this.down(from);for(let i=1;i<=20;i++){this.move(from+(to-from)*i/20);seen.push(...draw(16));}seen.push(...draw(300));this.up(to);seen.push(...draw(1500));return seen;},
    click:()=>{const e=stopped();on.btn.click(e);return !e.prevented;},later:()=>timers.splice(0).forEach(f=>f()),
    touch:()=>{const e=stopped();on.btn.touchstart(e);return e;},key:(k,visible=true)=>{keyboard=visible;const e={...stopped(),key:k};e.preventDefault=()=>{e.prevented=true;};on.btn.keydown(e);return !!e.prevented;}};
}
test('dragging: the button follows the finger up and down, stays on the screen, and its place is kept',()=>{
  const b=button();assert.equal(b.top(),632);assert.equal(b.classes.size,0,'nobody moved it: it is where it always was');
  b.down(650);b.move(600);assert.ok(b.classes.has('is-dragging'));b.draw(1500);assert.equal(b.top(),590,'the first 8px are still a tap');
  b.move(450);b.draw(1500);assert.equal(b.top(),440);b.up(450);
  assert.equal(b.saved(),'0.43125');assert.ok(!b.classes.has('is-dragging'));b.draw(1500);assert.equal(b.top(),440);assert.equal(b.transform(),'');assert.equal(b.busy(),false,'at rest nothing runs');
  assert.equal(button({stored:b.saved()}).top(),440,'the next time too');
  assert.equal(button({stored:b.saved(),high:76,low:262}).top(),182,'and in its share of a shorter screen');
  b.drag(460,-900);assert.equal(b.top(),76);assert.equal(b.saved(),'1.00000');
  b.drag(100,4000);assert.equal(b.top(),716);assert.equal(b.saved(),'0.00000');
  b.down(740);b.move(600);b.cancel();b.draw(1500);assert.equal(b.top(),584,'a drag the phone cuts short stays where it was');
  for(const bad of ['','x','NaN','-1','1.2','Infinity'])assert.equal(button({stored:bad}).top(),632,bad);
  const none=button({high:76,low:76});none.down(650);none.move(300);none.up(300);assert.equal(none.saved(),undefined,'no room: it stays');
});
test('dragging: soft and fluid, whatever the finger does',()=>{
  const speeds=seen=>seen.slice(1).map((y,i)=>y-seen[i]),jerk=v=>Math.max(...v.slice(1).map((x,i)=>Math.abs(x-v[i])));
  // an uneven finger: 2px, 22px, 4px…
  const b=button();let y=650;const seen=[b.top()];b.down(y);for(let i=0;i<24;i++){y-=[2,22,4,18,10][i%5];b.move(y);seen.push(...b.draw(33));}seen.push(...b.draw(300));b.up(y);seen.push(...b.draw(1500));
  const v=speeds(seen);assert.ok(v.every(x=>x<=.01),'up, and never back');assert.ok(Math.max(...v.map(Math.abs))<9);assert.ok(jerk(v)<2.5,String(jerk(v)));
  // let go in the middle of a move it glides on, slower and slower, and does not swing back
  const f=button();f.down(650);const g=[];for(let i=1;i<=8;i++){f.move(650-i*12);g.push(...f.draw(16));}f.up(554);const left=f.top(),after=f.draw(2000);g.push(...after);
  assert.ok(f.top()<left-60,'it glides');assert.ok(Math.abs(f.top()-(632-88))<=120,'not far');assert.ok(speeds(g).every(x=>x<=.01));assert.ok(jerk(speeds(g))<2.5);
  const late=speeds(after).slice(12);assert.ok(late.every((x,i)=>!i||Math.abs(x)<=Math.abs(late[i-1])+.12),'slower and slower');
  // at an end it yields a little and comes back
  const e=button(),end=[];e.down(650);for(let i=1;i<=30;i++){e.move(650-i*30);end.push(...e.draw(16));}end.push(...e.draw(400));
  assert.ok(Math.min(...end)>=76-8.01&&Math.min(...end)<76-4,String(Math.min(...end)));e.up(-250);const back=e.draw(1500);assert.equal(e.top(),76);assert.ok(Math.min(...back)>=76-8.01);assert.ok(jerk(speeds(back))<1);
  // turned about at full speed and let go, it still does not pass the ends
  for(const turn of [-60,-200,-500]){const t=button();t.down(650);const all=[];for(let i=1;i<=10;i++){t.move(650+i*60);all.push(...t.draw(16));}t.move(1250+turn);all.push(...t.draw(16));t.up(1250+turn);all.push(...t.draw(2000));assert.ok(Math.max(...all)<=716+8.01,turn+' '+Math.max(...all));}
  // caught again while it glides: from where it is, not from where it was going
  const c=button();c.down(650);for(let i=1;i<=6;i++){c.move(650-i*20);c.draw(16);}c.up(530);c.draw(48);const caught=c.top();c.down(caught+20);c.move(caught+40);const next=c.draw(16)[0];assert.ok(Math.abs(next-caught)<15,caught+' '+next);
  // the same on a slow phone and on a fast one
  const path=fps=>{const p=button({fps});p.down(650);p.move(400);p.draw(200);return p.top();};assert.ok(Math.abs(path(30)-path(120))<=4,path(30)+' '+path(120));
  // the arrow keys too
  const k=button();k.key('ArrowUp');assert.equal(k.top(),632);k.key('ArrowUp');const keys=k.draw(1000);assert.equal(k.top(),584);assert.ok(keys[0]>625);assert.ok(jerk(speeds(keys))<2.5);
  // who asked the phone for less motion has none: it is where the finger is
  const r=button({calm:true});r.down(650);r.move(450);r.draw(16);assert.equal(r.top(),440);r.move(350);r.up(350);r.draw(16);assert.equal(r.top(),340);assert.equal(r.busy(),false);
});
test('dragging: a tap still opens Telegram, the end of a drag does not',()=>{
  const b=button();
  b.down(650);b.up(650);assert.equal(b.click(),true);
  b.down(650);b.move(655);b.up(655);assert.equal(b.click(),true,'a tap is never perfectly still');assert.equal(b.saved(),undefined);
  b.down(650);b.move(500);b.up(500);assert.equal(b.click(),false);b.later();assert.equal(b.click(),true,'the next tap opens');
  b.down(500);b.move(400);b.up(400);b.down(400);b.up(400);assert.equal(b.click(),true,'a tap at once after a drag opens too');
  const m=button();m.down(650,{button:2,pointerType:'mouse'});m.move(500,{pointerType:'mouse'});assert.equal(m.saved(),undefined,'the right button does not drag');
  m.down(650,{isPrimary:false});m.move(500);assert.ok(!m.classes.has('is-dragging'),'nor a second finger');
});
test('dragging: the page is left alone',()=>{
  const b=button();
  assert.equal(b.on.doc.pointermove,undefined,'nothing listens on the page until the button is pressed');
  b.down(650);b.move(500);b.up(500);assert.deepEqual(Object.keys(b.on.doc),[]);
  assert.equal(b.touch().stopped,true,'pull-to-refresh does not see it');
  assert.ok(!('wheel' in b.on.btn)&&!('touchmove' in b.on.btn));
  assert.equal(b.key('ArrowUp'),true);assert.equal(b.key('ArrowDown',false),false,'after a click the arrows scroll the page');assert.equal(b.key('PageDown'),false);
  const css=read('assets/css/support-link.css');
  assert.match(css,/touch-action: none !important/,'the theme sets touch-action on every link');
  assert.match(css,/is-placed \{[^}]*100vh[^}]*100svh/);
  assert.match(index,/<a class="tg-support" id="tgSupport"[^>]*draggable="false">/);
  assert.ok(index.indexOf('/assets/js/support-button.js')>index.indexOf('id="tgSupport"'));
});
