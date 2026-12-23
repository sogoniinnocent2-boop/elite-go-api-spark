export interface TaxiWhere {
  field: string;
  value: unknown;
}

/** Hard ceiling for one list() call. Exceeding it is an error, never a silent truncation. */
export const TAXI_LIST_CEILING = 20000;

export function taxiWhereList(where?: TaxiWhere | TaxiWhere[]): TaxiWhere[] {
  if (!where) return [];
  return Array.isArray(where) ? where : [where];
}

export interface TaxiTx {
  get(col: string, id: string): Promise<Record<string, any> | null>;
  set(col: string, id: string, data: Record<string, any>): void;
}

export interface TaxiDb {
  get(col: string, id: string): Promise<Record<string, any> | null>;
  set(col: string, id: string, data: Record<string, any>): Promise<void>;
  /**
   * Returns EVERY matching document (cursor-paginated by the Firestore adapter), never a silently truncated page.
   * Pass `where` (equality; one condition or several) so owner/key-scoped lookups read only their own rows.
   * If a result would exceed `TAXI_LIST_CEILING` rows the adapter throws instead of returning a partial answer.
   */
  list(col: string, where?: TaxiWhere | TaxiWhere[]): Promise<Array<{ id: string; data: Record<string, any> }>>;
  transact<T>(fn: (tx: TaxiTx) => Promise<T>): Promise<T>;
}

export function createMemoryDb(): TaxiDb {
  const data = new Map<string, Record<string, any>>();
  let chain: Promise<unknown> = Promise.resolve();
  const key = (col: string, id: string) => `${col}/${id}`;
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

  const db: TaxiDb = {
    async get(col, id) {
      const found = data.get(key(col, id));
      return found ? clone(found) : null;
    },
    async set(col, id, doc) {
      data.set(key(col, id), clone(doc));
    },
    async list(col, where) {
      const prefix = `${col}/`;
      const conditions = taxiWhereList(where);
      if (conditions.some((c) => c.value === undefined)) return [];
      const rows: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [k, v] of data) {
        if (!k.startsWith(prefix)) continue;
        if (conditions.some((c) => v[c.field] !== c.value)) continue;
        rows.push({ id: k.slice(prefix.length), data: clone(v) });
      }
      return rows;
    },
    transact(fn) {
      const run = async () => {
        const overlay = new Map<string, Record<string, any> | null>();
        const tx: TaxiTx = {
          async get(col, id) {
            const k = key(col, id);
            if (overlay.has(k)) {
              const v = overlay.get(k);
              return v ? clone(v) : null;
            }
            const v = data.get(k);
            return v ? clone(v) : null;
          },
          set(col, id, doc) {
            overlay.set(key(col, id), clone(doc));
          },
        };
        const result = await fn(tx);
        for (const [k, v] of overlay) {
          if (v == null) data.delete(k);
          else data.set(k, v);
        }
        return result;
      };
      const next = chain.then(run, run);
      chain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
  return db;
}
