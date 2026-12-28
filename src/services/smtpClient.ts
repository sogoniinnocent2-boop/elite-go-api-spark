/**
 * Minimal SMTP client for implicit TLS on port 465.
 * Does not log credentials, OTP codes, or message bodies.
 */
import tls from 'tls';
import { smtpHost, smtpPort, smtpSecure } from './smtpMailboxes';
import { recordSmtpTransportResult } from './smtpReachability';

export interface SmtpAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface SmtpSendInput {
  user: string;
  pass: string;
  from: string;
  to: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
  attachments?: SmtpAttachment[];
  timeoutMs?: number;
}

export interface SmtpSendResult {
  accepted: boolean;
  messageId: string | null;
  evidence: string;
  errorMessage: string | null;
  retryable: boolean;
}

function encodeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function alternativePart(input: SmtpSendInput, boundary: string): string {
  if (!input.htmlBody) {
    return `Content-Type: text/plain; charset=UTF-8\r\n\r\n${input.textBody}`;
  }
  return (
    `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n` +
    `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${input.textBody}\r\n` +
    `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${input.htmlBody}\r\n` +
    `--${boundary}--`
  );
}

function buildMime(input: SmtpSendInput, messageId: string): string {
  const altBoundary = `elitego_alt_${Date.now().toString(36)}`;
  const mixedBoundary = `elitego_mix_${Date.now().toString(36)}`;
  const headers = [
    `From: Elite Go <${encodeHeader(input.from)}>`,
    `To: ${encodeHeader(input.to)}`,
    `Subject: ${encodeHeader(input.subject)}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    `Date: ${new Date().toUTCString()}`,
  ];
  const attachments = input.attachments || [];
  if (attachments.length === 0) {
    if (input.htmlBody) {
      headers.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
      return (
        `${headers.join('\r\n')}\r\n\r\n` +
        `--${altBoundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${input.textBody}\r\n` +
        `--${altBoundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${input.htmlBody}\r\n` +
        `--${altBoundary}--\r\n`
      );
    }
    headers.push('Content-Type: text/plain; charset=UTF-8');
    return `${headers.join('\r\n')}\r\n\r\n${input.textBody}\r\n`;
  }
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  const parts = [
    `--${mixedBoundary}\r\n${alternativePart(input, altBoundary)}`,
    ...attachments.map((file) => {
      const encoded = file.content.toString('base64').replace(/(.{76})/g, '$1\r\n');
      return (
        `--${mixedBoundary}\r\n` +
        `Content-Type: ${encodeHeader(file.contentType)}; name="${encodeHeader(file.filename)}"\r\n` +
        `Content-Transfer-Encoding: base64\r\n` +
        `Content-Disposition: attachment; filename="${encodeHeader(file.filename)}"\r\n\r\n` +
        `${encoded}`
      );
    }),
    `--${mixedBoundary}--`,
  ];
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n`;
}

function readResponse(socket: tls.TLSSocket, timeoutMs: number): Promise<{ code: number; text: string }> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP_TIMEOUT'));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || '';
      if (/^\d{3} /.test(last)) {
        cleanup();
        resolve({ code: Number(last.slice(0, 3)), text: buffer.trim() });
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

async function command(socket: tls.TLSSocket, line: string, timeoutMs: number) {
  socket.write(`${line}\r\n`);
  return readResponse(socket, timeoutMs);
}

export async function sendSmtpMail(input: SmtpSendInput): Promise<SmtpSendResult> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const host = smtpHost();
  const port = smtpPort();
  if (!smtpSecure() || port !== 465) {
    return {
      accepted: false,
      messageId: null,
      evidence: 'SMTP_TLS_REQUIRED',
      errorMessage: 'Elite Go SMTP requires implicit TLS on port 465.',
      retryable: false,
    };
  }

  const messageId = `${Date.now()}.${Math.random().toString(36).slice(2)}@elitego.co.za`;
  let socket: tls.TLSSocket | null = null;
  try {
    socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const client = tls.connect(
        {
          host,
          port,
          servername: host,
          rejectUnauthorized: true,
        },
        () => resolve(client)
      );
      client.setTimeout(timeoutMs, () => {
        client.destroy();
        reject(new Error('SMTP_TIMEOUT'));
      });
      client.once('error', reject);
    });

    const greeting = await readResponse(socket, timeoutMs);
    if (greeting.code !== 220) {
      return { accepted: false, messageId: null, evidence: `SMTP_${greeting.code}`, errorMessage: 'SMTP greeting failed.', retryable: true };
    }
    const ehlo = await command(socket, 'EHLO elitego.co.za', timeoutMs);
    if (ehlo.code !== 250) {
      return { accepted: false, messageId: null, evidence: `SMTP_${ehlo.code}`, errorMessage: 'SMTP EHLO failed.', retryable: true };
    }
    const auth = await command(socket, 'AUTH LOGIN', timeoutMs);
    if (auth.code !== 334) {
      return { accepted: false, messageId: null, evidence: `SMTP_${auth.code}`, errorMessage: 'SMTP AUTH LOGIN was refused.', retryable: false };
    }
    const user = await command(socket, Buffer.from(input.user, 'utf8').toString('base64'), timeoutMs);
    if (user.code !== 334) {
      return { accepted: false, messageId: null, evidence: `SMTP_${user.code}`, errorMessage: 'SMTP username was rejected.', retryable: false };
    }
    const pass = await command(socket, Buffer.from(input.pass, 'utf8').toString('base64'), timeoutMs);
    if (pass.code !== 235) {
      return { accepted: false, messageId: null, evidence: `SMTP_${pass.code}`, errorMessage: 'SMTP authentication failed.', retryable: false };
    }
    const mailFrom = await command(socket, `MAIL FROM:<${input.from}>`, timeoutMs);
    if (mailFrom.code !== 250) {
      return { accepted: false, messageId: null, evidence: `SMTP_${mailFrom.code}`, errorMessage: 'SMTP MAIL FROM was rejected.', retryable: false };
    }
    const rcpt = await command(socket, `RCPT TO:<${input.to}>`, timeoutMs);
    if (rcpt.code !== 250 && rcpt.code !== 251) {
      return { accepted: false, messageId: null, evidence: `SMTP_${rcpt.code}`, errorMessage: 'SMTP recipient was rejected.', retryable: rcpt.code >= 400 && rcpt.code < 500 };
    }
    const data = await command(socket, 'DATA', timeoutMs);
    if (data.code !== 354) {
      return { accepted: false, messageId: null, evidence: `SMTP_${data.code}`, errorMessage: 'SMTP DATA was refused.', retryable: true };
    }
    socket.write(`${buildMime(input, messageId).replace(/^\./gm, '..')}\r\n.\r\n`);
    const accepted = await readResponse(socket, timeoutMs);
    await command(socket, 'QUIT', timeoutMs).catch(() => undefined);
    if (accepted.code !== 250) {
      return { accepted: false, messageId: null, evidence: `SMTP_${accepted.code}`, errorMessage: 'SMTP server did not accept the message.', retryable: accepted.code >= 400 };
    }
    recordSmtpTransportResult('SMTP_250_ACCEPTED');
    return {
      accepted: true,
      messageId,
      evidence: 'SMTP_250_ACCEPTED',
      errorMessage: null,
      retryable: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'SMTP_ERROR';
    const timeout = message.includes('TIMEOUT');
    const cert = /certificate|CERT|UNABLE_TO_VERIFY/i.test(message);
    const evidence = timeout ? 'SMTP_TIMEOUT' : cert ? 'SMTP_TLS_CERT_FAILED' : 'SMTP_NETWORK_ERROR';
    recordSmtpTransportResult(evidence);
    return {
      accepted: false,
      messageId: null,
      evidence,
      errorMessage: timeout ? 'SMTP connection timed out.' : cert ? 'SMTP TLS certificate validation failed.' : 'SMTP network error.',
      retryable: !cert,
    };
  } finally {
    socket?.end();
    socket?.destroy();
  }
}

export async function probeSmtpMailbox(user: string, pass: string): Promise<SmtpSendResult> {
  const timeoutMs = 12_000;
  const host = smtpHost();
  const port = smtpPort();
  if (!smtpSecure() || port !== 465) {
    return {
      accepted: false,
      messageId: null,
      evidence: 'SMTP_TLS_REQUIRED',
      errorMessage: 'Elite Go SMTP requires implicit TLS on port 465.',
      retryable: false,
    };
  }
  let socket: tls.TLSSocket | null = null;
  try {
    socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const client = tls.connect(
        { host, port, servername: host, rejectUnauthorized: true },
        () => resolve(client)
      );
      client.setTimeout(timeoutMs, () => {
        client.destroy();
        reject(new Error('SMTP_TIMEOUT'));
      });
      client.once('error', reject);
    });
    const greeting = await readResponse(socket, timeoutMs);
    if (greeting.code !== 220) {
      return { accepted: false, messageId: null, evidence: `SMTP_${greeting.code}`, errorMessage: 'SMTP greeting failed.', retryable: true };
    }
    const ehlo = await command(socket, 'EHLO elitego.co.za', timeoutMs);
    if (ehlo.code !== 250) {
      return { accepted: false, messageId: null, evidence: `SMTP_${ehlo.code}`, errorMessage: 'SMTP EHLO failed.', retryable: true };
    }
    const auth = await command(socket, 'AUTH LOGIN', timeoutMs);
    if (auth.code !== 334) {
      return { accepted: false, messageId: null, evidence: `SMTP_${auth.code}`, errorMessage: 'SMTP AUTH LOGIN was refused.', retryable: false };
    }
    const userResp = await command(socket, Buffer.from(user, 'utf8').toString('base64'), timeoutMs);
    if (userResp.code !== 334) {
      return { accepted: false, messageId: null, evidence: `SMTP_${userResp.code}`, errorMessage: 'SMTP username was rejected.', retryable: false };
    }
    const passResp = await command(socket, Buffer.from(pass, 'utf8').toString('base64'), timeoutMs);
    await command(socket, 'QUIT', timeoutMs).catch(() => undefined);
    if (passResp.code !== 235) {
      return { accepted: false, messageId: null, evidence: `SMTP_${passResp.code}`, errorMessage: 'SMTP authentication failed.', retryable: false };
    }
    recordSmtpTransportResult('SMTP_235_AUTHENTICATED');
    return {
      accepted: true,
      messageId: null,
      evidence: 'SMTP_235_AUTHENTICATED',
      errorMessage: null,
      retryable: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'SMTP_ERROR';
    const timeout = message.includes('TIMEOUT');
    const cert = /certificate|CERT|UNABLE_TO_VERIFY/i.test(message);
    const evidence = timeout ? 'SMTP_TIMEOUT' : cert ? 'SMTP_TLS_CERT_FAILED' : 'SMTP_NETWORK_ERROR';
    recordSmtpTransportResult(evidence);
    return {
      accepted: false,
      messageId: null,
      evidence,
      errorMessage: timeout ? 'SMTP connection timed out.' : cert ? 'SMTP TLS certificate validation failed.' : 'SMTP network error.',
      retryable: !cert,
    };
  } finally {
    socket?.end();
    socket?.destroy();
  }
}
