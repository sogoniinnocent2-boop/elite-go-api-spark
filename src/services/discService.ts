/**
 * Elite Go — Operating Disc Service (Stage 6)
 *
 * The Elite Go Operating Disc is a branded platform identifier displayed
 * on a driver's vehicle windscreen. It is NOT a government-issued operating licence.
 *
 * Pricing:
 *   - First disc: FREE
 *   - Renewal: R85 (8500 cents)
 *   - Replacement (lost/damaged): R85 (8500 cents)
 *
 * Validity: 12 months from issue date
 * Number format: EG-XXXXXX (zero-padded 6-digit sequential within the platform)
 * QR code: links to public /api/v1/disc/verify/:discNumber
 * PDF: suitable for windscreen display (A5 landscape)
 */

import PDFDocument from 'pdfkit';
import { BRAND_COLOURS, pdfLogoPath } from '../documents/brandConfig';
import QRCode from 'qrcode';
import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { recordTransaction } from './ledgerService';

// ─── Constants ────────────────────────────────────────────────────────────────

export const DISC_RENEWAL_FEE_CENTS = 8500;    // R85.00
export const DISC_FIRST_ISSUE_FREE = true;
export const DISC_VALIDITY_MONTHS = 12;
export const DISC_EXPIRY_REMINDER_DAYS = [30, 14, 7];
export const DISC_QR_BASE_URL = process.env.API_BASE_URL ?? 'http://localhost:3001';

export function discIssueFeeCents(isFirstIssue: boolean): number {
  return isFirstIssue && DISC_FIRST_ISSUE_FREE ? 0 : DISC_RENEWAL_FEE_CENTS;
}

export function assertCanIssueActiveDisc(hasActiveDisc: boolean, isReplacement: boolean): void {
  if (hasActiveDisc && !isReplacement) {
    throw new Error('An active operating disc already exists. Renew or replace it instead of issuing another.');
  }
}

/** Complete disc records are printable/API-complete. Eligibility stubs may only have status+expiry. */
export function isCompleteOperatingDisc(disc: Partial<OperatingDisc> | Record<string, unknown> | null | undefined): boolean {
  if (!disc) return false;
  const status = String((disc as any).status || '').toUpperCase();
  const discNumber = String((disc as any).discNumber || '').trim();
  const expiresAt = Number((disc as any).expiresAt || 0);
  return status === 'ACTIVE' && discNumber.length > 0 && Number.isFinite(expiresAt) && expiresAt > Date.now();
}

/**
 * Public / printable driver label — initials only.
 * Never store or print a full personal name on Operating Disc artefacts.
 */
export function publicDriverDisplayName(raw: string | null | undefined): string {
  const parts = String(raw || '')
    .trim()
    .split(/\s+/)
    .map((p) => p.replace(/[^A-Za-zÀ-ÿ]/g, ''))
    .filter((p) => p.length > 0);
  if (parts.length === 0) return 'Driver';
  if (parts.length === 1) return `${parts[0][0]!.toUpperCase()}.`;
  return parts.map((p) => `${p[0]!.toUpperCase()}.`).join('');
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type DiscStatus = 'ACTIVE' | 'EXPIRED' | 'SUSPENDED' | 'REVOKED' | 'REPLACED';

export interface OperatingDisc {
  discId: string;
  discNumber: string;           // EG-XXXXXX
  driverUid: string;
  driverName: string;
  vehicleRegNumber: string;
  vehicleMake: string;
  vehicleModel: string;
  issuedAt: number;             // Unix ms
  expiresAt: number;            // Unix ms (issuedAt + 12 months)
  status: DiscStatus;
  issueFeeCents: number;        // 0 for first, 8500 for renewal/replacement
  isFirstIssue: boolean;
  isReplacement: boolean;
  replacesDiscId: string | null;
  suspendedAt: number | null;
  suspendedReason: string | null;
  revokedAt: number | null;
  revokedReason: string | null;
  pdfBase64: string | null;
  qrDataUrl: string | null;
  createdAt: number;
  auditRef: string;
}

export interface DiscVerificationResult {
  isValid: boolean;
  discNumber: string;
  status: DiscStatus | 'NOT_FOUND';
  driverName: string;
  vehicleRegNumber: string;
  vehicleMake: string;
  vehicleModel: string;
  issuedDate: string;
  expiresDate: string;
  daysUntilExpiry: number | null;
  message: string;
}

// ─── Disc number generation ───────────────────────────────────────────────────

async function generateDiscNumber(): Promise<string> {
  // Atomic counter in Firestore
  const counterRef = db.collection('platform_counters').doc('operatingDisc');
  const next = await db.runTransaction(async (t) => {
    const snap = await t.get(counterRef);
    const current: number = snap.exists ? (snap.data()?.count ?? 0) : 0;
    const next = current + 1;
    t.set(counterRef, { count: next }, { merge: true });
    return next;
  });
  return `EG-${String(next).padStart(6, '0')}`;
}

// ─── Issue disc ───────────────────────────────────────────────────────────────

export async function issueDisc(params: {
  driverUid: string;
  driverName: string;
  vehicleRegNumber: string;
  vehicleMake: string;
  vehicleModel: string;
  isReplacement?: boolean;
  replacesDiscId?: string;
  issuedByAdminUid?: string;
}): Promise<OperatingDisc> {
  const { driverUid, driverName, vehicleRegNumber, vehicleMake, vehicleModel,
          isReplacement = false, replacesDiscId = null, issuedByAdminUid } = params;

  // Check if driver has any existing active disc
  const existingSnap = await db
    .collection('operatingDiscs')
    .where('driverUid', '==', driverUid)
    .where('status', '==', 'ACTIVE')
    .get();

  // Eligibility restore stubs (status+expiry only) must not permanently block first issue.
  const completeActive = existingSnap.docs.filter((d) => isCompleteOperatingDisc(d.data()));
  const incompleteActive = existingSnap.docs.filter((d) => !isCompleteOperatingDisc(d.data()));

  for (const stub of incompleteActive) {
    await stub.ref.update({
      status: 'REPLACED',
      revokedReason: 'INCOMPLETE_STUB_UPGRADED',
      updatedAt: Date.now(),
    });
  }

  const hasCompleteActive = completeActive.length > 0;
  // Incomplete stubs were upgraded above and never counted as a real first issue.
  const isFirstIssue = !hasCompleteActive && !isReplacement;
  assertCanIssueActiveDisc(hasCompleteActive, isReplacement);

  const feeCents = discIssueFeeCents(isFirstIssue);

  // Check wallet balance if fee applies
  if (feeCents > 0) {
    const walletSnap = await db.collection('driverWallets').doc(driverUid).get();
    const available: number = walletSnap.data()?.availableBalanceCents ?? 0;
    if (available < feeCents) {
      throw new Error(
        `Insufficient wallet balance for operating disc fee. ` +
        `Required: R${(feeCents / 100).toFixed(2)}, Available: R${(available / 100).toFixed(2)}.`
      );
    }
  }

  // Mark any existing complete active disc as REPLACED when this is an explicit replacement
  if (isReplacement && completeActive.length > 0) {
    await completeActive[0].ref.update({ status: 'REPLACED', updatedAt: Date.now() });
  }

  const discNumber = await generateDiscNumber();
  const issuedAt = Date.now();
  const expiresAt = addMonths(issuedAt, DISC_VALIDITY_MONTHS);

  const discId = discNumber.replace('EG-', 'disc_');

  // Generate QR code
  const verifyUrl = `${DISC_QR_BASE_URL}/api/v1/disc/verify/${discNumber}`;
  const qrDataUrl = await QRCode.toDataURL(verifyUrl, {
    errorCorrectionLevel: 'H',
    type: 'image/png',
    width: 256,
    color: { dark: BRAND_COLOURS.ink, light: '#FFFFFF' },
  });

  const disc: OperatingDisc = {
    discId,
    discNumber,
    driverUid,
    driverName: publicDriverDisplayName(driverName),
    vehicleRegNumber: vehicleRegNumber.toUpperCase().replace(/\s/g, ''),
    vehicleMake,
    vehicleModel,
    issuedAt,
    expiresAt,
    status: 'ACTIVE',
    issueFeeCents: feeCents,
    isFirstIssue,
    isReplacement,
    replacesDiscId,
    suspendedAt: null,
    suspendedReason: null,
    revokedAt: null,
    revokedReason: null,
    pdfBase64: null,
    qrDataUrl,
    createdAt: issuedAt,
    auditRef: `DISC-${discNumber}`,
  };

  // Generate PDF
  const pdfBuffer = await generateDiscPDF(disc);
  disc.pdfBase64 = pdfBuffer.toString('base64');

  await db.collection('operatingDiscs').doc(discId).set(disc);

  // Deduct fee from wallet
  if (feeCents > 0) {
    await recordTransaction(
      driverUid,
      'ADJUSTMENT',
      -feeCents,
      `Operating disc fee — ${isReplacement ? 'replacement' : 'renewal'} ${discNumber}`,
      {
        idempotencyKey: `DISC-FEE-${discId}`,
        paymentMethod: 'ELECTRONIC',
      }
    );
  }

  // Audit log
  await db.collection('admin_audit_logs').add({
    action: 'ISSUE_OPERATING_DISC',
    driverUid,
    discId,
    discNumber,
    feeCents,
    isFirstIssue,
    isReplacement,
    issuedByAdminUid: issuedByAdminUid ?? 'SYSTEM',
    timestamp: FieldValue.serverTimestamp(),
  });

  return disc;
}

// ─── Renew disc ───────────────────────────────────────────────────────────────

export async function renewDisc(
  driverUid: string,
  vehicleRegNumber: string,
  vehicleMake: string,
  vehicleModel: string
): Promise<OperatingDisc> {
  const existing = await getActiveDisc(driverUid);

  return issueDisc({
    driverUid,
    driverName: existing?.driverName ?? 'Driver',
    vehicleRegNumber,
    vehicleMake,
    vehicleModel,
    isReplacement: true,
    replacesDiscId: existing?.discId ?? undefined,
  });
}

// ─── Suspend / revoke (admin only) ───────────────────────────────────────────

export async function suspendDisc(adminUid: string, discId: string, reason: string): Promise<void> {
  const ref = db.collection('operatingDiscs').doc(discId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Operating disc not found.');
  const current = snap.data() as OperatingDisc;
  if (current.status === 'REVOKED') throw new Error('A revoked disc cannot be suspended.');
  if (current.status !== 'ACTIVE' && current.status !== 'SUSPENDED') {
    throw new Error(`A ${current.status.toLowerCase()} disc cannot be suspended.`);
  }
  await ref.update({
    status: 'SUSPENDED',
    suspendedAt: Date.now(),
    suspendedReason: reason.slice(0, 500),
  });
  await db.collection('admin_audit_logs').add({
    action: 'SUSPEND_OPERATING_DISC',
    adminUid,
    discId,
    reason,
    timestamp: FieldValue.serverTimestamp(),
  });
}

export async function revokeDisc(adminUid: string, discId: string, reason: string): Promise<void> {
  const ref = db.collection('operatingDiscs').doc(discId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Operating disc not found.');
  await ref.update({
    status: 'REVOKED',
    revokedAt: Date.now(),
    revokedReason: reason.slice(0, 500),
  });
  await db.collection('admin_audit_logs').add({
    action: 'REVOKE_OPERATING_DISC',
    adminUid,
    discId,
    reason,
    timestamp: FieldValue.serverTimestamp(),
  });
}

/** Reinstate a suspended disc to ACTIVE if not expired/revoked. */
export async function reinstateDisc(adminUid: string, discId: string, reason: string): Promise<void> {
  const ref = db.collection('operatingDiscs').doc(discId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Operating disc not found.');
  const current = snap.data() as OperatingDisc;
  if (current.status === 'REVOKED') throw new Error('A revoked disc cannot be reinstated.');
  if (current.status !== 'SUSPENDED') {
    throw new Error(`Only suspended discs can be reinstated (current: ${current.status}).`);
  }
  if (current.expiresAt && current.expiresAt < Date.now()) {
    throw new Error('This disc has expired. Issue a renewal instead of reinstating.');
  }
  await ref.update({
    status: 'ACTIVE',
    suspendedAt: null,
    suspendedReason: null,
    reinstatedAt: Date.now(),
    reinstatedReason: reason.slice(0, 500),
  });
  await db.collection('admin_audit_logs').add({
    action: 'REINSTATE_OPERATING_DISC',
    adminUid,
    discId,
    reason,
    timestamp: FieldValue.serverTimestamp(),
  });
}

// ─── Verify disc (public endpoint) ───────────────────────────────────────────

export async function verifyDisc(discNumber: string): Promise<DiscVerificationResult> {
  const snap = await db
    .collection('operatingDiscs')
    .where('discNumber', '==', discNumber.toUpperCase())
    .limit(1)
    .get();

  if (snap.empty) {
    return {
      isValid: false,
      discNumber,
      status: 'NOT_FOUND',
      driverName: '',
      vehicleRegNumber: '',
      vehicleMake: '',
      vehicleModel: '',
      issuedDate: '',
      expiresDate: '',
      daysUntilExpiry: null,
      message: 'Disc not found.',
    };
  }

  const disc = snap.docs[0].data() as OperatingDisc;
  const now = Date.now();
  const msRemaining = disc.expiresAt - now;
  const daysUntilExpiry = Math.floor(msRemaining / (1000 * 60 * 60 * 24));
  const isExpired = disc.status === 'ACTIVE' && msRemaining < 0;

  if (isExpired) {
    await snap.docs[0].ref.update({ status: 'EXPIRED' });
    disc.status = 'EXPIRED';
  }

  const isValid = disc.status === 'ACTIVE' && !isExpired;

  return {
    isValid,
    discNumber: disc.discNumber,
    status: disc.status,
    // Initials only — never expose a full personal name on public verify.
    driverName: publicDriverDisplayName(disc.driverName),
    vehicleRegNumber: disc.vehicleRegNumber,
    vehicleMake: disc.vehicleMake,
    vehicleModel: disc.vehicleModel,
    issuedDate: new Date(disc.issuedAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' }),
    expiresDate: new Date(disc.expiresAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' }),
    daysUntilExpiry: isValid ? daysUntilExpiry : null,
    message: isValid ? 'Valid Elite Go operating disc.' : `Disc is ${disc.status.toLowerCase()}.`,
  };
}

// ─── Lookup helpers ───────────────────────────────────────────────────────────

export async function getActiveDisc(driverUid: string): Promise<OperatingDisc | null> {
  const snap = await db
    .collection('operatingDiscs')
    .where('driverUid', '==', driverUid)
    .where('status', '==', 'ACTIVE')
    .limit(1)
    .get();
  return snap.empty ? null : (snap.docs[0].data() as OperatingDisc);
}

export async function getDriverDiscs(driverUid: string): Promise<OperatingDisc[]> {
  // Do not orderBy('createdAt') — pilot/eligibility stubs and older seeds may omit createdAt
  // and would be invisible to the Android Operating Disc screen while still blocking issue.
  const snap = await db
    .collection('operatingDiscs')
    .where('driverUid', '==', driverUid)
    .limit(40)
    .get();
  const discs = snap.docs.map((d) => {
    const data = { ...(d.data() as OperatingDisc) };
    if (!data.discId) data.discId = d.id;
    return data;
  });
  discs.sort((a, b) => {
    const tb = Number((b as any).issuedAt || (b as any).createdAt || 0);
    const ta = Number((a as any).issuedAt || (a as any).createdAt || 0);
    return tb - ta;
  });
  return discs.slice(0, 20);
}

// ─── PDF generation ───────────────────────────────────────────────────────────

export async function generateDiscPDF(disc: OperatingDisc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // A5 landscape: 595 x 420 pt. (Do NOT also pass layout:'landscape' - pdfkit would swap an explicit [595, 420] to 420 x 595 and clip the page.)
    const doc = new PDFDocument({ size: [595, 420], margins: { top: 30, left: 30, right: 30, bottom: 30 }, info: { Title: 'Elite Go Operating Disc ' + disc.discNumber, Author: 'The Elite Crew (Pty) Ltd', Creator: 'Elite Go' }, lang: 'en-ZA' });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const EG_GREEN = BRAND_COLOURS.primaryGreen;
    const EG_BLACK = BRAND_COLOURS.ink;
    const EG_DARK = '#16221B';

    // Background
    doc.rect(0, 0, 595, 420).fill(EG_BLACK);

    // Left accent strip
    doc.rect(0, 0, 8, 420).fill(EG_GREEN);

    // Brand (approved emblem, square, never stretched)
    const discLogo = pdfLogoPath();
    if (discLogo) {
      try { doc.image(discLogo, 520, 18, { width: 56, height: 56 }); } catch { /* wordmark only */ }
    }
    doc.fillColor(EG_GREEN).fontSize(26).font('Helvetica-Bold')
       .text('ELITE GO', 22, 30, { width: 200 });
    doc.fillColor('#9DB0A5').fontSize(8).font('Helvetica')
       .text('THE ELITE CREW (PTY) LTD', 22, 60);
    doc.fillColor('#687C70').fontSize(7).font('Helvetica')
       .text('OPERATING DISC', 22, 72);

    // Disc number — large and prominent
    doc.fillColor(EG_GREEN).fontSize(36).font('Helvetica-Bold')
       .text(disc.discNumber, 22, 100, { width: 280 });

    // Status badge
    const statusColor = disc.status === 'ACTIVE' ? EG_GREEN : '#EF4444';
    doc.rect(22, 148, 80, 18).fill(statusColor);
    doc.fillColor(EG_BLACK).fontSize(8).font('Helvetica-Bold')
       .text(disc.status, 24, 152, { width: 76, align: 'center' });

    // Vehicle & driver details
    const leftCol = 22;
    let y = 180;
    function detailRow(label: string, value: string) {
      doc.fillColor('#687C70').fontSize(7).font('Helvetica').text(label, leftCol, y, { width: 100 });
      doc.fillColor('#F0F5F2').fontSize(8).font('Helvetica-Bold').text(value, leftCol + 105, y, { width: 180 });
      y += 14;
    }

    detailRow('Driver:', disc.driverName);
    detailRow('Vehicle Reg:', disc.vehicleRegNumber);
    detailRow('Vehicle:', `${disc.vehicleMake} ${disc.vehicleModel}`);
    detailRow('Issued:', new Date(disc.issuedAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' }));
    detailRow('Expires:', new Date(disc.expiresAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' }));

    // Divider
    doc.strokeColor('#2A3C31').lineWidth(0.5)
       .moveTo(320, 30).lineTo(320, 390).stroke();

    // QR code — if we have a data URL extract the base64 PNG
    if (disc.qrDataUrl) {
      try {
        const base64Data = disc.qrDataUrl.replace(/^data:image\/png;base64,/, '');
        const qrBuf = Buffer.from(base64Data, 'base64');
        doc.image(qrBuf, 340, 60, { width: 180, height: 180 });
      } catch {
        doc.fillColor('#687C70').fontSize(9).text('QR code unavailable', 340, 130);
      }
    }

    doc.fillColor('#9DB0A5').fontSize(7).font('Helvetica')
       .text('Scan to verify disc', 340, 250, { width: 180, align: 'center' });
    doc.fillColor('#687C70').fontSize(6).font('Helvetica')
       .text('Elite Go platform identifier. Not a government document.', 340, 264, { width: 180, align: 'center' });

    // Disclaimer
    doc.fillColor('#B7C7BD').fontSize(7).font('Helvetica')
       .text(
         'This is an Elite Go platform identification disc. It is not a government-issued operating licence ' +
         'and does not substitute for any regulatory permit required by law.',
         22, 365, { width: 550, align: 'left' }
       );

    // ── Page 2: circular printable Operating Disc artwork (with cutting guide) ──
    doc.addPage({ size: 'A4', margins: { top: 36, left: 36, right: 36, bottom: 36 } });
    const pageW = doc.page.width;
    const pageH = doc.page.height;
    doc.rect(0, 0, pageW, pageH).fill('#FFFFFF');

    doc.fillColor(EG_BLACK).fontSize(14).font('Helvetica-Bold')
      .text('Elite Go Operating Disc — Print & Cut', 36, 40, { width: pageW - 72, align: 'center' });
    doc.fillColor('#4B5563').fontSize(9).font('Helvetica')
      .text(
        'Circular Elite Go platform identifier. Not a government operating permit. Cut along the outer dashed circle.',
        48,
        62,
        { width: pageW - 96, align: 'center' }
      );

    const cx = pageW / 2;
    const cy = pageH / 2 + 10;
    const outerR = 190; // ~67mm radius — printable sticker size with white margin
    const cutR = 175;
    const innerR = 155;

    // White margin / cutting guide
    doc.save();
    doc.circle(cx, cy, outerR).lineWidth(0.8).dash(4, { space: 3 }).strokeColor('#9CA3AF').stroke();
    doc.restore();

    // Disc face
    doc.circle(cx, cy, cutR).fill(EG_BLACK);
    doc.circle(cx, cy, cutR).lineWidth(3).strokeColor(EG_GREEN).stroke();
    doc.circle(cx, cy, innerR).lineWidth(1).strokeColor('#1F2933').stroke();

    doc.fillColor(EG_GREEN).fontSize(22).font('Helvetica-Bold')
      .text('ELITE GO', cx - 90, cy - 70, { width: 180, align: 'center' });
    doc.fillColor('#9DB0A5').fontSize(8).font('Helvetica')
      .text('THE ELITE CREW (PTY) LTD', cx - 100, cy - 44, { width: 200, align: 'center' });
    doc.fillColor('#F0F5F2').fontSize(16).font('Helvetica-Bold')
      .text(disc.discNumber, cx - 110, cy - 18, { width: 220, align: 'center' });
    doc.fillColor('#9DB0A5').fontSize(9).font('Helvetica')
      .text(disc.vehicleRegNumber, cx - 100, cy + 8, { width: 200, align: 'center' });
    doc.fillColor('#687C70').fontSize(8).font('Helvetica')
      .text(
        `Valid to ${new Date(disc.expiresAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' })} · ${disc.status}`,
        cx - 120,
        cy + 28,
        { width: 240, align: 'center' }
      );
    doc.fillColor('#4B5563').fontSize(7).font('Helvetica')
      .text('Platform identification only — not a regulatory permit',
        cx - 130, cy + 52, { width: 260, align: 'center' });

    doc.fillColor('#6B7280').fontSize(8).font('Helvetica')
      .text(
        `Ref ${disc.discNumber} · Issued ${new Date(disc.issuedAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' })} · Page 2 of 2`,
        36,
        pageH - 48,
        { width: pageW - 72, align: 'center' }
      );

    doc.end();
  });
}

// ─── Utility ──────────────────────────────────────────────────────────────────

function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}
