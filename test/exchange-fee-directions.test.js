import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// The two directions of a wallet in the fee screens of the panel: what the customer sends from it, and to it.
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const admin=read('assets/js/admin.js'),html=read('exchange-admin.html');
const rate=(f,t,o={})=>({id:f+'_'+t,from_method:f,to_method:t,rate_type:'fee_percent',rate_value:2,is_active:true,fee_brackets:null,fee_tier_enabled:false,...o});

function panel({rates=[],saved={}}={}){
  const els={},asked=[],el=id=>els[id]||(els[id]={id,value:'',innerHTML:'',textContent:'',hidden:false,checked:false,dataset:{},setAttribute(){},querySelectorAll:()=>[]});
  Object.entries(saved).forEach(([k,v])=>{el(k).value=v;});
  const fn=name=>{const at=admin.indexOf('function '+name+'(');assert.ok(at>=0,name);const line=admin.slice(at,admin.indexOf('\n',at));return line.trimEnd().endsWith('}')?line:admin.slice(at,admin.indexOf('\n}',at)+2);};
  const c=vm.createContext({console,document:{getElementById:el,querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){}},
    allRates:rates,METHOD_META:{},allWallets:['FastPay','AccountBalance','FIB','QiCard','ZainCash'].map((key,i)=>({id:'w'+key,key,name:{FIB:'FIB Bank',QiCard:'Qi <Card>',AccountBalance:'باڵانسی هەژمار'}[key]||key,sort_order:i})),
    esc:v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),safeAttr:o=>JSON.stringify(o),
    walletName:k=>k||'—',formatNum:n=>Math.round(n).toLocaleString('en-US'),showToast(){},confirm2:(t,m)=>asked.push(m)});
  c.window=c;
  vm.runInContext(/const PAIR_TYPES=.*/.exec(admin)[0]+'\n'+['fmtPct','fmtPairValue','pairBracketsOfRow','pairTierAllowed','pairBracketsFromRows','walletLabelFor','feeName','feeDirText','feeDirHTML','feeDirIcon','feeOtherHTML','feeRouteText','feeRouteHTML','feeValueLabel','rateTypeLabel','rateFeeHTML','feeStepsTextOf','renderRates','drawFeeIcons','updateRateValueHint'].map(fn).join('\n'),c);
  vm.runInContext(read('assets/js/exchange-admin-workspace.js'),c);vm.runInContext(read('assets/js/exchange-fee-tiers.js'),c);
  return {c,el,asked,text:s=>s.replace(/<option[^]*?<\/option>/g,'').replace(/<[^>]+>/g,' ').replace(/[⁦-⁩]/g,'').replace(/\s+/g,' ').trim()};
}
const RATES=()=>[rate('FastPay','FIB'),rate('FastPay','QiCard',{rate_value:2.5}),rate('FIB','FastPay'),rate('ZainCash','FastPay',{is_active:false}),rate('FIB','ZainCash'),rate('AccountBalance','FastPay')];
const OUT='کڕیار دەینێرێت لە FastPay بۆ ئەم جزدانانە',IN='کڕیار لە جزدانەکان دەینێرێت بۆ FastPay';

test('a wallet has its two directions, in the same words in the list and in the card',()=>{
  const {c,el,text}=panel({rates:RATES()});
  assert.equal(c.feeWallet(),'FastPay','the first wallet, until another is chosen');
  c.renderRates();
  for(const id of ['ratesTableWrap','ftGroups']){
    const t=text(el(id).innerHTML);assert.ok(t.includes(OUT.replace('FastPay',' FastPay ').replace(/ +/g,' '))&&t.includes(IN),id+': '+t);
    assert.ok(t.indexOf('بۆ ئەم جزدانانە')<t.indexOf('کڕیار لە جزدانەکان'),'first what is sent from it');
  }
  const groups=c.feeGroups(c.filteredAdminRates());
  assert.deepEqual(JSON.parse(JSON.stringify(groups.map(g=>[g.dir,g.key,g.rows.map(r=>r.id)]))),
    [['out','FastPay',['FastPay_FIB','FastPay_QiCard']],['in','FastPay',['AccountBalance_FastPay','FIB_FastPay','ZainCash_FastPay']]]);
  // the other wallet of each row: to it, or from it
  const list=el('ratesTableWrap').innerHTML;
  assert.match(list,/<span class="fd-w">بۆ<\/span> <bdi>FIB Bank<\/bdi>/);assert.match(list,/<span class="fd-w">لە<\/span> <bdi>FIB Bank<\/bdi>/);
  assert.match(list,/aria-label="دەستکاری لێبڕین: کڕیار دەینێرێت لە FIB Bank بۆ FastPay"/);
  assert.ok(!list.includes('Qi <Card>'),'names are escaped');
});
test('another wallet, and all of them: every route once',()=>{
  const {c,el}=panel({rates:RATES()});
  c.setFeeWallet('FIB');
  assert.deepEqual([...c.feeGroups(c.filteredAdminRates())].map(g=>g.dir+' '+g.rows.map(r=>r.id)),['out FIB_FastPay,FIB_ZainCash','in FastPay_FIB']);
  c.setFeeWallet('');
  const all=c.feeGroups(c.filteredAdminRates());
  assert.deepEqual([...all].flatMap(g=>[...g.rows].map(r=>r.id)).sort(),RATES().map(r=>r.id).sort());assert.ok(all.every(g=>g.dir==='out'&&g.rows.every(r=>r.from_method===g.key)));
  assert.equal(el('feeWallet').value,'');
  c.setFeeWallet('gone');assert.equal(c.feeWallet(),'FastPay','a wallet that is no longer there');
});
test('the fee of a route in words',()=>{
  const {c,text}=panel(),say=(type,v,o)=>text(c.rateFeeHTML(rate('FastPay','FIB',{rate_type:type,rate_value:v,...o})));
  assert.equal(say('fee_percent',2.5),'لێبڕین: 2.5%');assert.equal(say('fee_fixed',500),'لێبڕین: 500 د.ع');assert.equal(say('multiplier',.85),'لێبڕین: 15%');
  assert.equal(say('multiplier',1450),'ڕێژەی گۆڕین: ×1,450');for(const z of [['fee_percent',0],['fee_fixed',0],['multiplier',1]])assert.equal(say(...z),'بێ لێبڕین');
  assert.equal(say('fee_percent',2,{fee_brackets:[{up_to:100000,percent:1.5},{up_to:null,percent:1}]}),'لێبڕین: تا 100,000: 1.5% · زیاتر: 1%');
});
test('the route editor says who sends from where to where, what is cut, and that the other direction stays',()=>{
  const {c,el,text}=panel({rates:RATES(),saved:{rateFrom:'FastPay',rateTo:'FIB',rateType:'fee_percent',rateValue:'2.5',adminRateExample:'100000'}});
  c.ftModalOpen(null);c.updateAdminRatePreview();
  assert.equal(text(el('rateDirNow').innerHTML),'کڕیار دەینێرێت لە FastPay بۆ FIB Bank');
  assert.equal(text(el('adminRatePreview').innerHTML),'کڕیار 100,000 د.ع دەنێرێت لە FastPay و 97,500 د.ع وەردەگرێت لە FIB Bank . لێبڕین: 2,500 د.ع');
  assert.match(text(el('rateOnlyNote').innerHTML),/ئاراستەی پێچەوانە \(لە FIB Bank بۆ FastPay \) ناگۆڕێت/);
  assert.equal(el('rateValueLbl').textContent,'ڕێژەی لێبڕین (%)');
  el('rateType').value='fee_fixed';c.updateAdminRatePreview();assert.equal(el('rateValueLbl').textContent,'بڕی لێبڕین (د.ع)');
  el('rateValue').value='200000';c.updateAdminRatePreview();assert.match(text(el('adminRatePreview').innerHTML),/و 0 د\.ع وەردەگرێت/,'never less than nothing');
  // amount steps take the place of the number
  Object.assign(el('rateValue'),{value:'2'});el('rateType').value='fee_percent';
  c.ftModalOpen(rate('FastPay','FIB',{fee_brackets:[{up_to:100000,percent:1.5},{up_to:null,percent:1}]}));c.updateAdminRatePreview();
  assert.match(el('rateValueHint').textContent,/ئەم ژمارەیە بەکارناهێنرێت/);assert.match(text(el('adminRatePreview').innerHTML),/98,500/);
});
test('only the routes on the screen can be given amount steps',()=>{
  const {c,el}=panel({rates:RATES()});
  c.renderRates();assert.ok(el('ftGroups').innerHTML.includes('FastPay_FIB')&&!el('ftGroups').innerHTML.includes('FIB_ZainCash'));
  assert.ok(!el('ftGroups').innerHTML.includes('AccountBalance_FastPay'),'the balance takes no steps');
  c.setFeeWallet('ZainCash');assert.ok(el('ftGroups').innerHTML.includes('FIB_ZainCash')&&!el('ftGroups').innerHTML.includes('FastPay_FIB'));
});
test('the wallet editor: both directions by name, and one word for the fee everywhere',()=>{
  assert.match(html,/role="tab" aria-selected="true" class="pair-tab on" data-ptab="out"[^>]*>.*id="pairDirOut"/);
  assert.match(html,/role="tab" aria-selected="false" class="pair-tab" data-ptab="in"[^>]*>.*id="pairDirIn"/);
  assert.match(html,/<label class="modal-lbl" for="rateFrom">کڕیار دەینێرێت لە<\/label>/);assert.match(html,/<label class="modal-lbl" for="rateTo">بۆ<\/label>/);
  assert.match(admin,/getElementById\('pairDirOut'\)\.innerHTML=feeDirHTML\('out',name\)/);assert.match(admin,/getElementById\('pairDirIn'\)\.innerHTML=feeDirHTML\('in',name\)/);
  for(const file of [admin,html,read('assets/js/exchange-fee-tiers.js'),read('assets/js/exchange-admin-workspace.js')])assert.doesNotMatch(file,/حمولە|مەزراپ/);
  // the same three kinds of fee, in the same words, wherever one is chosen
  const kinds=[...html.matchAll(/<option value="(fee_percent|fee_fixed|multiplier)">([^<]+)<\/option>/g)].map(m=>m[1]+' '+m[2]);
  assert.equal(kinds.length,6);assert.deepEqual(kinds.slice(0,3),kinds.slice(3));
  const list=vm.runInNewContext(/const PAIR_TYPES=(.*);/.exec(admin)[1]);assert.deepEqual([...list].map(x=>x.join(' ')),kinds.slice(0,3));
});
