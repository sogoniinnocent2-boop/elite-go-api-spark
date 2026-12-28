import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { buildFounderCommandCentre } from '../services/founderCommandCentreService';

export async function getAdminCommandCentre(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const callerSnap = await db.collection('admin_users').doc(req.uid!).get();
    const callerRole = String(callerSnap.data()?.role || '');
    const founderCapable = callerRole === 'SUPER_ADMIN' || callerRole === 'FOUNDER';
    const requestedFinance = String(req.query.includeFinance || '').toLowerCase() !== 'false';
    const includeFinance = founderCapable && requestedFinance;

    const snapshot = await buildFounderCommandCentre({
      rangeRaw: req.query.range,
      includeFinance,
      callerRole,
    });

    res.status(200).json(snapshot);
  } catch (error: any) {
    console.error('[admin/command-centre] failed:', error?.message || error);
    res.status(500).json({
      error: 'Command centre metrics could not be loaded from the database.',
      code: error?.code || 'COMMAND_CENTRE_INTERNAL',
    });
  }
}
