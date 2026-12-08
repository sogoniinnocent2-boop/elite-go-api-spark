/**
 * Elite Go — canonical notification event catalogue (M6).
 * Backend is authoritative. Clients must not invent trusted business events.
 *
 * Existing lifecycle helpers in notificationService.ts remain the send path.
 * New M6 events extend that union; aliases document M6 naming vs legacy IDs.
 */

export const NOTIFICATION_EVENT_CATALOGUE = [
  // Trip
  { id: 'TRIP_REQUESTED', m6Alias: 'TRIP_OFFERED', role: 'DRIVER', category: 'RIDES', priority: 'HIGH' },
  { id: 'TRIP_ACCEPTED', m6Alias: 'TRIP_REQUEST_ACCEPTED', role: 'PASSENGER', category: 'RIDES', priority: 'HIGH' },
  { id: 'TRIP_ACCEPTED', m6Alias: 'DRIVER_ASSIGNED', role: 'PASSENGER', category: 'RIDES', priority: 'HIGH', note: 'Same emit as accept' },
  { id: 'DRIVER_APPROACHING', m6Alias: 'DRIVER_ARRIVING', role: 'PASSENGER', category: 'RIDES', priority: 'HIGH' },
  { id: 'DRIVER_ARRIVED', m6Alias: null, role: 'PASSENGER', category: 'RIDES', priority: 'HIGH' },
  { id: 'DRIVER_ARRIVAL_UNVERIFIED', m6Alias: null, role: 'PASSENGER', category: 'RIDES', priority: 'HIGH', note: 'Driver reported arrival; GPS could not verify' },
  { id: 'TRIP_STARTED', m6Alias: null, role: 'PASSENGER', category: 'RIDES', priority: 'HIGH' },
  { id: 'TRIP_COMPLETED', m6Alias: null, role: 'PASSENGER', category: 'RIDES', priority: 'NORMAL' },
  { id: 'TRIP_CANCELLED_BY_DRIVER', m6Alias: 'TRIP_CANCELLED', role: 'PASSENGER', category: 'RIDES', priority: 'HIGH' },
  { id: 'TRIP_CANCELLED_BY_PASSENGER', m6Alias: 'TRIP_CANCELLED', role: 'DRIVER', category: 'RIDES', priority: 'HIGH' },
  { id: 'PICKUP_CHANGED', m6Alias: 'TRIP_CHANGED', role: 'BOTH', category: 'RIDES', priority: 'NORMAL' },
  // Messaging
  { id: 'CHAT_MESSAGE', m6Alias: 'NEW_CHAT_MESSAGE', role: 'BOTH', category: 'MESSAGES', priority: 'HIGH' },
  { id: 'CHAT_ACCESS_CHANGED', m6Alias: null, role: 'BOTH', category: 'MESSAGES', priority: 'NORMAL' },
  // Ratings
  { id: 'RATING_REQUESTED', m6Alias: null, role: 'BOTH', category: 'RIDES', priority: 'NORMAL' },
  { id: 'RATING_RECEIVED', m6Alias: null, role: 'BOTH', category: 'RIDES', priority: 'NORMAL' },
  // Support / lost / safety reports
  { id: 'SUPPORT_CASE_CREATED', m6Alias: null, role: 'BOTH', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'SUPPORT_CASE_UPDATED', m6Alias: null, role: 'BOTH', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'SUPPORT_CASE_RESOLVED', m6Alias: null, role: 'BOTH', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'LOST_ITEM_CASE_UPDATED', m6Alias: null, role: 'BOTH', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'SAFETY_REPORT_RECEIVED', m6Alias: null, role: 'BOTH', category: 'SAFETY', priority: 'HIGH' },
  { id: 'SAFETY_REPORT_UPDATED', m6Alias: null, role: 'BOTH', category: 'SAFETY', priority: 'HIGH' },
  { id: 'SAFETY_REPORT_RESOLVED', m6Alias: null, role: 'BOTH', category: 'SAFETY', priority: 'NORMAL' },
  { id: 'SAFETY_SOS', m6Alias: null, role: 'PASSENGER', category: 'SAFETY', priority: 'MAX' },
  { id: 'SAFETY_UPDATE', m6Alias: null, role: 'PASSENGER', category: 'SAFETY', priority: 'HIGH' },
  // Payments
  { id: 'PAYMENT_SUCCESS', m6Alias: 'PAYMENT_SUCCESSFUL', role: 'BOTH', category: 'PAYMENTS', priority: 'NORMAL' },
  { id: 'PAYMENT_FAILED', m6Alias: null, role: 'BOTH', category: 'PAYMENTS', priority: 'HIGH' },
  { id: 'RECEIPT_READY', m6Alias: 'RECEIPT_AVAILABLE', role: 'PASSENGER', category: 'PAYMENTS', priority: 'NORMAL' },
  { id: 'PAYMENT_REFUND', m6Alias: 'REFUND_UPDATED', role: 'BOTH', category: 'PAYMENTS', priority: 'NORMAL' },
  // Driver account
  { id: 'EARNINGS_UPDATE', m6Alias: 'DRIVER_PAYOUT_UPDATED', role: 'DRIVER', category: 'PAYMENTS', priority: 'NORMAL' },
  { id: 'DOCUMENT_EXPIRY', m6Alias: 'DRIVER_DOCUMENT_STATUS_CHANGED', role: 'DRIVER', category: 'ACCOUNT', priority: 'HIGH' },
  { id: 'ACCOUNT_VERIFICATION', m6Alias: 'DRIVER_ACCOUNT_STATUS_CHANGED', role: 'BOTH', category: 'ACCOUNT', priority: 'HIGH' },
  { id: 'PICKUP_HOURS_REMINDER', m6Alias: null, role: 'DRIVER', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'ELITE_PLAY_DAILY_CHALLENGE', m6Alias: null, role: 'BOTH', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'GROWTH_REWARD', m6Alias: null, role: 'BOTH', category: 'PAYMENTS', priority: 'NORMAL' },
  { id: 'PROMOTION_UPDATE', m6Alias: null, role: 'PASSENGER', category: 'GENERAL', priority: 'NORMAL' },
  { id: 'DRIVER_CARE_ALERT', m6Alias: null, role: 'DRIVER', category: 'PAYMENTS', priority: 'NORMAL' },
] as const;

/** Privacy-safe lock-screen / shade copy — never includes message bodies or safety descriptions. */
export function privacySafePreview(eventType: string): { title: string; body: string } {
  const t = String(eventType || '').toUpperCase();
  if (t === 'CHAT_MESSAGE' || t === 'NEW_CHAT_MESSAGE') {
    return { title: 'Elite Go', body: 'You have a new message in Elite Go.' };
  }
  if (t.startsWith('SAFETY_') || t.startsWith('SAFETY_REPORT_')) {
    return {
      title: 'Elite Go safety',
      body: 'You have a safety update in Elite Go. Open the app for details.',
    };
  }
  if (t.startsWith('SUPPORT_') || t === 'LOST_ITEM_CASE_UPDATED') {
    return { title: 'Elite Go support', body: 'Your support case has an update.' };
  }
  if (t === 'RATING_REQUESTED') {
    return { title: 'Elite Go', body: 'You can rate your recent trip in Elite Go.' };
  }
  if (t === 'RATING_RECEIVED') {
    return { title: 'Elite Go', body: 'You received a new trip rating.' };
  }
  if (
    t.startsWith('PAYMENT_') ||
    t === 'RECEIPT_READY' ||
    t === 'RECEIPT_AVAILABLE' ||
    t === 'EARNINGS_UPDATE' ||
    t === 'DRIVER_PAYOUT_UPDATED' ||
    t === 'PAYMENT_SUCCESSFUL' ||
    t === 'REFUND_UPDATED'
  ) {
    return {
      title: 'Elite Go',
      body: 'You have a payment or earnings update in Elite Go.',
    };
  }
  return { title: 'Elite Go', body: 'You have a new update in Elite Go.' };
}

export function isPrivacySensitiveEvent(eventType: string): boolean {
  const t = String(eventType || '').toUpperCase();
  return (
    t === 'CHAT_MESSAGE' ||
    t.startsWith('SAFETY_') ||
    t.startsWith('SAFETY_REPORT_') ||
    t.startsWith('SUPPORT_') ||
    t === 'LOST_ITEM_CASE_UPDATED' ||
    // Payment amounts and wallet balances stay in the in-app inbox, not on the lock screen.
    t.startsWith('PAYMENT_') ||
    t === 'EARNINGS_UPDATE'
  );
}

export function catalogueEventIds(): string[] {
  return [...new Set(NOTIFICATION_EVENT_CATALOGUE.map((e) => e.id))];
}

/** Resolve M6 alias or canonical id → canonical catalogue id (or null). */
export function resolveEventType(name: string): string | null {
  const n = String(name || '').trim().toUpperCase();
  if (!n) return null;
  for (const e of NOTIFICATION_EVENT_CATALOGUE) {
    if (e.id === n) return e.id;
    if (e.m6Alias && e.m6Alias === n) return e.id;
  }
  return null;
}
