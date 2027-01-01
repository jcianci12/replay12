// App Store Connect API helper (ES256 JWT from the Team API key).
// Usage:
//   node tools/asc-setup.mjs <key.p8> <keyId> <issuerId> <command>
// Commands: list-bundle | create-bundle | list-apps | create-app | list-builds
import fs from 'node:fs';
import crypto from 'node:crypto';

const [keyPath, keyId, issuerId, command] = process.argv.slice(2);
if (!keyPath || !keyId || !issuerId || !command) {
  console.error('usage: asc-setup.mjs <key.p8> <keyId> <issuerId> <command>');
  process.exit(2);
}
const KEY = fs.readFileSync(keyPath, 'utf8');
const BUNDLE_ID = 'au.com.tekonline.replay12';
const APP_NAME = 'Replay 12';
const SKU = 'replay12';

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

async function ensureBundle() {
  const list = await api('GET', `/v1/bundleIds?filter[identifier]=${encodeURIComponent(BUNDLE_ID)}&limit=200`);
  console.log('list bundleIds:', list.status, JSON.stringify(list.json).slice(0, 500));
  const exact = list.status === 200 && list.json?.data?.find((d) => d.attributes?.identifier === BUNDLE_ID);
  if (exact) return exact.id;
  const team = process.argv[6]; // optional seedId
  const create = await api('POST', '/v1/bundleIds', {
    data: {
      type: 'bundleIds',
      attributes: { identifier: BUNDLE_ID, name: APP_NAME, platform: 'IOS', ...(team ? { seedId: team } : {}) },
    },
  });
  console.log('create bundleId:', create.status, JSON.stringify(create.json).slice(0, 800));
  return create.json?.data?.id;
}

async function ensureApp(bundleId) {
  const list = await api('GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE_ID)}&limit=5`);
  console.log('list apps:', list.status, JSON.stringify(list.json).slice(0, 700));
  if (list.status === 200 && list.json?.data?.length) return list.json.data[0].id;
  const create = await api('POST', '/v1/apps', {
    data: {
      type: 'apps',
      attributes: { bundleId: BUNDLE_ID, name: APP_NAME, primaryLocale: 'en-AU', sku: SKU },
      relationships: { bundleId: { data: { type: 'bundleIds', id: bundleId } } },
    },
  });
  console.log('create app:', create.status, JSON.stringify(create.json).slice(0, 900));
  return create.json?.data?.id;
}

if (command === 'list-bundle') {
  console.log(JSON.stringify((await api('GET', `/v1/bundleIds?filter[identifier]=${encodeURIComponent(BUNDLE_ID)}`)).json, null, 2));
} else if (command === 'create-bundle') {
  console.log('bundleId id:', await ensureBundle());
} else if (command === 'list-apps') {
  console.log(JSON.stringify((await api('GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE_ID)}`)).json, null, 2));
} else if (command === 'setup') {
  const team = process.argv[6];
  const bid = await ensureBundle();
  if (bid) console.log('app id:', await ensureApp(bid));
} else if (command === 'list-builds') {
  console.log(JSON.stringify((await api('GET', '/v1/builds?limit=5')).json, null, 2));
} else {
  console.error('unknown command', command);
  process.exit(2);
}
