import request from 'supertest';
import app from '../src/app';
import { identityAdmin } from '../src/auth/authService';

let n = 0;
export const PASSWORD = 'Correct-Horse-9';

export function saId(seed: number): string {
  const base = `900101${String(5000 + (seed % 4000)).padStart(4, '0')}08`;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    let d = Number(base[11 - i]);
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return base + ((10 - (sum % 10)) % 10);
}

export async function account(tag: string, verified = true) {
  n += 1;
  const email = `${tag}-${n}-${Date.now()}@example.com`;
  const res = await request(app).post('/api/v1/auth/register').send({ email, password: PASSWORD, displayName: tag });
  if (res.status !== 201) throw new Error(`register failed ${res.status} ${JSON.stringify(res.body)}`);
  if (verified) await identityAdmin.updateUser(res.body.user.uid, { emailVerified: true });
  return {
    uid: res.body.user.uid as string,
    email,
    auth: { Authorization: `Bearer ${res.body.accessToken}` },
    refreshToken: res.body.refreshToken as string,
    seed: n,
  };
}

export async function passenger(tag = 'pax') {
  const a = await account(tag);
  const res = await request(app).post('/api/v1/users/register').set(a.auth).send({
    accountType: 'PASSENGER',
    firstName: 'Test',
    surname: 'Passenger',
    phone: `+2782${String(1000000 + a.seed).slice(-7)}`,
    email: a.email,
    termsAccepted: true,
    privacyAcknowledged: true,
    identity: { documentType: 'SA_ID', number: saId(a.seed) },
  });
  if (res.status !== 201) throw new Error(`profile failed ${res.status} ${JSON.stringify(res.body)}`);
  return a;
}
