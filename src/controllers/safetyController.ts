import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { logAdminAction } from '../audit/auditLogger';
import { sosHonestyFields } from '../safety/sosHonesty';

export async function triggerPassengerSos(req: AuthenticatedRequest, res: Response): Promise<void> {
  const passengerUid = req.uid!;
  const { tripId, currentLocation, requestId } = req.body;

  const trimmedRequestId = typeof requestId === 'string' ? requestId.trim() : '';
  if (!trimmedRequestId) {
    res.status(400).json({ error: 'Valid requestId (idempotency key) is required.' });
    return;
  }

  try {
    const result = await db.runTransaction(async (transaction) => {
      const existingQuery = await db.collection('safety_incidents')
        .where('idempotencyKey', '==', trimmedRequestId)
        .limit(5)
        .get();
      const existingDoc = existingQuery.docs.find((doc) => doc.data()?.passengerUid === passengerUid);

      if (existingDoc) {
        return {
          incidentId: existingDoc.id,
          status: existingDoc.data()?.status || 'SUBMITTED',
          ...sosHonestyFields(),
        };
      }

      let driverUid = null;
      let pickupLocation = null;
      let destination = null;

      if (tripId && typeof tripId === 'string' && tripId.trim() !== '') {
        const tripRef = db.collection('trips').doc(tripId);
        const tripSnap = await transaction.get(tripRef);

        if (!tripSnap.exists) {
          throw new Error('NOT_FOUND: Referenced trip does not exist.');
        }

        const tripData = tripSnap.data()!;
        if (tripData.passengerUid !== passengerUid) {
          throw new Error('PERMISSION_DENIED: Trip ownership mismatch.');
        }

        const eligibleStatuses = ['REQUESTED', 'ACCEPTED', 'IN_PROGRESS'];
        if (!eligibleStatuses.includes(tripData.status)) {
          throw new Error(`FAILED_PRECONDITION: Trip is not in an eligible active state (current: ${tripData.status}).`);
        }

        driverUid = tripData.driverUid || null;
        pickupLocation = tripData.pickupLocation || null;
        destination = tripData.destination || null;
      }

      const newIncidentRef = db.collection('safety_incidents').doc();
      const incidentData = {
        incidentId: newIncidentRef.id,
        passengerUid,
        tripId: tripId || null,
        driverUid,
        incidentType: 'SOS_ALERT',
        description: 'Passenger recorded an SOS incident for Elite Go operations.',
        status: 'SUBMITTED',
        ...sosHonestyFields(),
        idempotencyKey: trimmedRequestId,
        passengerLocation: currentLocation || null,
        pickupLocation,
        destination,
        submittedAt: FieldValue.serverTimestamp()
      };

      transaction.set(newIncidentRef, incidentData);
      return { incidentId: newIncidentRef.id, status: 'SUBMITTED', ...sosHonestyFields() };
    });

    // Authoritative alert fan-out (inbox + FCM or EMULATOR_SKIP). Never blocks SOS response.
    try {
      const { notifySafetySosToOps } = await import('../services/notificationService');
      await notifySafetySosToOps(result.incidentId, passengerUid, tripId || null);
    } catch (notifyErr: any) {
      console.warn('[SOS] notifySafetySosToOps failed:', notifyErr?.message);
    }

    try {
      const { dispatchSupportOrSafety } = await import('../services/emailDispatch');
      dispatchSupportOrSafety({
        uid: passengerUid,
        caseId: result.incidentId,
        safety: true,
      });
    } catch {
      /* SOS response must not fail because email is unavailable */
    }

    res.status(200).json(result);
  } catch (error: any) {
    const msg = error.message || '';
    if (msg.startsWith('NOT_FOUND')) {
      res.status(404).json({ error: msg.replace('NOT_FOUND: ', '') });
    } else if (msg.startsWith('PERMISSION_DENIED')) {
      res.status(403).json({ error: msg.replace('PERMISSION_DENIED: ', '') });
    } else if (msg.startsWith('FAILED_PRECONDITION')) {
      res.status(400).json({ error: msg.replace('FAILED_PRECONDITION: ', '') });
    } else {
      res.status(500).json({ error: msg || 'Failed to process SOS alert.' });
    }
  }
}

export async function updateSafetyIncidentStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const { incidentId } = req.params;
  const { newStatus, assignedToUid, investigationNote } = req.body;

  const trimmedIncidentId = incidentId ? incidentId.trim() : '';
  if (!trimmedIncidentId) {
    res.status(400).json({ error: 'Valid incidentId is required.' });
    return;
  }

  const incidentRef = db.collection('safety_incidents').doc(trimmedIncidentId);
  const incidentSnap = await incidentRef.get();
  if (!incidentSnap.exists) {
    res.status(404).json({ error: 'Safety incident record not found.' });
    return;
  }

  const previous = incidentSnap.data() || {};
  const note = typeof investigationNote === 'string' ? investigationNote.trim().slice(0, 2000) : '';
  const assignee =
    typeof assignedToUid === 'string' && assignedToUid.trim() ? assignedToUid.trim().slice(0, 128) : null;
  const historyEntry = {
    atMs: Date.now(),
    byUid: adminUid,
    previousStatus: previous.status || null,
    newStatus,
    assignedToUid: assignee || previous.assignedToUid || null,
    note: note || null,
    // Honest: Admin status changes are operational records — not emergency-service dispatch.
    emergencyServicesClaimed: false,
  };
  const priorHistory = Array.isArray(previous.investigationHistory) ? previous.investigationHistory : [];
  const investigationHistory = [...priorHistory, historyEntry].slice(-50);

  const now = FieldValue.serverTimestamp();
  const patch: Record<string, unknown> = {
    status: newStatus,
    updatedAt: now,
    investigationHistory,
    lastUpdatedByUid: adminUid,
  };
  if (assignee) patch.assignedToUid = assignee;
  if (note) {
    patch.lastInvestigationNote = note;
    patch.lastInvestigationNoteAt = now;
    patch.lastInvestigationNoteByUid = adminUid;
  }

  await db.runTransaction(async (transaction) => {
    transaction.update(incidentRef, patch);
  });

  await logAdminAction(adminUid, `UPDATE_INCIDENT_STATUS_${newStatus}`, 'safety_incidents', trimmedIncidentId, {
    status: newStatus,
    previousStatus: previous.status || null,
    assignedToUid: assignee,
    investigationNote: note || null,
    emergencyServicesClaimed: false,
  });

  try {
    const passengerUid = String(incidentSnap.data()?.passengerUid || '');
    if (passengerUid) {
      const { notifySafetyUpdate } = await import('../services/notificationService');
      await notifySafetyUpdate(passengerUid, trimmedIncidentId, String(newStatus));
    }
  } catch (notifyErr: any) {
    console.warn('[SOS] notifySafetyUpdate failed:', notifyErr?.message);
  }

  res.status(200).json({
    success: true,
    incidentId: trimmedIncidentId,
    status: newStatus,
    assignedToUid: assignee || previous.assignedToUid || null,
    investigationHistoryCount: investigationHistory.length,
    emergencyServicesClaimed: false,
  });
}
