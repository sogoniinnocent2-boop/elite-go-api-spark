import crypto from 'crypto';
import { db } from '../config/firebase';
import { renderBrandedEmailHtml } from '../documents/emailLayout';
import { maskEmail, sendEmailWithRetry, EmailProvider, resolveEmailProvider } from './emailService';

export interface CampaignRecipient {
  uid: string;
  email: string;
  firstName: string;
  role: string;
}

export interface CampaignDeliveryRecord {
  campaignId: string;
  recipientUid: string;
  emailMasked: string;
  emailHash: string;
  role: string;
  status: 'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
  smtpResponse: string | null;
  errorMessage: string | null;
  attempts: number;
  sentAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface CampaignSummary {
  campaignId: string;
  title: string;
  subject: string;
  totalAccountsDiscovered: number;
  totalEligible: number;
  totalQueued: number;
  totalSent: number;
  totalFailed: number;
  totalSkipped: number;
  status: 'DRAFT' | 'TESTING' | 'EXECUTING' | 'COMPLETED' | 'FAILED';
  startedAt?: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

const CAMPAIGN_ID = 'cmp_railway_upgrade_announcement_2026';
const CAMPAIGN_SUBJECT = 'Important Update — Elite Go Is Upgraded and Ready';

export function renderCampaignEmailHtml(firstName: string): string {
  const cleanName = String(firstName || '').trim() || 'Member';
  return renderBrandedEmailHtml({
    category: 'MARKETING',
    heading: 'Important Update — Elite Go Is Upgraded and Ready',
    preheader: 'Elite Go has completed a major platform upgrade on Railway.',
    preferencesUrl: 'https://www.elitego.co.za/me/email-preferences',
    bodyText: [
      `Dear ${cleanName},`,
      '',
      'We are pleased to announce that Elite Go has completed a major platform upgrade.',
      '',
      'Your existing Elite Go account remains important to us. Our platform now operates on its upgraded Railway infrastructure, with improved authentication, account security and system functionality.',
      '',
      'You can access Elite Go using the following official links:',
      '',
      '- **Elite Go Website:** https://www.elitego.co.za',
      '- **Download the Android App:** https://www.elitego.co.za/downloads/elitego-latest.apk',
      '- **Admin Portal:** https://admin.elitego.co.za',
      '',
      'Please use your existing account credentials to sign in.',
      '',
      'If you experience any difficulty accessing your account, contact our support team through the official Elite Go channels.',
      '',
      'Thank you for being part of Elite Go.',
      '',
      'Kind regards,',
      'The Elite Go Team',
      'The Elite Crew (Pty) Ltd',
      'Your journey. Your choice. Your Elite Go.',
    ].join('\n'),
    action: {
      label: 'Open Elite Go Website',
      url: 'https://www.elitego.co.za',
    },
  });
}

export function renderCampaignEmailText(firstName: string): string {
  const cleanName = String(firstName || '').trim() || 'Member';
  return [
    `Dear ${cleanName},`,
    '',
    'We are pleased to announce that Elite Go has completed a major platform upgrade.',
    '',
    'Your existing Elite Go account remains important to us. Our platform now operates on its upgraded Railway infrastructure, with improved authentication, account security and system functionality.',
    '',
    'You can access Elite Go using the following official links:',
    '',
    'Elite Go Website:',
    'https://www.elitego.co.za',
    '',
    'Download the Android App:',
    'https://www.elitego.co.za/downloads/elitego-latest.apk',
    '',
    'Admin Portal:',
    'https://admin.elitego.co.za',
    '',
    'Please use your existing account credentials to sign in.',
    '',
    'If you experience any difficulty accessing your account, contact our support team through the official Elite Go channels.',
    '',
    'Thank you for being part of Elite Go.',
    '',
    'Kind regards,',
    'The Elite Go Team',
    'The Elite Crew (Pty) Ltd',
    'Your journey. Your choice. Your Elite Go.',
  ].join('\n');
}

/** Queries all database accounts and identifies eligible recipients. */
export async function getEligibleCampaignRecipients(): Promise<{
  totalDiscovered: number;
  eligible: CampaignRecipient[];
  skippedNoEmailCount: number;
  skippedSuspendedCount: number;
  skippedOptOutCount: number;
}> {
  const usersSnap = await db.collection('users').get();
  const totalDiscovered = usersSnap.size;

  let skippedNoEmailCount = 0;
  let skippedSuspendedCount = 0;
  let skippedOptOutCount = 0;
  const eligible: CampaignRecipient[] = [];

  usersSnap.forEach((doc) => {
    const data = doc.data() || {};
    const uid = doc.id;
    const email = String(data.email || '').trim().toLowerCase();
    const role = String(data.role || data.accountType || 'PASSENGER').toUpperCase();
    const name = String(data.firstName || data.fullName || '').trim();
    const firstName = name ? name.split(/\s+/)[0] : 'Member';
    const status = String(data.accountStatus || data.status || 'ACTIVE').toUpperCase();
    const marketingOptIn = data.marketingConsent?.optedIn ?? data.marketingOptIn;

    if (!email || !email.includes('@')) {
      skippedNoEmailCount++;
      return;
    }
    if (status === 'SUSPENDED' || status === 'BLOCKED') {
      skippedSuspendedCount++;
      return;
    }
    if (marketingOptIn === false) {
      skippedOptOutCount++;
      return;
    }

    eligible.push({ uid, email, firstName, role });
  });

  return {
    totalDiscovered,
    eligible,
    skippedNoEmailCount,
    skippedSuspendedCount,
    skippedOptOutCount,
  };
}

/** Executes single recipient delivery with duplicate checking. */
export async function deliverCampaignEmail(
  campaignId: string,
  recipient: CampaignRecipient,
  provider: EmailProvider = resolveEmailProvider()
): Promise<CampaignDeliveryRecord> {
  const deliveryDocId = `${campaignId}:${recipient.uid}`;
  const deliveryRef = db.collection('email_campaign_deliveries').doc(deliveryDocId);
  const now = Date.now();

  const existingSnap = await deliveryRef.get();
  if (existingSnap.exists) {
    const prev = existingSnap.data() as CampaignDeliveryRecord;
    if (prev.status === 'SENT' || prev.status === 'SKIPPED') {
      return prev;
    }
  }

  const emailHashStr = crypto.createHash('sha256').update(recipient.email).digest('hex').slice(0, 32);

  const deliveryRecord: CampaignDeliveryRecord = {
    campaignId,
    recipientUid: recipient.uid,
    emailMasked: maskEmail(recipient.email),
    emailHash: emailHashStr,
    role: recipient.role,
    status: 'SENDING',
    smtpResponse: null,
    errorMessage: null,
    attempts: existingSnap.exists ? (existingSnap.data() as CampaignDeliveryRecord).attempts + 1 : 1,
    createdAt: existingSnap.exists ? (existingSnap.data() as CampaignDeliveryRecord).createdAt : now,
    updatedAt: now,
  };

  await deliveryRef.set(deliveryRecord, { merge: true });

  try {
    const htmlBody = renderCampaignEmailHtml(recipient.firstName);
    const textBody = renderCampaignEmailText(recipient.firstName);

    const log = await sendEmailWithRetry(
      {
        to: recipient.email,
        subject: CAMPAIGN_SUBJECT,
        textBody,
        htmlBody,
        idempotencyKey: `cmp-send:${campaignId}:${recipient.uid}`,
        category: 'TRANSACTIONAL',
        recipientUid: recipient.uid,
      },
      provider
    );

    const success = log.status === 'ACCEPTED' || log.status === 'SENT';

    const updated: CampaignDeliveryRecord = {
      ...deliveryRecord,
      status: success ? 'SENT' : 'FAILED',
      smtpResponse: log.evidence || null,
      errorMessage: log.errorMessage || null,
      sentAt: success ? Date.now() : 0,
      updatedAt: Date.now(),
    };

    await deliveryRef.set(updated, { merge: true });
    return updated;
  } catch (err: any) {
    const failed: CampaignDeliveryRecord = {
      ...deliveryRecord,
      status: 'FAILED',
      errorMessage: err?.message || 'SMTP campaign send error.',
      updatedAt: Date.now(),
    };
    await deliveryRef.set(failed, { merge: true });
    return failed;
  }
}

/** Executes campaign for all eligible accounts with rate limiting. */
export async function executeCampaignEngine(
  campaignId = CAMPAIGN_ID,
  provider: EmailProvider = resolveEmailProvider()
): Promise<CampaignSummary> {
  const now = Date.now();
  const discovery = await getEligibleCampaignRecipients();

  const campaignRef = db.collection('email_campaigns').doc(campaignId);
  const initialSummary: CampaignSummary = {
    campaignId,
    title: 'Elite Go System Upgrade Announcement',
    subject: CAMPAIGN_SUBJECT,
    totalAccountsDiscovered: discovery.totalDiscovered,
    totalEligible: discovery.eligible.length,
    totalQueued: discovery.eligible.length,
    totalSent: 0,
    totalFailed: 0,
    totalSkipped: discovery.skippedNoEmailCount + discovery.skippedSuspendedCount + discovery.skippedOptOutCount,
    status: 'EXECUTING',
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  };

  await campaignRef.set(initialSummary, { merge: true });

  let sentCount = 0;
  let failedCount = 0;

  for (const recipient of discovery.eligible) {
    const res = await deliverCampaignEmail(campaignId, recipient, provider);
    if (res.status === 'SENT') {
      sentCount++;
    } else if (res.status === 'FAILED') {
      failedCount++;
    }
    // Rate-limit delay (100ms) between emails to protect SMTP domain reputation
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const finalSummary: CampaignSummary = {
    ...initialSummary,
    totalSent: sentCount,
    totalFailed: failedCount,
    status: 'COMPLETED',
    completedAt: Date.now(),
    updatedAt: Date.now(),
  };

  await campaignRef.set(finalSummary, { merge: true });
  return finalSummary;
}

/** Returns status summary for Admin dashboard. */
export async function getCampaignStatus(campaignId = CAMPAIGN_ID): Promise<CampaignSummary | null> {
  const snap = await db.collection('email_campaigns').doc(campaignId).get();
  return snap.exists ? (snap.data() as CampaignSummary) : null;
}
