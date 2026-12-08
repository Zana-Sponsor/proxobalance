// Payout previews are separate from pricing. Saved settlements remain authoritative.
(function(root){
  'use strict';
  const MAX_IQD=1000000000,UNIT_IQD=1000;
  const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PENDING=new Set(['چاوەڕوانە','لەژێر پێداچوونەوەدایە','ڕاستکراوەتەوە','پێویستی بە ڕاستکردنەوەیە']);
  function amount(value,whole=true){
    if(!['number','string'].includes(typeof value)||value==='')return null;
    if(typeof value==='string'&&!/^\d+(?:\.\d+)?$/.test(value))return null;
    const n=Number(value);
    return Number.isFinite(n)&&n>=0&&n<=MAX_IQD&&(!whole||Number.isSafeInteger(n))?n:null;
  }
  function appliesTo(toMethod){
    // Wallet keys are managed in the database, not a fixed built-in enum.
    return typeof toMethod==='string'&&toMethod!==''&&toMethod.trim()===toMethod&&
      !/[\u0000-\u001f\u007f]/.test(toMethod)&&!['USDT','AccountBalance'].includes(toMethod);
  }
  // Two rules, kept on the order when it is created (ex_orders.payout_policy):
  //   iqd_1000_v1   whole thousands are sent, the rest goes back to the balance
  //   iqd_exact_v1  the whole total is sent, the refunded amount is 0
  const EXACT='iqd_exact_v1',THOUSANDS='iqd_1000_v1';
  function plan(total,toMethod,policy){
    const applies=appliesTo(toMethod),expected=applies?amount(total):null;
    const payout=expected===null?null:policy===EXACT?expected:Math.floor(expected/UNIT_IQD)*UNIT_IQD;
    return Object.freeze({applies,valid:applies&&expected!==null,expected_iqd:expected,
      payout_iqd:payout,remainder_iqd:expected===null?null:expected-payout,
      requires_payout:payout!==null&&payout>0});
  }
  // The panel's switch for «بڕی گەڕێندراو» (ex_site_controls.refund_amount). Off: the refunded amount is not
  // shown and new orders follow the exact rule. The last answer is kept, so a page never opens with the wrong one.
  const SWITCH_KEY='proxo:refund-amount-off';
  let shown=true;
  try{shown=root.localStorage?.getItem(SWITCH_KEY)!=='1';}catch(_){}
  function refundsShown(){return shown;}
  function newOrderPolicy(){return shown?THOUSANDS:EXACT;}
  function setRefundsShown(on){
    if(!!on===shown)return false;
    shown=!!on;
    try{shown?root.localStorage?.removeItem(SWITCH_KEY):root.localStorage?.setItem(SWITCH_KEY,'1');}catch(_){}
    return true;
  }
  function forOrder(order){
    const o=order||{},p=plan(o.total,o.to_method,o.payout_policy);
    const hasSnapshot=[o.payout_settlement_id,o.payout_iqd,o.payout_rounding_iqd].some(v=>v!==null&&v!==undefined);
    if(hasSnapshot){
      const payout=amount(o.payout_iqd),remainder=amount(o.payout_rounding_iqd);
      // an amount refunded together with the approval is the part of the plan that was not sent
      const refund=p.valid&&payout!==null?p.payout_iqd-payout:null,credited=amount(o.shortfall_refunded_iqd)??0;
      const valid=p.valid&&UUID.test(String(o.payout_settlement_id||''))&&o.status==='پەسەندکرا'&&
        !o.balance_refunded_at&&!o.balance_refund_case_id&&remainder===p.remainder_iqd&&
        refund!==null&&refund>=0&&refund%UNIT_IQD===0&&(refund===0||credited>=remainder+refund);
      // everything that went back to the balance, later refunds included; the recipient has the rest
      const returned=valid?Math.min(p.expected_iqd,Math.max(remainder+refund,credited)):null;
      return Object.freeze({...p,valid,settled:valid,planned:false,legacy:false,has_settlement:true,
        payout_iqd:valid?payout:null,remainder_iqd:valid?remainder:null,
        approval_refund_iqd:valid?refund:null,returned_iqd:returned,
        requires_payout:valid&&payout>0,display_amount:valid?p.expected_iqd-returned:null});
    }
    if(p.applies&&!o.balance_refunded_at&&!o.balance_refund_case_id&&PENDING.has(o.status)){
      return Object.freeze({...p,settled:false,planned:true,legacy:false,has_settlement:false,returned_iqd:p.remainder_iqd,display_amount:p.payout_iqd});
    }
    // Never apply a new transfer rule retrospectively to completed or rejected orders.
    const original=amount(o.total,false);
    return Object.freeze({...p,valid:original!==null,settled:false,planned:false,legacy:true,has_settlement:false,
      payout_iqd:null,remainder_iqd:null,requires_payout:false,display_amount:original});
  }
  function canAttachReceipt(order){
    const o=order||{},p=forOrder(o);
    if(o.status!=='پەسەندکرا'||o.balance_refunded_at||o.balance_refund_case_id||!p.valid)return false;
    if(p.has_settlement){
      return p.settled&&p.requires_payout&&!o.payout_receipt_url&&
        amount(o.shortfall_refunded_iqd)===p.remainder_iqd+p.approval_refund_iqd;
    }
    return o.shortfall_refunded_iqd==null||amount(o.shortfall_refunded_iqd)===0;
  }
  const api=Object.freeze({plan,forOrder,canAttachReceipt,appliesTo,amount,UNIT_IQD,refundsShown,setRefundsShown,newOrderPolicy});
  root.ProxoPayoutRounding=api;
  if(typeof module==='object'&&module.exports)module.exports=api;
})(globalThis);
