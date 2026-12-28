import crypto from 'crypto';
import { EventEmitter } from 'events';
import { sql, withTransaction, SqlClient } from './postgres';
import {
  FieldPath,
  FieldValue,
  Timestamp,
  cloneValue,
  decodeValue,
  deepEqual,
  encodeValue,
  fieldSegments,
  getPath,
  isPlainObject,
} from './documentTypes';

export type DocumentData = { [field: string]: any };
export type WhereFilterOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not-in' | 'array-contains' | 'array-contains-any';

export const documentChanges = new EventEmitter();
documentChanges.setMaxListeners(0);

function storeError(code: number, message: string): Error & { code: number } {
  const err: any = new Error(`${code} ${message}`);
  err.code = code;
  return err;
}

function autoId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = '';
  for (let i = 0; i < 20; i++) id += chars[bytes[i] % chars.length];
  return id;
}

/** Collections whose whole contents are encrypted at rest. */
function isSealedCollection(collectionPath: string): boolean {
  return collectionPath === 'identity_private' || collectionPath.endsWith('/secure') || collectionPath === 'trip_traveller_contacts';
}

function sealKey(): Buffer {
  const raw = String(process.env.FILE_ENCRYPTION_KEY || '');
  if (raw.length < 32) throw new Error('FILE_ENCRYPTION_KEY must be at least 32 characters.');
  return crypto.createHash('sha256').update(`documents:${raw}`).digest();
}

export function encodeDocument(path: string, data: DocumentData): any {
  const encoded = encodeValue(data);
  const collectionPath = path.split('/').slice(0, -1).join('/');
  if (!isSealedCollection(collectionPath)) return encoded;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  c.setAAD(Buffer.from(path));
  const body = Buffer.concat([c.update(JSON.stringify(encoded)), c.final()]);
  return { __sealed: body.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

export function decodeDocument(path: string, stored: any): DocumentData {
  if (stored && typeof stored.__sealed === 'string') {
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), Buffer.from(stored.iv, 'base64'));
    d.setAAD(Buffer.from(path));
    d.setAuthTag(Buffer.from(stored.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(stored.__sealed, 'base64')), d.final()]);
    return decodeValue(JSON.parse(plain.toString()));
  }
  return decodeValue(stored);
}

function normalizePath(path: string): string {
  const parts = String(path).split('/').filter(Boolean);
  if (!parts.length) throw storeError(3, 'INVALID_ARGUMENT: empty path');
  return parts.join('/');
}

function resolveField(value: any, current: any, now: Timestamp): { remove?: boolean; value?: any } {
  if (value instanceof FieldValue) {
    const op = value.op;
    switch (op.kind) {
      case 'serverTimestamp':
        return { value: now };
      case 'delete':
        return { remove: true };
      case 'increment':
        return { value: (typeof current === 'number' ? current : 0) + op.by };
      case 'arrayUnion': {
        const arr = Array.isArray(current) ? [...current] : [];
        for (const v of op.values) {
          const r = resolveValue(v, undefined, now, false);
          if (!arr.some((x) => deepEqual(x, r))) arr.push(r);
        }
        return { value: arr };
      }
      case 'arrayRemove': {
        const arr = Array.isArray(current) ? current : [];
        const drop = op.values.map((v) => resolveValue(v, undefined, now, false));
        return { value: arr.filter((x) => !drop.some((d) => deepEqual(x, d))) };
      }
    }
  }
  return { value: resolveValue(value, current, now, false) };
}

function resolveValue(value: any, current: any, now: Timestamp, merge: boolean): any {
  if (value instanceof FieldValue) return resolveField(value, current, now).value;
  if (value instanceof Date) return Timestamp.fromDate(value);
  if (Array.isArray(value)) return value.map((x) => resolveValue(x === undefined ? null : x, undefined, now, false));
  if (isPlainObject(value)) {
    const out: DocumentData = merge && isPlainObject(current) ? cloneValue(current) : {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function') continue;
      const prev = isPlainObject(current) ? current[k] : undefined;
      if (v instanceof FieldValue) {
        const r = resolveField(v, prev, now);
        if (r.remove) delete out[k];
        else out[k] = r.value;
      } else {
        out[k] = resolveValue(v, prev, now, merge);
      }
    }
    return out;
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Timestamp) && !Buffer.isBuffer(value)) {
    return decodeValue(encodeValue(value));
  }
  return value;
}

type WriteOp =
  | { type: 'set'; ref: DocumentReference; data: DocumentData; merge: boolean; mergeFields?: string[] }
  | { type: 'update'; ref: DocumentReference; data: DocumentData }
  | { type: 'create'; ref: DocumentReference; data: DocumentData }
  | { type: 'delete'; ref: DocumentReference };

function applyUpdate(current: DocumentData, data: DocumentData, now: Timestamp): DocumentData {
  const out = cloneValue(current);
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const segs = key.split('.');
    let cur = out;
    for (const s of segs.slice(0, -1)) {
      if (!isPlainObject(cur[s])) cur[s] = {};
      cur = cur[s];
    }
    const last = segs[segs.length - 1];
    const r = resolveField(value, cur[last], now);
    if (r.remove) delete cur[last];
    else cur[last] = r.value;
  }
  return out;
}

async function applyWrites(client: SqlClient, ops: WriteOp[]): Promise<void> {
  const now = Timestamp.now();
  const state = new Map<string, { ref: DocumentReference; data: DocumentData | null; existed: boolean }>();
  const paths = [...new Set(ops.map((o) => o.ref.path))];
  if (!paths.length) return;
  const rows = await client.query<{ path: string; data: any }>(
    'SELECT path, data FROM app_documents WHERE path = ANY($1::text[])',
    [paths]
  );
  const existing = new Map(rows.rows.map((r) => [r.path, decodeDocument(r.path, r.data)]));
  for (const op of ops) {
    const path = op.ref.path;
    let entry = state.get(path);
    if (!entry) {
      const prev = existing.get(path);
      entry = { ref: op.ref, data: prev ?? null, existed: prev !== undefined };
      state.set(path, entry);
    }
    switch (op.type) {
      case 'create':
        if (entry.data) throw storeError(6, `ALREADY_EXISTS: Document already exists: ${path}`);
        entry.data = resolveValue(op.data, undefined, now, false);
        break;
      case 'set':
        if (op.mergeFields) {
          const base = cloneValue(entry.data || {});
          for (const f of op.mergeFields) {
            const segs = f.split('.');
            const v = getPath(op.data, segs);
            if (v === undefined) continue;
            Object.assign(base, applyUpdate(base, { [f]: v }, now));
          }
          entry.data = base;
        } else if (op.merge) {
          entry.data = resolveValue(op.data, entry.data || {}, now, true);
        } else {
          entry.data = resolveValue(op.data, undefined, now, false);
        }
        break;
      case 'update':
        if (!entry.data) throw storeError(5, `NOT_FOUND: No document to update: ${path}`);
        entry.data = applyUpdate(entry.data, op.data, now);
        break;
      case 'delete':
        entry.data = null;
        break;
    }
  }
  for (const [path, entry] of state) {
    if (entry.data === null) {
      if (entry.existed) await client.query('DELETE FROM app_documents WHERE path = $1', [path]);
      continue;
    }
    await client.query(
      `INSERT INTO app_documents(path, collection_path, doc_id, data) VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, version = app_documents.version + 1, updated_at = now()`,
      [path, entry.ref.parent.path, entry.ref.id, JSON.stringify(encodeDocument(path, entry.data))]
    );
  }
}

/** Computes the document a write would produce, for authorization checks. */
export function previewWrite(
  current: DocumentData | null,
  op: { type: 'set' | 'update'; data: DocumentData; merge?: boolean },
  now: Timestamp
): DocumentData {
  if (op.type === 'update') return applyUpdate(current || {}, op.data, now);
  return op.merge ? resolveValue(op.data, current || {}, now, true) : resolveValue(op.data, undefined, now, false);
}

function notify(ops: WriteOp[]) {
  for (const path of new Set(ops.map((o) => o.ref.path))) documentChanges.emit('change', path);
}

const WRITE_LOCK = 724002;

export class WriteResult {
  constructor(readonly writeTime: Timestamp) {}
}

export class DocumentSnapshot {
  readonly exists: boolean;
  readonly createTime?: Timestamp;
  readonly updateTime?: Timestamp;
  readonly readTime = Timestamp.now();
  private readonly _data: DocumentData | undefined;

  constructor(readonly ref: DocumentReference, row?: { data: any; created_at?: any; updated_at?: any }) {
    this.exists = !!row;
    if (row) {
      this._data = decodeDocument(ref.path, row.data);
      if (row.created_at) this.createTime = Timestamp.fromDate(new Date(row.created_at));
      if (row.updated_at) this.updateTime = Timestamp.fromDate(new Date(row.updated_at));
    }
  }

  get id(): string {
    return this.ref.id;
  }

  data(): DocumentData | undefined {
    return this._data ? cloneValue(this._data) : undefined;
  }

  raw(): DocumentData | undefined {
    return this._data;
  }

  get(field: string | FieldPath): any {
    if (!this._data) return undefined;
    const segs = fieldSegments(field);
    if (segs[0] === '__name__') return this.id;
    return cloneValue(getPath(this._data, segs));
  }

  isEqual(other: DocumentSnapshot): boolean {
    return other.ref.path === this.ref.path && deepEqual(this._data, other._data);
  }
}

export class QueryDocumentSnapshot extends DocumentSnapshot {
  data(): DocumentData {
    return super.data() as DocumentData;
  }
}

export class QuerySnapshot {
  readonly readTime = Timestamp.now();
  constructor(readonly query: Query, readonly docs: QueryDocumentSnapshot[]) {}
  get size() {
    return this.docs.length;
  }
  get empty() {
    return this.docs.length === 0;
  }
  forEach(cb: (doc: QueryDocumentSnapshot) => void, thisArg?: any) {
    this.docs.forEach(cb, thisArg);
  }
}

export class DocumentReference {
  readonly path: string;
  readonly id: string;

  constructor(readonly firestore: Firestore, path: string) {
    this.path = normalizePath(path);
    const parts = this.path.split('/');
    if (parts.length % 2 !== 0) throw storeError(3, `INVALID_ARGUMENT: invalid document path ${path}`);
    this.id = parts[parts.length - 1];
  }

  get parent(): CollectionReference {
    return new CollectionReference(this.firestore, this.path.split('/').slice(0, -1).join('/'));
  }

  collection(name: string): CollectionReference {
    return new CollectionReference(this.firestore, `${this.path}/${name}`);
  }

  async get(): Promise<DocumentSnapshot> {
    return this.firestore.readDoc(this, { query: sql });
  }

  async set(data: DocumentData, options?: { merge?: boolean; mergeFields?: string[] }): Promise<WriteResult> {
    return this.firestore.commit([{ type: 'set', ref: this, data, merge: !!options?.merge, mergeFields: options?.mergeFields }]);
  }

  async update(data: DocumentData | string, ...rest: any[]): Promise<WriteResult> {
    return this.firestore.commit([{ type: 'update', ref: this, data: toUpdateData(data, rest) }]);
  }

  async create(data: DocumentData): Promise<WriteResult> {
    return this.firestore.commit([{ type: 'create', ref: this, data }]);
  }

  async delete(): Promise<WriteResult> {
    return this.firestore.commit([{ type: 'delete', ref: this }]);
  }

  async listCollections(): Promise<CollectionReference[]> {
    const prefix = `${this.path}/`;
    const res = await sql<{ collection_path: string }>(
      `SELECT DISTINCT collection_path FROM app_documents WHERE starts_with(collection_path, $1)`,
      [prefix]
    );
    const names = new Set(res.rows.map((r) => r.collection_path.slice(prefix.length).split('/')[0]));
    return [...names].map((n) => this.collection(n));
  }

  isEqual(other: DocumentReference) {
    return other.path === this.path;
  }
}

function toUpdateData(data: DocumentData | string | FieldPath, rest: any[]): DocumentData {
  if (typeof data === 'string' || data instanceof FieldPath) {
    const out: DocumentData = { [String(data)]: rest[0] };
    for (let i = 1; i + 1 < rest.length; i += 2) out[String(rest[i])] = rest[i + 1];
    return out;
  }
  return data;
}

interface Filter {
  field: string[];
  op: WhereFilterOp;
  value: any;
}
interface Order {
  field: string[];
  dir: 'asc' | 'desc';
}
interface QuerySpec {
  collectionPath: string;
  filters: Filter[];
  orders: Order[];
  limit?: number;
  offset?: number;
  startAfter?: any[];
  startAt?: any[];
  endBefore?: any[];
  endAt?: any[];
}

function rank(v: any): number {
  if (v === null) return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 2;
  if (v instanceof Timestamp) return 3;
  if (typeof v === 'string') return 4;
  if (Buffer.isBuffer(v)) return 5;
  if (Array.isArray(v)) return 7;
  return 8;
}

export function compareValues(a: any, b: any): number {
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (a instanceof Timestamp) return a.seconds - b.seconds || a.nanoseconds - b.nanoseconds;
  if (typeof a === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'number' || typeof a === 'boolean') return Number(a) - Number(b);
  if (a === null) return 0;
  const sa = JSON.stringify(encodeValue(a));
  const sb = JSON.stringify(encodeValue(b));
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function normFilterValue(v: any): any {
  if (v instanceof Date) return Timestamp.fromDate(v);
  if (v instanceof DocumentReference) return v.id;
  if (Array.isArray(v)) return v.map(normFilterValue);
  return v;
}

function valueOf(doc: DocumentSnapshot, field: string[]): any {
  if (field[0] === '__name__') return doc.id;
  return getPath(doc.raw(), field);
}

function matches(doc: DocumentSnapshot, f: Filter): boolean {
  const v = valueOf(doc, f.field);
  if (v === undefined) return false;
  const t = f.value;
  switch (f.op) {
    case '==':
      return deepEqual(v, t);
    case '!=':
      return v !== null && !deepEqual(v, t);
    case 'in':
      return Array.isArray(t) && t.some((x) => deepEqual(v, x));
    case 'not-in':
      return v !== null && Array.isArray(t) && !t.some((x) => deepEqual(v, x));
    case 'array-contains':
      return Array.isArray(v) && v.some((x) => deepEqual(x, t));
    case 'array-contains-any':
      return Array.isArray(v) && Array.isArray(t) && v.some((x) => t.some((y) => deepEqual(x, y)));
    default: {
      if (rank(v) !== rank(t)) return false;
      const c = compareValues(v, t);
      if (f.op === '<') return c < 0;
      if (f.op === '<=') return c <= 0;
      if (f.op === '>') return c > 0;
      if (f.op === '>=') return c >= 0;
      throw storeError(3, `INVALID_ARGUMENT: unsupported operator ${f.op}`);
    }
  }
}

function containment(field: string[], value: any): any {
  let out: any = encodeValue(value);
  for (let i = field.length - 1; i >= 0; i--) out = { [field[i]]: out };
  return out;
}

export class Query {
  constructor(readonly firestore: Firestore, protected readonly spec: QuerySpec) {}

  private next(patch: Partial<QuerySpec>): Query {
    return new Query(this.firestore, { ...this.spec, ...patch });
  }

  where(field: string | FieldPath, op: WhereFilterOp, value: any): Query {
    if (value === undefined) throw storeError(3, `INVALID_ARGUMENT: undefined value for ${String(field)}`);
    return this.next({ filters: [...this.spec.filters, { field: fieldSegments(field), op, value: normFilterValue(value) }] });
  }

  orderBy(field: string | FieldPath, dir: 'asc' | 'desc' = 'asc'): Query {
    return this.next({ orders: [...this.spec.orders, { field: fieldSegments(field), dir }] });
  }

  limit(n: number): Query {
    return this.next({ limit: n });
  }

  offset(n: number): Query {
    return this.next({ offset: n });
  }

  select(..._fields: any[]): Query {
    return this;
  }

  startAfter(...args: any[]): Query {
    return this.next({ startAfter: args });
  }
  startAt(...args: any[]): Query {
    return this.next({ startAt: args });
  }
  endBefore(...args: any[]): Query {
    return this.next({ endBefore: args });
  }
  endAt(...args: any[]): Query {
    return this.next({ endAt: args });
  }

  count() {
    return {
      get: async () => {
        const snap = await this.get();
        return { data: () => ({ count: snap.size }) };
      },
    };
  }

  async get(): Promise<QuerySnapshot> {
    return this.execute({ query: sql });
  }

  async execute(client: SqlClient): Promise<QuerySnapshot> {
    const { collectionPath, filters, orders, limit, offset } = this.spec;
    const params: unknown[] = [collectionPath];
    const clauses = ['collection_path = $1'];
    for (const f of isSealedCollection(collectionPath) ? [] : filters) {
      if (f.field[0] === '__name__') {
        if (f.op === '==' && typeof f.value === 'string') {
          params.push(f.value);
          clauses.push(`doc_id = $${params.length}`);
        } else if (f.op === 'in' && Array.isArray(f.value)) {
          params.push(f.value.map(String));
          clauses.push(`doc_id = ANY($${params.length}::text[])`);
        }
        continue;
      }
      if (f.op === '==' && f.value !== undefined && !Array.isArray(f.value)) {
        params.push(JSON.stringify(containment(f.field, f.value)));
        clauses.push(`data @> $${params.length}::jsonb`);
      } else if (f.op === 'in' && Array.isArray(f.value) && f.value.length) {
        const ors = f.value.map((v) => {
          params.push(JSON.stringify(containment(f.field, v)));
          return `data @> $${params.length}::jsonb`;
        });
        clauses.push(`(${ors.join(' OR ')})`);
      } else if (f.op === 'array-contains') {
        params.push(JSON.stringify(containment(f.field, [f.value])));
        clauses.push(`data @> $${params.length}::jsonb`);
      }
    }
    const simple = !filters.length && !orders.length && !this.spec.startAfter && !this.spec.startAt && !this.spec.endAt && !this.spec.endBefore;
    let text = `SELECT doc_id, data, created_at, updated_at FROM app_documents WHERE ${clauses.join(' AND ')}`;
    if (simple && limit !== undefined) {
      text += ` ORDER BY doc_id COLLATE "C" LIMIT ${Math.max(0, Math.floor(limit))} OFFSET ${Math.max(0, Math.floor(offset || 0))}`;
    }
    const res = await client.query<any>(text, params);
    let docs = res.rows.map(
      (r) => new QueryDocumentSnapshot(new DocumentReference(this.firestore, `${collectionPath}/${r.doc_id}`), r)
    );
    if (simple && limit !== undefined) return new QuerySnapshot(this, docs);

    docs = docs.filter((d) => filters.every((f) => matches(d, f)));

    const effective: Order[] = [...orders];
    for (const f of filters) {
      if (['<', '<=', '>', '>=', '!=', 'not-in'].includes(f.op) && !effective.some((o) => o.field.join('.') === f.field.join('.'))) {
        effective.push({ field: f.field, dir: 'asc' });
      }
    }
    docs = docs.filter((d) => effective.every((o) => valueOf(d, o.field) !== undefined));
    if (!effective.some((o) => o.field[0] === '__name__')) {
      effective.push({ field: ['__name__'], dir: effective.length ? effective[effective.length - 1].dir : 'asc' });
    }
    const cmp = (a: DocumentSnapshot, b: DocumentSnapshot) => {
      for (const o of effective) {
        const c = compareValues(valueOf(a, o.field), valueOf(b, o.field));
        if (c) return o.dir === 'desc' ? -c : c;
      }
      return 0;
    };
    docs.sort(cmp);

    const cursorCmp = (doc: DocumentSnapshot, cursor: any[]): number => {
      if (cursor[0] instanceof DocumentSnapshot) return cmp(doc, cursor[0]);
      for (let i = 0; i < cursor.length && i < effective.length; i++) {
        const c = compareValues(valueOf(doc, effective[i].field), normFilterValue(cursor[i]));
        if (c) return effective[i].dir === 'desc' ? -c : c;
      }
      return 0;
    };
    const s = this.spec;
    if (s.startAfter) docs = docs.filter((d) => cursorCmp(d, s.startAfter!) > 0);
    if (s.startAt) docs = docs.filter((d) => cursorCmp(d, s.startAt!) >= 0);
    if (s.endBefore) docs = docs.filter((d) => cursorCmp(d, s.endBefore!) < 0);
    if (s.endAt) docs = docs.filter((d) => cursorCmp(d, s.endAt!) <= 0);
    if (offset) docs = docs.slice(offset);
    if (limit !== undefined) docs = docs.slice(0, limit);
    return new QuerySnapshot(this, docs);
  }
}

export class CollectionReference extends Query {
  readonly path: string;
  readonly id: string;

  constructor(firestore: Firestore, path: string) {
    const p = normalizePath(path);
    super(firestore, { collectionPath: p, filters: [], orders: [] });
    const parts = p.split('/');
    if (parts.length % 2 !== 1) throw storeError(3, `INVALID_ARGUMENT: invalid collection path ${path}`);
    this.path = p;
    this.id = parts[parts.length - 1];
  }

  get parent(): DocumentReference | null {
    const parts = this.path.split('/');
    return parts.length > 1 ? new DocumentReference(this.firestore, parts.slice(0, -1).join('/')) : null;
  }

  doc(id?: string): DocumentReference {
    return new DocumentReference(this.firestore, `${this.path}/${id === undefined ? autoId() : id}`);
  }

  async add(data: DocumentData): Promise<DocumentReference> {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }

  async listDocuments(): Promise<DocumentReference[]> {
    const res = await sql<{ doc_id: string }>('SELECT doc_id FROM app_documents WHERE collection_path = $1', [this.path]);
    return res.rows.map((r) => this.doc(r.doc_id));
  }
}

class WriteQueue {
  protected ops: WriteOp[] = [];
  set(ref: DocumentReference, data: DocumentData, options?: { merge?: boolean; mergeFields?: string[] }) {
    this.ops.push({ type: 'set', ref, data, merge: !!options?.merge, mergeFields: options?.mergeFields });
    return this;
  }
  update(ref: DocumentReference, data: DocumentData | string, ...rest: any[]) {
    this.ops.push({ type: 'update', ref, data: toUpdateData(data, rest) });
    return this;
  }
  create(ref: DocumentReference, data: DocumentData) {
    this.ops.push({ type: 'create', ref, data });
    return this;
  }
  delete(ref: DocumentReference) {
    this.ops.push({ type: 'delete', ref });
    return this;
  }
  pending(): WriteOp[] {
    return this.ops;
  }
}

export class WriteBatch extends WriteQueue {
  constructor(private readonly db: Firestore) {
    super();
  }
  async commit(): Promise<WriteResult[]> {
    const result = await this.db.commit(this.ops);
    return this.ops.map(() => result);
  }
}

export class Transaction extends WriteQueue {
  constructor(private readonly db: Firestore, private readonly client: SqlClient) {
    super();
  }
  get(ref: DocumentReference): Promise<DocumentSnapshot>;
  get(query: Query): Promise<QuerySnapshot>;
  get(target: DocumentReference | Query): Promise<any> {
    return target instanceof DocumentReference ? this.db.readDoc(target, this.client) : target.execute(this.client);
  }
  getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    return this.db.readDocs(refs, this.client);
  }
}

export class Firestore {
  collection(path: string): CollectionReference {
    return new CollectionReference(this, path);
  }

  doc(path: string): DocumentReference {
    return new DocumentReference(this, path);
  }

  batch(): WriteBatch {
    return new WriteBatch(this);
  }

  settings() {
    return undefined;
  }

  async listCollections(): Promise<CollectionReference[]> {
    const res = await sql<{ c: string }>("SELECT DISTINCT split_part(collection_path, '/', 1) AS c FROM app_documents");
    return res.rows.map((r) => this.collection(r.c));
  }

  async getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    return this.readDocs(refs, { query: sql });
  }

  async readDoc(ref: DocumentReference, client: SqlClient): Promise<DocumentSnapshot> {
    const res = await client.query('SELECT data, created_at, updated_at FROM app_documents WHERE path = $1', [ref.path]);
    return new DocumentSnapshot(ref, res.rows[0]);
  }

  async readDocs(refs: DocumentReference[], client: SqlClient): Promise<DocumentSnapshot[]> {
    if (!refs.length) return [];
    const res = await client.query<any>(
      'SELECT path, data, created_at, updated_at FROM app_documents WHERE path = ANY($1::text[])',
      [refs.map((r) => r.path)]
    );
    const byPath = new Map(res.rows.map((r) => [r.path, r]));
    return refs.map((r) => new DocumentSnapshot(r, byPath.get(r.path)));
  }

  async commit(ops: WriteOp[]): Promise<WriteResult> {
    if (ops.length) {
      await withTransaction(async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
        await applyWrites(client, ops);
      });
      notify(ops);
    }
    return new WriteResult(Timestamp.now());
  }

  /** Transactions are serialized by a database-wide write lock, so reads stay stable until commit. */
  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    let ops: WriteOp[] = [];
    const result = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
      const tx = new Transaction(this, client);
      const value = await fn(tx);
      ops = tx.pending();
      await applyWrites(client, ops);
      return value;
    });
    notify(ops);
    return result;
  }

  async recursiveDelete(ref: DocumentReference | CollectionReference): Promise<void> {
    const prefix = `${ref.path}/`;
    await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
      await client.query('DELETE FROM app_documents WHERE path = $1 OR starts_with(path, $2)', [ref.path, prefix]);
    });
  }
}

let instance: Firestore | null = null;
export function getDocumentStore(): Firestore {
  if (!instance) instance = new Firestore();
  return instance;
}
