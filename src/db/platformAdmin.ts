import { getDocumentStore } from './documentStore';
import { FieldPath, FieldValue, Timestamp } from './documentTypes';
import { identityAdmin } from '../auth/authService';
import { privateStorage } from './privateFiles';
import { sql } from './postgres';

const firestore = Object.assign(() => getDocumentStore(), { FieldPath, FieldValue, Timestamp });

function pushUnavailable() {
  return Object.assign(new Error('Background push delivery is not configured on this backend.'), {
    code: 'messaging/push-unavailable',
  });
}

async function recordPushGap(count: number) {
  await sql(`INSERT INTO operational_events(category, code, detail) VALUES ('NOTIFICATION', 'PUSH_UNAVAILABLE', $1::jsonb)`, [
    JSON.stringify({ recipients: count }),
  ]).catch(() => undefined);
}

/** No background push provider is configured; in-app inbox and live updates still work. */
const messaging = {
  async send(_message: unknown): Promise<string> {
    await recordPushGap(1);
    throw pushUnavailable();
  },
  async sendEachForMulticast(message: { tokens: string[] }) {
    await recordPushGap(message.tokens.length);
    return {
      successCount: 0,
      failureCount: message.tokens.length,
      responses: message.tokens.map(() => ({ success: false, error: pushUnavailable() })),
    };
  },
};

export const platformAdmin = {
  apps: [{ name: 'elite-go-postgres' }],
  firestore,
  auth: () => identityAdmin,
  storage: () => privateStorage,
  messaging: () => messaging,
};
