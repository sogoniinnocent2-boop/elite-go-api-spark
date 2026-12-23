const { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv, emulatorAuthSignInUrl } = require('./_emulatorOnlyGuard.cjs');
assertEmulatorOnlyProbe({ api: process.env.API });
const API = process.env.API || 'http://127.0.0.1:3001/api/v1';
const KEY = requireWebApiKeyFromEnv();

async function signInPassword(email, password) {
  const r = await fetch(emulatorAuthSignInUrl(KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const j = await r.json();
  if (!j.idToken) throw new Error(JSON.stringify(j));
  return j.idToken;
}

async function api(method, pathSuffix, token, body) {
  const r = await fetch(`${API}${pathSuffix}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}

function driverCount(json) {
  if (Array.isArray(json)) return json.length;
  if (typeof json?.count === 'number') return json.count;
  if (Array.isArray(json?.drivers)) return json.drivers.length;
  if (Array.isArray(json?.nearbyDrivers)) return json.nearbyDrivers.length;
  return null;
}

(async () => {
  const pToken = await signInPassword('theelitecrew911@gmail.com.test', 'Innocent@12');
  const dToken = await signInPassword('sogoniinnocent2@gmail.com', 'Innocent@12');
  const hb = await api('POST', '/driver/heartbeat', dToken, {
    latitude: -25.6717,
    longitude: 27.242,
    locationUpdatedAt: Date.now(),
    isOnline: true,
    accuracyMeters: 12,
    matchingLatitude: -26.1076,
    matchingLongitude: 28.0567,
  });
  const sand = await api('GET', '/passenger/nearby-drivers?lat=-26.1076&lng=28.0567', pToken);
  const rust = await api('GET', '/passenger/nearby-drivers?lat=-25.6717&lng=27.242', pToken);
  const sandCount = driverCount(sand.json);
  const rustCount = driverCount(rust.json);
  const hubIgnored =
    sand.status === 200 &&
    rust.status === 200 &&
    sandCount === 0 &&
    rustCount === 1;
  console.log(
    JSON.stringify(
      {
        heartbeatHttp: hb.status,
        sandton: { http: sand.status, count: sandCount, hubIgnoredExpected: 0 },
        rustenburg: { http: rust.status, count: rustCount, expected: 1 },
        hubIgnored,
      },
      null,
      2,
    ),
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});