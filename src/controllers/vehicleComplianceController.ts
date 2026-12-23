import type { Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import type { AuthenticatedRequest } from '../middleware/auth';
import {
  clearVehicleComplianceOverride,
  evaluateDriverVehicleCompliance,
  listAdminVehicleCompliance,
  setVehicleComplianceOverride,
  upsertVehicleComplianceFromUser,
} from '../services/vehicleComplianceService';

export async function listVehicleComplianceHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const deskFilter = typeof req.query.desk === 'string' ? req.query.desk : typeof req.query.filter === 'string' ? req.query.filter : undefined;
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const registration = typeof req.query.registration === 'string' ? req.query.registration : undefined;
  const driverUid = typeof req.query.driverUid === 'string' ? req.query.driverUid : undefined;
  const limit = req.query.limit != null ? Number(req.query.limit) : undefined;
  res.json(
    await listAdminVehicleCompliance({
      deskFilter,
      q,
      registration,
      driverUid,
      limit: Number.isFinite(limit) ? limit : undefined,
    })
  );
}

export async function getVehicleComplianceHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const driverUid = String(req.params.driverUid || '').trim();
  if (!driverUid) {
    res.status(400).json({ error: 'driverUid required.' });
    return;
  }
  await upsertVehicleComplianceFromUser(driverUid);
  const compliance = await evaluateDriverVehicleCompliance(driverUid);
  res.json({ driverUid, compliance });
}

export async function setVehicleComplianceOverrideHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = String(req.params.driverUid || '').trim();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const reason = String(body.reason ?? '');
    const expiresAtMs = Number(body.expiresAtMs ?? body.expiresAt ?? 0);
    const adminUid = String(req.user?.uid ?? '');
    const override = await setVehicleComplianceOverride({ driverUid, adminUid, reason, expiresAtMs });
    res.json({ driverUid, override });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Request failed.' });
  }
}

export async function clearVehicleComplianceOverrideHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const driverUid = String(req.params.driverUid || '').trim();
  const adminUid = String(req.user?.uid ?? '');
  await clearVehicleComplianceOverride(driverUid, adminUid);
  res.json({ driverUid, cleared: true });
}

/** Authorised Admin: set applicable document requirements for one driver vehicle. */
export async function setDriverDocumentRequirementsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUid = String(req.params.driverUid || '').trim();
    if (!driverUid) {
      res.status(400).json({ error: 'driverUid required.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const reason = String(body.reason ?? '').trim();
    if (reason.length < 8) {
      res.status(400).json({ error: 'reason is required (min 8 characters) for audit.' });
      return;
    }
    const adminUid = String(req.user?.uid ?? '');
    const vehiclePatch: Record<string, unknown> = {};
    if (typeof body.insuranceRequired === 'boolean') vehiclePatch.insuranceRequired = body.insuranceRequired;
    if (typeof body.licenceDiscRequired === 'boolean') vehiclePatch.licenceDiscRequired = body.licenceDiscRequired;
    const licencePatch: Record<string, unknown> = {};
    if (typeof body.prdpRequired === 'boolean') licencePatch.prdpRequired = body.prdpRequired;
    if (!Object.keys(vehiclePatch).length && !Object.keys(licencePatch).length) {
      res.status(400).json({ error: 'Provide insuranceRequired, licenceDiscRequired and/or prdpRequired.' });
      return;
    }
    const userRef = db.collection('users').doc(driverUid);
    const snap = await userRef.get();
    if (!snap.exists || String(snap.data()?.role || '').toUpperCase() !== 'DRIVER') {
      res.status(404).json({ error: 'Driver not found.' });
      return;
    }
    const update: Record<string, unknown> = {
      documentRequirementUpdatedAt: Date.now(),
      documentRequirementUpdatedBy: adminUid,
      documentRequirementUpdateReason: reason.slice(0, 500),
    };
    if (Object.keys(vehiclePatch).length) {
      update.vehicleInfo = { ...(snap.data()?.vehicleInfo ?? {}), ...vehiclePatch };
    }
    if (Object.keys(licencePatch).length) {
      update.licenceInfo = { ...(snap.data()?.licenceInfo ?? {}), ...licencePatch };
    }
    await userRef.set(update, { merge: true });
    await db.collection('admin_audit_logs').add({
      adminUid,
      action: 'DRIVER_DOCUMENT_REQUIREMENTS_UPDATED',
      driverUid,
      details: JSON.stringify({ vehiclePatch, licencePatch, reason }),
      timestamp: Date.now(),
      createdAt: FieldValue.serverTimestamp(),
    });
    await upsertVehicleComplianceFromUser(driverUid);
    const compliance = await evaluateDriverVehicleCompliance(driverUid);
    res.json({
      driverUid,
      vehicleInfo: (await userRef.get()).data()?.vehicleInfo ?? null,
      licenceInfo: (await userRef.get()).data()?.licenceInfo ?? null,
      compliance,
    });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Request failed.' });
  }
}
