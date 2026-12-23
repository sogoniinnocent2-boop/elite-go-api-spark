/**
 * Elite Go — Operating Disc Controller (Stage 6)
 */

import { Request, Response } from 'express';
import {
  issueDisc,
  renewDisc,
  verifyDisc,
  getActiveDisc,
  getDriverDiscs,
  suspendDisc,
  revokeDisc,
  reinstateDisc,
} from '../services/discService';
import { db } from '../config/firebase';
import { collectAll } from '../services/firestoreScan';

import { assertActiveAdmin } from '../middleware/roles';

async function assertAdmin(uid: string): Promise<boolean> {
  return assertActiveAdmin(uid, ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN']);
}

// ── POST /api/v1/disc/issue ────────────────────────────────────────────────────
export async function issueDiscHandler(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  try {
    const userSnap = await db.collection('users').doc(driverUid).get();
    const user = userSnap.data() || {};
    if (String(user.role || '') !== 'DRIVER') {
      res.status(403).json({ error: 'Only an Elite Driver account can issue an operating disc.' }); return;
    }
    const verification = String(user.verificationStatus || '').toUpperCase();
    if (verification !== 'APPROVED') {
      res.status(403).json({ error: 'The driver must be approved before an operating disc can be issued.' }); return;
    }
    const vehicle = user.vehicleInfo || {};
    const driverName = String(user.fullName || req.body?.driverName || '').trim();
    const vehicleRegNumber = String(vehicle.registrationNumber || req.body?.vehicleRegNumber || '').trim();
    const vehicleMake = String(vehicle.make || req.body?.vehicleMake || '').trim();
    const vehicleModel = String(vehicle.model || req.body?.vehicleModel || '').trim();
    if (!driverName || !vehicleRegNumber || !vehicleMake || !vehicleModel) {
      res.status(400).json({ error: 'A driver name and the approved vehicle make, model and registration are required.' }); return;
    }
    if (vehicle.registrationNumber) {
      const profileReg = String(vehicle.registrationNumber).toUpperCase().replace(/\s/g, '');
      const requestedReg = vehicleRegNumber.toUpperCase().replace(/\s/g, '');
      if (profileReg && requestedReg !== profileReg) {
        res.status(403).json({ error: 'The disc must use the vehicle registered on this driver account.' }); return;
      }
    }
    const disc = await issueDisc({ driverUid, driverName, vehicleRegNumber, vehicleMake, vehicleModel });
    // Don't send full base64 PDF in issue response — driver fetches it separately
    const { pdfBase64: _pdf, qrDataUrl: _qr, ...discSafe } = disc as any;
    res.json({ disc: discSafe });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}

// ── POST /api/v1/disc/:discId/renew ───────────────────────────────────────────
export async function renewDiscHandler(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  try {
    const userSnap = await db.collection('users').doc(driverUid).get();
    const user = userSnap.data() || {};
    if (String(user.verificationStatus || '').toUpperCase() !== 'APPROVED') {
      res.status(403).json({ error: 'The driver must be approved before an operating disc can be renewed.' }); return;
    }
    const vehicle = user.vehicleInfo || {};
    const vehicleRegNumber = String(vehicle.registrationNumber || req.body?.vehicleRegNumber || '').trim();
    const vehicleMake = String(vehicle.make || req.body?.vehicleMake || '').trim();
    const vehicleModel = String(vehicle.model || req.body?.vehicleModel || '').trim();
    if (!vehicleRegNumber || !vehicleMake || !vehicleModel) {
      res.status(400).json({ error: 'vehicleRegNumber, vehicleMake, vehicleModel are required.' }); return;
    }
    const disc = await renewDisc(driverUid, vehicleRegNumber, vehicleMake, vehicleModel);
    const { pdfBase64: _pdf, qrDataUrl: _qr, ...discSafe } = disc as any;
    res.json({ disc: discSafe });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}

// ── GET /api/v1/disc/verify/:discNumber (PUBLIC) ──────────────────────────────
export async function verifyDiscHandler(req: Request, res: Response): Promise<void> {
  const { discNumber } = req.params;
  try {
    const result = await verifyDisc(discNumber);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── GET /api/v1/disc/my ────────────────────────────────────────────────────────
export async function getMyDiscsHandler(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  try {
    const discs = await getDriverDiscs(driverUid);
    const safe = discs.map(({ pdfBase64: _pdf, qrDataUrl: _qr, ...d }: any) => d);
    res.json({ discs: safe });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── GET /api/v1/disc/my/active/pdf ─────────────────────────────────────────────
export async function getDiscPDF(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  try {
    const disc = await getActiveDisc(driverUid);
    if (!disc) { res.status(404).json({ error: 'No active operating disc found.' }); return; }
    if (!disc.pdfBase64) { res.status(404).json({ error: 'PDF not yet generated.' }); return; }

    const buf = Buffer.from(disc.pdfBase64, 'base64');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="EliteGo-Disc-${disc.discNumber}.pdf"`);
    res.send(buf);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── Admin: GET /api/v1/admin/discs ────────────────────────────────────────────
export async function adminListDiscsHandler(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden.' }); return; }

  const status = req.query.status as string | undefined;
  // A status filter is applied to EVERY disc, then the newest 100 are returned
  // (was: newest 100 discs first, then filtered, so older discs of that status were invisible).
  const sorted = status
    ? (await collectAll(db.collection('operatingDiscs').where('status', '==', status), { label: 'admin-disc-list', ceiling: 20000 })).sort(
        (a, b) => Number(b.data().createdAt || 0) - Number(a.data().createdAt || 0)
      )
    : (await db.collection('operatingDiscs').orderBy('createdAt', 'desc').limit(100).get()).docs;
  const discs = sorted.slice(0, 100).map((d) => {
    const { pdfBase64: _pdf, qrDataUrl: _qr, ...safe } = d.data() as any;
    return safe;
  });
  res.json({ discs });
}

// ── Admin: POST /api/v1/admin/discs/:discId/suspend ───────────────────────────
export async function adminSuspendDiscHandler(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden.' }); return; }

  const { discId } = req.params;
  const { reason } = req.body;
  if (!reason) { res.status(400).json({ error: 'reason is required.' }); return; }
  await suspendDisc(adminUid, discId, reason);
  res.json({ success: true });
}

// ── Admin: POST /api/v1/admin/discs/:discId/revoke ────────────────────────────
export async function adminRevokeDiscHandler(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden.' }); return; }

  const { discId } = req.params;
  const { reason } = req.body;
  if (!reason) { res.status(400).json({ error: 'reason is required.' }); return; }
  await revokeDisc(adminUid, discId, reason);
  res.json({ success: true });
}

// ── Admin: POST /api/v1/disc/admin/:discId/reinstate ──────────────────────────
export async function adminReinstateDiscHandler(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden.' }); return; }

  const { discId } = req.params;
  const { reason } = req.body;
  if (!reason) { res.status(400).json({ error: 'reason is required.' }); return; }
  try {
    await reinstateDisc(adminUid, discId, reason);
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Reinstate failed.' });
  }
}
