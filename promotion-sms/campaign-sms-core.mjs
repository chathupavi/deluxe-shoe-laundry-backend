import { createHash } from 'node:crypto';
import { phoneKey, millis, eligible, active } from './engine.mjs';
export { phoneKey };
export const LIMIT = 100;
export const TTL = 30 * 60 * 1000;
export const templates = ['standard','loyalty','welcome','winback'];
export const hash = x => createHash('sha256').update(String(x)).digest('hex');
export const ledgerId = (id, phone) => hash(`${id}|${phone}`);
// Approved recipient numbers are supplied by the campaign operator from existing consent records.
export function approvedPhones(input) {
  if(typeof input !== 'string' || input.length > 100000) throw Error('Invalid approved recipient list');
  const tokens=input.trim().split(/[\s,;]+/).filter(Boolean);
  if(!tokens.length || tokens.length>5000) throw Error('Enter 1 to 5,000 approved mobile numbers');
  const phones=new Set();
  for(const value of tokens){const phone=phoneKey(value);if(!phone)throw Error('Approved list contains an invalid Sri Lankan mobile number');phones.add(phone);}
  return phones;
}
export function approvedPreview(j,phone) {
  return !!j && j.audienceSource === 'operator-approved-v2' && j.permissionConfirmed === true && phoneKey(phone) === phone && Array.isArray(j.recipients) && j.recipients.includes(phone);
}
export function usageFrom(d) {
  const count = d?.count ?? 0, lastAt = d?.lastAt == null ? 0 : millis(d.lastAt);
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isFinite(lastAt) || lastAt < 0) throw Error('Invalid usage record');
  return {count,lastAt,lastOrderId:d?.lastOrderId??null,redeemedMilestones:d?.redeemedMilestones??[]};
}
export function isSendable(p, now=Date.now()) {return !!p && !p.smsArchivedAt && !p.deletedAt && p.status !== 'deleted' && p.visibility !== 'staff' && active(p,now);}
export function canNotify(p, history, phone, usage, now=Date.now(), historyReady=true) {
  return isSendable(p,now) && (historyReady || ['all','targeted'].includes(p.audience)) && eligible(p,history,phone,now,usage);
}
const fields = ['title','audience','orderCountMode','reward','frequency','startsAt','endsAt','days','threshold','value','rewardServiceId','historyServiceId','targets','code','minBill','maxDiscount','visibility','requiredServiceId','maxUses'];
export function fingerprint(p){return hash(JSON.stringify((p.orderCountRule&&p.orderCountRule!=="minimum"?[...fields,"orderCountRule"]:fields).map(k=>p[k]??null)));}
const cash = v => `Rs ${Number(v).toLocaleString('en-LK',{maximumFractionDigits:2})}`;
const date = v => new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Colombo',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(v));
export function makeMessage(p, template, names) {
  if (!templates.includes(template)) throw Error('Invalid SMS template');
  const service = id => {const name=names.get(id);if(!name)throw Error('Promotion service is missing or ambiguous');return name;};
  let offer;
  switch(p.reward){
    case 'credit': offer=`${cash(p.value)} bill credit`; break;
    case 'fixed': offer=`${cash(p.value)} off your bill`; break;
    case 'percent': offer=`${p.value}% off your bill`; break;
    case 'freeService': offer=`one ${service(p.rewardServiceId)} free`; break;
    case 'servicePercent': offer=`${p.value}% off ${service(p.rewardServiceId)}`; break;
    case 'serviceFixed': offer=`${cash(p.value)} off ${service(p.rewardServiceId)}`; break;
    default: throw Error('Unsupported reward');
  }
  const intro = {standard:'Special offer',loyalty:'Thank you for choosing us',welcome:'Welcome to Deluxe',winback:'We would love to see you again'}[template];
  const terms = [];
  if(p.minBill>0)terms.push(`min bill ${cash(p.minBill)}`);
  if(p.maxDiscount>0)terms.push(`max discount ${cash(p.maxDiscount)}`);
  if(p.requiredServiceId)terms.push(`requires ${service(p.requiredServiceId)}`);
  if(p.code)terms.push(`code ${p.code}`);
  if(p.frequency==='once')terms.push('once per customer');
  if(p.audience==='orders'&&p.orderCountRule==='exact')terms.push(`Only order no. ${p.threshold}`);
  if(p.audience==='orders'&&p.orderCountRule==='every')terms.push(`Every ${p.threshold} orders`);
  else if(p.frequency==='repeat')terms.push('requalify after redemption');
  if(p.maxUses>0)terms.push('limited redemptions');
  const message=`Deluxe Shoe Laundry: ${intro}! ${offer}. Until ${date(p.endsAt)} SL time.${terms.length?' '+terms.join('; ')+'.':''} Subject to eligibility and availability.`;
  if(message.length>500)throw Error('SMS exceeds 500 characters; simplify campaign terms');
  return message;
}
const basic = new Set(Array.from('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà'));
const ext = new Set(Array.from('^{}\\[~]|€\f'));
export function segmentEstimate(s){let n=0;for(const c of s){if(basic.has(c))n++;else if(ext.has(c))n+=2;else return {encoding:'Unicode',units:s.length,segments:s.length<=70?1:Math.ceil(s.length/67)};}return {encoding:'GSM-7',units:n,segments:n<=160?1:Math.ceil(n/153)};}
