import { Request, Response } from 'express';
import {
  createFounderMessage,
  listDriverFounderMessages,
  getFounderMessageForDriver,
  reopenFounderMessage,
  driverReplyFounderMessage,
  adminListFounderMessages,
  adminGetFounderMessage,
  adminReplyFounderMessage,
  adminPatchFounderMessage,
  adminEscalateFounderMessage,
  founderInboxMetrics,
  assertFounderAccess,
  getAutoAcceptSettings,
  setAutoAcceptSettings,
  reserveNextTrip,
  releaseReservation,
  getActiveReservation,
  promoteReservationIfReady,
  getDestinationMode,
  setDestinationMode,
  findReturnTrips,
  listVerificationStudio,
  confirmVerificationSlot,
  createDispute,
  listDriverDisputes,
  adminListDisputes,
  getSafeStopGuidance,
  adminListAutoAcceptAudit,
  adminListReservations,
} from '../services/driverExcellenceService';

function uid(req: Request): string | null {
  return (req as any).user?.uid ?? (req as any).uid ?? null;
}

function statusOf(e: any): number {
  return typeof e?.status === 'number' ? e.status : 400;
}
import { CursorError, parsePageRequest } from '../services/adminPagination';

export async function postFounderMessage(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await createFounderMessage(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function getFounderMessages(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({
      messages: await listDriverFounderMessages(driverUid),
      expectationNote:
        'Replies are not guaranteed to be immediate. Not an emergency channel.',
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getFounderMessage(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ message: await getFounderMessageForDriver(driverUid, req.params.messageId) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function postFounderReopen(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ message: await reopenFounderMessage(driverUid, req.params.messageId, req.body?.note) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function postFounderDriverReply(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({
      message: await driverReplyFounderMessage(driverUid, req.params.messageId, req.body?.body || req.body?.message),
    });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function getAutoAccept(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json({ settings: await getAutoAcceptSettings(driverUid) });
}

export async function putAutoAccept(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ settings: await setAutoAcceptSettings(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postReserve(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await reserveNextTrip(driverUid, String(req.body?.tripId || '')));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postReleaseReserve(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await releaseReservation(driverUid, req.params.tripId));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getReservation(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json({ reservation: await getActiveReservation(driverUid) });
}

export async function postPromoteReservation(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await promoteReservationIfReady(driverUid));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getDestMode(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json(await getDestinationMode(driverUid));
}

export async function putDestMode(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await setDestinationMode(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getReturnTrips(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await findReturnTrips(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getVerificationStudio(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json(await listVerificationStudio(driverUid));
}

export async function postVerificationSlot(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await confirmVerificationSlot(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postDispute(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json({ dispute: await createDispute(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getDisputes(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json({ disputes: await listDriverDisputes(driverUid) });
}

export async function getSafeStop(req: Request, res: Response) {
  if (!uid(req)) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json(getSafeStopGuidance());
}

// Admin founder
export async function adminFounderList(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    await assertFounderAccess(adminUid);
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const out = await adminListFounderMessages({ status, q, page: parsePageRequest(req.query, { limit: 150 }) });
    res.json({ messages: out.rows, hasMore: out.hasMore, nextCursor: out.nextCursor, pageSize: out.pageSize });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminFounderGet(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ message: await adminGetFounderMessage(adminUid, req.params.messageId) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminFounderReply(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({
      message: await adminReplyFounderMessage(adminUid, req.params.messageId, req.body?.body || ''),
    });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminFounderPatch(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ message: await adminPatchFounderMessage(adminUid, req.params.messageId, req.body ?? {}) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminFounderEscalate(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({
      message: await adminEscalateFounderMessage(adminUid, req.params.messageId, req.body?.reason || ''),
    });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminFounderMetrics(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    await assertFounderAccess(adminUid);
    res.json(await founderInboxMetrics());
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminExcellenceDisputes(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getAdminRole } = await import('../services/driverExcellenceService');
    const role = await getAdminRole(adminUid);
    const ok = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_AGENT', 'FOUNDER', 'FOUNDER_DELEGATE'].includes(
      String(role)
    );
    if (!ok) { res.status(403).json({ error: 'Forbidden' }); return; }
    const out = await adminListDisputes(parsePageRequest(req.query, { limit: 100 }));
    res.json({ disputes: out.rows, hasMore: out.hasMore, nextCursor: out.nextCursor, pageSize: out.pageSize });
  } catch (e: any) {
    if (e instanceof CursorError) { res.status(400).json({ error: e.message }); return; }
    res.status(403).json({ error: e.message });
  }
}

export async function adminExcellenceReservations(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getAdminRole } = await import('../services/driverExcellenceService');
    const role = await getAdminRole(adminUid);
    if (!['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER'].includes(String(role))) {
      res.status(403).json({ error: 'Forbidden' }); return;
    }
    const out = await adminListReservations(parsePageRequest(req.query, { limit: 100 }));
    res.json({ reservations: out.rows, hasMore: out.hasMore, nextCursor: out.nextCursor, pageSize: out.pageSize });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminExcellenceAutoAccept(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getAdminRole } = await import('../services/driverExcellenceService');
    const role = await getAdminRole(adminUid);
    if (!['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER'].includes(String(role))) {
      res.status(403).json({ error: 'Forbidden' }); return;
    }
    res.json({ audit: await adminListAutoAcceptAudit() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}
