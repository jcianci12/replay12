import fs from 'node:fs'; import crypto from 'node:crypto';
const [keyPath,keyId,issuerId,cmd,buildId]=process.argv.slice(2);
const KEY=fs.readFileSync(keyPath,'utf8'); const b64u=i=>Buffer.from(i).toString('base64url');
function jwt(){const n=Math.floor(Date.now()/1000);const h={alg:'ES256',kid:keyId,typ:'JWT'};const p={iss:issuerId,iat:n,exp:n+900,aud:'appstoreconnect-v1'};const i=`${b64u(JSON.stringify(h))}.${b64u(JSON.stringify(p))}`;return `${i}.${b64u(crypto.sign('sha256',Buffer.from(i),{key:KEY,dsaEncoding:'ieee-p1363'}))}`;}
async function api(m,p,b){const r=await fetch(`https://api.appstoreconnect.apple.com${p}`,{method:m,headers:{Authorization:`Bearer ${jwt()}`,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t}return {status:r.status,json:j};}
const GID='64893d7b-eec8-4c12-b6ea-40e0d9c99a97';
if(cmd==='build'){ const r=await api('GET',`/v1/builds/${buildId}`); console.log(JSON.stringify(r.json?.data?.attributes)); }
if(cmd==='compliance'){ const r=await api('PATCH',`/v1/builds/${buildId}`,{data:{type:'builds',id:buildId,attributes:{usesNonExemptEncryption:false}}}); console.log('patch', r.status, JSON.stringify(r.json).slice(0,400)); }
if(cmd==='add-group'){ const r=await api('POST',`/v1/betaGroups/${GID}/relationships/builds`,{data:[{type:'builds',id:buildId}]}); console.log('add', r.status, JSON.stringify(r.json).slice(0,200)); }
