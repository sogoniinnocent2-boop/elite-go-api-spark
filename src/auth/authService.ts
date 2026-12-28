import crypto from 'crypto';
import { sql, withTransaction, SqlClient } from '../db/postgres';
import { burnPasswordCheck, hashPassword, validatePassword, verifyPassword } from './password';

export const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 30 * 60 * 1000;
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_GRACE_MS = 10_000;
const ISSUER = 'elite-go-api';
const AUDIENCE = 'elite-go';

export class AuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface SessionContext {
  deviceName?: string;
  userAgent?: string;
  ip?: string;
}

export interface UserRow {
  id: string;
  uid: string;
  firebase_uid: string | null;
  email: string;
  phone: string | null;
  display_name: string | null;
  account_status: string;
  email_verified: boolean;
  custom_claims: Record<string, any>;
  staging_test_account: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: 'Bearer';
  user: PublicUser;
}

export interface PublicUser {
  uid: string;
  email: string;
  displayName: string | null;
  emailVerified: boolean;
  roles: string[];
  permissions: string[];
  accountStatus: string;
  stagingTestAccount: boolean;
}

export function normalizeEmail(email: unknown): string {
  return String(email ?? '').trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function randomToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function jwtSecret(): Buffer {
  const secret = String(process.env.AUTH_JWT_SECRET || '');
  if (secret.length < 32) throw new Error('AUTH_JWT_SECRET must be at least 32 characters.');
  return Buffer.from(secret);
}

export function hashIp(ip?: string): string | null {
  if (!ip) return null;
  return crypto.createHmac('sha256', jwtSecret()).update(ip).digest('hex').slice(0, 32);
}

function eliteEnv(): string {
  return String(process.env.ELITE_ENV || process.env.EG_ENV || '').trim().toUpperCase();
}

export function signAccessToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.createHmac('sha256', jwtSecret()).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyAccessToken(token: string): Record<string, any> {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new AuthError(401, 'auth/argument-error', 'Malformed access token.');
  const expected = crypto.createHmac('sha256', jwtSecret()).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new AuthError(401, 'auth/argument-error', 'Invalid access token signature.');
  }
  let header: any;
  let claims: any;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch {
    throw new AuthError(401, 'auth/argument-error', 'Malformed access token.');
  }
  if (header.alg !== 'HS256' || claims.iss !== ISSUER || claims.aud !== AUDIENCE || claims.env !== eliteEnv()) {
    throw new AuthError(401, 'auth/argument-error', 'Access token was issued for another environment.');
  }
  if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) {
    throw new AuthError(401, 'auth/id-token-expired', 'Access token expired.');
  }
  return claims;
}

export async function securityEvent(userId: string | null, type: string, detail: Record<string, unknown> = {}, client: SqlClient = { query: sql }) {
  await client.query('INSERT INTO security_events(user_id, event_type, detail) VALUES ($1, $2, $3::jsonb)', [
    userId,
    type,
    JSON.stringify(detail),
  ]);
}

export async function accountAudit(userId: string | null, action: string, detail: Record<string, unknown> = {}, actor: string | null = userId, client: SqlClient = { query: sql }) {
  await client.query('INSERT INTO account_audit_logs(user_id, actor_user_id, action, detail) VALUES ($1, $2, $3, $4::jsonb)', [
    userId,
    actor,
    action,
    JSON.stringify(detail),
  ]);
}

export async function findUserByUid(uid: string, client: SqlClient = { query: sql }): Promise<UserRow | null> {
  const r = await client.query<UserRow>('SELECT * FROM users WHERE uid = $1', [uid]);
  return r.rows[0] || null;
}

export async function findUserByEmail(email: string, client: SqlClient = { query: sql }): Promise<UserRow | null> {
  const r = await client.query<UserRow>('SELECT * FROM users WHERE email = $1', [normalizeEmail(email)]);
  return r.rows[0] || null;
}

function newUid(): string {
  return crypto.randomBytes(21).toString('base64url').replace(/[-_]/g, 'x').slice(0, 28);
}

export async function createAccount(input: {
  email: string;
  password?: string;
  displayName?: string;
  emailVerified?: boolean;
  disabled?: boolean;
  uid?: string;
  firebaseUid?: string;
  stagingTestAccount?: boolean;
}): Promise<UserRow> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) throw new AuthError(400, 'auth/invalid-email', 'Enter a valid email address.');
  let hash: string | null = null;
  if (input.password !== undefined) {
    const problem = validatePassword(input.password);
    if (problem) throw new AuthError(400, 'auth/invalid-password', problem);
    hash = await hashPassword(input.password);
  }
  if (input.stagingTestAccount && eliteEnv() !== 'STAGING') {
    throw new AuthError(403, 'STAGING_ONLY', 'Staging test accounts can only exist in staging.');
  }
  const uid = input.uid || input.firebaseUid || newUid();
  try {
    return await withTransaction(async (c) => {
      const r = await c.query<UserRow>(
        `INSERT INTO users(uid, firebase_uid, email, display_name, email_verified, account_status, staging_test_account)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [uid, input.firebaseUid || null, email, input.displayName?.slice(0, 160) || null, !!input.emailVerified,
          input.disabled ? 'DISABLED' : 'ACTIVE', !!input.stagingTestAccount]
      );
      const user = r.rows[0];
      await c.query(`INSERT INTO authentication_identities(user_id, provider, provider_subject) VALUES ($1, 'password', $2)`, [user.id, email]);
      if (input.firebaseUid) {
        await c.query(`INSERT INTO authentication_identities(user_id, provider, provider_subject) VALUES ($1, 'firebase_legacy', $2)`, [user.id, input.firebaseUid]);
      }
      if (hash) await c.query('INSERT INTO password_credentials(user_id, password_hash) VALUES ($1, $2)', [user.id, hash]);
      await accountAudit(user.id, 'ACCOUNT_CREATED', { source: input.firebaseUid ? 'firebase_migration' : 'api' }, user.id, c);
      return user;
    });
  } catch (err: any) {
    if (err?.code === '23505') throw new AuthError(409, 'auth/email-already-exists', 'An account with this email already exists.');
    throw err;
  }
}

export async function setPassword(userId: string, password: string, client?: SqlClient): Promise<void> {
  const problem = validatePassword(password);
  if (problem) throw new AuthError(400, 'auth/invalid-password', problem);
  const hash = await hashPassword(password);
  const run = async (c: SqlClient) => {
    await c.query(
      `INSERT INTO password_credentials(user_id, password_hash) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, algorithm = 'argon2id',
         must_change_password = false, updated_at = now()`,
      [userId, hash]
    );
    await revokeAllSessions(userId, 'PASSWORD_CHANGED', c);
    await accountAudit(userId, 'PASSWORD_CHANGED', {}, userId, c);
  };
  if (client) await run(client);
  else await withTransaction(run);
}

export async function revokeAllSessions(userId: string, reason: string, client: SqlClient = { query: sql }) {
  await client.query(
    'UPDATE refresh_sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL',
    [userId, reason]
  );
}

export async function publicUser(user: UserRow): Promise<PublicUser> {
  const roles = await sql<{ code: string }>(
    'SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1 ORDER BY r.code',
    [user.id]
  );
  const perms = await sql<{ code: string }>(
    `SELECT DISTINCT p.code FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
     JOIN permissions p ON p.id = rp.permission_id WHERE ur.user_id = $1 ORDER BY p.code`,
    [user.id]
  );
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.display_name,
    emailVerified: user.email_verified,
    roles: roles.rows.map((r) => r.code),
    permissions: perms.rows.map((p) => p.code),
    accountStatus: user.account_status,
    stagingTestAccount: user.staging_test_account,
  };
}

function assertSignInAllowed(user: UserRow) {
  if (user.account_status === 'DISABLED' || user.account_status === 'DELETED') {
    throw new AuthError(403, 'auth/user-disabled', 'This account has been disabled. Contact Elite Go support.');
  }
  if (user.staging_test_account && eliteEnv() !== 'STAGING') {
    throw new AuthError(403, 'STAGING_ONLY', 'This account is only available in staging.');
  }
}

async function issueSession(c: SqlClient, user: UserRow, ctx: SessionContext, prior?: { id: string; family_id: string; auth_time: Date }) {
  const refreshToken = randomToken();
  const family = prior?.family_id || crypto.randomUUID();
  const authTime = prior ? new Date(prior.auth_time) : new Date();
  await c.query(
    `INSERT INTO refresh_sessions(user_id, refresh_token_hash, device_name, user_agent, ip_hash, expires_at, rotated_from, family_id, auth_time, last_used_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
    [user.id, sha256(refreshToken), ctx.deviceName?.slice(0, 80) || null, ctx.userAgent?.slice(0, 200) || null,
      hashIp(ctx.ip), new Date(Date.now() + REFRESH_TTL_MS), prior?.id || null, family, authTime]
  );
  const now = Math.floor(Date.now() / 1000);
  const accessToken = signAccessToken({
    iss: ISSUER,
    aud: AUDIENCE,
    env: eliteEnv(),
    sub: user.uid,
    sid: family,
    auth_time: Math.floor(authTime.getTime() / 1000),
    iat: now,
    exp: now + ACCESS_TTL_SECONDS,
  });
  return { accessToken, refreshToken };
}

export async function startSession(user: UserRow, ctx: SessionContext): Promise<SessionTokens> {
  assertSignInAllowed(user);
  const tokens = await withTransaction(async (c) => {
    await c.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
    return issueSession(c, user, ctx);
  });
  return { ...tokens, expiresIn: ACCESS_TTL_SECONDS, tokenType: 'Bearer', user: await publicUser(user) };
}

const MAX_EMAIL_FAILURES = 8;
const MAX_IP_FAILURES = 40;

export async function login(emailInput: unknown, password: unknown, ctx: SessionContext): Promise<SessionTokens> {
  const email = normalizeEmail(emailInput);
  if (!isValidEmail(email) || typeof password !== 'string' || !password || password.length > 128) {
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password.');
  }
  const ipHash = hashIp(ctx.ip);
  const failures = await sql<{ by_email: string; by_ip: string }>(
    `SELECT
       (SELECT count(*) FROM login_attempts WHERE email_normalized = $1 AND succeeded = false AND created_at > now() - interval '15 minutes') AS by_email,
       (SELECT count(*) FROM login_attempts WHERE ip_hash = $2 AND succeeded = false AND created_at > now() - interval '15 minutes') AS by_ip`,
    [email, ipHash]
  );
  if (Number(failures.rows[0].by_email) >= MAX_EMAIL_FAILURES || Number(failures.rows[0].by_ip) >= MAX_IP_FAILURES) {
    throw new AuthError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts. Try again in 15 minutes.');
  }
  const user = await findUserByEmail(email);
  const cred = user
    ? (await sql<{ password_hash: string }>('SELECT password_hash FROM password_credentials WHERE user_id = $1', [user.id])).rows[0]
    : undefined;
  let ok = false;
  if (cred) ok = await verifyPassword(password, cred.password_hash);
  else await burnPasswordCheck(password);
  await sql('INSERT INTO login_attempts(email_normalized, succeeded, ip_hash) VALUES ($1, $2, $3)', [email, ok, ipHash]);
  if (!ok || !user) {
    if (user && !cred && user.firebase_uid) {
      await securityEvent(user.id, 'LEGACY_ACCOUNT_NEEDS_PASSWORD');
    }
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password.');
  }
  return startSession(user, ctx);
}

export async function refreshSession(refreshToken: unknown, ctx: SessionContext): Promise<SessionTokens> {
  if (typeof refreshToken !== 'string' || refreshToken.length < 20 || refreshToken.length > 200) {
    throw new AuthError(401, 'SESSION_REVOKED', 'Your session has ended. Please sign in again.');
  }
  const outcome = await withTransaction(async (c) => {
    const r = await c.query<any>('SELECT * FROM refresh_sessions WHERE refresh_token_hash = $1 FOR UPDATE', [sha256(refreshToken)]);
    const session = r.rows[0];
    if (!session) return { error: 'SESSION_REVOKED' as const };
    if (session.revoked_at) {
      if (session.revoked_reason === 'ROTATED') {
        const age = Date.now() - new Date(session.revoked_at).getTime();
        if (age < REFRESH_GRACE_MS) return { error: 'REFRESH_IN_PROGRESS' as const };
        await c.query(
          `UPDATE refresh_sessions SET revoked_at = now(), revoked_reason = 'REUSE_DETECTED' WHERE family_id = $1 AND revoked_at IS NULL`,
          [session.family_id]
        );
        await securityEvent(session.user_id, 'REFRESH_TOKEN_REUSE', { family: session.family_id }, c);
      }
      return { error: 'SESSION_REVOKED' as const };
    }
    if (new Date(session.expires_at).getTime() <= Date.now()) return { error: 'SESSION_REVOKED' as const };
    const user = (await c.query<UserRow>('SELECT * FROM users WHERE id = $1', [session.user_id])).rows[0];
    try {
      assertSignInAllowed(user);
    } catch {
      return { error: 'SESSION_REVOKED' as const };
    }
    await c.query(`UPDATE refresh_sessions SET revoked_at = now(), revoked_reason = 'ROTATED', last_used_at = now() WHERE id = $1`, [session.id]);
    const tokens = await issueSession(c, user, { ...ctx, deviceName: ctx.deviceName || session.device_name }, session);
    return { tokens, user };
  });
  if ('error' in outcome) {
    if (outcome.error === 'REFRESH_IN_PROGRESS') throw new AuthError(409, 'REFRESH_IN_PROGRESS', 'Session refresh already in progress.');
    throw new AuthError(401, 'SESSION_REVOKED', 'Your session has ended. Please sign in again.');
  }
  return { ...outcome.tokens, expiresIn: ACCESS_TTL_SECONDS, tokenType: 'Bearer', user: await publicUser(outcome.user) };
}

/** Verifies an access token and confirms its session family is still active. */
export async function verifySession(token: string): Promise<Record<string, any>> {
  const claims = verifyAccessToken(token);
  const r = await sql<UserRow>(
    `SELECT u.* FROM users u WHERE u.uid = $1 AND EXISTS (
       SELECT 1 FROM refresh_sessions s WHERE s.family_id = $2::uuid AND s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now())`,
    [claims.sub, claims.sid]
  );
  const user = r.rows[0];
  if (!user) throw new AuthError(401, 'auth/id-token-revoked', 'Session revoked.');
  if (user.account_status === 'DISABLED' || user.account_status === 'DELETED') {
    throw new AuthError(401, 'auth/user-disabled', 'Account disabled.');
  }
  if (user.staging_test_account && eliteEnv() !== 'STAGING') {
    throw new AuthError(401, 'auth/user-disabled', 'Staging account outside staging.');
  }
  return {
    ...(user.custom_claims || {}),
    uid: user.uid,
    sub: user.uid,
    email: user.email,
    name: user.display_name || undefined,
    phone_number: user.phone || undefined,
    email_verified: user.email_verified,
    auth_time: claims.auth_time,
    iat: claims.iat,
    exp: claims.exp,
    iss: claims.iss,
    aud: claims.aud,
    sid: claims.sid,
    staging_test_account: user.staging_test_account,
    firebase: { sign_in_provider: 'password', identities: { email: [user.email] } },
  };
}

export async function revokeSessionFamily(uid: string, familyId: string, reason = 'LOGOUT'): Promise<boolean> {
  const r = await sql(
    `UPDATE refresh_sessions SET revoked_at = now(), revoked_reason = $3
     WHERE family_id = $2::uuid AND revoked_at IS NULL AND user_id = (SELECT id FROM users WHERE uid = $1)`,
    [uid, familyId, reason]
  );
  return r.rowCount > 0;
}

export async function logoutByRefreshToken(refreshToken: unknown): Promise<void> {
  if (typeof refreshToken !== 'string') return;
  await sql(
    `UPDATE refresh_sessions SET revoked_at = now(), revoked_reason = 'LOGOUT'
     WHERE revoked_at IS NULL AND family_id = (SELECT family_id FROM refresh_sessions WHERE refresh_token_hash = $1)`,
    [sha256(refreshToken)]
  );
}

export async function listSessions(uid: string, currentSid?: string) {
  const r = await sql<any>(
    `SELECT s.family_id, s.device_name, s.user_agent, s.auth_time, s.last_used_at, s.expires_at
     FROM refresh_sessions s JOIN users u ON u.id = s.user_id
     WHERE u.uid = $1 AND s.revoked_at IS NULL AND s.expires_at > now() ORDER BY s.last_used_at DESC NULLS LAST LIMIT 50`,
    [uid]
  );
  return r.rows.map((s) => ({
    id: s.family_id,
    deviceName: s.device_name,
    userAgent: s.user_agent,
    signedInAt: s.auth_time,
    lastActiveAt: s.last_used_at,
    expiresAt: s.expires_at,
    current: s.family_id === currentSid,
  }));
}

export async function createResetToken(user: UserRow): Promise<string> {
  const token = randomToken();
  await withTransaction(async (c) => {
    await c.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
    await c.query('INSERT INTO password_reset_tokens(user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
      user.id,
      sha256(token),
      new Date(Date.now() + RESET_TTL_MS),
    ]);
  });
  return token;
}

export async function consumeResetToken(token: unknown, password: unknown): Promise<void> {
  const problem = validatePassword(password);
  if (problem) throw new AuthError(400, 'auth/invalid-password', problem);
  if (typeof token !== 'string' || !token) throw new AuthError(400, 'INVALID_RESET_TOKEN', 'This reset link is invalid or has expired.');
  await withTransaction(async (c) => {
    const r = await c.query<{ user_id: string }>(
      `UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [sha256(token)]
    );
    if (!r.rows[0]) throw new AuthError(400, 'INVALID_RESET_TOKEN', 'This reset link is invalid or has expired.');
    await setPassword(r.rows[0].user_id, password as string, c);
    await c.query('UPDATE users SET email_verified = true, updated_at = now() WHERE id = $1', [r.rows[0].user_id]);
  });
}

export async function createVerificationToken(user: UserRow): Promise<string> {
  const token = randomToken();
  await sql('INSERT INTO email_verification_tokens(user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
    user.id,
    sha256(token),
    new Date(Date.now() + VERIFY_TTL_MS),
  ]);
  return token;
}

export async function consumeVerificationToken(token: unknown): Promise<void> {
  if (typeof token !== 'string' || !token) throw new AuthError(400, 'INVALID_VERIFICATION_TOKEN', 'This verification link is invalid or has expired.');
  await withTransaction(async (c) => {
    const r = await c.query<{ user_id: string }>(
      `UPDATE email_verification_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [sha256(token)]
    );
    if (!r.rows[0]) throw new AuthError(400, 'INVALID_VERIFICATION_TOKEN', 'This verification link is invalid or has expired.');
    await c.query('UPDATE users SET email_verified = true, updated_at = now() WHERE id = $1', [r.rows[0].user_id]);
    await accountAudit(r.rows[0].user_id, 'EMAIL_VERIFIED', {}, r.rows[0].user_id, c);
  });
}

export async function changePassword(uid: string, current: unknown, next: unknown): Promise<void> {
  const user = await findUserByUid(uid);
  if (!user) throw new AuthError(404, 'auth/user-not-found', 'Account not found.');
  const cred = (await sql<{ password_hash: string }>('SELECT password_hash FROM password_credentials WHERE user_id = $1', [user.id])).rows[0];
  if (!cred || typeof current !== 'string' || !(await verifyPassword(current, cred.password_hash))) {
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
  }
  await setPassword(user.id, next as string);
}

function toRecord(u: UserRow) {
  return {
    uid: u.uid,
    email: u.email,
    displayName: u.display_name || undefined,
    phoneNumber: u.phone || undefined,
    emailVerified: u.email_verified,
    disabled: u.account_status === 'DISABLED' || u.account_status === 'DELETED',
    customClaims: u.custom_claims,
    metadata: { creationTime: new Date(u.created_at).toUTCString(), lastSignInTime: u.last_login_at ? new Date(u.last_login_at).toUTCString() : null },
    providerData: [{ providerId: 'password', uid: u.email, email: u.email }],
  };
}

async function requireUser(uid: string): Promise<UserRow> {
  const u = await findUserByUid(uid);
  if (!u || u.account_status === 'DELETED') throw new AuthError(404, 'auth/user-not-found', 'There is no user record for this identifier.');
  return u;
}

export function webBaseUrl(): string {
  return String(process.env.WEB_PUBLIC_URL || 'https://www.elitego.co.za').replace(/\/+$/, '');
}

/** Adapter exposing the identity operations the existing services already call. */
export const identityAdmin = {
  verifyIdToken: (token: string) => verifySession(token),
  async getUser(uid: string) {
    return toRecord(await requireUser(uid));
  },
  async getUserByEmail(email: string) {
    const u = await findUserByEmail(email);
    if (!u || u.account_status === 'DELETED') throw new AuthError(404, 'auth/user-not-found', 'There is no user record for this email.');
    return toRecord(u);
  },
  async createUser(props: { email?: string; password?: string; displayName?: string; emailVerified?: boolean; disabled?: boolean; uid?: string }) {
    return toRecord(await createAccount({ ...props, email: props.email || '' }));
  },
  async updateUser(uid: string, props: { password?: string; disabled?: boolean; emailVerified?: boolean; displayName?: string; email?: string }) {
    const u = await requireUser(uid);
    await withTransaction(async (c) => {
      if (props.password !== undefined) await setPassword(u.id, props.password, c);
      if (props.emailVerified !== undefined) await c.query('UPDATE users SET email_verified = $2 WHERE id = $1', [u.id, props.emailVerified]);
      if (props.displayName !== undefined) await c.query('UPDATE users SET display_name = $2 WHERE id = $1', [u.id, props.displayName]);
      if (props.email !== undefined) await c.query('UPDATE users SET email = $2 WHERE id = $1', [u.id, normalizeEmail(props.email)]);
      if (props.disabled !== undefined) {
        await c.query('UPDATE users SET account_status = $2 WHERE id = $1', [u.id, props.disabled ? 'DISABLED' : 'ACTIVE']);
        if (props.disabled) await revokeAllSessions(u.id, 'ACCOUNT_DISABLED', c);
        await accountAudit(u.id, props.disabled ? 'ACCOUNT_DISABLED' : 'ACCOUNT_ENABLED', {}, null, c);
      }
      await c.query('UPDATE users SET updated_at = now() WHERE id = $1', [u.id]);
    });
    return toRecord(await requireUser(uid));
  },
  async setCustomUserClaims(uid: string, claims: Record<string, unknown> | null) {
    const u = await requireUser(uid);
    await sql('UPDATE users SET custom_claims = $2::jsonb, updated_at = now() WHERE id = $1', [u.id, JSON.stringify(claims || {})]);
    await accountAudit(u.id, 'CLAIMS_UPDATED', { claims: claims || {} }, null);
  },
  async revokeRefreshTokens(uid: string) {
    const u = await requireUser(uid);
    await revokeAllSessions(u.id, 'ADMIN_REVOKED');
  },
  /** Removes credentials and personal sign-in data; the row stays so historical records keep their references. */
  async deleteUser(uid: string) {
    const u = await requireUser(uid);
    await withTransaction(async (c) => {
      await revokeAllSessions(u.id, 'ACCOUNT_DELETED', c);
      await c.query('DELETE FROM password_credentials WHERE user_id = $1', [u.id]);
      await c.query('DELETE FROM authentication_identities WHERE user_id = $1', [u.id]);
      await c.query('DELETE FROM user_roles WHERE user_id = $1', [u.id]);
      await c.query(
        `UPDATE users SET account_status = 'DELETED', deleted_at = now(), email = $2, phone = NULL, display_name = NULL,
           custom_claims = '{}'::jsonb, updated_at = now() WHERE id = $1`,
        [u.id, `deleted-${u.id}@deleted.invalid`]
      );
      await accountAudit(u.id, 'ACCOUNT_DELETED', {}, u.id, c);
    });
  },
  async generatePasswordResetLink(email: string) {
    const u = await findUserByEmail(email);
    if (!u || u.account_status === 'DELETED') throw new AuthError(404, 'auth/user-not-found', 'There is no user record for this email.');
    const token = await createResetToken(u);
    return `${webBaseUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  },
};
