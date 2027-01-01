import fs from 'node:fs'; import crypto from 'node:crypto';
const [keyPath,keyId,issuerId]=process.argv.slice(2);
const KEY=fs.readFileSync(keyPath,'utf8'); const b64u=i=>Buffer.from(i).toString('base64url');
function jwt(){const n=Math.floor(Date.now()/1000);const h={alg:'ES256',kid:keyId,typ:'JWT'};const p={iss:issuerId,iat:n,exp:n+900,aud:'appstoreconnect-v1'};const i=`${b64u(JSON.stringify(h))}.${b64u(JSON.stringify(p))}`;return `${i}.${b64u(crypto.sign('sha256',Buffer.from(i),{key:KEY,dsaEncoding:'ieee-p1363'}))}`;}
async function api(m,p){const r=await fetch(`https://api.appstoreconnect.apple.com${p}`,{headers:{Authorization:`Bearer ${jwt()}`}});const t=await r.text();try{return JSON.parse(t)}catch{return t}}
const u = await api('GET','/v1/users?limit=20');
console.log('users:', (u.data||[]).map(x=>({email:x.attributes?.email, username:x.attributes?.username, name:`${x.attributes?.firstName} ${x.attributes?.lastName}`, roles:x.attributes?.roles, state:x.attributes?.state})));
const inv = await api('GET','/v1/userInvitations?filter[email]=candicecianci@gmail.com');
console.log('inv:', JSON.stringify(inv).slice(0,800));
