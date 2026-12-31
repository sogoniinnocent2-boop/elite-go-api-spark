import { Router, Response } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { executeCampaignEngine, getCampaignStatus, getEligibleCampaignRecipients } from '../services/emailCampaignService';

export const adminCampaignRouter = Router();

// Founder / Super Admin restricted routes
adminCampaignRouter.use(authenticate, requireRole(['FOUNDER', 'SUPER_ADMIN']));

// GET /api/v1/admin/email-campaigns/status
adminCampaignRouter.get('/status', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const summary = await getCampaignStatus();
    const discovery = await getEligibleCampaignRecipients();

    res.json({
      summary: summary || {
        campaignId: 'cmp_railway_upgrade_announcement_2026',
        title: 'Elite Go System Upgrade Announcement',
        subject: 'Important Update — Elite Go Is Upgraded and Ready',
        totalAccountsDiscovered: discovery.totalDiscovered,
        totalEligible: discovery.eligible.length,
        totalQueued: discovery.eligible.length,
        totalSent: 0,
        totalFailed: 0,
        totalSkipped: discovery.skippedNoEmailCount + discovery.skippedSuspendedCount + discovery.skippedOptOutCount,
        status: 'DRAFT',
      },
      audit: {
        totalDiscovered: discovery.totalDiscovered,
        totalEligible: discovery.eligible.length,
        skippedNoEmail: discovery.skippedNoEmailCount,
        skippedSuspended: discovery.skippedSuspendedCount,
        skippedOptOut: discovery.skippedOptOutCount,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve email campaign status.', code: 'CAMPAIGN_STATUS_FAILED' });
  }
});

// POST /api/v1/admin/email-campaigns/execute
adminCampaignRouter.post('/execute', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const summary = await executeCampaignEngine();
    res.json({
      success: true,
      summary,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to execute email campaign.', code: 'CAMPAIGN_EXECUTION_FAILED' });
  }
});
