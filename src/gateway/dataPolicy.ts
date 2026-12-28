import { DocumentData, DocumentReference, Query, Transaction, getDocumentStore, previewWrite, WhereFilterOp } from '../db/documentStore';
import { FieldValue, Timestamp, deepEqual, encodeValue, isPlainObject } from '../db/documentTypes';

export class GatewayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const denied = () => new GatewayError(403, 'PERMISSION_DENIED', 'Missing or insufficient permissions.');

export interface Caller {
  uid: string | null;
}

type Reader = (path: string) => Promise<DocumentData | null>;

function segments(path: unknown, even: boolean): string[] {
  if (typeof path !== 'string' || path.length > 600) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid path.');
  const parts = path.split('/');
  if (parts.length > 4 || (parts.length % 2 === 0) !== even || parts.some((p) => !/^[A-Za-z0-9_.@:+-]{1,160}$/.test(p) || p === '..')) {
    throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid path.');
  }
  return parts;
}

export function fromWire(v: any, depth = 0): any {
  if (depth > 20) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Data is nested too deeply.');
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => fromWire(x, depth + 1));
  if (v.__eg === 'ts') {
    if (!Number.isFinite(v.s)) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid timestamp.');
    return new Timestamp(v.s, Number(v.n) || 0);
  }
  if (v.__eg === 'serverTimestamp') return FieldValue.serverTimestamp();
  if (v.__eg !== undefined) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Unsupported value.');
  const out: Record<string, any> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid field.');
    out[k] = fromWire(x, depth + 1);
  }
  return out;
}

const SECRET_FIELDS = ['pickupPin', 'pickupPinHash', 'collectionPinHash', 'deliveryPinHash', 'collectionPinPlain', 'deliveryPinPlain', 'trackingTokenPlain', 'trackingTokenHash', 'paymentAuthorizationReference'];

function toWire(path: string, data: DocumentData, uid: string | null) {
  const top = path.split('/')[0];
  if ((top === 'trips' || top === 'elite_send_deliveries') && path.split('/').length === 2) {
    const copy = { ...data };
    for (const f of SECRET_FIELDS) {
      if (f === 'pickupPin' && data.passengerUid === uid) continue;
      delete copy[f];
    }
    return encodeValue(copy);
  }
  if (top === 'users' && path.split('/')[2] === 'emergencyContacts' && isPlainObject(data.verification)) {
    const { codeHash: _hidden, ...verification } = data.verification;
    return encodeValue({ ...data, verification });
  }
  return encodeValue(data);
}

async function readDoc(path: string): Promise<DocumentData | null> {
  const snap = await getDocumentStore().doc(path).get();
  return snap.exists ? snap.raw()! : null;
}

async function canRead(uid: string | null, parts: string[], data: DocumentData | null, read: Reader): Promise<boolean> {
  const [top, id, sub, subId] = parts;
  if (top === 'config' && id === 'legal' && !sub) return true;
  if (!uid) return false;
  switch (top) {
    case 'config':
      return id === 'eliteScan' && !sub;
    case 'users':
      if (id !== uid) return false;
      return !sub || ['savedPlaces', 'emergencyContacts', 'rejectedTrips'].includes(sub);
    case 'user_notifications':
      return id === uid && sub === 'items';
    case 'trips': {
      if (!sub) {
        if (!data) return false;
        if (data.passengerUid === uid) return true;
        if (data.driverUid === uid) return (await read(`users/${uid}`))?.role === 'DRIVER';
        return false;
      }
      const trip = await read(`trips/${id}`);
      if (!trip) return false;
      if (sub === 'secure') return trip.passengerUid === uid && subId === 'pin';
      if (sub === 'messages') return trip.passengerUid === uid || trip.driverUid === uid;
      return false;
    }
    case 'elite_send_deliveries': {
      if (!sub) return !!data && (data.passengerUid === uid || data.driverUid === uid);
      const d = await read(`elite_send_deliveries/${id}`);
      return !!d && sub === 'secure' && d.passengerUid === uid;
    }
    case 'safety_incidents':
      return !sub && !!data && data.passengerUid === uid;
    case 'elite_scans':
      return !sub && !!data && data.driverUid === uid;
    default:
      return false;
  }
}

export async function gatewayGet(caller: Caller, path: unknown) {
  const parts = segments(path, true);
  const p = parts.join('/');
  const data = await readDoc(p);
  if (!(await canRead(caller.uid, parts, data, readDoc))) throw denied();
  return { id: parts[parts.length - 1], path: p, exists: !!data, data: data ? toWire(p, data, caller.uid) : null };
}

const OPS: WhereFilterOp[] = ['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any'];

export async function gatewayQuery(caller: Caller, body: any) {
  const uid = caller.uid;
  if (!uid) throw denied();
  const parts = segments(body?.collection, false);
  const col = parts.join('/');
  const filters: any[] = Array.isArray(body.where) ? body.where : [];
  if (filters.length > 10) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Too many filters.');
  const eqSelf = (field: string) => filters.some((f) => f?.field === field && f.op === '==' && f.value === uid);
  const [top, id, sub] = parts;
  let allowed = false;
  if (parts.length === 1) {
    if (top === 'trips') allowed = eqSelf('passengerUid') || (eqSelf('driverUid') && (await readDoc(`users/${uid}`))?.role === 'DRIVER');
    else if (top === 'elite_send_deliveries') allowed = eqSelf('passengerUid') || eqSelf('driverUid');
    else if (top === 'safety_incidents') allowed = eqSelf('passengerUid');
    else if (top === 'elite_scans') allowed = eqSelf('driverUid');
  } else if (top === 'users') {
    allowed = id === uid && ['savedPlaces', 'emergencyContacts', 'rejectedTrips'].includes(sub);
  } else if (top === 'user_notifications') {
    allowed = id === uid && sub === 'items';
  } else if (top === 'trips' && sub === 'messages') {
    const trip = await readDoc(`trips/${id}`);
    allowed = !!trip && (trip.passengerUid === uid || trip.driverUid === uid);
  }
  if (!allowed) throw denied();

  let q: Query = getDocumentStore().collection(col);
  const field = (f: unknown) => {
    if (typeof f !== 'string' || !/^[A-Za-z0-9_.]{1,100}$/.test(f)) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid field.');
    return f;
  };
  for (const f of filters) {
    if (!OPS.includes(f?.op) || f.value === undefined) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid filter.');
    if ((f.op === 'in' || f.op === 'not-in' || f.op === 'array-contains-any') && (!Array.isArray(f.value) || f.value.length > 30)) {
      throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid filter values.');
    }
    const value = fromWire(f.value);
    if (value instanceof FieldValue) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid filter.');
    q = q.where(field(f.field), f.op, value);
  }
  const orders: any[] = Array.isArray(body.orderBy) ? body.orderBy.slice(0, 3) : [];
  for (const o of orders) q = q.orderBy(field(o?.field), o?.dir === 'desc' ? 'desc' : 'asc');
  const limit = Math.min(Math.max(Number(body.limit) || 500, 1), 500);
  const snap = await q.limit(limit).get();
  return {
    docs: snap.docs.map((d) => ({ id: d.id, path: d.ref.path, exists: true, data: toWire(d.ref.path, d.raw()!, uid) })),
  };
}

const hasOnly = (o: any, keys: string[]) => isPlainObject(o) && Object.keys(o).every((k) => keys.includes(k));
const str = (v: any, max: number, min = 1) => typeof v === 'string' && v.length >= min && v.length <= max;
const num = (v: any, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const timeLike = (v: any) => typeof v === 'number' || v instanceof Timestamp;
const phone = (v: any) => typeof v === 'string' && /^(\+27[0-9]{9}|0[0-9]{9}|\+[1-9][0-9]{7,14})$/.test(v);
const version = (v: any) => typeof v === 'string' && v.length <= 20 && /^[0-9]+\.[0-9]+(\.[0-9]+)?$/.test(v);

function changedKeys(a: DocumentData, b: DocumentData): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !deepEqual(a[k], b[k]));
}
const only = (changed: string[], keys: string[]) => changed.every((k) => keys.includes(k));

async function userUpdateAllowed(before: DocumentData, after: DocumentData, now: Timestamp, read: Reader): Promise<boolean> {
  const changed = changedKeys(before, after);
  if (!changed.length) return true;
  const server = (v: any) => v instanceof Timestamp && v.isEqual(now);
  const namePhone = str(after.fullName, 100, 2) && phone(after.phone);
  if (before.role === 'PASSENGER' && only(changed, ['fullName', 'phone']) && namePhone) return true;
  if (before.role === 'DRIVER' && only(changed, ['fullName', 'phone', 'isOnline', 'lastHeartbeat']) && namePhone) {
    if (changed.includes('isOnline') && after.isOnline !== false) return false;
    if ('lastHeartbeat' in after && !timeLike(after.lastHeartbeat)) return false;
    return true;
  }
  if (only(changed, ['marketingConsent'])) {
    const m = after.marketingConsent;
    return hasOnly(m, ['optedIn', 'updatedAt']) && typeof m.optedIn === 'boolean' && server(m.updatedAt);
  }
  if (only(changed, ['termsConsent', 'privacyAcknowledgement'])) {
    const legal = await read('config/legal');
    const tv = legal ? legal.activeTermsVersion : '1.0';
    const pv = legal ? legal.activePrivacyNoticeVersion : '1.0';
    const t = after.termsConsent;
    const p = after.privacyAcknowledgement;
    return version(tv) && version(pv) &&
      hasOnly(t, ['version', 'acceptedAt']) && t.version === tv && server(t.acceptedAt) &&
      hasOnly(p, ['version', 'acknowledgedAt']) && p.version === pv && server(p.acknowledgedAt);
  }
  if (only(changed, ['createdAt']) && !('createdAt' in before)) return timeLike(after.createdAt);
  if (before.role === 'DRIVER' && only(changed, ['vehicleInfo', 'eliteScanLedger', 'updatedAt', 'eliteScanLastError'])) {
    if (changed.includes('vehicleInfo')) {
      if (!isPlainObject(before.vehicleInfo) || !isPlainObject(after.vehicleInfo)) return false;
      if (!only(changedKeys(before.vehicleInfo, after.vehicleInfo), ['eliteScanStatus'])) return false;
      if (!['INCOMPLETE_UPLOAD', 'AWAITING_MANUAL_REVIEW'].includes(after.vehicleInfo.eliteScanStatus)) return false;
    }
    if (changed.includes('eliteScanLedger')) {
      const l = after.eliteScanLedger;
      const prev = isPlainObject(before.eliteScanLedger) ? before.eliteScanLedger : {};
      if (!isPlainObject(l) || !only(changedKeys(prev, l), ['initialAttemptsUsed', 'initialFreeAllowance', 'lastScanId', 'paymentStatus'])) return false;
      if (Number(l.initialAttemptsUsed || 0) < Number(prev.initialAttemptsUsed || 0)) return false;
    }
    if (changed.includes('eliteScanLastError') && !str(after.eliteScanLastError, 300, 0)) return false;
    return true;
  }
  return false;
}

function approvedDriver(u: DocumentData | null) {
  return !!u && u.role === 'DRIVER' && u.verificationStatus === 'APPROVED' && u.status !== 'SUSPENDED' && u.accountStatus !== 'SUSPENDED';
}

async function canWrite(uid: string, parts: string[], before: DocumentData | null, after: DocumentData | null, now: Timestamp, read: Reader, tx: Transaction): Promise<boolean> {
  const [top, id, sub, subId] = parts;
  if (top === 'users') {
    if (id !== uid) return false;
    if (!sub) return !!before && !!after && userUpdateAllowed(before, after, now, read);
    if (sub === 'savedPlaces') {
      if (!after) return true;
      return hasOnly(after, ['id', 'title', 'address', 'latitude', 'longitude', 'placeType', 'createdAt', 'updatedAt']) &&
        after.id === subId && str(after.title, 50) && str(after.address, 300) &&
        num(after.latitude, -90, 90) && num(after.longitude, -180, 180) &&
        ['HOME', 'WORK', 'FAVOURITE'].includes(after.placeType) && timeLike(after.createdAt) && timeLike(after.updatedAt);
    }
    if (sub === 'emergencyContacts') {
      if (!after) return true;
      if (!before) {
        const existing = await tx.get(getDocumentStore().collection(`users/${uid}/emergencyContacts`));
        if (existing.size >= 3) return false;
      }
      return hasOnly(after, ['contactId', 'name', 'phone', 'relationship', 'createdAt']) &&
        after.contactId === subId && str(after.name, 50) && str(after.relationship, 30) && phone(after.phone) && timeLike(after.createdAt);
    }
    if (sub === 'rejectedTrips') {
      if (!after) return true;
      return !before && hasOnly(after, ['rejectedAt']) && timeLike(after.rejectedAt) &&
        approvedDriver(await read(`users/${uid}`)) && !!(await read(`trips/${subId}`));
    }
    return false;
  }
  if (top === 'user_notifications' && id === uid && sub === 'items') {
    if (!after) return !!before && before.read === true;
    if (!before) {
      return str(after.title, 120, 0) && str(after.body, 500, 0) && str(after.type, 64) && after.read === false &&
        timeLike(after.createdAt) && Object.keys(after).length <= 16;
    }
    return only(changedKeys(before, after), ['read']) && typeof after.read === 'boolean';
  }
  if (top === 'elite_scans' && !sub) {
    return !before && !!after && after.driverUid === uid && after.scanId === id && Array.isArray(after.photos) &&
      ['SUBMITTED', 'AWAITING_MANUAL_REVIEW'].includes(after.reviewStatus) &&
      (await read(`users/${uid}`))?.role === 'DRIVER';
  }
  if (top === 'trips' && sub === 'messages' && after) {
    const trip = await read(`trips/${id}`);
    if (!trip || (trip.passengerUid !== uid && trip.driverUid !== uid)) return false;
    if (!before) {
      return hasOnly(after, ['messageId', 'senderUid', 'recipientUid', 'text', 'timestamp', 'isRead', 'deliveryStatus', 'createdAt']) &&
        after.messageId === subId && after.senderUid === uid && after.recipientUid !== uid &&
        [trip.passengerUid, trip.driverUid].includes(after.recipientUid) && str(after.text, 1000) &&
        after.isRead === false && (after.deliveryStatus === undefined || after.deliveryStatus === 'SENT') &&
        timeLike(after.timestamp) && ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(trip.status);
    }
    return before.recipientUid === uid && only(changedKeys(before, after), ['isRead', 'deliveryStatus', 'readAt']) &&
      after.isRead === true && after.deliveryStatus === 'READ';
  }
  return false;
}

export async function gatewayCommit(caller: Caller, writes: unknown) {
  const uid = caller.uid;
  if (!uid) throw denied();
  if (!Array.isArray(writes) || !writes.length || writes.length > 200) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid writes.');
  const store = getDocumentStore();
  const ops = writes.map((w: any) => {
    const parts = segments(w?.path, true);
    if (!['set', 'update', 'delete'].includes(w.type)) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid write.');
    const data = w.type === 'delete' ? null : fromWire(w.data);
    if (w.type !== 'delete' && !isPlainObject(data)) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid data.');
    if (w.type === 'update') for (const k of Object.keys(data)) if (k.split('.').some((s) => !s || s === '__proto__')) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Invalid field.');
    return { type: w.type as 'set' | 'update' | 'delete', parts, ref: store.doc(parts.join('/')) as DocumentReference, data, merge: w.merge === true };
  });
  if (new Set(ops.map((o) => o.ref.path)).size !== ops.length) throw new GatewayError(400, 'INVALID_ARGUMENT', 'Duplicate writes.');
  await store.runTransaction(async (tx) => {
    const now = Timestamp.now();
    const cache = new Map<string, DocumentData | null>();
    const read: Reader = async (p) => {
      if (!cache.has(p)) {
        const s = await tx.get(store.doc(p));
        cache.set(p, s.exists ? s.raw()! : null);
      }
      return cache.get(p)!;
    };
    for (const op of ops) {
      const before = await read(op.ref.path);
      if (op.type === 'update' && !before) throw new GatewayError(404, 'NOT_FOUND', 'Record not found.');
      const after = op.type === 'delete' ? null : previewWrite(before, { type: op.type, data: op.data, merge: op.merge }, now);
      if (!(await canWrite(uid, op.parts, before, after, now, read, tx))) throw denied();
      if (after && before && op.parts[0] === 'users' && op.parts[2] === 'emergencyContacts' && before.phone === after.phone) {
        // Verification belongs to the server and survives edits that keep the same phone number.
        if (before.verification !== undefined) after.verification = before.verification;
        if (before.isVerified !== undefined) after.isVerified = before.isVerified;
      }
      if (after) tx.set(op.ref, after);
      else tx.delete(op.ref);
    }
  });
  return { ok: true };
}
