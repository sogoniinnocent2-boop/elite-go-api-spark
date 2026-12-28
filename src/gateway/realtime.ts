import { Response } from 'express';
import { documentChanges, getDocumentStore } from '../db/documentStore';
import { sql } from '../db/postgres';

type Listener = { uid: string; res: Response };
const listeners = new Map<string, Set<Listener>>();
const MAX_PER_USER = 8;

async function recipients(path: string): Promise<Set<string>> {
  const [top, id] = path.split('/');
  const out = new Set<string>();
  if (top === 'users' || top === 'user_notifications') {
    out.add(id);
    return out;
  }
  if (top === 'trips' || top === 'elite_send_deliveries' || top === 'safety_incidents' || top === 'elite_scans') {
    const snap = await getDocumentStore().doc(`${top}/${id}`).get();
    const d = snap.raw();
    if (d?.passengerUid) out.add(d.passengerUid);
    if (d?.driverUid) out.add(d.driverUid);
  }
  return out;
}

documentChanges.on('change', (path: string) => {
  if (!listeners.size) return;
  const top = path.split('/')[0];
  if (!['users', 'user_notifications', 'trips', 'elite_send_deliveries', 'safety_incidents', 'elite_scans'].includes(top)) return;
  if ((top === 'users' || top === 'user_notifications') && !listeners.has(path.split('/')[1])) return;
  recipients(path)
    .then((uids) => {
      for (const uid of uids) {
        for (const l of listeners.get(uid) || []) l.res.write(`event: change\ndata: ${JSON.stringify({ path })}\n\n`);
      }
    })
    .catch(() => undefined);
});

export function realtimeConnections(): number {
  let n = 0;
  for (const s of listeners.values()) n += s.size;
  return n;
}

export function openStream(uid: string, sid: string, res: Response) {
  const set = listeners.get(uid) || new Set<Listener>();
  if (set.size >= MAX_PER_USER) {
    const oldest = set.values().next().value as Listener;
    oldest.res.end();
  }
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('event: ready\ndata: {}\n\n');
  const listener = { uid, res };
  set.add(listener);
  listeners.set(uid, set);
  const beat = setInterval(async () => {
    try {
      const r = await sql('SELECT 1 FROM refresh_sessions WHERE family_id = $1::uuid AND revoked_at IS NULL AND expires_at > now() LIMIT 1', [sid]);
      if (!r.rows.length) {
        res.write('event: revoked\ndata: {}\n\n');
        res.end();
        return;
      }
      res.write(': keep-alive\n\n');
    } catch {
      res.end();
    }
  }, 25_000);
  const lifetime = setTimeout(() => res.end(), 15 * 60_000);
  res.on('close', () => {
    clearInterval(beat);
    clearTimeout(lifetime);
    set.delete(listener);
    if (!set.size) listeners.delete(uid);
  });
}
