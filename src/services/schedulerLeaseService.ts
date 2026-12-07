/**
 * Distributed Scheduler Lease & Execution Tracker (Spark-safe, multi-instance safe).
 *
 * Uses Firestore transactions on `schedulerLeases/{jobName}` so if multiple Express API
 * instances run in parallel, only one instance executes a given interval at a time.
 * Records non-PII execution summaries in `schedulerRuns/{executionId}` for monitoring
 * and restart recovery.
 */

import crypto from 'crypto';
import os from 'os';
import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';

export type SchedulerRunStatus = 'SUCCEEDED' | 'FAILED' | 'SKIPPED_LEASE_HELD';

export interface SchedulerJobResult<T> {
  jobName: string;
  executionId: string;
  status: SchedulerRunStatus;
  executed: boolean;
  recordsProcessed: number;
  retryCount: number;
  durationMs: number;
  result?: T;
  errorMessage?: string;
}

const INSTANCE_ID = `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

function leaseRef(jobName: string) {
  return db.collection('schedulerLeases').doc(jobName);
}

function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  // Strip email addresses or phone-like tokens from operational logs (POPIA safety).
  return raw
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\+?\d{9,15}/g, '[redacted-phone]')
    .slice(0, 300);
}

export async function runScheduledJobWithLease<T>(params: {
  jobName: string;
  ttlMs?: number;
  minIntervalMs?: number;
  maxRetries?: number;
  nowMs?: number;
  extractCount?: (result: T) => number;
  run: () => Promise<T>;
}): Promise<SchedulerJobResult<T>> {
  const jobName = params.jobName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  const ttlMs = Math.max(5_000, params.ttlMs ?? 120_000);
  const minIntervalMs = Math.max(0, params.minIntervalMs ?? 0);
  const maxRetries = Math.max(0, Math.min(2, params.maxRetries ?? 1));
  const startedAtMs = params.nowMs ?? Date.now();
  const executionId = `${jobName}-${startedAtMs}-${crypto.randomBytes(4).toString('hex')}`;

  const acquired = await db.runTransaction(async (tx) => {
    const txNow = params.nowMs ?? Date.now();
    const snap = await tx.get(leaseRef(jobName));
    const current = snap.exists ? snap.data() ?? {} : {};
    const currentUntil = Number(current.leaseUntilMs ?? 0);
    const currentStatus = String(current.status ?? 'IDLE');
    const lastCompletedAtMs = Number(current.lastCompletedAtMs ?? 0);
    if (currentStatus === 'RUNNING' && currentUntil > txNow) {
      return false;
    }
    if (minIntervalMs > 0 && lastCompletedAtMs > 0 && txNow - lastCompletedAtMs < minIntervalMs) {
      return false;
    }
    tx.set(
      leaseRef(jobName),
      {
        jobName,
        status: 'RUNNING',
        ownerInstanceId: INSTANCE_ID,
        executionId,
        acquiredAtMs: txNow,
        leaseUntilMs: txNow + ttlMs,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  });

  if (!acquired) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    console.log(
      JSON.stringify({
        component: 'Scheduler',
        jobName,
        executionId,
        status: 'SKIPPED_LEASE_HELD',
        recordsProcessed: 0,
        retryCount: 0,
        durationMs,
      })
    );
    return {
      jobName,
      executionId,
      status: 'SKIPPED_LEASE_HELD',
      executed: false,
      recordsProcessed: 0,
      retryCount: 0,
      durationMs,
    };
  }

  let retryCount = 0;
  let lastError: unknown = null;

  try {
    while (retryCount <= maxRetries) {
      try {
        const result = await params.run();
        const completedAtMs = Date.now();
        const durationMs = Math.max(0, completedAtMs - startedAtMs);
        const recordsProcessed = params.extractCount ? Math.max(0, params.extractCount(result)) : 0;

        await Promise.all([
          leaseRef(jobName).set(
            {
              status: 'IDLE',
              leaseUntilMs: completedAtMs,
              lastExecutionId: executionId,
              lastStartedAtMs: startedAtMs,
              lastCompletedAtMs: completedAtMs,
              lastStatus: 'SUCCEEDED',
              lastRecordsProcessed: recordsProcessed,
              lastRetryCount: retryCount,
              lastErrorMessage: null,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          ),
          db.collection('schedulerRuns').doc(executionId).set({
            jobName,
            executionId,
            instanceId: INSTANCE_ID,
            startedAtMs,
            completedAtMs,
            durationMs,
            status: 'SUCCEEDED',
            recordsProcessed,
            retryCount,
            errorMessage: null,
            createdAt: FieldValue.serverTimestamp(),
          }),
        ]);

        console.log(
          JSON.stringify({
            component: 'Scheduler',
            jobName,
            executionId,
            status: 'SUCCEEDED',
            recordsProcessed,
            retryCount,
            durationMs,
          })
        );

        return {
          jobName,
          executionId,
          status: 'SUCCEEDED',
          executed: true,
          recordsProcessed,
          retryCount,
          durationMs,
          result,
        };
      } catch (err) {
        lastError = err;
        if (retryCount >= maxRetries) break;
        retryCount += 1;
        await new Promise((r) => setTimeout(r, 150 * retryCount));
      }
    }

    const completedAtMs = Date.now();
    const durationMs = Math.max(0, completedAtMs - startedAtMs);
    const errorMessage = sanitizeError(lastError);

    await Promise.all([
      leaseRef(jobName).set(
        {
          status: 'IDLE',
          leaseUntilMs: completedAtMs,
          lastExecutionId: executionId,
          lastStartedAtMs: startedAtMs,
          lastCompletedAtMs: completedAtMs,
          lastStatus: 'FAILED',
          lastRecordsProcessed: 0,
          lastRetryCount: retryCount,
          lastErrorMessage: errorMessage,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      ),
      db.collection('schedulerRuns').doc(executionId).set({
        jobName,
        executionId,
        instanceId: INSTANCE_ID,
        startedAtMs,
        completedAtMs,
        durationMs,
        status: 'FAILED',
        recordsProcessed: 0,
        retryCount,
        errorMessage,
        createdAt: FieldValue.serverTimestamp(),
      }),
    ]);

    console.warn(
      JSON.stringify({
        component: 'Scheduler',
        jobName,
        executionId,
        status: 'FAILED',
        recordsProcessed: 0,
        retryCount,
        durationMs,
        errorMessage,
      })
    );

    return {
      jobName,
      executionId,
      status: 'FAILED',
      executed: true,
      recordsProcessed: 0,
      retryCount,
      durationMs,
      errorMessage,
    };
  } catch (fatalErr) {
    // Ensure lease is released even if audit logging itself fails.
    await leaseRef(jobName)
      .set({ status: 'IDLE', leaseUntilMs: Date.now(), lastErrorMessage: sanitizeError(fatalErr) }, { merge: true })
      .catch(() => {});
    throw fatalErr;
  }
}

export async function listRecentSchedulerRuns(jobName?: string, limit = 30) {
  const safeLimit = Math.max(1, Math.min(100, limit));
  let snap: FirebaseFirestore.QuerySnapshot;
  if (jobName) {
    snap = await db
      .collection('schedulerRuns')
      .where('jobName', '==', jobName)
      .orderBy('startedAtMs', 'desc')
      .limit(safeLimit)
      .get();
  } else {
    snap = await db.collection('schedulerRuns').orderBy('startedAtMs', 'desc').limit(safeLimit).get();
  }
  return snap.docs.map((d) => d.data());
}
