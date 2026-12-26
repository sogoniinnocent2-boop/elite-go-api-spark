/**
 * Elite Go department mailboxes. Passwords are read from process.env only.
 * Never log, persist, or return mailbox secrets.
 */

export type SmtpMailboxId = 'noreply' | 'drivers' | 'passengers' | 'payments' | 'safety';

export interface SmtpMailbox {
  id: SmtpMailboxId;
  address: string;
  userEnv: string;
  passEnv: string;
}

export const SMTP_MAILBOXES: Record<SmtpMailboxId, SmtpMailbox> = {
  noreply: {
    id: 'noreply',
    address: 'noreply@elitego.co.za',
    userEnv: 'SMTP_USER_NOREPLY',
    passEnv: 'SMTP_PASS_NOREPLY',
  },
  drivers: {
    id: 'drivers',
    address: 'drivers@elitego.co.za',
    userEnv: 'SMTP_USER_DRIVERS',
    passEnv: 'SMTP_PASS_DRIVERS',
  },
  passengers: {
    id: 'passengers',
    address: 'passengers@elitego.co.za',
    userEnv: 'SMTP_USER_PASSENGERS',
    passEnv: 'SMTP_PASS_PASSENGERS',
  },
  payments: {
    id: 'payments',
    address: 'payments@elitego.co.za',
    userEnv: 'SMTP_USER_PAYMENTS',
    passEnv: 'SMTP_PASS_PAYMENTS',
  },
  safety: {
    id: 'safety',
    address: 'safety@elitego.co.za',
    userEnv: 'SMTP_USER_SAFETY',
    passEnv: 'SMTP_PASS_SAFETY',
  },
};

export function smtpHost(): string {
  return String(process.env.SMTP_HOST || process.env.EMAIL_SMTP_HOST || 'mail.elitego.co.za').trim();
}

export function smtpPort(): number {
  const parsed = Number(process.env.SMTP_PORT || process.env.EMAIL_SMTP_PORT || 465);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 465;
}

export function smtpSecure(): boolean {
  const raw = String(process.env.SMTP_SECURE || 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0';
}

export function mailboxUser(id: SmtpMailboxId): string {
  const box = SMTP_MAILBOXES[id];
  return String(process.env[box.userEnv] || box.address).trim();
}

export function mailboxPassword(id: SmtpMailboxId): string {
  return String(process.env[SMTP_MAILBOXES[id].passEnv] || '').trim();
}

export function mailboxConfigured(id: SmtpMailboxId): boolean {
  return Boolean(smtpHost() && mailboxUser(id) && mailboxPassword(id));
}

export function anySmtpMailboxConfigured(): boolean {
  return (Object.keys(SMTP_MAILBOXES) as SmtpMailboxId[]).some((id) => mailboxConfigured(id));
}

export function smtpMailboxPresence(): Record<SmtpMailboxId, { userConfigured: boolean; passwordConfigured: boolean }> {
  const out = {} as Record<SmtpMailboxId, { userConfigured: boolean; passwordConfigured: boolean }>;
  for (const id of Object.keys(SMTP_MAILBOXES) as SmtpMailboxId[]) {
    out[id] = {
      userConfigured: Boolean(mailboxUser(id)),
      passwordConfigured: Boolean(mailboxPassword(id)),
    };
  }
  return out;
}

export function resolveMailboxId(raw: unknown): SmtpMailboxId {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'drivers' || value === 'driver') return 'drivers';
  if (value === 'passengers' || value === 'passenger' || value === 'support') return 'passengers';
  if (value === 'payments' || value === 'payment' || value === 'billing') return 'payments';
  if (value === 'safety' || value === 'security') return 'safety';
  return 'noreply';
}

export function adminAlertRecipients(): string[] {
  return String(process.env.EMAIL_ADMIN_ALERT_TO || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.includes('@'));
}
