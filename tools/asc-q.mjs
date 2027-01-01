import fs from 'node:fs'; import crypto from 'node:crypto';
const [keyPath,keyId,issuerId,cmd]=process.argv.slice(2);
const KEY=fs.readFileSync(keyPath,'utf8');
const b64u=i=>Buffer.from(i).toString('base64url');
function jwt(){const n=Math.floor(Date.now()/1000);const h={alg:'ES256',kid:keyId,typ:'JWT'};const p={iss:issuerId,iat:n,exp:n+900,aud:'appstoreconnect-v1'};const i=`${b64u(JSON.stringify(h))}.${b64u(JSON.stringify(p))}`;return `${i}.${b64u(crypto.sign('sha256',Buffer.from(i),{key:KEY,dsaEncoding:'ieee-p1363'}))}`;}
async function api(m,p,b){const r=await fetch(`https://api.appstoreconnect.apple.com${p}`,{method:m,headers:{Authorization:`Bearer ${jwt()}`,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t}return {status:r.status,json:j};}
const GID='64893d7b-eec8-4c12-b6ea-40e0d9c99a97';
if(cmd==='group-builds'){const r=await api('GET',`/v1/betaGroups/${GID}/builds`);console.log(r.status, JSON.stringify(r.json).slice(0,1200));}
if(cmd==='group-testers'){const r=await api('GET',`/v1/betaGroups/${GID}/betaTesters`);console.log(r.status, JSON.stringify(r.json).slice(0,1500));}
if(cmd==='build-detail'){const r=await api('GET',`/v1/builds/e6bb3bf0-8a3f-4cdb-8089-d34b15b8f9d5`);console.log(r.status, JSON.stringify(r.json).slice(0,1200));}
