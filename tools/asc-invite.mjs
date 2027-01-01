import fs from 'node:fs'; import crypto from 'node:crypto';
const [keyPath,keyId,issuerId]=process.argv.slice(2);
const KEY=fs.readFileSync(keyPath,'utf8'); const b64u=i=>Buffer.from(i).toString('base64url');
function jwt(){const n=Math.floor(Date.now()/1000);const h={alg:'ES256',kid:keyId,typ:'JWT'};const p={iss:issuerId,iat:n,exp:n+900,aud:'appstoreconnect-v1'};const i=`${b64u(JSON.stringify(h))}.${b64u(JSON.stringify(p))}`;return `${i}.${b64u(crypto.sign('sha256',Buffer.from(i),{key:KEY,dsaEncoding:'ieee-p1363'}))}`;}
async function api(m,p,b){const r=await fetch(`https://api.appstoreconnect.apple.com${p}`,{method:m,headers:{Authorization:`Bearer ${jwt()}`,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t}return {status:r.status,json:j};}
const me=await api('GET','/v1/users?limit=10'); console.log('users:', me.status, JSON.stringify(me.json?.data?.map(u=>u.attributes?.email || u.attributes?.username)));
const inv=await api('POST','/v1/userInvitations',{data:{type:'userInvitations',attributes:{email:'candicecianci@gmail.com',firstName:'Candice',lastName:'Cianci',roles:['DEVELOPER']}}});
console.log('invite:', inv.status, JSON.stringify(inv.json).slice(0,500));
