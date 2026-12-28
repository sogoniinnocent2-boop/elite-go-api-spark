export class Timestamp {
  readonly _seconds: number;
  readonly _nanoseconds: number;

  constructor(seconds: number, nanoseconds = 0) {
    this._seconds = Math.floor(seconds);
    this._nanoseconds = Math.floor(nanoseconds);
  }

  get seconds(): number {
    return this._seconds;
  }

  get nanoseconds(): number {
    return this._nanoseconds;
  }

  static now(): Timestamp {
    return Timestamp.fromMillis(Date.now());
  }

  static fromMillis(ms: number): Timestamp {
    const seconds = Math.floor(ms / 1000);
    return new Timestamp(seconds, Math.round((ms - seconds * 1000) * 1e6));
  }

  static fromDate(date: Date): Timestamp {
    return Timestamp.fromMillis(date.getTime());
  }

  toMillis(): number {
    return this._seconds * 1000 + Math.floor(this._nanoseconds / 1e6);
  }

  toDate(): Date {
    return new Date(this.toMillis());
  }

  isEqual(other: Timestamp): boolean {
    return other instanceof Timestamp && other._seconds === this._seconds && other._nanoseconds === this._nanoseconds;
  }

  valueOf(): string {
    return String(this._seconds).padStart(12, '0') + '.' + String(this._nanoseconds).padStart(9, '0');
  }
}

export type FieldOp =
  | { kind: 'serverTimestamp' }
  | { kind: 'delete' }
  | { kind: 'increment'; by: number }
  | { kind: 'arrayUnion'; values: unknown[] }
  | { kind: 'arrayRemove'; values: unknown[] };

export class FieldValue {
  constructor(readonly op: FieldOp) {}
  static serverTimestamp() {
    return new FieldValue({ kind: 'serverTimestamp' });
  }
  static delete() {
    return new FieldValue({ kind: 'delete' });
  }
  static increment(by: number) {
    return new FieldValue({ kind: 'increment', by });
  }
  static arrayUnion(...values: unknown[]) {
    return new FieldValue({ kind: 'arrayUnion', values });
  }
  static arrayRemove(...values: unknown[]) {
    return new FieldValue({ kind: 'arrayRemove', values });
  }
}

export class FieldPath {
  constructor(readonly segments: string[]) {}
  static documentId() {
    return new FieldPath(['__name__']);
  }
  toString() {
    return this.segments.join('.');
  }
}

export class GeoPoint {
  constructor(readonly latitude: number, readonly longitude: number) {}
}

export function isPlainObject(v: unknown): v is Record<string, any> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Encodes runtime values into JSONB-safe form. */
export function encodeValue(v: any): any {
  if (v === null) return null;
  if (v instanceof Timestamp) return { __eg: 'ts', s: v.seconds, n: v.nanoseconds };
  if (v instanceof Date) return encodeValue(Timestamp.fromDate(v));
  if (v instanceof GeoPoint) return { __eg: 'geo', lat: v.latitude, lng: v.longitude };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __eg: 'bytes', b: Buffer.from(v).toString('base64') };
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : encodeValue(x)));
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { __eg: 'num', v: String(v) };
    return v;
  }
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') return v.includes('\u0000') ? v.replace(/\u0000/g, '') : v;
  if (typeof v === 'object') {
    if (typeof v.toMillis === 'function' && typeof v.seconds === 'number') {
      return { __eg: 'ts', s: v.seconds, n: v.nanoseconds || 0 };
    }
    const out: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined || typeof x === 'function') continue;
      out[k] = encodeValue(x);
    }
    return out;
  }
  return v;
}

export function decodeValue(v: any): any {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decodeValue);
  if (v.__eg === 'ts') return new Timestamp(v.s, v.n || 0);
  if (v.__eg === 'bytes') return Buffer.from(v.b, 'base64');
  if (v.__eg === 'geo') return new GeoPoint(v.lat, v.lng);
  if (v.__eg === 'num') return Number(v.v);
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) out[k] = decodeValue(v[k]);
  return out;
}

export function cloneValue(v: any): any {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Timestamp || v instanceof GeoPoint) return v;
  if (Buffer.isBuffer(v)) return Buffer.from(v);
  if (Array.isArray(v)) return v.map(cloneValue);
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) out[k] = cloneValue(v[k]);
  return out;
}

export function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a instanceof Timestamp || b instanceof Timestamp) return a instanceof Timestamp && b instanceof Timestamp && a.isEqual(b);
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b)) return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

export function getPath(data: any, segments: string[]): any {
  let cur = data;
  for (const s of segments) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, s)) return undefined;
    cur = cur[s];
  }
  return cur;
}

export function fieldSegments(field: string | FieldPath): string[] {
  return field instanceof FieldPath ? field.segments : String(field).split('.');
}
