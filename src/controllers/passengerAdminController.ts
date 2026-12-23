import { Response } from 'express';
import crypto from 'crypto';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { collectAll } from '../services/firestoreScan';
import { pageMeta, parsePageRequest, readPage } from '../services/adminPagination';
import { logAdminAction } from '../audit/auditLogger';
import { sosHonestyFields } from '../safety/sosHonesty';
import { CATEGORY_TARIFF } from '../services/pricing/categoryTariffs';

function mapErr(error: any, res: Response) {
  const msg = String(error?.message || 'Request failed.');
  const status = typeof error?.status === 'number' ? error.status : 400;
  res.status(status).json({ error: msg });
}

/** GET /admin/passenger-support-cases */
export async function listPassengerSupportCases(req: AuthenticatedRequest, res: Response) {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    let query: FirebaseFirestore.Query = db.collection('support_cases').orderBy('createdAt', 'desc').limit(100);
    if (status) {
      query = db
        .collection('support_cases')
        .where('status', '==', status)
        .orderBy('createdAt', 'desc')
        .limit(100);
    }
    const snap = await query.get();
    res.status(200).json({
      cases: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
    });
  } catch (e: any) {
    // Fallback without composite index
    try {
      const snap = await db.collection('support_cases').limit(100).get();
      let rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const status = typeof req.query.status === 'string' ? req.query.status : null;
      if (status) rows = rows.filter((r: any) => r.status === status);
      rows.sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
      res.status(200).json({ cases: rows });
    } catch (err: any) {
      mapErr(err, res);
    }
  }
}

/** GET /admin/passenger-sos-incidents — SOS + passenger safety check-in incidents */
export async function listPassengerSosIncidents(_req: AuthenticatedRequest, res: Response) {
  try {
    // SOS is a safety queue: read EVERY incident, then filter to SOS (was: any 150, so an SOS could be hidden).
    const snap = { docs: await collectAll(db.collection('safety_incidents'), { label: 'admin-sos-incidents', ceiling: 50_000 }) };
    const incidents = snap.docs
      .map((d) => {
        const row = { id: d.id, ...d.data() } as Record<string, any>;
        return {
          ...row,
          type: row.type || row.incidentType || null,
          ...sosHonestyFields(),
        };
      })
      .filter((row: any) => {
        const type = String(row.type || row.incidentType || '').toUpperCase();
        const source = String(row.source || '').toUpperCase();
        return (
          type.includes('SOS') ||
          type.includes('CHECK_IN') ||
          source.includes('PASSENGER') ||
          source.includes('SOS') ||
          !!row.passengerUid
        );
      })
      .sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
    res.status(200).json({ incidents });
  } catch (e: any) {
    mapErr(e, res);
  }
}

/**
 * GET /admin/safety-incidents — full Admin SDK list for Safety Centre.
 * Client must not list safety_incidents via Firestore rules (L761 requires
 * passengerUid owner or SAFETY_OFFICER/SUPER_ADMIN; missing passengerUid throws).
 */
export async function listAdminSafetyIncidents(req: AuthenticatedRequest, res: Response) {
  try {
    const passengerUid =
      typeof req.query.passengerUid === 'string' ? req.query.passengerUid.trim() : '';
    // Every incident (optionally of one passenger); was an arbitrary 200 / 100 page that could hide a safety report.
    const query: FirebaseFirestore.Query = passengerUid
      ? db.collection('safety_incidents').where('passengerUid', '==', passengerUid)
      : db.collection('safety_incidents');
    const snap = { docs: await collectAll(query, { label: 'admin-safety-incidents', ceiling: 50_000 }) };
    const incidents = snap.docs
      .map((d) => {
        const row = { id: d.id, incidentId: d.id, ...d.data() } as Record<string, any>;
        return {
          ...row,
          incidentType: row.incidentType || row.type || 'UNKNOWN',
          passengerUid: row.passengerUid ?? null,
          ...sosHonestyFields(),
        };
      })
      .sort((a: any, b: any) => (b.createdAt || b.submittedAt || 0) - (a.createdAt || a.submittedAt || 0));
    res.status(200).json({ incidents, count: incidents.length });
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** GET /admin/passenger-ratings — moderation list */
export async function listPassengerRatings(_req: AuthenticatedRequest, res: Response) {
  try {
    const page = await readPage(db.collection('tripRatings'), parsePageRequest(_req.query, { limit: 150 }));
    const ratings = page.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
    res.status(200).json({ ratings, ...pageMeta(page) });
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** GET /admin/passenger-promotions */
export async function listPassengerPromotions(_req: AuthenticatedRequest, res: Response) {
  try {
    const snap = await db.collection('passengerPromotions').limit(100).get();
    const promotions = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
    res.status(200).json({ promotions });
  } catch (e: any) {
    mapErr(e, res);
  }
}

const nonNegInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const PROMO_CATEGORIES = Object.keys(CATEGORY_TARIFF);
const PROMO_PRODUCTS = ['STANDARD', 'SHARE', 'CITY_TO_CITY'];

/** Validates the optional promotion rules shared by create and patch. Absent keys are left untouched. */
function parsePromoRules(
  body: Record<string, any>,
  creating: boolean
): { fields: Record<string, unknown> } | { error: string } {
  const f: Record<string, unknown> = {};
  if (typeof body.name === 'string') f.name = body.name.trim().slice(0, 80);
  for (const key of ['minFareCents', 'maxDiscountCents', 'usageLimit', 'perAccountLimit'] as const) {
    if (body[key] === null) f[key] = null;
    else if (body[key] !== undefined) {
      if (!nonNegInt(body[key])) return { error: `${key} must be a non-negative integer.` };
      f[key] = body[key];
    }
  }
  if (f.perAccountLimit === 0) return { error: 'perAccountLimit must be at least 1.' };
  for (const key of ['startsAt', 'expiresAt'] as const) {
    if (body[key] === null) f[key] = null;
    else if (body[key] !== undefined) {
      const ms = typeof body[key] === 'number' ? body[key] : Date.parse(String(body[key]));
      if (!Number.isFinite(ms)) return { error: `${key} must be a timestamp.` };
      f[key] = ms;
    }
  }
  if (typeof f.startsAt === 'number' && typeof f.expiresAt === 'number' && f.expiresAt <= f.startsAt) {
    return { error: 'expiresAt must be after startsAt.' };
  }
  if (typeof body.firstRideOnly === 'boolean') f.firstRideOnly = body.firstRideOnly;
  if (body.categories !== undefined) {
    const list = Array.isArray(body.categories) ? body.categories.map((c: unknown) => String(c).toLowerCase()) : [];
    if (list.some((c: string) => !PROMO_CATEGORIES.includes(c))) return { error: 'Unknown ride category in categories.' };
    f.categories = list;
  }
  if (body.rideProducts !== undefined) {
    const list = Array.isArray(body.rideProducts) ? body.rideProducts.map((c: unknown) => String(c).toUpperCase()) : [];
    if (list.some((c: string) => !PROMO_PRODUCTS.includes(c))) return { error: 'Unknown ride product in rideProducts.' };
    f.rideProducts = list;
  }
  if (body.geo === null) f.geo = null;
  else if (body.geo !== undefined) {
    const g = body.geo || {};
    const latitude = g.latitude ?? g.lat;
    const longitude = g.longitude ?? g.lng;
    if (![latitude, longitude, g.radiusKm].every((n) => typeof n === 'number' && Number.isFinite(n)) || g.radiusKm <= 0) {
      return { error: 'geo requires numeric latitude, longitude and a positive radiusKm.' };
    }
    f.geo = { latitude, longitude, radiusKm: g.radiusKm, label: String(g.label || '').slice(0, 80) || null };
  }
  if (body.fundingSource !== undefined) {
    const src = String(body.fundingSource).toUpperCase();
    if (src !== 'ELITE_GO' && src !== 'SPONSOR') return { error: 'fundingSource must be ELITE_GO or SPONSOR.' };
    f.fundingSource = src;
  }
  if (typeof body.sponsorId === 'string') f.sponsorId = body.sponsorId.trim().slice(0, 64) || null;
  if (typeof body.sponsorName === 'string') f.sponsorName = body.sponsorName.trim().slice(0, 80) || null;
  if (creating && f.fundingSource === 'SPONSOR' && !f.sponsorId) {
    return { error: 'Sponsored promotions require sponsorId.' };
  }
  return { fields: f };
}

/** POST /admin/passenger-promotions — create active promo code (no fake payment) */
export async function createPassengerPromotion(req: AuthenticatedRequest, res: Response) {
  try {
    const code = String(req.body.code || '')
      .trim()
      .toUpperCase();
    if (!code || code.length < 3 || code.length > 32) {
      res.status(400).json({ error: 'Promo code must be 3–32 characters.' });
      return;
    }
    const percentOff =
      typeof req.body.percentOff === 'number' ? Math.min(100, Math.max(0, req.body.percentOff)) : null;
    const amountOffCents =
      typeof req.body.amountOffCents === 'number' ? Math.max(0, Math.round(req.body.amountOffCents)) : null;
    if (percentOff == null && amountOffCents == null) {
      res.status(400).json({ error: 'Provide percentOff or amountOffCents.' });
      return;
    }
    const rules = parsePromoRules(req.body, true);
    if ('error' in rules) {
      res.status(400).json({ error: rules.error });
      return;
    }

    const existing = await db
      .collection('passengerPromotions')
      .where('code', '==', code)
      .limit(1)
      .get();
    if (!existing.empty) {
      res.status(409).json({ error: 'A promotion with this code already exists.' });
      return;
    }

    const id = crypto.randomBytes(8).toString('hex');
    const record = {
      id,
      code,
      active: req.body.active !== false,
      description: String(req.body.description || '').slice(0, 300),
      percentOff,
      amountOffCents,
      perAccountLimit: 1,
      fundingSource: 'ELITE_GO',
      ...rules.fields,
      redeemedCount: 0,
      reservedCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      createdByAdminUid: req.uid!,
      note: 'Promo codes do not trigger payment capture; redemption reduces the passenger payable on eligible trips.',
    };
    await db.collection('passengerPromotions').doc(id).set(record);
    await logAdminAction(req.uid!, 'PASSENGER_PROMO_CREATE', 'passengerPromotions', id, {
      code,
      active: record.active,
    });
    res.status(201).json(record);
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** PATCH /admin/passenger-promotions/:promoId — toggle active / update copy */
export async function patchPassengerPromotion(req: AuthenticatedRequest, res: Response) {
  try {
    const promoId = String(req.params.promoId || '').trim();
    if (!promoId) {
      res.status(400).json({ error: 'promoId is required.' });
      return;
    }
    const ref = db.collection('passengerPromotions').doc(promoId);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Promotion not found.' });
      return;
    }
    const patch: Record<string, unknown> = { updatedAt: Date.now() };
    if (typeof req.body.active === 'boolean') patch.active = req.body.active;
    if (typeof req.body.description === 'string') patch.description = req.body.description.slice(0, 300);
    if (typeof req.body.percentOff === 'number') patch.percentOff = Math.min(100, Math.max(0, req.body.percentOff));
    if (typeof req.body.amountOffCents === 'number') {
      patch.amountOffCents = Math.max(0, Math.round(req.body.amountOffCents));
    }
    const rules = parsePromoRules(req.body, false);
    if ('error' in rules) {
      res.status(400).json({ error: rules.error });
      return;
    }
    Object.assign(patch, rules.fields);
    const merged = { ...snap.data(), ...patch } as Record<string, unknown>;
    if (merged.fundingSource === 'SPONSOR' && !merged.sponsorId) {
      res.status(400).json({ error: 'Sponsored promotions require sponsorId.' });
      return;
    }
    await ref.set(patch, { merge: true });
    await logAdminAction(req.uid!, 'PASSENGER_PROMO_PATCH', 'passengerPromotions', promoId, patch);
    res.status(200).json({ id: promoId, ...snap.data(), ...patch });
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** GET /admin/passenger-rewards/:uid — read-only wallet lookup */
export async function getPassengerRewardsWallet(req: AuthenticatedRequest, res: Response) {
  try {
    const passengerUid = String(req.params.uid || '').trim();
    if (!passengerUid) {
      res.status(400).json({ error: 'Passenger uid is required.' });
      return;
    }
    const userSnap = await db.collection('users').doc(passengerUid).get();
    if (!userSnap.exists || userSnap.data()?.role !== 'PASSENGER') {
      res.status(404).json({ error: 'Passenger not found.' });
      return;
    }
    const walletSnap = await db.collection('passengerRewards').doc(passengerUid).get();
    const ledgerSnap = await db
      .collection('passengerRewardLedger')
      .where('passengerUid', '==', passengerUid)
      .limit(30)
      .get();
    res.status(200).json({
      passengerUid,
      wallet: walletSnap.exists
        ? walletSnap.data()
        : {
            passengerUid,
            pointsBalance: 0,
            lifetimePoints: 0,
            tier: 'MEMBER',
            exists: false,
            currencyNote: 'No wallet document yet — created on first passenger /rewards call.',
          },
      recentLedger: ledgerSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      readOnly: true,
    });
  } catch (e: any) {
    mapErr(e, res);
  }
}
