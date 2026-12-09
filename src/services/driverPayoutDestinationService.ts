/**
 * Driver payout destination registration (ZAR bank — Paystack `basa` when Transfers approved).
 * Never stores CVV/PIN/raw card PAN. Masks account numbers in API responses.
 * Does NOT initiate transfers — LIVE_CHARGING_ENABLED and Transfers eligibility still gate payouts.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { payoutProviderReadiness } from './cashOutService';

const COL = 'driver_payout_destinations';

export type DriverBankDestinationInput = {
  driverUid: string;
  accountHolderName: string;
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountType: 'personal' | 'business';
  branchCode?: string | null;
};

function maskAccount(accountNumber: string): string {
  const digits = String(accountNumber || '').replace(/\D/g, '');
  if (digits.length < 4) return '****';
  return `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
}

function piiKey(): Buffer | null {
  const raw = String(process.env.PAYOUT_PII_KEY || '').trim();
  if (raw.length < 32) return null;
  return createHash('sha256').update(raw).digest();
}

function encryptAccountNumber(accountNumber: string): string | null {
  const key = piiKey();
  if (!key) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(accountNumber, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

/** For future Paystack recipient creation — returns null if PII key missing. */
export function decryptAccountNumber(payload: string | null | undefined): string | null {
  if (!payload) return null;
  const key = piiKey();
  if (!key) return null;
  const buf = Buffer.from(payload, 'base64');
  if (buf.length < 28) return null;
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function assertBankInput(input: DriverBankDestinationInput) {
  const holder = String(input.accountHolderName || '').trim();
  const bankName = String(input.bankName || '').trim();
  const bankCode = String(input.bankCode || '').trim();
  const accountNumber = String(input.accountNumber || '').replace(/\s/g, '');
  const accountType = input.accountType === 'business' ? 'business' : 'personal';
  if (holder.length < 2 || holder.length > 120) {
    throw Object.assign(new Error('accountHolderName required.'), { status: 400, code: 'INVALID_HOLDER' });
  }
  if (bankName.length < 2 || bankName.length > 80) {
    throw Object.assign(new Error('bankName required.'), { status: 400, code: 'INVALID_BANK_NAME' });
  }
  if (!/^\d{3,8}$/.test(bankCode)) {
    throw Object.assign(new Error('bankCode must be 3–8 digits (Paystack SA bank code).'), {
      status: 400,
      code: 'INVALID_BANK_CODE',
    });
  }
  if (!/^\d{6,18}$/.test(accountNumber)) {
    throw Object.assign(new Error('accountNumber must be 6–18 digits.'), {
      status: 400,
      code: 'INVALID_ACCOUNT_NUMBER',
    });
  }
  return {
    accountHolderName: holder,
    bankName,
    bankCode,
    accountNumber,
    accountType: accountType as 'personal' | 'business',
    branchCode: input.branchCode ? String(input.branchCode).trim().slice(0, 16) : null,
  };
}

export async function upsertDriverBankDestination(input: DriverBankDestinationInput) {
  const clean = assertBankInput(input);
  const readiness = payoutProviderReadiness();
  const enc = encryptAccountNumber(clean.accountNumber);
  const ref = db.collection(COL).doc(input.driverUid);
  const doc = {
    driverUid: input.driverUid,
    type: 'BANK_BASA' as const,
    accountHolderName: clean.accountHolderName,
    bankName: clean.bankName,
    bankCode: clean.bankCode,
    accountNumberLast4: clean.accountNumber.slice(-4),
    accountNumberMasked: maskAccount(clean.accountNumber),
    accountFingerprint: createHash('sha256')
      .update(`${clean.bankCode}:${clean.accountNumber}`)
      .digest('hex'),
    accountNumberEnc: enc,
    accountNumberStored: !!enc,
    accountType: clean.accountType,
    branchCode: clean.branchCode,
    paystackRecipientCode: null as string | null,
    paystackRecipientStatus: 'NOT_CREATED' as const,
    cardPayoutEligible: false,
    cardPayoutNote:
      'Card authorization recipients are not registered here. Prefer ZAR basa bank accounts. Never submit PAN/CVV/PIN.',
    transfersReady: readiness.status === 'LIVE_ENABLED',
    payoutProviderStatus: readiness.status,
    updatedAtMs: Date.now(),
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
  };

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      tx.set(
        ref,
        {
          ...doc,
          createdAt: snap.data()?.createdAt ?? FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else {
      tx.set(ref, doc);
    }
  });

  return getDriverPayoutDestinationPublic(input.driverUid);
}

export async function deleteDriverPayoutDestination(driverUid: string) {
  const ref = db.collection(COL).doc(driverUid);
  const snap = await ref.get();
  if (!snap.exists) {
    return { deleted: false, reason: 'NOT_REGISTERED' as const };
  }
  await ref.delete();
  return { deleted: true as const, reason: 'REMOVED' as const };
}

export async function getDriverPayoutDestinationPublic(driverUid: string) {
  const snap = await db.collection(COL).doc(driverUid).get();
  const readiness = payoutProviderReadiness();
  if (!snap.exists) {
    return {
      registered: false,
      destination: null,
      payoutProvider: readiness,
      cardPayout: {
        eligible: false,
        note: 'Card cashouts are not enabled. Register a SA bank account (basa). Do not enter card CVV/PIN.',
      },
      piiEncryptionConfigured: !!piiKey(),
    };
  }
  const d = snap.data()!;
  return {
    registered: true,
    destination: {
      type: d.type,
      accountHolderName: d.accountHolderName,
      bankName: d.bankName,
      bankCode: d.bankCode,
      accountNumberMasked: d.accountNumberMasked,
      accountType: d.accountType,
      branchCode: d.branchCode ?? null,
      paystackRecipientStatus: d.paystackRecipientStatus ?? 'NOT_CREATED',
      accountNumberStored: d.accountNumberStored === true,
      updatedAtMs: d.updatedAtMs ?? null,
    },
    payoutProvider: readiness,
    cardPayout: {
      eligible: false,
      note: String(d.cardPayoutNote || 'Card cashouts not enabled for this merchant.'),
    },
    piiEncryptionConfigured: !!piiKey(),
  };
}
