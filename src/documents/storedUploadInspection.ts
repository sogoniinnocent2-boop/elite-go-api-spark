/**
 * Best-effort inspection of an uploaded document that is already in Storage. It produces an ADVISORY summary for the
 * Admin reviewer (and the driver). It never approves, never rejects, performs no OCR, and stores no document bytes.
 * If Storage cannot be read (for example in a local test run) it returns null and registration carries on.
 */
import { inspectAndRegister, UPLOAD_LIMITS, InspectionIssue } from './uploadInspection';

export interface StoredInspectionSummary {
  verdict: string;
  detectedType: string;
  sha256: string | null;
  pageCount: number | null;
  issues: Array<Pick<InspectionIssue, 'code' | 'severity' | 'message'>>;
  userMessage: string;
  inspectedAt: number;
  automaticallyApproved: false;
  ocr: 'NOT_PERFORMED';
}

export async function inspectStoredUpload(
  ownerUid: string,
  documentType: string,
  storagePath: string,
  declared: { mimeType?: string | null; fileName?: string | null } = {}
): Promise<StoredInspectionSummary | null> {
  try {
    const { getStorage } = await import('firebase-admin/storage');
    const file = getStorage().bucket().file(storagePath);
    const [meta] = await file.getMetadata();
    const size = Number(meta.size);
    if (Number.isFinite(size) && size > UPLOAD_LIMITS.maxBytes * 1.5) {
      return {
        verdict: 'UNUSABLE',
        detectedType: 'UNKNOWN',
        sha256: null,
        pageCount: null,
        issues: [{ code: 'TOO_LARGE', severity: 'BLOCKING', message: 'The file is larger than the allowed size.' }],
        userMessage: 'This file is too large. Please upload a smaller photo or PDF.',
        inspectedAt: Date.now(),
        automaticallyApproved: false,
        ocr: 'NOT_PERFORMED',
      };
    }
    const [bytes] = await file.download();
    const r = await inspectAndRegister(ownerUid, documentType, bytes, declared);
    return {
      verdict: r.verdict,
      detectedType: r.detectedType,
      sha256: r.sha256,
      pageCount: r.pageCount,
      issues: r.issues.map((i) => ({ code: i.code, severity: i.severity, message: i.message })),
      userMessage: r.userMessage,
      inspectedAt: Date.now(),
      automaticallyApproved: false,
      ocr: 'NOT_PERFORMED',
    };
  } catch {
    return null;
  }
}