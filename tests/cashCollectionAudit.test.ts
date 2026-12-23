/**
 * Cash confirmation audit and quota handling against an in-memory document store — no emulator needed.
 * Firestore transaction isolation itself is covered by the emulator suites.
 */
const mockStore = new Map<string, Record<string, any>>();
let mockGetError: Error | null = null;

jest.mock('../src/config/firebase', () => {
  const doc = (path: string) => ({
    id: path.split('/').pop(),
    path,
    get: async () => {
      if (mockGetError) throw mockGetError;
      const data = mockStore.get(path);
      return { exists: data !== undefined, id: path.split('/').pop(), data: () => data };
    },
  });
  const db = {
    collection: (name: string) => ({ doc: (id: string) => doc(`${name}/${id}`) }),
    runTransaction: async (work: (tx: any) => Promise<unknown>) => {
      const writes: Array<() => void> = [];
      const result = await work({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) =>
          writes.push(() =>
            mockStore.set(ref.path, options?.merge ? { ...(mockStore.get(ref.path) ?? {}), ...data } : data)
          ),
      });
      writes.forEach((write) => write());
      return result;
    },
  };
  return { db, admin: {}, auth: {}, messaging: {}, storage: {} };
});

import { requireRole } from '../src/middleware/authorization';
import { confirmCashCollection } from '../src/services/tripLifecycle';

const AUDIT = 'admin_audit_logs/CASH_COLLECTED_t1';

const seedTrip = (extra: Record<string, unknown> = {}) =>
  mockStore.set('trips/t1', {
    status: 'COMPLETED',
    driverUid: 'd1',
    paymentMethod: 'CASH',
    paymentStatus: 'UNPAID',
    finalFareCents: 9500,
    ...extra,
  });

beforeEach(() => {
  mockStore.clear();
  mockGetError = null;
});

describe('confirmCashCollection audit', () => {
  it('writes the collection and one audit record, and a replay changes neither', async () => {
    seedTrip();
    expect(await confirmCashCollection('t1', 'd1', 1000)).toMatchObject({ replayed: false, cashCollectedAt: 1000 });
    expect(mockStore.get('trips/t1')).toMatchObject({ paymentStatus: 'CASH_COLLECTED', cashCollectedByUid: 'd1' });
    const audit = mockStore.get(AUDIT)!;
    expect(audit).toMatchObject({
      action: 'TRIP_CASH_COLLECTION_CONFIRMED',
      actorUid: 'd1',
      targetId: 't1',
      details: { finalFareCents: 9500 },
    });
    // The Admin audit page orders by `timestamp`; a record without it is never listed.
    expect(audit.timestamp).toBeDefined();

    expect(await confirmCashCollection('t1', 'd1', 2000)).toMatchObject({ replayed: true, cashCollectedAt: 1000 });
    expect(mockStore.get(AUDIT)).toBe(audit);
  });

  it.each([
    ['another driver', {}, 'd2', /PERMISSION_DENIED/],
    ['a trip that is not completed', { status: 'IN_PROGRESS' }, 'd1', /FAILED_PRECONDITION/],
    ['a non-cash trip', { paymentMethod: 'TOKENS' }, 'd1', /FAILED_PRECONDITION/],
  ])('refuses %s and writes no audit record', async (_label, extra, driver, error) => {
    seedTrip(extra);
    await expect(confirmCashCollection('t1', driver)).rejects.toThrow(error);
    expect(mockStore.has(AUDIT)).toBe(false);
  });
});

describe('requireRole when Firestore fails', () => {
  const run = async (error: Error) => {
    mockGetError = error;
    const res: any = { setHeader: jest.fn() };
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    const next = jest.fn();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await requireRole(['OPERATIONS_ADMIN'])({ uid: 'a1', user: { uid: 'a1' } } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    return res;
  };

  it('answers 503 for quota exhaustion and 500 otherwise, never granting access', async () => {
    const quota = await run(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'));
    expect(quota.status).toHaveBeenCalledWith(503);
    expect(quota.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'FIRESTORE_QUOTA_EXCEEDED' }));
    expect((await run(new Error('boom'))).status).toHaveBeenCalledWith(500);
  });
});
