/**
 * Live EMULATOR pilot verification sequence (PowerShell-friendly).
 *
 * Prerequisites:
 * - API running against Auth + Firestore emulators (USE_EMULATOR=true)
 * - Do NOT reset booking baselines; do NOT deploy firestore.rules
 *
 * Usage (from elite-go-api root, with API on :5001 or set API_BASE):
 *   npx ts-node scripts/pilot-admin-verify.ts
 *
 * Or call the curl steps below manually in PowerShell.
 *
 * Passenger uid from baseline: FVc4S3AiLJlqgfbPDL4grEA6bTwk
 * School contract: sct_920e47db266c8f55 / Boitekong Secondary
 */

const API = process.env.API_BASE || 'http://127.0.0.1:5001/api/v1';
const PASSENGER_UID = process.env.PILOT_PASSENGER_UID || 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';
const OPS_EMAIL = 'taxi-ops-pilot@elitego.test';
const OPS_PASS = 'PilotPass1!';
const SCHOOL_CONTRACT = process.env.PILOT_SCHOOL_CONTRACT || 'sct_920e47db266c8f55';
const SCHOOL_NAME = process.env.PILOT_SCHOOL_NAME || 'Boitekong Secondary';

async function json(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err: any = new Error(`${method} ${path} → ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** Sign in via Auth emulator REST (Identity Toolkit). */
async function signInEmail(email: string, password: string): Promise<string> {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
  const url = `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const data: any = await res.json();
  if (!res.ok || !data.idToken) {
    throw new Error(`Auth sign-in failed for ${email}: ${JSON.stringify(data)}`);
  }
  return data.idToken as string;
}

async function main() {
  console.log('=== 1) ensure-ops-admin ===');
  const seeded = await json('POST', '/taxi/pilot/ensure-ops-admin');
  console.log(JSON.stringify(seeded, null, 2));

  console.log('=== 2) ops sign-in + list + suspend passenger ===');
  const opsToken = await signInEmail(OPS_EMAIL, OPS_PASS);
  const listed = await json('GET', '/taxi/admin/passengers?q=', undefined, opsToken);
  console.log('passengers listed:', Array.isArray(listed?.passengers) ? listed.passengers.length : listed);
  const suspended = await json(
    'POST',
    `/taxi/admin/passengers/${PASSENGER_UID}/suspend`,
    { reason: 'Pilot readiness suspend gate' },
    opsToken
  );
  console.log('suspended:', suspended.status);

  console.log('=== 3) passenger local-request must 403 PASSENGER_SUSPENDED ===');
  // Caller must supply a passenger ID token via PILOT_PASSENGER_TOKEN, or skip this step.
  const paxToken = process.env.PILOT_PASSENGER_TOKEN;
  let departureId = process.env.PILOT_DEPARTURE_ID || '';
  if (paxToken) {
    if (!departureId) {
      const deps = await json('GET', '/taxi/departures?serviceType=LOCAL', undefined, paxToken);
      const first = (deps?.departures || deps?.results || [])[0];
      departureId = first?.departureId || '';
    }
    try {
      await json(
        'POST',
        '/taxi/local-requests',
        { departureId, seatCount: 1, passengerName: 'Pilot Pax' },
        paxToken
      );
      throw new Error('Expected PASSENGER_SUSPENDED but local-request succeeded');
    } catch (e: any) {
      if (e?.data?.code !== 'PASSENGER_SUSPENDED' && e?.status !== 403) throw e;
      console.log('blocked as expected:', e.data?.code || e.status);
    }
  } else {
    console.log('SKIP: set PILOT_PASSENGER_TOKEN to exercise live 403 gate');
  }

  console.log('=== 4) ops reinstate ===');
  const back = await json(
    'POST',
    `/taxi/admin/passengers/${PASSENGER_UID}/reinstate`,
    { reason: 'Pilot readiness clear' },
    opsToken
  );
  console.log('reinstated:', back.status);

  console.log('=== 5) passenger can request again ===');
  if (paxToken && departureId) {
    const again = await json(
      'POST',
      '/taxi/local-requests',
      { departureId, seatCount: 1, passengerName: 'Pilot Pax' },
      paxToken
    );
    console.log('local request after reinstate:', again.status, again.bookingId);
  } else {
    console.log('SKIP: need PILOT_PASSENGER_TOKEN (+ departure)');
  }

  console.log('=== 6) complaints lifecycle ===');
  if (paxToken) {
    const cmp = await json(
      'POST',
      '/taxi/complaints',
      {
        subject: 'Pilot complaint',
        category: 'LOCAL',
        description: 'Pilot readiness complaint flow.',
        reporterRole: 'PASSENGER',
      },
      paxToken
    );
    await json('POST', `/taxi/admin/complaints/${cmp.complaintId}/assign`, { assigneeUid: seeded.supportAgentUid }, opsToken);
    await json('POST', `/taxi/admin/complaints/${cmp.complaintId}/status`, { status: 'INVESTIGATING' }, opsToken);
    await json('POST', `/taxi/admin/complaints/${cmp.complaintId}/note`, { note: 'Pilot note' }, opsToken);
    const resolved = await json(
      'POST',
      `/taxi/admin/complaints/${cmp.complaintId}/resolve`,
      { resolution: 'Pilot resolved' },
      opsToken
    );
    const mine = await json('GET', '/taxi/complaints/mine', undefined, paxToken);
    const row = (mine.complaints || []).find((c: any) => c.complaintId === cmp.complaintId);
    console.log('complaint status:', resolved.status, 'mine sees:', row?.status);
  } else {
    console.log('SKIP: need PILOT_PASSENGER_TOKEN for complaints');
  }

  console.log('=== 7) school calendar + empty manifest for future holiday ===');
  const future = '2099-12-16';
  await json(
    'POST',
    '/taxi/admin/school-calendars',
    { schoolName: SCHOOL_NAME, dates: [future], source: 'ADMIN', contractId: SCHOOL_CONTRACT },
    opsToken
  );
  // Driver token optional for manifest; ops may not own the contract vehicle.
  console.log(`calendar seeded for ${SCHOOL_NAME} / ${SCHOOL_CONTRACT} on ${future}`);
  console.log('Call GET /taxi/school/manifest?date=' + future + ' as the school driver to confirm holidayExcluded / empty learners.');

  console.log('=== providers honesty ===');
  if (paxToken) {
    const providers = await json('GET', '/taxi/notification-providers', undefined, paxToken);
    console.log(providers);
  }

  console.log('DONE');
}

main().catch((e) => {
  console.error(e?.data || e);
  process.exit(1);
});

/*
PowerShell curl sequence (replace $API, tokens, departureId):

$API = "http://127.0.0.1:5001/api/v1"

# 1) Seed ops + support (emulator only — no Bearer required)
Invoke-RestMethod -Method POST -Uri "$API/taxi/pilot/ensure-ops-admin"

# 2) Sign in ops via Auth emulator, then:
#    POST $API/taxi/admin/passengers/FVc4S3AiLJlqgfbPDL4grEA6bTwk/suspend  body { reason }
# 3) Passenger POST $API/taxi/local-requests → expect 403 PASSENGER_SUSPENDED
# 4) Ops reinstate
# 5) Passenger local-request again on existing departure
# 6) Complaints create → assign → status → note → resolve; GET /taxi/complaints/mine
# 7) POST /taxi/admin/school-calendars for Boitekong Secondary; GET /taxi/school/manifest?date=…
*/
