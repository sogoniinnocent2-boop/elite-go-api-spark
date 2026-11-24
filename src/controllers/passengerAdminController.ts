import { Response } from 'express';
import crypto from 'crypto';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { logAdminAction } from '../audit/auditLogger';
import { sosHonestyFields } from '../safety/sosHonesty';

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
    const snap = await db.collection('safety_incidents').limit(150).get();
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
    let query: FirebaseFirestore.Query = db.collection('safety_incidents').limit(200);
    if (passengerUid) {
      query = db.collection('safety_incidents').where('passengerUid', '==', passengerUid).limit(100);
    }
    const snap = await query.get();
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
    const snap = await db.collection('tripRatings').limit(150).get();
    const ratings = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
    res.status(200).json({ ratings });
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
      createdAt: Date.now(),
      updatedAt: Date.now(),
      createdByAdminUid: req.uid!,
      note: 'Promo codes do not trigger payment capture; redemption adjusts eligible fare quotes only.',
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
