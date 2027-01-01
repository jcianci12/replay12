// TestFlight setup via App Store Connect API.
// Usage: node tools/asc-testflight.mjs <key.p8> <keyId> <issuerId> <command> [args]
// Commands:
//   groups
//   create-group <name>
//   testers
//   add-tester <groupId> <email>
//   add-build <groupId> <buildId>
//   builds
//   app
import fs from 'node:fs';
import crypto from 'node:crypto';

const [keyPath, keyId, issuerId, command, ...args] = process.argv.slice(2);
const KEY = fs.readFileSync(keyPath, 'utf8');
const APP_ID = '6854998013';
function b64url(input) {
  return Buffer.from(input).toString('base64url');
}
function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  const payload = { iss: issuerId, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = crypto.sign('sha256', Buffer.from(input), { key: KEY, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(sig)}`;
}
async function api(method, path, body) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

if (command === 'groups') {
  const r = await api('GET', `/v1/betaGroups?filter[app]=${APP_ID}`);
  console.log(JSON.stringify(r, null, 2).slice(0, 4000));
} else if (command === 'create-group') {
  const name = args[0] || 'Internal Testers';
  const r = await api('POST', '/v1/betaGroups', {
    data: {
      type: 'betaGroups',
      attributes: { name, isInternalGroup: true },
      relationships: { app: { data: { type: 'apps', id: APP_ID } } },
    },
  });
  console.log(JSON.stringify(r, null, 2).slice(0, 3000));
} else if (command === 'testers') {
  const r = await api('GET', `/v1/betaTesters?filter[app]=${APP_ID}&limit=50`);
  console.log(JSON.stringify(r, null, 2).slice(0, 4000));
} else if (command === 'add-tester') {
  const [groupId, email] = args;
  // Find existing beta tester by email; if missing, create one for the app.
  let testerId = null;
  const list = await api('GET', `/v1/betaTesters?filter[email]=${encodeURIComponent(email)}`);
  if (list.status === 200 && list.json?.data?.length) testerId = list.json.data[0].id;
  if (!testerId) {
    const create = await api('POST', '/v1/betaTesters', {
      data: {
        type: 'betaTesters',
        attributes: { email, firstName: 'Jon', lastName: 'Cianci' },
        relationships: { betaGroups: { data: [{ type: 'betaGroups', id: groupId }] } },
      },
    });
    console.log('create tester:', JSON.stringify(create, null, 2).slice(0, 1500));
    testerId = create.json?.data?.id;
  } else {
    const add = await api('POST', `/v1/betaGroups/${groupId}/relationships/betaTesters`, {
      data: [{ type: 'betaTesters', id: testerId }],
    });
    console.log('add tester:', add.status, JSON.stringify(add.json).slice(0, 500));
  }
} else if (command === 'add-build') {
  const [groupId, buildId] = args;
  const r = await api('POST', `/v1/betaGroups/${groupId}/relationships/builds`, {
    data: [{ type: 'builds', id: buildId }],
  });
  console.log('add build:', r.status, JSON.stringify(r.json).slice(0, 800));
} else if (command === 'builds') {
  const r = await api('GET', '/v1/builds?limit=10');
  console.log(
    JSON.stringify(
      {
        status: r.status,
        builds: r.json?.data?.map((b) => ({
          id: b.id,
          version: b.attributes?.version,
          processingState: b.attributes?.processingState,
          expired: b.attributes?.expired,
          uploadedDate: b.attributes?.uploadedDate,
        })),
      },
      null,
      2,
    ),
  );
} else if (command === 'app') {
  const r = await api('GET', `/v1/apps/${APP_ID}`);
  console.log(JSON.stringify(r, null, 2).slice(0, 2500));
} else {
  console.error('unknown command', command);
  process.exit(2);
}
