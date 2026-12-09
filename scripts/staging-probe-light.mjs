import fs from 'node:fs';

const GATE0 = 'C:/egb/gate0';
const env = Object.fromEntries(
  fs
    .readFileSync('C:/egb/elite-go-web-hosting/.env.e2e', 'utf8')
    .split(/\r?\n/)
    .map((l) => {
      const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
      return m ? [m[1], m[2].replace(/^["']|["']$/g, '')] : null;
    })
    .filter(Boolean)
);
const admin = JSON.parse(fs.readFileSync(`${GATE0}/HOSTING_ADMIN_LOGIN.json`, 'utf8'));
const driver = JSON.parse(fs.readFileSync(`${GATE0}/STAGING_DRIVER_CREDENTIALS.txt`, 'utf8'));

async function signIn(email, password) {
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.VITE_FIREBASE_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || String(r.status));
  return j.idToken;
}

async function call(token, route) {
  const r = await fetch(`https://elite-go-api-spark.onrender.com/api/v1${route}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const t = await r.text();
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    j = { raw: t.slice(0, 300) };
  }
  return { status: r.status, j, quota: /RESOURCE_EXHAUSTED|FIRESTORE_QUOTA/i.test(t) };
}

const adm = await signIn(admin.email, admin.password);
const drv = await signIn(driver.email, driver.password);

for (const [who, token, route] of [
  ['admin', adm, '/taxi/commercial'],
  ['admin', adm, '/taxi/admin/subscriptions/desk-report'],
  ['driver', drv, '/taxi/membership/architecture'],
  ['driver', drv, '/taxi/commercial'],
]) {
  const out = await call(token, route);
  console.log(
    JSON.stringify({
      who,
      route,
      status: out.status,
      code: out.j.code || null,
      error: String(out.j.error || out.j.message || '').slice(0, 200),
      quota: out.quota,
    })
  );
  if (out.quota) {
    console.log('STOP_QUOTA');
    process.exit(2);
  }
}
