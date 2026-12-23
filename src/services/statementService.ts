/**
 * Elite Go — Statement Generation Service (Stage 6)
 *
 * Generates weekly (every Thursday) and monthly (first day after month closes)
 * driver earnings statements as branded PDFs.
 *
 * Email uses provider-independent EmailService. Without paid provider credentials,
 * delivery is QUEUED only — never reported as SENT without provider evidence.
 *
 * Statements are IMMUTABLE. Corrections create a new revised version with an audit trail.
 */

import { scanAll } from './firestoreScan';
import { renderBrandedPdf, drawAuthenticityBlock, PAGE, CONTENT_WIDTH, formatZAR as pdfZar, fmtDate as pdfDate, fmtDateTime as pdfDateTime } from '../documents/pdfBranding';
import { BRAND_COLOURS } from '../documents/brandConfig';
import { reserveDocument, finaliseDocument } from '../documents/documentRegistry';
import { db } from '../config/firebase';
import crypto from 'crypto';
import { getDriverTransactionsInPeriod, LedgerTransaction } from './ledgerService';
import { sendEmailWithRetry, EmailDeliveryStatus } from './emailService';
import { renderBrandedEmailHtml } from '../documents/emailLayout';

// ─── Types ────────────────────────────────────────────────────────────────────

export type StatementType = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ANNUAL' | 'CUSTOM';
export type EmailStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'ACCEPTED'
  | 'SENT'
  | 'FAILED'
  | 'UNKNOWN'
  | 'NOT_REQUIRED';

export interface DriverStatement {
  statementId: string;
  driverUid: string;
  type: StatementType;
  statementNumber: string;
  periodStart: number;
  periodEnd: number;
  grossEarningsCents: number;
  commissionCents: number;
  netEarningsCents: number;
  waitingEarningsCents?: number;
  cancellationEarningsCents?: number;
  bonusCents?: number;
  promotionCents?: number;
  refundsCents?: number;
  paymentStatus?: string;
  tipsCents: number;
  cashCommissionOwedCents: number;
  withdrawalsCents: number;
  withdrawalFeesCents: number;
  adjustmentsCents: number;
  reversalsCents: number;
  openingBalanceCents: number;
  closingBalanceCents: number;
  tripCount: number;
  pdfBase64: string | null;
  emailStatus: EmailStatus;
  emailSentAt: number | null;
  emailAddress: string | null;
  createdAt: number;
  isRevised: boolean;
  revisedFrom: string | null;
  supersededBy?: string | null;
  supersededAt?: number | null;
  auditRef: string;
}

// ─── Statement number generator ───────────────────────────────────────────────

/** Dated by the Africa/Johannesburg calendar day the period starts on (daily/annual periods start 22:00 UTC). */
export function generateStatementNumber(type: StatementType, driverUid: string, periodStart: number): string {
  const d = new Date(periodStart + 2 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const w = String(d.getUTCDate()).padStart(2, '0');
  const suffix = crypto.createHash('sha256').update(driverUid).digest('hex').slice(0, 4).toUpperCase();
  const prefix =
    type === 'DAILY' ? 'D'
      : type === 'WEEKLY' ? 'W'
        : type === 'MONTHLY' ? 'M'
          : type === 'ANNUAL' ? 'A'
            : 'C';
  return `EG-${prefix}-${y}${m}${w}-${suffix}`;
}

export function getDailyPeriod(nowMs: number): { start: number; end: number } {
  const offset = 2 * 60 * 60 * 1000;
  const jozi = new Date(nowMs + offset);
  const start = Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), jozi.getUTCDate(), 0, 0, 0, 0) - offset;
  const end = start + 86_400_000 - 1;
  return { start, end };
}

export function getAnnualPeriod(nowMs: number): { start: number; end: number } {
  const offset = 2 * 60 * 60 * 1000;
  const jozi = new Date(nowMs + offset);
  const year = jozi.getUTCFullYear();
  const start = Date.UTC(year, 0, 1, 0, 0, 0, 0) - offset;
  const end = Date.UTC(year, 11, 31, 23, 59, 59, 999) - offset;
  return { start, end };
}

// ─── Period helpers ───────────────────────────────────────────────────────────

/** Returns start/end of the previous week (Mon–Sun) in UTC ms ending on the last Thursday or Sunday */
export function getWeeklyPeriod(thursdayMs: number): { start: number; end: number } {
  // Week is Mon 00:00 UTC to Sun 23:59:59 UTC (7 days back from Thursday)
  const d = new Date(thursdayMs);
  const dayOfWeek = d.getUTCDay(); // 4 = Thursday
  const daysFromMonday = (dayOfWeek - 1 + 7) % 7;
  const monday = new Date(thursdayMs);
  monday.setUTCDate(d.getUTCDate() - daysFromMonday);
  monday.setUTCHours(0, 0, 0, 0);
  const prevMonday = new Date(monday);
  prevMonday.setUTCDate(monday.getUTCDate() - 7);
  const prevSunday = new Date(prevMonday);
  prevSunday.setUTCDate(prevMonday.getUTCDate() + 6);
  prevSunday.setUTCHours(23, 59, 59, 999);
  return { start: prevMonday.getTime(), end: prevSunday.getTime() };
}

/** Returns start/end of the previous calendar month in UTC ms */
export function getMonthlyPeriod(nowMs: number): { start: number; end: number } {
  const d = new Date(nowMs);
  const year = d.getUTCMonth() === 0 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
  const month = d.getUTCMonth() === 0 ? 11 : d.getUTCMonth() - 1;
  const start = Date.UTC(year, month, 1, 0, 0, 0, 0);
  const end = Date.UTC(year, month + 1, 0, 23, 59, 59, 999);
  return { start, end };
}

// ─── Calculate statement figures from ledger transactions ─────────────────────

function calculateStatementFigures(
  transactions: LedgerTransaction[],
  periodStart: number,
  periodEnd: number
): Omit<DriverStatement, 'statementId' | 'driverUid' | 'type' | 'statementNumber' | 'periodStart' | 'periodEnd' |
  'pdfBase64' | 'emailStatus' | 'emailSentAt' | 'emailAddress' | 'createdAt' | 'isRevised' | 'revisedFrom' | 'auditRef'> {

  const inPeriod = transactions.filter(
    (t) => t.createdAt >= periodStart && t.createdAt <= periodEnd
  );

  let grossEarningsCents = 0;
  let commissionCents = 0;
  let tipsCents = 0;
  let cashCommissionOwedCents = 0;
  let withdrawalsCents = 0;
  let withdrawalFeesCents = 0;
  let adjustmentsCents = 0;
  let reversalsCents = 0;
  let tripIds = new Set<string>();

  for (const t of inPeriod) {
    if (t.status === 'REVERSED') continue;
    switch (t.type) {
      case 'TRIP_EARNING':
        grossEarningsCents += t.amountCents;
        if (t.tripId) tripIds.add(t.tripId);
        break;
      case 'PLATFORM_COMMISSION':
        commissionCents += Math.abs(t.amountCents);
        break;
      case 'TIP_CREDIT':
        tipsCents += t.amountCents;
        break;
      case 'CASH_COMMISSION_OWED':
        cashCommissionOwedCents += t.amountCents;
        break;
      case 'WITHDRAWAL':
        withdrawalsCents += Math.abs(t.amountCents);
        break;
      case 'WITHDRAWAL_FEE':
        withdrawalFeesCents += Math.abs(t.amountCents);
        break;
      case 'ADJUSTMENT':
        adjustmentsCents += t.amountCents;
        break;
      case 'REVERSAL':
        reversalsCents += t.amountCents;
        break;
    }
  }

  const netEarningsCents = grossEarningsCents - commissionCents + tipsCents + adjustmentsCents;
  // Honest approximation: we do not yet store period-start wallet snapshots.
  // openingBalanceCents is always 0 for period statements; closing is period activity only — not a live wallet cash balance.
  const openingBalanceCents = 0;
  const closingBalanceCents = netEarningsCents - withdrawalsCents - withdrawalFeesCents;

  return {
    grossEarningsCents,
    commissionCents,
    netEarningsCents,
    tipsCents,
    cashCommissionOwedCents,
    withdrawalsCents,
    withdrawalFeesCents,
    adjustmentsCents,
    reversalsCents,
    openingBalanceCents,
    closingBalanceCents,
    tripCount: tripIds.size,
  };
}

type StatementFigures = ReturnType<typeof calculateStatementFigures>;

const REVISION_FIGURE_KEYS = [
  'grossEarningsCents',
  'commissionCents',
  'tipsCents',
  'cashCommissionOwedCents',
  'withdrawalsCents',
  'withdrawalFeesCents',
  'adjustmentsCents',
  'reversalsCents',
  'tripCount',
] as const;

/**
 * A statement issued before its period closed (e.g. today's DAILY summary) is a snapshot.
 * It is revised only when the ledger for that period has changed; closed periods stay immutable.
 */
export function needsOpenPeriodRevision(
  existing: Pick<DriverStatement, 'createdAt' | 'periodEnd' | (typeof REVISION_FIGURE_KEYS)[number]>,
  current: Pick<StatementFigures, (typeof REVISION_FIGURE_KEYS)[number]>
): boolean {
  if (existing.createdAt > existing.periodEnd) return false;
  return REVISION_FIGURE_KEYS.some((k) => (existing[k] ?? 0) !== current[k]);
}

// ─── PDF generation ───────────────────────────────────────────────────────────

function formatZAR(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const rands = Math.floor(abs / 100);
  const centsPart = abs % 100;
  return `${sign}R${rands.toLocaleString()}.${String(centsPart).padStart(2, '0')}`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-ZA', {
    day: '2-digit', month: 'long', year: 'numeric', timeZone: 'Africa/Johannesburg'
  });
}

export interface PdfIssueInfo {
  reference: string;
  version: number;
  verifyUrl: string | null;
  issuedAtMs: number;
}

const STATEMENT_TITLES: Record<string, string> = {
  DAILY: 'Driver daily earnings summary',
  WEEKLY: 'Driver weekly earnings statement',
  MONTHLY: 'Driver monthly remittance statement',
  ANNUAL: 'Driver annual earnings summary',
};

export async function generateStatementPDF(stmt: DriverStatement, driverName: string, issue?: PdfIssueInfo): Promise<Buffer> {
  const info: PdfIssueInfo = issue ?? { reference: stmt.statementNumber, version: 1, verifyUrl: null, issuedAtMs: stmt.createdAt };
  const title = STATEMENT_TITLES[stmt.type] ?? 'Driver custom statement';
  return renderBrandedPdf(
    { title, kindLabel: 'Earnings statement', reference: info.reference, version: info.version, issuedAtMs: info.issuedAtMs, verifyUrl: info.verifyUrl, approval: 'NOT_APPLICABLE' },
    (doc) => {
      const INK = BRAND_COLOURS.ink;
      const MUTED = BRAND_COLOURS.mutedOnLight;
      const X = PAGE.marginX;
      const W = CONTENT_WIDTH;
      const ensure = (h: number) => {
        if (doc.y > PAGE.height - PAGE.bottom - h) doc.addPage();
      };
      const kv = (label: string, value: string) => {
        ensure(18);
        const y = doc.y;
        doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(label, X, y, { width: 150, lineBreak: false });
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(9).text(value, X + 155, y, { width: W - 155 });
        doc.y = Math.max(doc.y, y + 14);
      };
      const rule = (colour: string = BRAND_COLOURS.divider) => {
        doc.moveDown(0.3);
        doc.strokeColor(colour).lineWidth(0.5).moveTo(X, doc.y).lineTo(X + W, doc.y).stroke();
        doc.moveDown(0.5);
      };
      const heading = (t: string, colour: string = INK) => {
        ensure(40);
        doc.fillColor(colour).font('Helvetica-Bold').fontSize(10).text(t, X, doc.y, { width: W });
        doc.moveDown(0.4);
      };
      const money = (label: string, cents: number, negative = false) => {
        ensure(18);
        const y = doc.y;
        const val = negative ? -Math.abs(cents) : cents;
        doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(label, X, y, { width: W - 130, lineBreak: false });
        doc.fillColor(val < 0 ? BRAND_COLOURS.danger : INK).font('Helvetica-Bold').text(pdfZar(val), X + W - 120, y, { width: 120, align: 'right', lineBreak: false });
        doc.y = y + 15;
      };

      doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text(title.charAt(0).toUpperCase() + title.slice(1), X, doc.y, { width: W });
      doc.moveDown(0.6);
      kv('Statement number', stmt.statementNumber);
      kv('Driver', driverName);
      kv('Period', `${pdfDate(stmt.periodStart)} to ${pdfDate(stmt.periodEnd)}`);
      kv('Generated', pdfDateTime(stmt.createdAt));
      if (stmt.isRevised) {
        doc.fillColor(BRAND_COLOURS.warning).font('Helvetica-Bold').fontSize(9).text('REVISED STATEMENT: replaces an earlier version for this period.', X, doc.y + 2, { width: W });
        doc.moveDown(0.5);
      }
      rule(BRAND_COLOURS.primaryGreen);

      heading('Earnings summary');
      money(`Gross trip earnings (${stmt.tripCount} trip${stmt.tripCount !== 1 ? 's' : ''})`, stmt.grossEarningsCents);
      money('Platform commission deducted', stmt.commissionCents, true);
      money('Tips received', stmt.tipsCents);
      if (stmt.adjustmentsCents !== 0) money('Adjustments', stmt.adjustmentsCents);
      if (stmt.reversalsCents !== 0) money('Reversals', stmt.reversalsCents);
      rule();
      ensure(24);
      const ny = doc.y;
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(10).text('Net earnings', X, ny, { width: 200, lineBreak: false });
      doc.fillColor(BRAND_COLOURS.greenOnLight).text(pdfZar(stmt.netEarningsCents), X + W - 150, ny, { width: 150, align: 'right', lineBreak: false });
      doc.y = ny + 22;

      if (stmt.cashCommissionOwedCents > 0) {
        rule();
        heading('Cash trip obligations', BRAND_COLOURS.warning);
        money('Cash commission owed to Elite Go', stmt.cashCommissionOwedCents);
      }

      rule();
      heading('Withdrawals');
      money('Cash-out withdrawals', stmt.withdrawalsCents, true);
      if (stmt.withdrawalFeesCents > 0) money('Early cash-out fees', stmt.withdrawalFeesCents, true);

      rule(BRAND_COLOURS.primaryGreen);
      ensure(60);
      heading('Balance');
      money('Opening balance (period start, no wallet snapshot)', stmt.openingBalanceCents);
      money('Closing balance (period activity only)', stmt.closingBalanceCents);

      rule();
      ensure(70);
      doc.fillColor(MUTED).font('Helvetica').fontSize(7.5).text(
        'This is a Driver Earnings Statement, not an employee payslip. It does not establish the driver’s legal employment classification. ' +
          'The Elite Go operating disc is platform identification only and does not replace any government-issued operating licence.',
        X, doc.y, { width: W }
      );
      drawAuthenticityBlock(doc, { title, kindLabel: 'Earnings statement', reference: info.reference, version: info.version, issuedAtMs: info.issuedAtMs, verifyUrl: info.verifyUrl, approval: 'NOT_APPLICABLE' });
    }
  );
}

// ─── Generate and persist statement ──────────────────────────────────────────

export async function generateStatement(
  driverUid: string,
  type: StatementType,
  periodStart: number,
  periodEnd: number,
  driverName: string,
  driverEmail: string | null
): Promise<DriverStatement> {
  // Idempotency: the current (non-superseded) statement for this period is returned unless
  // it was issued while the period was still open and the ledger has since changed.
  const existingSnap = await db
    .collection('driverStatements')
    .where('driverUid', '==', driverUid)
    .where('type', '==', type)
    .where('periodStart', '==', periodStart)
    .get();
  const current = existingSnap.docs
    .map((d) => d.data() as DriverStatement)
    .filter((s) => !s.supersededBy)
    .sort((a, b) => b.createdAt - a.createdAt)[0];

  // EVERY ledger row of the period (was: newest 500 rows of all time, so a busy driver's statement silently under-reported).
  const allTransactions = await getDriverTransactionsInPeriod(driverUid, periodStart, periodEnd);
  const figures = calculateStatementFigures(allTransactions, periodStart, periodEnd);
  if (current && !needsOpenPeriodRevision(current, figures)) return current;

  const statementId = crypto.randomBytes(12).toString('hex');
  const stmtNumber = generateStatementNumber(type, driverUid, periodStart);

  const stmt: DriverStatement = {
    statementId,
    driverUid,
    type,
    statementNumber: stmtNumber,
    periodStart,
    periodEnd,
    ...figures,
    pdfBase64: null,
    emailStatus: driverEmail ? 'PENDING' : 'NOT_REQUIRED',
    emailSentAt: null,
    emailAddress: driverEmail,
    createdAt: Date.now(),
    isRevised: !!current,
    revisedFrom: current?.statementId ?? null,
    supersededBy: null,
    supersededAt: null,
    auditRef: `STMT-${statementId.slice(0, 8).toUpperCase()}`,
  };

  // Reserve the document reference + verification token first: the QR inside the PDF carries the token.
  const reservation = await reserveDocument({
    kind: 'STATEMENT',
    title: stmt.statementNumber,
    ownerUid: driverUid,
    supersedesDocId: (current as (DriverStatement & { documentId?: string }) | undefined)?.documentId ?? null,
    source: { collection: 'driverStatements', id: statementId, field: 'pdfBase64' },
    nowMs: stmt.createdAt,
  });
  (stmt as DriverStatement & { documentId?: string; documentReference?: string }).documentId = reservation.docId;
  (stmt as DriverStatement & { documentId?: string; documentReference?: string }).documentReference = reservation.reference;

  // Generate PDF
  const pdfBuffer = await generateStatementPDF(stmt, driverName, {
    reference: reservation.reference,
    version: reservation.version,
    verifyUrl: reservation.verifyUrl,
    issuedAtMs: reservation.issuedAtMs,
  });
  stmt.pdfBase64 = pdfBuffer.toString('base64');

  const batch = db.batch();
  batch.set(db.collection('driverStatements').doc(statementId), stmt);
  if (current) {
    batch.update(db.collection('driverStatements').doc(current.statementId), {
      supersededBy: statementId,
      supersededAt: stmt.createdAt,
    });
  }
  await batch.commit();
  // Bind the final bytes (hash). If this fails the document stays "awaiting verification", which is the truth.
  await finaliseDocument(reservation.docId, pdfBuffer).catch((e) => console.error('[statement] document finalise failed', reservation.reference, e?.message));

  if (driverEmail) {
    await emailStatementToDriver(stmt, driverEmail, driverName, pdfBuffer);
  }

  return stmt;
}

function mapDeliveryToStatementStatus(status: EmailDeliveryStatus): EmailStatus {
  switch (status) {
    case 'QUEUED': return 'QUEUED';
    case 'ACCEPTED': return 'ACCEPTED';
    case 'SENT': return 'SENT';
    case 'FAILED': return 'FAILED';
    case 'UNKNOWN': return 'UNKNOWN';
    default: return 'UNKNOWN';
  }
}

/**
 * Emails a statement PDF to the driver's verified email address.
 * Idempotent per statementId — retries do not create duplicate accepted sends.
 * Never marks SENT without provider evidence from EmailService.
 */
export async function emailStatementToDriver(
  stmt: DriverStatement,
  email: string,
  driverName: string,
  pdfBuffer?: Buffer
): Promise<{ emailStatus: EmailStatus; evidence: string }> {
  if (!email || !email.includes('@')) {
    throw new Error('Driver email address is missing or invalid.');
  }

  let buffer = pdfBuffer;
  if (!buffer) {
    if (!stmt.pdfBase64) throw new Error('PDF not yet generated for this statement.');
    buffer = Buffer.from(stmt.pdfBase64, 'base64');
  }

  const periodLabel = `${new Date(stmt.periodStart).toISOString().slice(0, 10)} to ${new Date(stmt.periodEnd).toISOString().slice(0, 10)}`;
  const log = await sendEmailWithRetry({
    to: email,
    subject: `Elite Go ${stmt.type === 'WEEKLY' ? 'Weekly' : 'Monthly'} Statement ${stmt.statementNumber}`,
    textBody:
      `Dear ${driverName},\n\n` +
      `Please find attached your Elite Go ${stmt.type.toLowerCase()} earnings statement ` +
      `(${stmt.statementNumber}) for ${periodLabel}.\n\n` +
      `This is a driver earnings statement, not an employee payslip.\n\n` +
      `— Elite Go / The Elite Crew (Pty) Ltd`,
    category: 'TRANSACTIONAL',
    htmlBody: renderBrandedEmailHtml({
      heading: `Your ${stmt.type === 'WEEKLY' ? 'weekly' : 'monthly'} earnings statement`,
      category: 'TRANSACTIONAL',
      preheader: `Statement ${stmt.statementNumber} is attached`,
      reference: `Statement ${stmt.statementNumber}`,
      bodyText:
        `Dear ${driverName},\n\n` +
        `Your Elite Go ${stmt.type.toLowerCase()} earnings statement (${stmt.statementNumber}) for ${periodLabel} is attached as a PDF.\n\n` +
        `This is a driver earnings statement, not an employee payslip.`,
    }),
    attachments: [
      {
        filename: `statement-${stmt.statementNumber}.pdf`,
        contentType: 'application/pdf',
        content: buffer,
      },
    ],
    idempotencyKey: `STMT-EMAIL-${stmt.statementId}`,
    metadata: {
      statementId: stmt.statementId,
      driverUid: stmt.driverUid,
      type: stmt.type,
    },
  });

  const emailStatus = mapDeliveryToStatementStatus(log.status);
  await db.collection('driverStatements').doc(stmt.statementId).update({
    emailStatus,
    emailSentAt: log.status === 'SENT' || log.status === 'ACCEPTED' ? Date.now() : null,
    emailAddress: email,
    emailProvider: log.provider,
    emailEvidence: log.evidence,
    emailAttemptCount: log.attemptCount,
  });

  return { emailStatus, evidence: log.evidence };
}

/** Resend historical statement to the driver's verified profile email. */
export async function resendStatementEmail(statementId: string, requestingUid: string): Promise<{ emailStatus: EmailStatus; evidence: string }> {
  const stmtSnap = await db.collection('driverStatements').doc(statementId).get();
  if (!stmtSnap.exists) throw new Error('Statement not found.');
  const stmt = stmtSnap.data() as DriverStatement;
  if (stmt.driverUid !== requestingUid) throw new Error('Forbidden.');

  const userSnap = await db.collection('users').doc(requestingUid).get();
  if (!userSnap.exists) throw new Error('Driver profile not found.');
  const user = userSnap.data()!;
  const verifiedEmail = typeof user.email === 'string' ? user.email : null;
  if (!verifiedEmail) throw new Error('Driver has no verified email on file.');

  // Force a new attempt only if previous was FAILED/QUEUED/UNKNOWN — ACCEPTED/SENT reuse log via idempotency
  return emailStatementToDriver(stmt, verifiedEmail, user.fullName ?? 'Driver');
}

// ─── Historical statement retrieval ──────────────────────────────────────────

export async function getDriverStatements(
  driverUid: string,
  type?: StatementType,
  limitN = 24
): Promise<DriverStatement[]> {
  // Walk the driver's statements newest-first until `limitN` matching ones are found. (Was: newest limitN of ALL types, then
  // filtered by type client-side, so asking for MONTHLY could return fewer than exist, or none, when weekly ones crowd the page.)
  const pageSize = Math.max(limitN, 50);
  try {
    const base = db.collection('driverStatements').where('driverUid', '==', driverUid).orderBy('periodStart', 'desc');
    const out: DriverStatement[] = [];
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
    for (;;) {
      const page = await (cursor ? base.startAfter(cursor) : base).limit(pageSize).get();
      for (const d of page.docs) {
        const s = d.data() as DriverStatement;
        if (s.supersededBy) continue;
        if (type && s.type !== type) continue;
        out.push(s);
        if (out.length >= limitN) return out;
      }
      if (page.docs.length < pageSize) return out;
      cursor = page.docs[page.docs.length - 1];
    }
  } catch (err: any) {
    // Staging/prod can briefly miss the composite index (driverUid + periodStart). Fall back to
    // equality-only fetch + in-memory sort so the driver app is not blank ("No statements available").
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (code !== '9' && !/FAILED_PRECONDITION|requires an index/i.test(msg)) throw err;
    console.warn('[statements] composite index missing; using in-memory periodStart sort', { driverUid, type });
    const snap = await db.collection('driverStatements').where('driverUid', '==', driverUid).limit(200).get();
    return snap.docs
      .map((d) => d.data() as DriverStatement)
      .filter((s) => !s.supersededBy && (!type || s.type === type))
      .sort((a, b) => Number(b.periodStart || 0) - Number(a.periodStart || 0))
      .slice(0, limitN);
  }
}

/**
 * Automated statement scheduler tick (Spark-safe, idempotent per period).
 * Generates & queues WEEKLY statements every Thursday (SAST) and MONTHLY statements
 * on the 1st day of the month (SAST) for approved drivers.
 */
export async function runAutomatedStatementsTick(nowMs = Date.now()): Promise<{
  driversChecked: number;
  weeklyGenerated: number;
  monthlyGenerated: number;
  /** Drivers whose statement could not be produced this tick (they are retried on the next tick). */
  failed: number;
}> {
  const offset = 2 * 60 * 60 * 1000;
  const jozi = new Date(nowMs + offset);
  const runWeekly = jozi.getUTCDay() === 4; // Thursday
  const runMonthly = jozi.getUTCDate() === 1; // 1st of month
  if (!runWeekly && !runMonthly) {
    return { driversChecked: 0, weeklyGenerated: 0, monthlyGenerated: 0, failed: 0 };
  }

  const todayMidnightMs =
    Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), jozi.getUTCDate(), 0, 0, 0) - offset;
  const weeklyStart = todayMidnightMs - 7 * 86_400_000;
  const weeklyEnd = todayMidnightMs;

  const prevMonthStart =
    Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth() - 1, 1, 0, 0, 0) - offset;
  const prevMonthEnd =
    Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), 1, 0, 0, 0) - offset;

  let driversChecked = 0;
  let weeklyGenerated = 0;
  let monthlyGenerated = 0;
  let failed = 0;

  const handleDriver = async (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
    const u = doc.data() ?? {};
    if (u.verificationStatus !== 'APPROVED' || u.status === 'SUSPENDED') return;
    driversChecked += 1;
    const name = String(u.fullName || u.displayName || 'Elite Driver');
    const email = typeof u.email === 'string' && u.email.includes('@') ? u.email : null;
    if (runWeekly) {
      // A failed statement is COUNTED as failed (it used to be counted as generated).
      const ok = await generateStatement(doc.id, 'WEEKLY', weeklyStart, weeklyEnd, name, email).then(() => true, (e) => { console.error('[statements] weekly failed', doc.id, e?.message); return false; });
      if (ok) weeklyGenerated += 1; else failed += 1;
    }
    if (runMonthly) {
      const ok = await generateStatement(doc.id, 'MONTHLY', prevMonthStart, prevMonthEnd, name, email).then(() => true, (e) => { console.error('[statements] monthly failed', doc.id, e?.message); return false; });
      if (ok) monthlyGenerated += 1; else failed += 1;
    }
  };

  // EVERY driver is considered (cursor-paginated). A fixed cap here would silently leave later drivers without statements.
  let pending: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  await scanAll(
    db.collection('users').where('role', '==', 'DRIVER'),
    async (doc) => {
      pending.push(doc);
      if (pending.length >= 10) {
        const run = pending;
        pending = [];
        await Promise.all(run.map(handleDriver));
      }
    },
    { label: 'statements:drivers' }
  );
  await Promise.all(pending.map(handleDriver));
  return { driversChecked, weeklyGenerated, monthlyGenerated, failed };
}
