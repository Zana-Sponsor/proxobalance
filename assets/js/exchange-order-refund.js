/* Reject and refund, from the order itself (#moOrderRefund in exchange-admin.html).
     waiting order        reject it, or reject it and return any part of what was sent to the balance
     rejected / cancelled return any part of what was sent
     approved             return any part of what the recipient should have received
   Every rule is checked again by the server and the database (reject_order, order_refund →
   ex_admin_order_refund, balance_credit_shortfall → ex_admin_credit_shortfall).
   The file also keeps the panel in step with the «بڕی گەڕێندراو» switch (ex_site_controls.refund_amount). */
(function(){
  'use strict';
  var APPROVED='پەسەندکرا',CLOSED=['ڕەتکرا','هەڵوەشێنرایەوە'],REASON_MIN=10;
  var state=null,retry=null;
  function $(id){return document.getElementById(id);}
  function find(id){return (typeof allOrders!=='undefined'?allOrders:[]).find(function(o){return String(o.id)===String(id);});}
  function can(permission){return typeof staffCan!=='function'||staffCan(permission);}
  function money(n){return Number(n||0).toLocaleString('en-US')+' د.ع';}
  // Western, Arabic and Kurdish digits, with or without separators; null when it is not a whole number
  function whole(value){
    var t=String(value==null?'':value).replace(/[٠-٩]/g,function(c){return c.charCodeAt(0)-0x660;})
      .replace(/[۰-۹]/g,function(c){return c.charCodeAt(0)-0x6f0;}).replace(/[,٬،\s]/g,'');
    return /^\d{1,10}$/.test(t)?Number(t):null;
  }
  // what can go back to the customer for this order: {kind,max}, or null
  function plan(o){
    if(!o||o.balance_refunded_at||o.balance_refund_case_id||o.from_method==='USDT'||o.to_method==='USDT')return null;
    if(!(o.from_method==='AccountBalance'?o.balance_debit_journal_id:o.receipt_url))return null;
    var amount=Number(o.amount),total=Number(o.total),back=Number(o.shortfall_refunded_iqd||0);
    if(o.status===APPROVED)
      return Number.isSafeInteger(total)&&total-back>0?{kind:'approved',max:total-back}:null;
    if(o.payout_receipt_url||back>0||!Number.isSafeInteger(amount)||amount<1)return null;
    return {kind:CLOSED.indexOf(o.status)>=0?'closed':'open',max:amount};
  }
  function canReject(o){return !!o&&!o.balance_refunded_at&&REVIEWABLE_ORDER_STATUSES.has(o.status)&&can('approve_orders');}

  function open(id,mode){
    var o=find(id),p=plan(o),refundable=!!p&&can('refunds'),rejectable=canReject(o);
    if(!o){showToast('مامەڵەکە نەدۆزرایەوە','rd');return;}
    if(mode==='refund'?!refundable:!rejectable){showToast('ئەم کارە بۆ ئەم مامەڵەیە بەردەست نییە؛ لیستەکە نوێ بکەرەوە','rd');return;}
    state={id:String(o.id),order:o,mode:mode==='refund'?'refund':'reject',plan:p,balance:null,busy:false};
    $('orModes').hidden=!(refundable&&rejectable&&p.kind==='open');
    $('orReason').value='';$('orConfirm').checked=false;$('orError').textContent='';
    // the whole amount is the usual refund; after an approval there is no usual amount
    $('orAmount').value=p&&p.kind!=='approved'?p.max.toLocaleString('en-US'):'';
    closeMo('moOrderDetail');
    render();openMo('moOrderRefund');
    if(refundable)loadBalance(state);
  }
  async function loadBalance(s){
    try{
      var rows=await adminApiRequest('account_balances',{user_ids:[s.order.user_id]});
      if(state!==s)return;
      s.balance=Number(rows&&rows[0]&&rows[0].available_iqd||0);render();
    }catch(_){/* the balance is only information */}
  }
  function facts(s){
    var o=s.order,row=function(l,v,ltr){return '<div class="detail-row"><span class="lbl">'+l+'</span><span class="val" dir="'+(ltr?'ltr':'rtl')+'">'+v+'</span></div>';};
    var back=Number(o.shortfall_refunded_iqd||0);
    return row('مامەڵە',esc(orderCodeOf(o)),true)+
      row('کڕیار',esc(o.profile&&(o.profile.full_name||o.profile.email)||'—'))+
      row('بڕی نێردراو',money(o.amount))+
      (o.status===APPROVED?row('بڕی وەرگر دوای لێبڕین',money(o.total))+(back>0?row('پێشتر گەڕاوەتەوە',money(back)):''):'')+
      (s.mode==='refund'&&s.balance!==null?row('باڵانسی ئێستای کڕیار',money(s.balance)):'');
  }
  function render(){
    var s=state;if(!s)return;
    var refund=s.mode==='refund',rejects=s.plan?s.plan.kind==='open':true,amount=refund?whole($('orAmount').value):null;
    var ok=refund&&amount!==null&&amount>=1&&amount<=s.plan.max;
    $('orTitle').textContent=!refund?'ڕەتکردنەوەی مامەڵە':rejects?'ڕەتکردنەوە و گەڕاندنەوەی پارە':'گەڕاندنەوەی پارە بۆ باڵانس';
    $('orFacts').innerHTML=facts(s);
    document.querySelectorAll('#orModes [data-or-mode]').forEach(function(b){
      var on=b.dataset.orMode===s.mode;b.classList.toggle('on',on);b.setAttribute('aria-checked',String(on));
    });
    $('orAmountBox').hidden=$('orConfirmBox').hidden=!refund;
    $('orReasonLabel').textContent=!refund?'هۆکار (بۆ کڕیار دەردەکەوێت)':rejects?'هۆکار، لانیکەم ١٠ پیت (بۆ کڕیار دەردەکەوێت)':'هۆکار، لانیکەم ١٠ پیت (بۆ تۆماری ناوخۆ)';
    var note=$('orPreview');
    note.classList.toggle('is-bad',refund&&amount!==null&&!ok);
    note.textContent=!refund?'':amount===null?'زۆرترین بڕ: '+money(s.plan.max):!ok?'بڕ دەبێت لە 1 بۆ '+money(s.plan.max)+' بێت':
      (amount===s.plan.max?(s.plan.kind==='approved'?'هەموو بڕی ماوە دەگەڕێتەوە':'هەموو بڕەکە دەگەڕێتەوە'):
        s.plan.kind==='approved'?'لە '+money(s.plan.max)+'ـی ماوە دەگەڕێتەوە':money(s.plan.max-amount)+' ناگەڕێتەوە')+
      (s.balance!==null?' · باڵانس دوای گەڕاندنەوە: '+money(s.balance+amount):'');
    var btn=$('orSubmit');
    btn.className='modal-btn '+(!refund||rejects?'rd':'dark');
    btn.textContent=s.busy?'تۆمار دەکرێت...':!refund?'ڕەتکردنەوە':(rejects?'ڕەتکردنەوە و گەڕاندنەوەی ':'گەڕاندنەوەی ')+(ok?money(amount):'پارە');
    btn.disabled=s.busy||(refund&&(!ok||!$('orConfirm').checked||$('orReason').value.trim().length<REASON_MIN));
  }
  function setMode(mode){if(state&&!state.busy&&state.mode!==mode){state.mode=mode;$('orError').textContent='';render();}}
  function typed(){
    var el=$('orAmount'),n=whole(el.value);
    if(n!==null){var at=el.value.length-(el.selectionEnd||0);el.value=n.toLocaleString('en-US');try{var pos=Math.max(0,el.value.length-at);el.setSelectionRange(pos,pos);}catch(_){}}
    render();
  }
  function full(){if(state&&state.plan){$('orAmount').value=state.plan.max.toLocaleString('en-US');render();}}

  async function submit(){
    var s=state;if(!s||s.busy)return;
    var o=s.order,reason=$('orReason').value.trim(),refund=s.mode==='refund',amount=refund?whole($('orAmount').value):0;
    if(refund&&(amount===null||amount<1||amount>s.plan.max||reason.length<REASON_MIN||!$('orConfirm').checked))return render();
    var action,payload;
    if(!refund){action='reject_order';payload={order_id:s.id,reason:reason||null};}
    else if(s.plan.kind==='approved'){action='balance_credit_shortfall';payload={order_id:s.id,amount_iqd:amount,
      expected_refunded_iqd:Number(o.shortfall_refunded_iqd||0),reason:reason,confirmed_shortfall:true};}
    else{action='order_refund';payload={order_id:s.id,refund_iqd:amount,reason:reason,expected_updated_at:o.updated_at,confirmed_received:true};}
    if(refund){
      // the same submission keeps its key, so a lost answer can be asked for again without paying twice
      var signature=JSON.stringify([action,payload]);
      if(!retry||retry.signature!==signature)retry={signature:signature,key:crypto.randomUUID()};
      payload.request_key=retry.key;
    }
    s.busy=true;$('orError').textContent='';render();
    try{
      var res=await adminApiRequest(action,payload);
      retry=null;
      var row=find(s.id);
      if(row){
        if(action==='order_refund'&&res&&res.order)Object.assign(row,res.order,{profile:row.profile});
        else if(action==='balance_credit_shortfall'&&res)row.shortfall_refunded_iqd=res.refunded_after_iqd;
        else if(action==='reject_order'&&res&&res.id)Object.assign(row,res,{profile:row.profile});
      }
      showToast(!refund?'ئۆردەرەکە ڕەتکرایەوە':money(amount)+' گەڕێندرایەوە بۆ باڵانسی کڕیار',refund?'gr':'rd');
      if(state===s){state=null;closeMo('moOrderRefund');}
      refreshOrdersEverywhere();
    }catch(e){
      if(state===s){s.busy=false;render();$('orError').textContent=e&&e.message||'کردارەکە ئەنجام نەدرا؛ دووبارە هەوڵ بدەرەوە';}
      if(e&&e.status===409)refreshOrdersEverywhere();
    }
  }

  // ── «بڕی گەڕێندراو» switch ──
  function applySwitch(on){
    if(typeof ProxoPayoutRounding!=='object'||!ProxoPayoutRounding.setRefundsShown(on))return;
    try{if(typeof approvalSetControls==='function'&&document.querySelector('#moApproveOrder.on'))renderApprovalReview();}catch(_){}
    try{if(_curPage==='orders')renderOrders(orderQuery());}catch(_){}
  }
  async function syncSwitch(){
    try{
      if(typeof sb==='undefined'||!sb)return;
      var res=await sb.rpc('ex_site_status');
      if(!res.error&&res.data&&typeof res.data==='object')applySwitch(!res.data.refund_amount);
    }catch(_){}
  }

  document.addEventListener('DOMContentLoaded',function(){
    if(!$('moOrderRefund'))return;
    $('orAmount').addEventListener('input',typed);
    $('orReason').addEventListener('input',render);
    $('orConfirm').addEventListener('change',render);
    $('orFull').addEventListener('click',full);
    $('orSubmit').addEventListener('click',submit);
    document.querySelectorAll('#orModes [data-or-mode]').forEach(function(b){b.addEventListener('click',function(){setMode(b.dataset.orMode);});});
    setTimeout(syncSwitch,800);
    setInterval(function(){if(document.visibilityState==='visible')syncSwitch();},60000);
    document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')syncSwitch();});
  });
  window.openOrderRefundModal=open;
  window.ProxoOrderRefund={plan:plan,whole:whole,open:open,submit:submit,setMode:setMode,render:render,applySwitch:applySwitch,syncSwitch:syncSwitch};
})();
