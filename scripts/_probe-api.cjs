const { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv, emulatorAuthSignInUrl } = require('./_emulatorOnlyGuard.cjs');
assertEmulatorOnlyProbe({ api: process.env.API });
const API = process.env.API || 'http://127.0.0.1:3001/api/v1';
const KEY = requireWebApiKeyFromEnv();
async function sign(e,p){
  const r=await fetch(emulatorAuthSignInUrl(KEY),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e,password:p,returnSecureToken:true})});
  const j=await r.json();
  return j.idToken;
}
async function api(m,p,t,b){
  const r=await fetch(API+p,{method:m,headers:{Authorization:'Bearer '+t,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});
  let j; try{j=await r.json()}catch{j={}}
  return {status:r.status,json:j};
}
(async()=>{
  const p=await sign('theelitecrew911@gmail.com.test','Innocent@12');
  const d=await sign('sogoniinnocent2@gmail.com','Innocent@12');
  const hb=await api('POST','/driver/heartbeat',d,{latitude:-25.6717,longitude:27.242,locationUpdatedAt:Date.now(),isOnline:true,matchingLatitude:-26.1076,matchingLongitude:28.0567});
  const trip=await api('GET','/trips/9A9Qm9I7cKl8YsEyaL2J',p);
  const offers=await api('GET','/driver/offers',d);
  console.log(JSON.stringify({hb, tripStatus:trip.json?.status, tripHttp:trip.status, offersHttp:offers.status, offerCount:offers.json?.offers?.length, offersErr:offers.json?.error},null,2));
})().catch(e=>{console.error(e);process.exit(1)});
