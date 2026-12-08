import { Request, Response } from 'express';
import {
  submitVehicleChangeRequest,
  listOwnVehicleChangeRequests,
  adminListVehicleChangeRequests,
  adminDecideVehicleChangeRequest,
} from '../services/vehicleChangeService';

function uid(req: Request): string {
  return (req as any).uid ?? (req as any).user?.uid ?? '';
}

function mapError(error: any, res: Response) {
  const msg = String(error?.message ?? 'Vehicle change failed.');
  const code = msg.match(/^([A-Z_]+): /)?.[1] ?? 'INTERNAL';
  const status =
    code === 'INVALID_ARGUMENT' ? 400
      : code === 'PERMISSION_DENIED' ? 403
        : code === 'NOT_FOUND' ? 404
          : code === 'FAILED_PRECONDITION' ? 409
            : 500;
  res.status(status).json({ error: status === 500 ? 'Vehicle change failed.' : msg.replace(/^[A-Z_]+: /, ''), code });
}

export async function postVehicleChangeRequest(req: Request, res: Response) {
  try {
    res.status(201).json(await submitVehicleChangeRequest(uid(req), req.body ?? {}));
  } catch (e) {
    mapError(e, res);
  }
}

export async function getVehicleChangeRequests(req: Request, res: Response) {
  try {
    res.json({ requests: await listOwnVehicleChangeRequests(uid(req)) });
  } catch (e) {
    mapError(e, res);
  }
}

export async function adminGetVehicleChangeRequests(req: Request, res: Response) {
  try {
    const status = String(req.query.status ?? 'PENDING').toUpperCase();
    if (!['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      res.status(400).json({ error: 'status must be PENDING, APPROVED or REJECTED.', code: 'INVALID_ARGUMENT' });
      return;
    }
    res.json({ requests: await adminListVehicleChangeRequests(status) });
  } catch (e) {
    mapError(e, res);
  }
}

export async function adminPostVehicleChangeDecision(req: Request, res: Response) {
  try {
    res.json(await adminDecideVehicleChangeRequest(uid(req), req.params.requestId, req.body?.decision, req.body?.reason));
  } catch (e) {
    mapError(e, res);
  }
}
