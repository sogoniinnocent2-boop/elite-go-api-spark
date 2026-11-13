/**
 * Elite Go — Notification Controller (Stage 5)
 * Handles FCM device token registration and deregistration.
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { registerDeviceToken, deregisterDeviceToken } from '../services/notificationService';

/**
 * POST /api/v1/users/device-token
 * Registers (or refreshes) an FCM device token for the authenticated user.
 */
export async function registerToken(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.uid!;
  const { token, platform, replacedToken } = req.body as {
    token: string;
    platform: 'ANDROID' | 'IOS' | 'WEB';
    replacedToken?: string;
  };

  try {
    await registerDeviceToken(uid, token, platform ?? 'ANDROID', replacedToken);
    res.status(200).json({ success: true, message: 'Device token registered.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to register device token.' });
  }
}

/**
 * DELETE /api/v1/users/device-token
 * Deactivates an FCM device token for the authenticated user (call on logout).
 */
export async function deregisterToken(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.uid!;
  const { token } = req.body as { token: string };

  try {
    await deregisterDeviceToken(uid, token);
    res.status(200).json({ success: true, message: 'Device token deregistered.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to deregister device token.' });
  }
}
