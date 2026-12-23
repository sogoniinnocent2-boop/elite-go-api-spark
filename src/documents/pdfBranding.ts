/**
 * Shared branded PDF layout: header (logo, company, title, reference), footer on EVERY page (company line, reference,
 * version, "Page n of N", confidentiality), and a verification QR on page 1.
 *
 * Marks:
 *  - Approval marks are chosen from `ApprovalState` by `approvalMark()`. A pending or rejected document can never get
 *    an approval wording or the company stamp image. The stamp image is drawn only for APPROVED and only if the owner
 *    supplied the authentic asset; it is always captioned with what it means.
 *  - No handwritten signature is ever drawn. A signature BLOCK lists real signature records (who/when/purpose/version).
 */
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import fs from 'fs';
import { BRAND_COLOURS as C, BRAND_TYPOGRAPHY as T, companyFooterLine, pdfLogoPath, BRAND } from './brandConfig';
import { approvedCompanyStampPath } from '../services/brandAssets';
import type { ApprovalState } from './documentRegistry';

export type PdfDoc = InstanceType<typeof PDFDocument>;

export const PAGE = { width: 595.28, height: 841.89, marginX: 50, top: 118, bottom: 74 };
export const CONTENT_WIDTH = PAGE.width - PAGE.marginX * 2;

export interface ApprovalMark {
  label: string;
  meaning: string;
  colour: string;
  /** True only when the company stamp image may be drawn. */
  allowsStampImage: boolean;
}

export function approvalMark(state: ApprovalState): ApprovalMark | null {
  switch (state) {
    case 'APPROVED':
      return { label: 'APPROVED BY ELITE GO', meaning: 'Elite Go’s own internal approval. It is not a government, regulatory or third-party approval.', colour: C.greenOnLight, allowsStampImage: true };
    case 'PENDING':
      return { label: 'PENDING VERIFICATION', meaning: 'Elite Go has not approved this yet. Do not treat it as approved.', colour: C.warning, allowsStampImage: false };
    case 'REJECTED':
      return { label: 'NOT APPROVED', meaning: 'Elite Go did not approve this submission.', colour: C.danger, allowsStampImage: false };
    default:
      return null;
  }
}

export interface SignatureLine {
  signerName: string;
  signerRole: string;
  purpose: string;
  signedAtMs: number;
  version: number;
  reference: string;
}

export interface BrandedPdfOptions {
  title: string;
  kindLabel: string;
  reference: string;
  version: number;
  issuedAtMs: number;
  verifyUrl?: string | null;
  approval?: ApprovalState;
  signatures?: SignatureLine[];
  confidentiality?: string;
  size?: 'A4';
}

export const DEFAULT_CONFIDENTIALITY = 'Confidential: prepared for the named account holder. If you received this by mistake, please tell Elite Go and delete it.';
export const NOT_GOVERNMENT_NOTICE = 'Issued by Elite Go. Not a government or regulatory document.';

export function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-ZA', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'Africa/Johannesburg' });
}
export function fmtDateTime(ms: number): string {
  return new Date(ms).toLocaleString('en-ZA', { day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' }) + ' SAST';
}
export function formatZAR(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  const rands = Math.floor(abs / 100);
  return `${sign}R${rands.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}.${String(abs % 100).padStart(2, '0')}`;
}

function drawHeader(doc: PdfDoc, o: BrandedPdfOptions, first: boolean, qr: Buffer | null) {
  doc.save();
  doc.rect(0, 0, PAGE.width, 96).fill(C.ink);
  const logo = pdfLogoPath();
  let textX = PAGE.marginX;
  if (logo) {
    try {
      doc.image(logo, PAGE.marginX, 20, { width: 56, height: 56 }); // square, never stretched
      textX = PAGE.marginX + 70;
    } catch {
      /* unreadable logo: wordmark only */
    }
  }
  doc.fillColor(C.primaryGreen).font(T.pdfFontBold).fontSize(20).text('ELITE GO', textX, 24, { lineBreak: false });
  doc.fillColor(C.mutedOnDark).font(T.pdfFont).fontSize(8).text(BRAND.company.toUpperCase(), textX, 48, { lineBreak: false });
  doc.fillColor(C.textOnDark).font(T.pdfFontBold).fontSize(11).text(o.title, textX, 62, { width: first && qr ? 270 : 400, lineBreak: false, ellipsis: true });
  if (first && qr) {
    doc.rect(PAGE.width - PAGE.marginX - 70, 12, 70, 70).fill('#FFFFFF');
    doc.image(qr, PAGE.width - PAGE.marginX - 66, 16, { width: 62, height: 62 });
  }
  doc.restore();
  if (first && qr) {
    doc.save();
    doc.fillColor(C.mutedOnLight).font(T.pdfFont).fontSize(6.5).text('Scan to check this document', PAGE.width - PAGE.marginX - 110, 98, { width: 110, align: 'right', lineBreak: false });
    doc.restore();
  }
}

function drawFooter(doc: PdfDoc, o: BrandedPdfOptions, page: number, pages: number) {
  const y = PAGE.height - PAGE.bottom + 10;
  doc.save();
  // Writing below the bottom margin would make pdfkit add a blank page: lift the margin while drawing the footer.
  const prev = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.strokeColor(C.divider).lineWidth(0.5).moveTo(PAGE.marginX, y).lineTo(PAGE.width - PAGE.marginX, y).stroke();
  doc.fillColor(C.mutedOnLight).font(T.pdfFont).fontSize(7);
  doc.text(companyFooterLine(), PAGE.marginX, y + 5, { width: CONTENT_WIDTH - 90, lineBreak: false, ellipsis: true });
  doc.text(`Page ${page} of ${pages}`, PAGE.width - PAGE.marginX - 80, y + 5, { width: 80, align: 'right', lineBreak: false });
  doc.text(`Ref ${o.reference} · v${o.version} · Issued ${fmtDate(o.issuedAtMs)}`, PAGE.marginX, y + 16, { width: CONTENT_WIDTH, lineBreak: false });
  doc.text(`${o.confidentiality ?? DEFAULT_CONFIDENTIALITY}`, PAGE.marginX, y + 27, { width: CONTENT_WIDTH, lineBreak: false, ellipsis: true });
  doc.page.margins.bottom = prev;
  doc.restore();
}


/** Footers only (for generators that draw their own header). Requires bufferPages: true. */
export function stampFooters(doc: PdfDoc, o: Pick<BrandedPdfOptions, 'reference' | 'version' | 'issuedAtMs' | 'confidentiality'>) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    drawFooter(doc, { title: '', kindLabel: '', ...o }, i + 1, range.count);
  }
}
/** Draws the meaning-bearing block (approval + signatures + stamp caption). Call from the body where it belongs. */
export function drawAuthenticityBlock(doc: PdfDoc, o: BrandedPdfOptions) {
  const mark = o.approval ? approvalMark(o.approval) : null;
  if (doc.y > PAGE.height - PAGE.bottom - 150) doc.addPage();
  doc.moveDown(0.8);
  const top = doc.y;
  doc.fillColor(C.ink).font(T.pdfFontBold).fontSize(9).text('Authenticity', PAGE.marginX, top);
  doc.font(T.pdfFont).fontSize(8).fillColor(C.mutedOnLight);
  doc.text(NOT_GOVERNMENT_NOTICE, PAGE.marginX, doc.y + 2, { width: CONTENT_WIDTH });
  if (o.verifyUrl) {
    doc.fillColor(C.mutedOnLight).fontSize(7.5).text(`Check this document: ${o.verifyUrl}`, PAGE.marginX, doc.y + 2, { width: CONTENT_WIDTH });
  }
  if (mark) {
    doc.moveDown(0.4);
    doc.fillColor(mark.colour).font(T.pdfFontBold).fontSize(9).text(mark.label, PAGE.marginX, doc.y, { width: CONTENT_WIDTH });
    doc.fillColor(C.mutedOnLight).font(T.pdfFont).fontSize(8).text(mark.meaning, PAGE.marginX, doc.y + 1, { width: CONTENT_WIDTH });
    const stamp = approvedCompanyStampPath();
    if (mark.allowsStampImage && stamp && fs.existsSync(stamp)) {
      try {
        doc.image(stamp, PAGE.width - PAGE.marginX - 90, top, { width: 90 });
        doc.fillColor(C.mutedOnLight).fontSize(6.5).text('Elite Go company stamp. Does not indicate government or regulatory approval.', PAGE.width - PAGE.marginX - 130, top + 94, { width: 130, align: 'right' });
      } catch {
        /* unreadable stamp: omit rather than imitate */
      }
    }
  }
  for (const s of o.signatures ?? []) {
    doc.moveDown(0.5);
    doc.fillColor(C.ink).font(T.pdfFontBold).fontSize(8.5).text(`Electronically recorded by ${s.signerName} (${s.signerRole})`, PAGE.marginX, doc.y, { width: CONTENT_WIDTH });
    doc.fillColor(C.mutedOnLight).font(T.pdfFont).fontSize(8).text(`Purpose: ${s.purpose} · ${fmtDateTime(s.signedAtMs)} · version ${s.version} of ${s.reference}`, PAGE.marginX, doc.y + 1, { width: CONTENT_WIDTH });
  }
  if ((o.signatures ?? []).length) {
    doc.fillColor(C.mutedOnLight).fontSize(7).text('This is an audit record of an electronic signing action. It is not, by itself, a legally binding advanced electronic signature.', PAGE.marginX, doc.y + 3, { width: CONTENT_WIDTH });
  }
}

/** Renders a branded, paginated PDF. `draw` writes body content starting below the header. */
export async function renderBrandedPdf(o: BrandedPdfOptions, draw: (doc: PdfDoc) => void): Promise<Buffer> {
  const qr = o.verifyUrl ? await QRCode.toBuffer(o.verifyUrl, { errorCorrectionLevel: 'M', margin: 1, width: 240, color: { dark: '#0D1712', light: '#FFFFFF' } }) : null;
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      bufferPages: true,
      margins: { top: PAGE.top, bottom: PAGE.bottom, left: PAGE.marginX, right: PAGE.marginX },
      info: { Title: o.title, Author: BRAND.company, Subject: `${o.kindLabel} ${o.reference}`, Creator: 'Elite Go', Producer: 'Elite Go document service', Keywords: `${o.reference}; v${o.version}` },
      lang: 'en-ZA',
      displayTitle: true,
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      doc.y = PAGE.top;
      draw(doc);
      const range = doc.bufferedPageRange();
      for (let i = 0; i < range.count; i++) {
        doc.switchToPage(range.start + i);
        drawHeader(doc, o, i === 0, qr);
        drawFooter(doc, o, i + 1, range.count);
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}
