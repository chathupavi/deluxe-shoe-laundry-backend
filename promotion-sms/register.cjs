const { timingSafeEqual } = require('node:crypto');
const validId=s=>typeof s==='string'&&/^[-\w]{1,100}$/.test(s);
module.exports=function register({app,db,admin,getAccessToken,sendSMS,newSmsTransactionId}){
  app.post('/api/sms/campaign',async(req,res)=>{
    const secret=process.env.PROMOTION_SMS_INTERNAL_SECRET||'';
    const received=req.get('authorization')||'';
    const expected=`Bearer ${secret}`;
    if(process.env.PROMOTION_SMS_ENABLED!=='true'||secret.length<32)return res.status(503).json({error:'Campaign SMS disabled'});
    if(Buffer.byteLength(received)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(received),Buffer.from(expected)))return res.status(401).json({error:'Unauthorized'});
    const {campaignId,previewId,index,action,testId,testReceived,phone}=req.body||{};
    if(action==='test')return sendTest({req,res,db,admin,getAccessToken,sendSMS,newSmsTransactionId,campaignId,previewId,testId,phone});
    if(!validId(campaignId)||!validId(previewId)||!Number.isInteger(index)||index<0||index>=100||!validId(testId)||testReceived!==true)return res.status(400).json({error:'Invalid request'});
    let ledger,transactionId,claimed=false;
    const timestamp=()=>admin.firestore.FieldValue.serverTimestamp();
    try{
      const {usageFrom,fingerprint,ledgerId,isSendable}=await import('./campaign-sms-core.mjs');
      const {acceptedTest}=await import('./campaign-sms-proof.mjs');
      const {previewKind,canDispatch}=await import('./campaign-sms-scope.mjs');
      const ref=db.collection('promotions').doc(campaignId);
      const testRef=ref.collection('smsPreviews').doc(previewId).collection('smsTests').doc(testId);
      const claim=await db.runTransaction(async tx=>{
        const [pSnap,jSnap,tSnap]=await Promise.all([tx.get(ref),tx.get(ref.collection('smsPreviews').doc(previewId)),tx.get(testRef)]);
        const p=pSnap.data(),j=jSnap.data(),now=Date.now();
        if(!j||j.expiresAt<=now||!isSendable(p,now)||j.fingerprint!==fingerprint(p))return {status:'blocked',error:'Campaign changed, expired or paused; create a fresh preview.'};
        if(!acceptedTest(j,tSnap.data()))return {status:'blocked',error:'An accepted test of this exact preview is required.'};
        const phone=j.recipients?.[index],kind=previewKind(j,phone);if(!kind||typeof j.message!=='string'||j.message.length>500)return {status:'blocked',error:'Invalid preview recipient'};
        const attempt=ref.collection('smsAttempts').doc(ledgerId(campaignId,phone));
        const old=await tx.get(attempt);
        const [usage,h]=kind==='custom'?[null,null]:await Promise.all([tx.get(ref.collection('customers').doc(phone)),tx.get(db.collection('orders').where('mobileNumberNormalized','==',phone).limit(1001))]);
        if(old.exists){const d=old.data();return {status:d.status,id:d.transactionId,duplicate:true};}
        const history=h?.docs.map(d=>({...d.data(),__orderId:d.id}))??[];
        if(!canDispatch({campaign:p,kind,history,phone,usage:kind==='eligible'?usageFrom(usage.data()):{},now,historyReady:process.env.PROMOTION_HISTORY_READY==='true'}))return {status:'skipped',error:'Recipient no longer matches the approved audience policy.'};
        const id=String(newSmsTransactionId());
        tx.create(attempt,{status:'sending',transactionId:id,previewId,testId,testReceived:true,recipient:phone,audienceScope:j.audienceScope??'eligible',recipientKind:kind,template:j.template,createdAt:timestamp(),updatedAt:timestamp()});
        return {status:'claimed',attempt,phone,kind,message:j.message,id};
      });
      if(claim.status!=='claimed')return res.status(claim.status==='blocked'?409:200).json({status:claim.status,id:claim.id??null,error:claim.error??null});
      ledger=claim.attempt;transactionId=claim.id;claimed=true;
      const token=await getAccessToken(process.env.ESMS_USER_NAME,process.env.ESMS_PASSWORD);
      // Recheck immediately before dispatch, after token acquisition.
      const p=await ref.get();
      const j=(await ref.collection('smsPreviews').doc(previewId).get()).data();
      if(!acceptedTest(j,(await testRef.get()).data())||previewKind(j,claim.phone)!==claim.kind||j.message!==claim.message||!isSendable(p.data())||!j||j.expiresAt<=Date.now()||fingerprint(p.data())!==j.fingerprint){await ledger.update({status:'failed',code:'PRE_SEND_CHECK',updatedAt:timestamp()});return res.json({status:'failed',id:transactionId,error:'Approved preview or campaign changed before sending.'});}
      const result=await sendSMS(token,[claim.phone.slice(3)],claim.message,'DELUXESHOE',Number(transactionId));
      const campaignRef=result.data?.campaignId??result.campaignId;
      await ledger.update({status:'accepted',providerCampaignId:typeof campaignRef==='string'||typeof campaignRef==='number'?String(campaignRef):null,updatedAt:timestamp()});
      return res.json({status:'accepted',id:transactionId});
    }catch(e){
      const status=claimed?(e.outcome==='failed'?'failed':'unknown'):'unknown';
      if(ledger)try{await ledger.update({status,code:e.smsCode||'INTERNAL',updatedAt:timestamp()});}catch{ /* sending remains locked; reconcile manually */ }
      console.warn('Campaign SMS error',{status,transactionId,code:e.smsCode||'INTERNAL'});
      return res.status(502).json({status,id:transactionId??null,error:status==='failed'?'Provider rejected request or login failed.':'Acceptance unconfirmed; do not resend automatically.'});
    }
  });
};

// Test sends have their own ledger; never write to smsAttempts or promotion usage.
async function sendTest({res,db,admin,getAccessToken,sendSMS,newSmsTransactionId,campaignId,previewId,testId,phone}){
  if(!validId(campaignId)||!validId(previewId)||!validId(testId))return res.status(400).json({error:'Invalid test request'});
  let ledger,id,claimed=false;
  const stamp=()=>admin.firestore.FieldValue.serverTimestamp();
  try{
    const {phoneKey,hash}=await import('./campaign-sms-core.mjs');
    const {testablePreview,MAX_TEST_ATTEMPTS}=await import('./campaign-sms-proof.mjs');
    const mobile=phoneKey(phone);
    if(!mobile||mobile!==phone)return res.status(400).json({error:'Invalid test mobile'});
    const ref=db.collection('promotions').doc(campaignId),jobRef=ref.collection('smsPreviews').doc(previewId);
    ledger=jobRef.collection('smsTests').doc(testId);
    const claim=await db.runTransaction(async tx=>{
      const [pSnap,jSnap,tSnap]=await Promise.all([tx.get(ref),tx.get(jobRef),tx.get(ledger)]);
      const j=jSnap.data(),p=pSnap.data();
      if(tSnap.exists){const t=tSnap.data();return t.phone===mobile?{status:t.status,id:t.transactionId}:{status:'blocked',error:'Test reference already belongs to another number.'};}
      if(!testablePreview(p,j))return {status:'blocked',error:'Campaign or preview changed or expired.'};
      const n=j.testAttempts??0;
      if(!Number.isSafeInteger(n)||n<0||n>=MAX_TEST_ATTEMPTS)return {status:'blocked',error:'Test attempt limit reached. Reconcile previous attempts before generating a new preview.'};
      const transactionId=String(newSmsTransactionId());
      tx.create(ledger,{status:'sending',transactionId,phone:mobile,owner:j.owner,fingerprint:j.fingerprint,messageHash:hash(j.message),createdAt:stamp(),updatedAt:stamp()});
      tx.update(jobRef,{testAttempts:n+1});
      return {status:'claimed',id:transactionId,message:j.message,fingerprint:j.fingerprint};
    });
    if(claim.status!=='claimed')return res.status(claim.status==='blocked'?409:200).json({status:claim.status,id:claim.id??null,error:claim.error??null});
    claimed=true;id=claim.id;
    const token=await getAccessToken(process.env.ESMS_USER_NAME,process.env.ESMS_PASSWORD);
    const [pSnap,jSnap]=await Promise.all([ref.get(),jobRef.get()]);
    const j=jSnap.data();
    if(!testablePreview(pSnap.data(),j)||j.message!==claim.message||j.fingerprint!==claim.fingerprint){await ledger.update({status:'failed',code:'PRE_SEND_CHECK',updatedAt:stamp()});return res.status(409).json({status:'failed',id,error:'Campaign or message changed before test send.'});}
    const result=await sendSMS(token,[mobile.slice(3)],claim.message,'DELUXESHOE',Number(id));
    const campaignRef=result.data?.campaignId??result.campaignId;
    await ledger.update({status:'accepted',providerCampaignId:typeof campaignRef==='string'||typeof campaignRef==='number'?String(campaignRef):null,updatedAt:stamp()});
    return res.json({status:'accepted',id});
  }catch(e){
    const status=claimed&&e.outcome==='failed'?'failed':'unknown';
    if(claimed&&ledger)try{await ledger.update({status,code:e.smsCode||'INTERNAL',updatedAt:stamp()});}catch{/* reconcile locked attempt */}
    console.warn('Campaign test SMS error',{status,transactionId:id,code:e.smsCode||'INTERNAL'});
    return res.status(502).json({status,id:id??null,error:status==='failed'?'Test SMS rejected or login failed.':'Test acceptance unconfirmed. Check status before retrying.'});
  }
}
