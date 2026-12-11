import { hash, phoneKey, fingerprint, isSendable } from './campaign-sms-core.mjs';
export const MAX_TEST_ATTEMPTS = 3;
export function testablePreview(p,j,now=Date.now()) {
  return !!j && typeof j.owner==='string' && !!j.owner && j.audienceSource==='operator-approved-v2' && j.permissionConfirmed===true && Array.isArray(j.recipients) && j.recipients.length>0 && j.expiresAt>now && isSendable(p,now) && j.fingerprint===fingerprint(p) && typeof j.message==='string' && !!j.message.trim() && j.message.length<=500;
}
export function acceptedTest(j,t) {
  return !!j && !!t && typeof j.message==='string' && typeof j.owner==='string' && !!j.owner && t.status==='accepted' && t.owner===j.owner && t.fingerprint===j.fingerprint && t.messageHash===hash(j.message) && typeof t.phone==='string' && phoneKey(t.phone)===t.phone;
}
