import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import * as svc from '../services/bookingConversationService';

function mapError(error: any, res: Response) {
  const status = error?.status || 500;
  res.status(status).json({ error: error?.message || 'Internal error' });
}

export async function openConversation(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.openOrGetConversation(
      req.uid!,
      String(req.body?.serviceType || ''),
      String(req.body?.bookingId || '')
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listConversationMessages(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.listMessages(
      req.uid!,
      String(req.params.conversationId || ''),
      Number(req.query.limit || 80)
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function postConversationMessage(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.sendMessage(
      req.uid!,
      String(req.params.conversationId || ''),
      String(req.body?.body || req.body?.text || '')
    );
    res.status(201).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function markConversationRead(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.markRead(
      req.uid!,
      String(req.params.conversationId || ''),
      Array.isArray(req.body?.messageIds) ? req.body.messageIds : []
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function passengerCard(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.getPublicPassengerCard(
      req.uid!,
      String(req.query.serviceType || req.body?.serviceType || ''),
      String(req.query.bookingId || req.params.bookingId || req.body?.bookingId || '')
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function eliteRequestDriverCard(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.getEliteRequestDriverCard(
      req.uid!,
      String(req.params.bookingId || req.query.bookingId || '')
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}
