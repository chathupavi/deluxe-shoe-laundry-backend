// Pure business logic. Amounts are LKR at the Firestore boundary; calculations use cents.
export const money = n => typeof n === 'number' || (typeof n === 'string' && n.trim()) ? Math.round(Number(n)*100) : NaN;
export const phoneKey = value => {
  const s=String(value??'').replace(/[\s()-]/g,'');
  const m=s.match(/^(?:0|\+94|0094|94)?(7\d{8})$/);
  return m ? `+94${m[1]}` : null;
};
export const millis = v => v?.toMillis ? v.toMillis() : typeof v==='number' ? v : v ? Date.parse(v) : NaN;
const number = (v, min, max) => { if(v===''||v==null||!Number.isFinite(Number(v))||Number(v)<min||Number(v)>max) throw new Error('Invalid numeric value'); return Number(v); };
const oneOf=(v, choices)=>{if(!choices.includes(v))throw new Error('Invalid option');return v;};
export function validate(p){
  const title=String(p.title??'').trim().slice(0,100); if(!title) throw new Error('Title required');
  const audience=oneOf(p.audience,['all','orders','spend','serviceHistory','new','returning','inactive','targeted']);
  const orderCountMode=oneOf(p.orderCountMode??'completed',['completed','submitted']);
  const orderCountRule=oneOf(p.orderCountRule??'minimum',['minimum','exact','every']);
  if(orderCountRule!=='minimum' && audience!=='orders')throw new Error('Order milestones require order-count audience');
  const reward=oneOf(p.reward,['fixed','percent','credit','freeService','servicePercent','serviceFixed']);
  const frequency=oneOf(p.frequency,['once','unlimited','repeat']);
  if(frequency==='repeat' && audience!=='orders')throw new Error('Repeat is supported only for order-count rewards');
  if(frequency==='unlimited' && ['orders','spend','serviceHistory','new','returning','inactive'].includes(audience))throw new Error('Use once or repeat for historical rewards');
  const startsAt=millis(p.startsAt),endsAt=millis(p.endsAt); if(!Number.isFinite(startsAt)||!Number.isFinite(endsAt)||endsAt<=startsAt)throw new Error('Invalid validity period');
  const days=number(p.days,0,36500), threshold=number(p.threshold,0,1e9), value=number(p.value,0,1e7);
  if(['orders','serviceHistory'].includes(audience)&&(!Number.isInteger(threshold)||threshold<1))throw new Error('Positive whole-number count required');
  if(orderCountRule!=='minimum' && (days!==0 || orderCountMode!=='submitted' || frequency!==(orderCountRule==='exact'?'once':'repeat')))throw new Error('Milestones require lifetime submitted orders and the matching redemption frequency');
  if(!Number.isInteger(days))throw new Error('Whole-number days required');
  if(audience==='inactive'&&threshold<1)throw new Error('Inactive days required');
  if(audience==='spend'&&threshold<=0)throw new Error('Positive spend required');
  if(['percent','servicePercent'].includes(reward)&&(value<=0||value>100))throw new Error('Percentage must be 1–100');
  if(reward!=='freeService'&&value<=0)throw new Error('Reward value must be positive');
  const rewardServiceId=String(p.rewardServiceId??'').trim(), historyServiceId=String(p.historyServiceId??'').trim();
  if(['freeService','servicePercent','serviceFixed'].includes(reward)&&!rewardServiceId)throw new Error('Reward service ID required');
  if(audience==='serviceHistory'&&!historyServiceId)throw new Error('Historical service ID required');
  const targets=[...new Set(String(p.targets??'').split(/[\n,;]+/).map(phoneKey).filter(Boolean))];
  if(audience==='targeted'&&!targets.length)throw new Error('At least one valid mobile number required');
  if(targets.length>1000)throw new Error('Target list exceeds 1,000 numbers');
  const code=String(p.code??'').trim().toUpperCase().slice(0,40);
  const maxUses=number(p.maxUses,0,1e7); if(!Number.isInteger(maxUses))throw new Error('Whole-number usage limit required');
  return {title,description:String(p.description??'').trim().slice(0,1000),audience,orderCountMode,orderCountRule,reward,frequency,startsAt,endsAt,days,threshold,value,rewardServiceId,historyServiceId,targets,code,minBill:number(p.minBill,0,1e7),maxDiscount:number(p.maxDiscount,0,1e7),visibility:oneOf(p.visibility,['public','eligible','staff']),requiredServiceId:String(p.requiredServiceId??'').trim(),maxUses};
}
// Adapter: confirm actual completion timestamp & service line schema before rollout.
export const completedDate=o=>millis(o.completedAt??o.timestamp);
export function effectiveBase(o){return o.priceAdjustedTotal??o.priceFinalTotal;}
export function paidBase(o){return o.pricePayableTotal??effectiveBase(o);}
export function serviceLines(o){
  if(!Array.isArray(o.servicesRequested))return [];
  return o.servicesRequested.flatMap(x=>{
    if(!x||typeof x.serviceId!=='string'||!x.serviceId)return [];
    const cents=money(x.priceAfterDiscount??x.price);
    return Number.isSafeInteger(cents)&&cents>=0?[{id:x.serviceId,cents}]:[];
  });
}
const normalizedStatus=o=>String(o.status??'').trim().toLowerCase();
export const isCompletedOrder=o=>['completed','delivered'].includes(normalizedStatus(o));
export const isSubmittedOrder=o=>['pending','ongoing','wait for review','completed','delivered'].includes(normalizedStatus(o));
export function profile(orders,now=Date.now()){
  const completed=orders.filter(isCompletedOrder);
  const dated=completed.filter(o=>Number.isFinite(completedDate(o))&&completedDate(o)<=now);
  return {completed,dated,last:dated.reduce((a,o)=>Math.max(a,completedDate(o)),0),unknownDates:completed.length-dated.length};
}
// Milestones count individual valid submitted order documents, not invoices.
export const milestoneRule=p=>p.audience==='orders' && ['exact','every'].includes(p.orderCountRule);
const orderKey=o=>String(o.__orderId??o.__simulationDocumentId??o.orderId??'');
// Fail closed on missing/duplicate IDs or dates for an ordinal calculation.
export function milestonePosition(history,now=Date.now(),current=null){
  const rows=history.filter(isSubmittedOrder);
  const seen=new Set();
  for(const o of rows){const k=orderKey(o),t=millis(o.timestamp);if(!k||seen.has(k)||!Number.isFinite(t)||t<0||t>now)return null;seen.add(k);}
  if(!current)return rows.length+1;
  const k=orderKey(current),t=millis(current.timestamp);
  if(!k||seen.has(k)||!isSubmittedOrder(current)||!Number.isFinite(t)||t<0||t>now)return null;
  return 1+rows.filter(o=>{const ot=millis(o.timestamp);return ot<t||(ot===t&&orderKey(o)<k);}).length;
}
export function milestoneEligible(p,position,usage={}){
  if(!milestoneRule(p)||!Number.isSafeInteger(position)||position<1||!Number.isSafeInteger(p.threshold)||p.threshold<1||p.days!==0||p.orderCountMode!=='submitted')return false;
  const count=usage.count??0, claimed=usage.redeemedMilestones??[];
  if(!Number.isSafeInteger(count)||count<0||!Array.isArray(claimed)||claimed.length!==count||new Set(claimed).size!==claimed.length||claimed.some(n=>!Number.isSafeInteger(n)||n<1))return false;
  if(p.orderCountRule==='exact')return p.frequency==='once'&&count===0&&position===p.threshold;
  return p.frequency==='repeat'&&position%p.threshold===0&&!claimed.includes(position);
}
// One shared qualification rule for simulation, quote and settlement.
export function qualifyingOrders(p,orders,now=Date.now(),usage={}){
  if(milestoneRule(p))return orders.filter(o=>isSubmittedOrder(o)&&Number.isFinite(millis(o.timestamp))&&millis(o.timestamp)<=now);
  const submitted=p.audience==='orders'&&p.orderCountMode==='submitted';
  const dateOf=submitted?o=>millis(o.timestamp):completedDate;
  const accepts=submitted?isSubmittedOrder:isCompletedOrder;
  const lower=Math.max(p.days?now-p.days*86400000:0,p.frequency==='repeat'?(usage.lastAt??0):0);
  return orders.filter(o=>{
    if(!accepts(o))return false;
    const t=dateOf(o);
    return Number.isFinite(t)&&t>=lower&&t<=now&&
      (p.frequency!=='repeat'||(t>(usage.lastAt??0)&&(!usage.lastOrderId||o.__orderId!==usage.lastOrderId)));
  });
}
export function eligible(p,orders,phone,now=Date.now(),usage={},currentOrder=null){
  if(!phone)return false;
  if(milestoneRule(p)){
    if(currentOrder && millis(currentOrder.timestamp)<millis(p.startsAt))return false;
    return milestoneEligible(p,milestonePosition(orders,now,currentOrder),usage);
  }
  if(p.frequency==='once'&&(usage.count??0)>0)return false;
  const h=profile(orders,now);
  const valid=qualifyingOrders(p,orders,now,usage);
  switch(p.audience){
    case 'all':return true;
    case 'targeted':return p.targets.includes(phone);
    case 'new':return h.completed.length===0;
    case 'returning':return valid.length>0;
    case 'orders':return valid.length>=p.threshold;
    case 'spend':return valid.reduce((s,o)=>s+Math.max(0,money(paidBase(o))||0),0)>=money(p.threshold);
    case 'serviceHistory':return valid.reduce((s,o)=>s+serviceLines(o).filter(l=>l.id===p.historyServiceId).length,0)>=p.threshold;
    case 'inactive':return h.unknownDates===0&&h.last>0&&now-h.last>=p.threshold*86400000;
    default:return false;
  }
}
export function discount(p,order,code=''){
  const base=money(effectiveBase(order));if(!Number.isSafeInteger(base)||base<0)throw new Error('Order total missing or invalid');
  if(base<money(p.minBill)||p.code&&p.code!==String(code).trim().toUpperCase())return 0;
  const lines=serviceLines(order); if(p.requiredServiceId&&!lines.some(l=>l.id===p.requiredServiceId))return 0;
  const matching=lines.filter(l=>l.id===p.rewardServiceId).map(l=>l.cents);
  const scoped=matching.reduce((a,b)=>a+b,0); let cut=0;
  switch(p.reward){
    case 'fixed':case 'credit':cut=money(p.value);break;
    case 'percent':cut=Math.round(base*p.value/100);break;
    case 'freeService':cut=Math.max(0,...matching);break; // one highest-price matching line
    case 'servicePercent':cut=Math.round(scoped*p.value/100);break;
    case 'serviceFixed':cut=Math.min(scoped,money(p.value));break;
  }
  return Math.max(0,Math.min(base,cut,p.maxDiscount?money(p.maxDiscount):Infinity));
}
export const active=(p,now=Date.now())=>p.status==='active'&&p.startsAt<=now&&now<p.endsAt&&(!p.maxUses||(p.redemptions??0)<p.maxUses);
export function simulate(p,orders,now=Date.now()){
  const groups=new Map();let invalidMobileOrders=0,proxyDateOrders=0,unknownDates=0;
  const submitted=p.audience==='orders'&&p.orderCountMode==='submitted';
  const dateOf=submitted?o=>millis(o.timestamp):completedDate;
  const accepts=submitted?isSubmittedOrder:isCompletedOrder;
  for(const o of orders){
    const k=phoneKey(o.mobileNumber);
    if(!k){invalidMobileOrders++;continue;}
    if(!groups.has(k))groups.set(k,[]);
    groups.get(k).push(o);
    if(accepts(o)){
      if(!submitted&&!o.completedAt&&Number.isFinite(dateOf(o)))proxyDateOrders++;
      if(!Number.isFinite(dateOf(o)))unknownDates++;
    }
  }
  const rows=[];
  for(const [mobile,history] of groups){
    const h=profile(history,now);
    if(!eligible(p,history,mobile,now))continue;
    const qualified=qualifyingOrders(p,history,now);
    const latest=[...history].sort((a,b)=>(millis(b.timestamp)||0)-(millis(a.timestamp)||0))[0];
    const last=p.audience==='orders'?qualified.reduce((m,o)=>Math.max(m,dateOf(o)),0):h.last;
    rows.push({mobile,name:String(latest?.customerName??''),completed:h.completed.length,
      qualifyingOrders:qualified.length,spend:h.completed.reduce((s,o)=>s+Math.max(0,money(paidBase(o))||0),0)/100,
      lastOrder:last?new Date(last).toISOString():null});
  }
  rows.sort((a,b)=>(p.audience==='orders'?b.qualifyingOrders-a.qualifyingOrders:b.completed-a.completed)||a.mobile.localeCompare(b.mobile));
  return {knownCustomers:groups.size,eligibleCustomers:rows.length,invalidMobileOrders,proxyDateOrders,unknownDates,orderCountMode:submitted?'submitted':'completed',rows:rows.slice(0,500),truncated:rows.length>500};
}
