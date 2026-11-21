/**
 * Runs after the Jest environment is ready (and after setupFiles env vars).
 * Drains fire-and-forget notification work so suites do not log after teardown.
 */
import { drainPendingNotifications } from '../src/services/notificationService';

afterAll(async () => {
  await drainPendingNotifications();
});
