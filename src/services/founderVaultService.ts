import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';

export const VAULT_KINDS = [
  'STATEMENT',
  'REVENUE',
  'EXPENSE',
  'DECISION',
  'DOCUMENT',
  'OWNERSHIP',
  'APPROVAL',
  'NOTE',
  'CONTRACT',
  'PERFORMANCE',
] as const;

export type VaultKind = (typeof VAULT_KINDS)[number];

export interface VaultRecord {
  id: string;
  kind: VaultKind;
  title: string;
  body: string;
  amountCents: number | null;
  createdBy: string;
  createdAtMs: number | null;
}

function millis(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object' && 'toMillis' in (value as object)) {
    return Number((value as { toMillis: () => number }).toMillis());
  }
  if (value && typeof value === 'object' && 'seconds' in (value as object)) {
    return Number((value as { seconds: number }).seconds) * 1000;
  }
  return null;
}

export function isVaultKind(value: unknown): value is VaultKind {
  return typeof value === 'string' && (VAULT_KINDS as readonly string[]).includes(value);
}

export async function listFounderVault(limit = 200): Promise<VaultRecord[]> {
  const snap = await db.collection('founder_vault').orderBy('createdAt', 'desc').limit(limit).get().catch(async () => {
    return db.collection('founder_vault').limit(limit).get();
  });
  return snap.docs
    .map((d) => {
      const data = d.data() || {};
      return {
        id: d.id,
        kind: (isVaultKind(data.kind) ? data.kind : 'NOTE') as VaultKind,
        title: String(data.title || ''),
        body: String(data.body || ''),
        amountCents: typeof data.amountCents === 'number' ? data.amountCents : null,
        createdBy: String(data.createdBy || ''),
        createdAtMs: millis(data.createdAt),
      };
    })
    .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
}

export async function createFounderVaultRecord(input: {
  uid: string;
  kind: VaultKind;
  title: string;
  body: string;
  amountCents: number | null;
}): Promise<{ id: string }> {
  const payload: Record<string, unknown> = {
    kind: input.kind,
    title: input.title.trim(),
    body: input.body.trim(),
    createdBy: input.uid,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (input.amountCents != null) payload.amountCents = input.amountCents;
  const ref = await db.collection('founder_vault').add(payload);
  return { id: ref.id };
}

export async function updateFounderVaultRecord(
  id: string,
  input: { kind: VaultKind; title: string; body: string; amountCents: number | null }
): Promise<void> {
  const payload: Record<string, unknown> = {
    kind: input.kind,
    title: input.title.trim(),
    body: input.body.trim(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  payload.amountCents = input.amountCents == null ? FieldValue.delete() : input.amountCents;
  await db.collection('founder_vault').doc(id).set(payload, { merge: true });
}

export async function deleteFounderVaultRecord(id: string): Promise<void> {
  await db.collection('founder_vault').doc(id).delete();
}
