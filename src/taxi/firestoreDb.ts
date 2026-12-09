import { db as firestore } from '../config/firebase';
import { TaxiDb, TaxiTx } from './db';
import {
  isFirestoreQuotaError,
  noteFirestoreQuotaExhausted,
  noteFirestoreQuotaRecovered,
} from '../platform/firestoreQuotaGuard';

async function withQuotaGuard<T>(op: () => Promise<T>): Promise<T> {
  try {
    const result = await op();
    noteFirestoreQuotaRecovered();
    return result;
  } catch (err) {
    if (isFirestoreQuotaError(err)) noteFirestoreQuotaExhausted(err);
    throw err;
  }
}

/** Admin SDK access. Security rules deny client reads and writes on taxi collections. */
export function createFirestoreTaxiDb(): TaxiDb {
  return {
    async get(col, id) {
      return withQuotaGuard(async () => {
        const snap = await firestore.collection(col).doc(id).get();
        return snap.exists ? (snap.data() as Record<string, any>) : null;
      });
    },
    async set(col, id, data) {
      return withQuotaGuard(async () => {
        await firestore.collection(col).doc(id).set(data);
      });
    },
    async list(col) {
      return withQuotaGuard(async () => {
        const snap = await firestore.collection(col).limit(300).get();
        return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
      });
    },
    async queryEq(col, field, value, limitCount = 80) {
      return withQuotaGuard(async () => {
        const snap = await firestore
          .collection(col)
          .where(field, '==', value)
          .limit(Math.max(1, Math.min(limitCount, 200)))
          .get();
        return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
      });
    },
    async transact(fn) {
      return withQuotaGuard(async () =>
        firestore.runTransaction(async (transaction) => {
          const pending: Array<{ col: string; id: string; data: Record<string, any> }> = [];
          const tx: TaxiTx = {
            async get(col, id) {
              const staged = pending.find((p) => p.col === col && p.id === id);
              if (staged) return JSON.parse(JSON.stringify(staged.data));
              const snap = await transaction.get(firestore.collection(col).doc(id));
              return snap.exists ? (snap.data() as Record<string, any>) : null;
            },
            set(col, id, data) {
              const copy = JSON.parse(JSON.stringify(data));
              const existing = pending.findIndex((p) => p.col === col && p.id === id);
              if (existing >= 0) pending[existing] = { col, id, data: copy };
              else pending.push({ col, id, data: copy });
            },
          };
          const result = await fn(tx);
          for (const write of pending) {
            transaction.set(firestore.collection(write.col).doc(write.id), write.data);
          }
          return result;
        })
      );
    },
  };
}
