import fs from 'node:fs'; import crypto from 'node:crypto';
const [keyPath,keyId,issuerId]=process.argv.slice(2);
const KEY=fs.readFileSync(keyPath,'utf8'); const b64u=i=>Buffer.from(i).toString('base64url');
function jwt(){const n=Math.floor(Date.now()/1000);const h={alg:'ES256',kid:keyId,typ:'JWT'};const p={iss:issuerId,iat:n,exp:n+900,aud:'appstoreconnect-v1'};const i=`${b64u(JSON.stringify(h))}.${b64u(JSON.stringify(p))}`;return `${i}.${b64u(crypto.sign('sha256',Buffer.from(i),{key:KEY,dsaEncoding:'ieee-p1363'}))}`;}
const r = await fetch('https://api.appstoreconnect.apple.com/v1/devices?fields[devices]=name,deviceClass,model,osVersion,status,udid&limit=50',{headers:{Authorization:`Bearer ${jwt()}`}});
const j = await r.json();
for (const d of (j.data||[])) { const a=d.attributes; console.log(`${a.deviceClass}\t${a.name}\t${a.model}\tos ${a.osVersion}\t${a.status}`); }
console.log('total', j.meta?.paging?.total ?? (j.data||[]).length);
