// Customer full refunds and order shortfall credits are visible in Profile balance history.
// Actual payouts are manual, gated in the database and reviewed by an admin.
let _myBalanceData=null,_balanceRequestKey=null,_balanceLoadId=0;
function resetMyBalance(){
  ++_balanceLoadId;_myBalanceData=null;_balanceRequestKey=null;
  const wrap=document.getElementById('balanceSendSection');if(wrap)wrap.hidden=true;
  for(const id of ['balanceAvailable','balanceHeld','profileBalanceAvailable','profileBalanceHeld']){
    const el=document.getElementById(id);if(el)el.textContent='—';
  }
  const btn=document.getElementById('balancePayoutToggle');if(btn)btn.disabled=true;
  if(typeof _balanceOrderKey!=='undefined')_balanceOrderKey=null;
  const form=document.getElementById('balancePayoutForm');if(form){form.hidden=true;form.reset();}
  const history=document.getElementById('balanceHistoryList');if(history){history.hidden=true;history.textContent='';}
}
function balanceIqd(n){return Number(n||0).toLocaleString('en-US')+' د.ع';}
function balanceTime(iso){return iso?new Date(iso).toLocaleString('en-GB'):'—';}
async function balanceApi(method,body){
  const session=await getOrderSession();
  const response=await fetch('/api/balance',{
    method,headers:{'Authorization':'Bearer '+session.access_token,
      ...(method==='POST'?{'Content-Type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})
  });
  let result={};
  try{result=await response.json();}catch(_){}
  if(!response.ok||!result.ok){
    const e=new Error(result.error||'نەتوانرا زانیاریی باڵانس بار بکرێت');
    e.status=response.status;e.balanceLogged=!!response.headers?.get?.('x-balance-failure');throw e;
  }
  return result;
}
async function loadMyBalance(){
  const wrap=document.getElementById('balanceSendSection');
  if(!wrap)return;
  if(!curUser){resetMyBalance();return;}
  const owner=curUser.id,loadId=++_balanceLoadId;
  wrap.hidden=false;
  const note=document.getElementById('balanceStatusMessage');
  note.textContent='باڵانس بار دەکرێت...';
  document.getElementById('balancePayoutToggle').disabled=true;
  try{
    const data=await balanceApi('GET');
    if(loadId!==_balanceLoadId||curUser?.id!==owner)return;
    _myBalanceData=data;
    const availableText=balanceIqd(_myBalanceData.balance.available_iqd);
    const heldText=balanceIqd(_myBalanceData.balance.held_iqd);
    document.getElementById('balanceAvailable').textContent=availableText;
    document.getElementById('balanceHeld').textContent=heldText;
    const profileAvailable=document.getElementById('profileBalanceAvailable');
    const profileHeld=document.getElementById('profileBalanceHeld');
    if(profileAvailable)profileAvailable.textContent=availableText;
    if(profileHeld)profileHeld.textContent=heldText;
    const enabled=_myBalanceData.payouts_enabled===true;
    const available=Number(_myBalanceData.balance.available_iqd||0);
    const btn=document.getElementById('balancePayoutToggle');
    btn.disabled=false;
    note.textContent=available<10000?'کەمترین بڕی ناردن 10,000 دینارە.':
      'باڵانسی هەژمار لە ڕێگای ناردن هەڵبژێرە؛ حمولە بەپێی جزدانی وەرگر هەژمار دەکرێت.';
    if(document.getElementById('from')?.value==='AccountBalance'){
      const num=document.getElementById('myNum');if(num)num.textContent='باڵانسی بەردەست: '+balanceIqd(available);
    }
    const select=document.getElementById('balanceDestWallet');
    const previous=select.value;
    select.textContent='';
    (_myBalanceData.wallets||[]).forEach(w=>{
      const option=document.createElement('option');
      option.value=w.key;option.textContent=w.name||w.key;select.appendChild(option);
    });
    if((_myBalanceData.wallets||[]).some(w=>w.key===previous))select.value=previous;
    document.getElementById('balancePayoutAmount').max=String(Math.min(available,
      Number(_myBalanceData.max_single_payout_iqd||1000000)));
    if(!enabled)document.getElementById('balancePayoutForm').hidden=true;
    renderBalanceHistory();
  }catch(e){
    if(loadId!==_balanceLoadId||curUser?.id!==owner)return;
    _myBalanceData=null;
    for(const id of ['balanceAvailable','balanceHeld','profileBalanceAvailable','profileBalanceHeld']){
      const el=document.getElementById(id);if(el)el.textContent='—';
    }
    document.getElementById('balancePayoutForm').hidden=true;
    note.textContent='کێشە لە بارکردنی باڵانس: '+e.message;
  }
}
function toggleBalancePayout(){
  const form=document.getElementById('balancePayoutForm');
  if(!_myBalanceData?.payouts_enabled||Number(_myBalanceData.balance.available_iqd||0)<10000)return;
  form.hidden=!form.hidden;
  if(!form.hidden)document.getElementById('balancePayoutAmount').focus();
}
async function openAccountBalanceSend(){
  if(!curUser)return;
  if(typeof FROM_OPTIONS==='undefined'||!FROM_OPTIONS.includes('AccountBalance')){
    if(typeof loadWallets==='function')await loadWallets();
    if(typeof loadRates==='function')await loadRates();
  }
  const from=document.getElementById('from');
  if(!from||typeof FROM_OPTIONS==='undefined'||!FROM_OPTIONS.includes('AccountBalance'))return;
  if(typeof navigate==='function')navigate('exchange');
  from.value='AccountBalance';
  if(typeof _balanceOrderKey!=='undefined')_balanceOrderKey=null;
  updateWallet();
  document.getElementById('grpSend')?.scrollIntoView({behavior:'smooth',block:'start'});
  document.getElementById('amt')?.focus({preventScroll:true});
}
function toggleBalanceHistory(){
  const el=document.getElementById('balanceHistoryList');el.hidden=!el.hidden;
  if(!el.hidden)renderBalanceHistory();
}
function renderBalanceHistory(){
  const el=document.getElementById('balanceHistoryList');
  if(!el||!_myBalanceData)return;
  const kinds={order_debit:'ناردن لە باڵانسی هەژمار',verified_refund:'گەڕاندنەوەی پارە',payout_hold:'داواکاری ناردن',
    payout_cancel:'هەڵوەشاندنەوەی ناردن',payout_paid:'ناردنی سەرکەوتوو',shortfall_refund:'گەڕاندنەوەی بڕی کەم نێردراو'};
  const journal=(_myBalanceData.journal||[]).slice(0,20);
  const shortfalls=new Map((_myBalanceData.shortfalls||[]).map(r=>[r.journal_id,r]));
  let html=journal.map(j=>{
    const available=(j.ex_balance_entries||[]).find(x=>x.account==='customer_available');
    const held=(j.ex_balance_entries||[]).find(x=>x.account==='customer_held');
    const amount=Number(available?.delta_iqd||held?.delta_iqd||0);
    const shortfall=j.kind==='shortfall_refund',detail=shortfalls.get(j.id);
    const label=shortfall&&detail?.refund_source==='payout_rounding'?'گەڕاندنەوەی ئۆتۆماتیکی پاشماوە':kinds[j.kind]||j.kind;
    const after=available?.balance_after_iqd;
    const hasSnapshot=shortfall&&after!==null&&after!==undefined&&Number.isSafeInteger(Number(after))&&Number.isSafeInteger(amount);
    return '<div class="pb-history-row"><div><b class="pb-history-title">'+escHtml(label)+'</b>'+
      '<small>'+escHtml(balanceTime(j.created_at))+'</small>'+
      (j.order_id?'<small dir="ltr">ID: '+escHtml(detail?.order_code||j.order_id)+'</small>':'')+
      '<small>'+escHtml(detail?.reason||j.note||'')+'</small>'+
      (hasSnapshot?'<small>باڵانس پێش گەڕاندنەوە: '+balanceIqd(Number(after)-amount)+'</small>'+
        '<small>باڵانس دوای گەڕاندنەوە: '+balanceIqd(after)+'</small>':'')+'</div>'+
      '<b dir="ltr"'+(shortfall?' class="pb-history-credit"':'')+'>'+(amount>0?'+':'')+balanceIqd(amount)+'</b></div>';
  }).join('');
  const requests=(_myBalanceData.payouts||[]).filter(p=>p.status==='pending').slice(0,5);
  html+=requests.map(p=>'<div class="pb-history-row"><div><b>داواکاری چاوەڕوانە</b>'+
    '<small>'+escHtml(p.destination_wallet)+' / '+escHtml(p.destination_number)+'</small>'+
    '<small>'+escHtml(balanceTime(p.created_at))+'</small></div>'+
    '<button type="button" class="pb-btn pb-secondary" onclick="cancelMyBalancePayout(\''+
       escHtml(p.id)+'\')">هەڵوەشاندنەوە</button></div>').join('');
  el.innerHTML=html||'<p class="pb-message">هێشتا هیچ جوڵەیەکی باڵانس نییە.</p>';
}
document.getElementById('balancePayoutForm')?.addEventListener('input',()=>{
  _balanceRequestKey=null;
});
async function requestBalancePayout(event){
  event.preventDefault();
  const btn=document.getElementById('balancePayoutSubmit');
  if(btn.disabled||!_myBalanceData?.payouts_enabled)return;
  const amount=Number(document.getElementById('balancePayoutAmount').value);
  const wallet=document.getElementById('balanceDestWallet').value;
  const number=document.getElementById('balanceDestNumber').value.trim().replace(/\s/g,'');
  if(!Number.isSafeInteger(amount)||amount<10000||
     amount>Number(_myBalanceData.balance.available_iqd||0)||
     amount>Number(_myBalanceData.max_single_payout_iqd||0)||
     !/^[0-9]{6,32}$/.test(number)){
    showToast('بڕ و ژمارەی جزدان بە دروستی دیاری بکە','error');return;
  }
  const question='داواکاری ناردنی '+balanceIqd(amount)+' بۆ '+wallet+' بنێردرێت؟';
  if(!(window.wbConfirm?await wbConfirm({title:'ناردن لە باڵانس',body:question,action:'ناردن',tone:'primary'}):confirm(question)))return;
  _balanceRequestKey=_balanceRequestKey||crypto.randomUUID();
  btn.disabled=true;
  try{
    await balanceApi('POST',{action:'request_payout',request_key:_balanceRequestKey,
      amount_iqd:amount,destination_wallet:wallet,destination_number:number});
    _balanceRequestKey=null;
    document.getElementById('balancePayoutForm').reset();
    document.getElementById('balancePayoutForm').hidden=true;
    showToast('داواکاری نێردرا؛ باڵانس تا پەسەندکردن گیراوە','success');
    await loadMyBalance();
  }catch(e){
    reportBalancePayout(e,{action:'payout_request',amount_iqd:amount,request_key:_balanceRequestKey,to_method:wallet,recipient:number});
    showToast(e.message,'error');
  }finally{btn.disabled=false;}
}
// a failure the server did not log itself still reaches the panel's balance log
function reportBalancePayout(error,balance){
  if(!error?.balanceLogged&&typeof reportAppError==='function')
    reportAppError(error,{operation:'balance_payout',stage:balance.action,balance});
}
async function cancelMyBalancePayout(id){
  const question='داواکاری هەڵبوەشێتەوە و پارەکە بگەڕێتەوە بۆ باڵانسی بەردەست؟';
  if(!(window.wbConfirm?await wbConfirm({title:'هەڵوەشاندنەوەی داواکاری',body:question,action:'هەڵوەشاندنەوە'}):confirm(question)))return;
  try{await balanceApi('POST',{action:'cancel_payout',payout_id:id});
    showToast('باڵانس بۆ هەژمارەکەت گەڕێندرایەوە','success');
    await loadMyBalance();
  }catch(e){
    reportBalancePayout(e,{action:'payout_cancel',payout_id:id});
    showToast(e.message,'error');
  }
}

// Refresh when the customer returns to Send or resumes the page after a refund.
function refreshVisibleBalance(){
  if(curUser&&document.visibilityState!=='hidden'&&
    (typeof _route==='undefined'||_route==='exchange'||_route==='profile'))return loadMyBalance();
}
window.addEventListener('focus',refreshVisibleBalance);
window.addEventListener('pageshow',refreshVisibleBalance);
document.addEventListener('visibilitychange',refreshVisibleBalance);
window.setInterval(refreshVisibleBalance,30000);
if(document.readyState!=='loading')refreshVisibleBalance();
