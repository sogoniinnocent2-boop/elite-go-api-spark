import { Client } from 'pg';

const shared = process.env.TEST_DATABASE_URL;
let isolated: string | null = null;

function adminUrl(): URL {
  const url = new URL(shared!);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('TEST_DATABASE_URL must point at a local PostgreSQL server.');
  }
  return url;
}

beforeAll(async () => {
  if (shared) {
    const url = adminUrl();
    isolated = `eg_test_${process.pid}_${Date.now()}`;
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    await client.query(`CREATE DATABASE ${isolated}`);
    await client.end();
    url.pathname = `/${isolated}`;
    process.env.DATABASE_URL = url.toString();
  }
  const { runMigrations } = await import('../src/db/migrate');
  await runMigrations();
});

afterAll(async () => {
  const { drainPendingNotifications } = await import('../src/services/notificationService');
  await Promise.race([drainPendingNotifications(), new Promise((r) => setTimeout(r, 2000))]);
  const { closeDatabase } = await import('../src/db/postgres');
  await closeDatabase();
  if (isolated) {
    const client = new Client({ connectionString: adminUrl().toString() });
    await client.connect();
    await client.query(`DROP DATABASE IF EXISTS ${isolated} WITH (FORCE)`);
    await client.end();
  }
});
