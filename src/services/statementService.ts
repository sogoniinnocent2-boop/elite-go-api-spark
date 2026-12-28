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

import PDFDocument from 'pdfkit';
import { db } from '../config/firebase';
import crypto from 'crypto';
import { getDriverTransactions, LedgerTransaction } from './ledgerService';
import { sendEmailWithRetry, EmailDeliveryStatus } from './emailService';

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

export async function generateStatementPDF(stmt: DriverStatement, driverName: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 50, left: 50, right: 50, bottom: 50 } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const EG_GREEN = '#00E676';
    const EG_BLACK = '#0A0E0C';
    const EG_DARK = '#141C17';

    // ── Header band ──
    doc.rect(0, 0, 595, 100).fill(EG_BLACK);
    doc.fillColor(EG_GREEN).fontSize(22).font('Helvetica-Bold')
       .text('ELITE GO', 50, 28, { align: 'left' });
    doc.fillColor('#9DB0A5').fontSize(9).font('Helvetica')
       .text('THE ELITE CREW (PTY) LTD', 50, 54);
    doc.fillColor(EG_GREEN).fontSize(9).font('Helvetica-Bold')
       .text('TEC.EG', 490, 28, { align: 'right', width: 50 });
    doc.fillColor('#687C70').fontSize(7).font('Helvetica')
       .text('AUTHORISED PLATFORM', 460, 42, { align: 'right', width: 80 });

    // ── Title ──
    const title =
      stmt.type === 'DAILY'
        ? 'DRIVER DAILY EARNINGS SUMMARY'
        : stmt.type === 'WEEKLY'
          ? 'DRIVER WEEKLY EARNINGS STATEMENT'
          : stmt.type === 'MONTHLY'
            ? 'DRIVER MONTHLY REMITTANCE STATEMENT'
            : stmt.type === 'ANNUAL'
              ? 'DRIVER ANNUAL EARNINGS SUMMARY'
              : 'DRIVER CUSTOM STATEMENT';
    doc.fillColor(EG_BLACK).rect(0, 100, 595, 36).fill(EG_GREEN);
    doc.fillColor(EG_BLACK).fontSize(12).font('Helvetica-Bold')
       .text(title, 50, 112, { align: 'center', width: 495 });

    // ── Statement meta ──
    doc.fillColor(EG_BLACK).fontSize(9).font('Helvetica');
    let y = 150;
    const col1 = 50, col2 = 300;

    function row(label: string, value: string, indent = col1) {
      doc.fillColor('#687C70').font('Helvetica').text(label, indent, y, { width: 180 });
      doc.fillColor(EG_BLACK).font('Helvetica-Bold').text(value, indent + 185, y);
      y += 16;
    }

    row('Statement Number:', stmt.statementNumber);
    row('Driver:', driverName);
    row('Period:', `${formatDate(stmt.periodStart)} – ${formatDate(stmt.periodEnd)}`);
    row('Generated:', formatDate(stmt.createdAt) + ` (${new Date(stmt.createdAt).toISOString()})`);
    if (stmt.isRevised) {
      doc.fillColor('#F59E0B').fontSize(9).font('Helvetica-Bold')
         .text('★ REVISED STATEMENT', 50, y);
      y += 16;
    }

    // ── Divider ──
    y += 4;
    doc.strokeColor(EG_GREEN).lineWidth(0.5).moveTo(50, y).lineTo(545, y).stroke();
    y += 12;

    // ── Earnings summary ──
    doc.fillColor(EG_BLACK).fontSize(10).font('Helvetica-Bold').text('EARNINGS SUMMARY', 50, y);
    y += 16;

    function moneyRow(label: string, cents: number, isNegative = false) {
      doc.fillColor('#687C70').fontSize(9).font('Helvetica').text(label, 50, y, { width: 320 });
      const val = isNegative ? -Math.abs(cents) : cents;
      doc.fillColor(val < 0 ? '#EF4444' : EG_BLACK).font('Helvetica-Bold')
         .text(formatZAR(val), 370, y, { align: 'right', width: 175 });
      y += 14;
    }

    moneyRow(`Gross Trip Earnings (${stmt.tripCount} trip${stmt.tripCount !== 1 ? 's' : ''})`, stmt.grossEarningsCents);
    moneyRow('Platform Commission Deducted', stmt.commissionCents, true);
    moneyRow('Tips Received', stmt.tipsCents);
    if (stmt.adjustmentsCents !== 0) moneyRow('Adjustments', stmt.adjustmentsCents);
    if (stmt.reversalsCents !== 0) moneyRow('Reversals', stmt.reversalsCents);

    y += 4;
    doc.strokeColor('#2A3C31').lineWidth(0.3).moveTo(50, y).lineTo(545, y).stroke();
    y += 6;
    doc.fillColor(EG_BLACK).fontSize(10).font('Helvetica-Bold').text('Net Earnings', 50, y);
    doc.fillColor(EG_GREEN).fontSize(10).font('Helvetica-Bold')
       .text(formatZAR(stmt.netEarningsCents), 370, y, { align: 'right', width: 175 });
    y += 20;

    // ── Cash obligations ──
    if (stmt.cashCommissionOwedCents > 0) {
      doc.strokeColor(EG_GREEN).lineWidth(0.5).moveTo(50, y).lineTo(545, y).stroke();
      y += 10;
      doc.fillColor('#F59E0B').fontSize(10).font('Helvetica-Bold').text('CASH TRIP OBLIGATIONS', 50, y);
      y += 14;
      moneyRow('Cash Commission Owed to Elite Go', stmt.cashCommissionOwedCents);
      y += 4;
    }

    // ── Withdrawals ──
    doc.strokeColor('#2A3C31').lineWidth(0.3).moveTo(50, y).lineTo(545, y).stroke();
    y += 10;
    doc.fillColor(EG_BLACK).fontSize(10).font('Helvetica-Bold').text('WITHDRAWALS', 50, y);
    y += 14;
    moneyRow('Cash-Out Withdrawals', stmt.withdrawalsCents, true);
    if (stmt.withdrawalFeesCents > 0) moneyRow('Early Cash-Out Fees', stmt.withdrawalFeesCents, true);

    // ── Balance ──
    y += 8;
    doc.strokeColor(EG_GREEN).lineWidth(0.5).moveTo(50, y).lineTo(545, y).stroke();
    y += 10;
    doc.rect(50, y, 495, 40).fill(EG_DARK);
    doc.fillColor('#9DB0A5').fontSize(9).font('Helvetica').text('Opening (period start — no wallet snapshot)', 60, y + 6);
    doc.fillColor('#F0F5F2').font('Helvetica-Bold').text(formatZAR(stmt.openingBalanceCents), 170, y + 6, { align: 'right', width: 110 });
    doc.fillColor('#9DB0A5').font('Helvetica').text('Closing (period activity only)', 310, y + 6);
    const closing = stmt.closingBalanceCents;
    doc.fillColor(closing >= 0 ? EG_GREEN : '#EF4444').font('Helvetica-Bold')
       .text(formatZAR(closing), 420, y + 6, { align: 'right', width: 110 });
    y += 60;

    // ── Legal disclaimer ──
    doc.strokeColor('#2A3C31').lineWidth(0.3).moveTo(50, y).lineTo(545, y).stroke();
    y += 10;
    doc.fillColor('#687C70').fontSize(7).font('Helvetica')
       .text(
         'This is a Driver Earnings Statement, not an employee payslip. The driver\'s legal employment ' +
         'classification has not been established by this document. Elite Go operating disc is platform ' +
         'identification only and does not substitute for government-issued operating licences.',
         50, y, { width: 495, align: 'left' }
       );

    // ── Footer ──
    doc.fillColor(EG_BLACK).rect(0, 780, 595, 62).fill(EG_BLACK);
    doc.fillColor('#687C70').fontSize(7).font('Helvetica')
       .text('Elite Go — The Elite Crew (Pty) Ltd  |  TEC.EG  |  Authorised Platform', 50, 788, { align: 'center', width: 495 });
    doc.fillColor('#2A3C31').fontSize(7).font('Helvetica')
       .text(`Statement ID: ${stmt.statementId}  |  Generated: ${new Date(stmt.createdAt).toISOString()}`, 50, 800, { align: 'center', width: 495 });

    doc.end();
  });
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

  const allTransactions = await getDriverTransactions(driverUid, 500);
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

  // Generate PDF
  const pdfBuffer = await generateStatementPDF(stmt, driverName);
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
    attachments: [
      {
        filename: `statement-${stmt.statementNumber}.pdf`,
        contentType: 'application/pdf',
        content: buffer,
      },
    ],
    idempotencyKey: `STMT-EMAIL-${stmt.statementId}`,
    mailbox: 'drivers',
    metadata: {
      statementId: stmt.statementId,
      driverUid: stmt.driverUid,
      type: stmt.type,
      mailbox: 'drivers',
      from: 'drivers@elitego.co.za',
      audience: 'DRIVER',
      eventType: 'DRIVER_STATEMENT',
      recipientUid: stmt.driverUid,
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
  const filterRows = (rows: DriverStatement[]) => {
    const active = rows.filter((s) => !s.supersededBy);
    const typed = type ? active.filter((s) => s.type === type) : active;
    return typed
      .sort((a, b) => Number(b.periodStart || 0) - Number(a.periodStart || 0))
      .slice(0, limitN);
  };

  try {
    const snap = await db
      .collection('driverStatements')
      .where('driverUid', '==', driverUid)
      .orderBy('periodStart', 'desc')
      .limit(Math.max(limitN, 50))
      .get();
    return filterRows(snap.docs.map((d) => d.data() as DriverStatement));
  } catch (err: any) {
    // Composite index (driverUid + periodStart) can be missing/building — keep the driver app usable.
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (code !== '9' && !/FAILED_PRECONDITION|requires an index/i.test(msg)) throw err;
    console.warn('[statements] composite index missing/building; using in-memory periodStart sort', {
      driverUid,
      type,
    });
    const snap = await db.collection('driverStatements').where('driverUid', '==', driverUid).limit(200).get();
    return filterRows(snap.docs.map((d) => d.data() as DriverStatement));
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
}> {
  const offset = 2 * 60 * 60 * 1000;
  const jozi = new Date(nowMs + offset);
  const runWeekly = jozi.getUTCDay() === 4; // Thursday
  const runMonthly = jozi.getUTCDate() === 1; // 1st of month
  if (!runWeekly && !runMonthly) {
    return { driversChecked: 0, weeklyGenerated: 0, monthlyGenerated: 0 };
  }

  const todayMidnightMs =
    Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), jozi.getUTCDate(), 0, 0, 0) - offset;
  const weeklyStart = todayMidnightMs - 7 * 86_400_000;
  const weeklyEnd = todayMidnightMs;

  const prevMonthStart =
    Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth() - 1, 1, 0, 0, 0) - offset;
  const prevMonthEnd =
    Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), 1, 0, 0, 0) - offset;

  const driversSnap = await db.collection('users').where('role', '==', 'DRIVER').limit(500).get();
  let driversChecked = 0;
  let weeklyGenerated = 0;
  let monthlyGenerated = 0;

  for (let i = 0; i < driversSnap.docs.length; i += 10) {
    await Promise.all(
      driversSnap.docs.slice(i, i + 10).map(async (doc) => {
        const u = doc.data() ?? {};
        if (u.verificationStatus !== 'APPROVED' || u.status === 'SUSPENDED') return;
        driversChecked += 1;
        const name = String(u.fullName || u.displayName || 'Elite Driver');
        const email = typeof u.email === 'string' && u.email.includes('@') ? u.email : null;
        if (runWeekly) {
          await generateStatement(doc.id, 'WEEKLY', weeklyStart, weeklyEnd, name, email).catch(() => {});
          weeklyGenerated += 1;
        }
        if (runMonthly) {
          await generateStatement(doc.id, 'MONTHLY', prevMonthStart, prevMonthEnd, name, email).catch(() => {});
          monthlyGenerated += 1;
        }
      })
    );
  }

  return { driversChecked, weeklyGenerated, monthlyGenerated };
}
