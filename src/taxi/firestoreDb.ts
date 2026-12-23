import * as admin from 'firebase-admin';
import { db as firestore } from '../config/firebase';
import { TAXI_LIST_CEILING, TaxiDb, TaxiTx, taxiWhereList } from './db';

const PAGE_SIZE = 500;

/** Admin SDK access. Security rules deny client reads and writes on taxi collections. */
export function createFirestoreTaxiDb(): TaxiDb {
  return {
    async get(col, id) {
      const snap = await firestore.collection(col).doc(id).get();
      return snap.exists ? (snap.data() as Record<string, any>) : null;
    },
    async set(col, id, data) {
      await firestore.collection(col).doc(id).set(data);
    },
    async list(col, where) {
      const conditions = taxiWhereList(where);
      // A condition on undefined can never match a stored value (Firestore rejects it), so the answer is empty.
      if (conditions.some((c) => c.value === undefined)) return [];
      let base: FirebaseFirestore.Query = firestore.collection(col);
      for (const c of conditions) base = base.where(c.field, '==', c.value as any);
      const rows: Array<{ id: string; data: Record<string, any> }> = [];
      let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
      for (;;) {
        let page = base.orderBy(admin.firestore.FieldPath.documentId()).limit(PAGE_SIZE);
        if (cursor) page = page.startAfter(cursor);
        const snap = await page.get();
        for (const d of snap.docs) rows.push({ id: d.id, data: d.data() as Record<string, any> });
        if (rows.length > TAXI_LIST_CEILING) throw new Error(`TAXI_LIST_CEILING_EXCEEDED:${col}`);
        if (snap.docs.length < PAGE_SIZE) return rows;
        cursor = snap.docs[snap.docs.length - 1];
      }
    },
    async transact(fn) {
      return firestore.runTransaction(async (transaction) => {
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
      });
    },
  };
}
