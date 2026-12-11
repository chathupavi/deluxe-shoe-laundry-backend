import { phoneKey, approvedPreview, canNotify, isSendable } from './campaign-sms-core.mjs';
export const SCOPES=['eligible','allKnown','eligiblePlusCustom','allKnownPlusCustom','custom'];
export function validScope(scope){return SCOPES.includes(scope);}
export function isCustom(scope){return ['eligiblePlusCustom','allKnownPlusCustom','custom'].includes(scope);}
export function broader(scope){return scope!=='eligible';}
export function audienceKind(scope,custom,phone){
  if(!validScope(scope))return null;
  if(isCustom(scope)&&custom.includes(phone))return 'custom';
  if(scope==='custom')return null;
  return ['allKnown','allKnownPlusCustom'].includes(scope)?'known':'eligible';
}
export function previewKind(j,phone){
  if(!approvedPreview(j,phone))return null;
  // Legacy previews retain the original eligibility-only behavior.
  if(j.audienceScope===undefined)return 'eligible';
  if(!validScope(j.audienceScope)||!Array.isArray(j.customRecipients)||j.customRecipients.length>100||j.customRecipients.some(x=>phoneKey(x)!==x||!j.recipients.includes(x)))return null;
  return audienceKind(j.audienceScope,j.customRecipients,phone);
}
export function canDispatch({campaign,kind,history,phone,usage,now=Date.now(),historyReady}){
  if(!isSendable(campaign,now)||phoneKey(phone)!==phone)return false;
  if(kind==='custom')return true; // explicit operator-approved external number; no reward entitlement
  if(!Array.isArray(history)||!history.length||history.length>1000)return false;
  // Existing stored identity must match the normalized number for every retrieved order.
  if(history.some(o=>o.mobileNumberNormalized!==phone||(o.mobileNumber!=null&&phoneKey(o.mobileNumber)!==phone)))return false;
  return kind==='known'||(kind==='eligible'&&canNotify(campaign,history,phone,usage,now,historyReady));
}
