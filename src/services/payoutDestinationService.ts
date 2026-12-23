/**
 * Driver payout destination registration.
 * Stores a South African bank account for a future provider transfer.
 * Live bank transfer stays gated by payoutProviderReadiness / LIVE_CHARGING_ENABLED.
 * Full account numbers are encrypted at rest and never returned to clients.
 */

import crypto from 'crypto';
import { db } from '../config/firebase';
import { payoutProviderReadiness } from './cashOutService';

export const PAYOUT_DESTINATION_COLLECTION = 'driverPayoutDestinations';

export type DriverBankPayoutInput = {
  accountHolderName: string;
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountType: 'personal' | 'business';
  branchCode?: string;
};

function piiKey(): Buffer | null {
  const raw = String(process.env.PII_ENCRYPTION_KEY || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const decoded = Buffer.from(raw, 'base64');
    if (raw.length >= 40 && decoded.length === 32) return decoded;
  } catch {
    return null;
  }
  return null;
}

export function piiEncryptionConfigured(): boolean {
  return piiKey() != null;
}

function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.replace(/\D/g, '');
  const last4 = digits.slice(-4);
  return last4 ? `****${last4}` : '****';
}

function encryptAccountNumber(accountNumber: string): { ciphertext: string; iv: string; tag: string } {
  const key = piiKey();
  if (!key) {
    throw Object.assign(new Error('PII encryption is not configured. Bank details were not saved.'), {
      status: 503,
      code: 'PII_ENCRYPTION_NOT_CONFIGURED',
    });
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(accountNumber, 'utf8'), cipher.final()]);
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

function publicDestination(data: FirebaseFirestore.DocumentData | undefined) {
  if (!data) return null;
  return {
    type: 'bank',
    accountHolderName: String(data.accountHolderName || ''),
    bankName: String(data.bankName || ''),
    bankCode: String(data.bankCode || ''),
    accountNumberMasked: String(data.accountNumberMasked || ''),
    accountType: data.accountType === 'business' ? 'business' : 'personal',
    paystackRecipientStatus: String(data.paystackRecipientStatus || 'NOT_CREATED'),
    accountNumberStored: data.accountNumberStored === true,
  };
}

export async function getDriverPayoutDestination(driverUid: string) {
  const snap = await db.collection(PAYOUT_DESTINATION_COLLECTION).doc(driverUid).get();
  const data = snap.exists ? snap.data() : undefined;
  const encryption = piiEncryptionConfigured();
  return {
    registered: Boolean(data?.accountNumberStored),
    destination: publicDestination(data),
    payoutProvider: payoutProviderReadiness(),
    cardPayout: {
      eligible: false,
      note: 'Card cashouts are not eligible. Live card charging and live payouts remain off.',
    },
    piiEncryptionConfigured: encryption,
    note: encryption
      ? 'Bank details can be registered for a future payout. No transfer is sent from this screen. Live payouts stay off until a provider is approved.'
      : 'Bank registration is blocked until PII_ENCRYPTION_KEY is set in the API secret store. No bank details were saved. Live payouts stay off.',
  };
}

export async function putDriverBankPayoutDestination(driverUid: string, input: DriverBankPayoutInput) {
  if (!piiEncryptionConfigured()) {
    throw Object.assign(new Error('PII encryption is not configured. Bank details were not saved.'), {
      status: 503,
      code: 'PII_ENCRYPTION_NOT_CONFIGURED',
    });
  }
  const accountNumber = input.accountNumber.replace(/\D/g, '');
  const encrypted = encryptAccountNumber(accountNumber);
  const now = Date.now();
  const record = {
    driverUid,
    type: 'bank',
    accountHolderName: input.accountHolderName.trim(),
    bankName: input.bankName.trim(),
    bankCode: input.bankCode.trim(),
    branchCode: input.branchCode?.trim() || null,
    accountType: input.accountType,
    accountNumberMasked: maskAccountNumber(accountNumber),
    accountNumberCiphertext: encrypted.ciphertext,
    accountNumberIv: encrypted.iv,
    accountNumberTag: encrypted.tag,
    accountNumberStored: true,
    paystackRecipientStatus: 'NOT_CREATED',
    updatedAt: now,
  };
  await db.collection(PAYOUT_DESTINATION_COLLECTION).doc(driverUid).set(record, { merge: true });
  return getDriverPayoutDestination(driverUid);
}
