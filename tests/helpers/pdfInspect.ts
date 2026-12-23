/**
 * Minimal real-PDF inspector for tests (no mocks): inflates content streams and reads text-showing operators, counts
 * pages and image XObjects. Works for PDFKit output with standard (WinAnsi) fonts.
 */
import zlib from 'zlib';

export function pdfStreams(buf: Buffer): string[] {
  const s = buf.toString('latin1');
  const out: string[] = [];
  const re = /(?<!end)stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    const raw = Buffer.from(s.slice(start, end), 'latin1');
    try {
      out.push(zlib.inflateSync(raw).toString('latin1'));
    } catch {
      out.push(raw.toString('latin1'));
    }
    re.lastIndex = end;
  }
  return out;
}

function hexToText(hex: string): string {
  let t = '';
  for (let i = 0; i + 1 < hex.length; i += 2) t += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return t;
}

/** Text of each content stream, in order (one entry per page for PDFKit output). */
export function pdfPageTexts(buf: Buffer): string[] {
  return pdfStreams(buf)
    .filter((st) => /\bBT\b/.test(st))
    .map((st) => {
      let text = '';
      const tj = /\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj/g;
      let m: RegExpExecArray | null;
      while ((m = tj.exec(st))) {
        if (m[1] !== undefined) {
          for (const part of m[1].matchAll(/<([0-9a-fA-F]*)>/g)) text += hexToText(part[1]);
        } else if (m[2] !== undefined) text += hexToText(m[2]);
        text += '\n';
      }
      return text;
    });
}

export const pdfText = (buf: Buffer) => pdfPageTexts(buf).join('\n');

export function pdfPageCount(buf: Buffer): number {
  return (buf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
}

export function pdfImages(buf: Buffer): Array<{ width: number; height: number }> {
  const s = buf.toString('latin1');
  const out: Array<{ width: number; height: number }> = [];
  for (const m of s.matchAll(/\/Subtype\s*\/Image[\s\S]{0,400}?>>/g)) {
    const w = /\/Width\s+(\d+)/.exec(m[0]);
    const h = /\/Height\s+(\d+)/.exec(m[0]);
    if (w && h) out.push({ width: Number(w[1]), height: Number(h[1]) });
  }
  // /Width may precede /Subtype in PDFKit dictionaries
  if (!out.length) {
    for (const m of s.matchAll(/<<[^>]*?\/Subtype\s*\/Image[^>]*?>>/g)) {
      const w = /\/Width\s+(\d+)/.exec(m[0]);
      const h = /\/Height\s+(\d+)/.exec(m[0]);
      if (w && h) out.push({ width: Number(w[1]), height: Number(h[1]) });
    }
  }
  return out;
}

export function pdfInfoField(buf: Buffer, field: string): string | null {
  const s = buf.toString('latin1');
  const ref = new RegExp(`/${field}\\s+(\\d+) 0 R`).exec(s);
  let raw: string | null = null;
  if (ref) {
    const obj = new RegExp(`\\n${ref[1]} 0 obj\\s*([\\s\\S]*?)\\s*endobj`).exec(s);
    raw = obj ? obj[1] : null;
  } else {
    const m = new RegExp(`/${field}\\s*(\\([^)]*\\)|<[0-9a-fA-F]+>)`).exec(s);
    raw = m ? m[1] : null;
  }
  if (!raw) return null;
  if (raw.startsWith('<')) {
    const b = Buffer.from(raw.slice(1, -1), 'hex');
    return b.length >= 2 && b[0] === 0xfe && b[1] === 0xff ? Buffer.from(b.subarray(2)).swap16().toString('utf16le') : b.toString('latin1');
  }
  return raw.slice(1, -1);
}