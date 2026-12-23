import {
  applyReviewDecision,
  compareSelfieStub,
  identityChallengeBlocksOnline,
  restrictionForOverdueChallenge,
  shouldIssueNewChallenge,
} from '../src/services/identityChallengeService';

describe('Identity Shield selfie challenges (pure)', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);

  test('overdue pending challenge blocks go-online',
    () => {
      const reason = identityChallengeBlocksOnline(
        { status: 'PENDING', dueAt: now - 60_000 },
        now
      );
      expect(reason).not.toBeNull();
      expect(reason?.code).toBe('IDENTITY_CHALLENGE_OVERDUE');
      expect(reason?.message).toMatch(/overdue/i);
    }
  );

  test('pending challenge within due window hard-blocks new work (M18)',
    () => {
      const reason = identityChallengeBlocksOnline(
        { status: 'PENDING', dueAt: now + 10 * 60_000 },
        now
      );
      expect(reason).not.toBeNull();
      expect(reason?.code).toBe('IDENTITY_CHALLENGE_PENDING');
      expect(reason?.message).toMatch(/pending/i);
    }
  );

  test('REVIEW_REQUIRED and FAILED always block online',
    () => {
      expect(
        identityChallengeBlocksOnline({ status: 'REVIEW_REQUIRED', dueAt: now + 999_999 }, now)?.code
      ).toBe('IDENTITY_CHALLENGE_REVIEW_REQUIRED');
      expect(
        identityChallengeBlocksOnline({ status: 'FAILED', dueAt: now + 999_999 }, now)?.code
      ).toBe('IDENTITY_CHALLENGE_FAILED');
    }
  );

  test('active trip is never cancelled when challenge is overdue',
    () => {
      const withTrip = restrictionForOverdueChallenge(true);
      expect(withTrip.cancelActiveTrip).toBe(false);
      expect(withTrip.blockGoOnline).toBe(true);
      expect(withTrip.blockAcceptNewTrips).toBe(true);
      expect(withTrip.note).toMatch(/active trip continues/i);

      const idle = restrictionForOverdueChallenge(false);
      expect(idle.cancelActiveTrip).toBe(false);
      expect(idle.blockGoOnline).toBe(true);
    }
  );

  test('duplicate open challenge prevention',
    () => {
      const blocked = shouldIssueNewChallenge({
        openChallenge: { challengeId: 'ch-1', status: 'PENDING' },
        lastVerifiedAt: null,
        trigger: 'RANDOM_ONLINE',
        nowMs: now,
      });
      expect(blocked.issue).toBe(false);
      expect(blocked.reason).toMatch(/Duplicate prevented/i);

      const reviewOpen = shouldIssueNewChallenge({
        openChallenge: { challengeId: 'ch-2', status: 'REVIEW_REQUIRED' },
        lastVerifiedAt: null,
        trigger: 'INTERVAL',
        nowMs: now,
      });
      expect(reviewOpen.issue).toBe(false);

      const fresh = shouldIssueNewChallenge({
        openChallenge: null,
        lastVerifiedAt: null,
        trigger: 'DEVICE_CHANGE',
        nowMs: now,
      });
      expect(fresh.issue).toBe(true);
    }
  );

  test('interval trigger respects last verified timestamp',
    () => {
      const tooSoon = shouldIssueNewChallenge({
        openChallenge: null,
        lastVerifiedAt: now - 60_000,
        trigger: 'INTERVAL',
        nowMs: now,
        config: {
          dueWithinMs: 15 * 60_000,
          intervalMs: 24 * 60 * 60_000,
          overdueGraceMs: 0,
          preTripEnabled: false,
        },
      });
      expect(tooSoon.issue).toBe(false);
      expect(tooSoon.reason).toMatch(/Interval not elapsed/i);
    }
  );

  test('pre-trip never issues while an active trip is in progress',
    () => {
      const deferred = shouldIssueNewChallenge({
        openChallenge: null,
        lastVerifiedAt: null,
        trigger: 'PRE_TRIP',
        nowMs: now,
        hasActiveTrip: true,
        config: {
          dueWithinMs: 15 * 60_000,
          intervalMs: 24 * 60 * 60_000,
          overdueGraceMs: 0,
          preTripEnabled: true,
        },
      });
      expect(deferred.issue).toBe(false);
      expect(deferred.reason).toMatch(/never interrupt/i);
    }
  );

  test('review decision applies VERIFIED / FAILED / RETRY_REQUIRED',
    () => {
      const verified = applyReviewDecision({
        current: { status: 'REVIEW_REQUIRED' },
        decision: 'VERIFIED',
        reason: 'Face match confirmed by reviewer',
        reviewerUid: 'admin-1',
        nowMs: now,
      });
      expect(verified.status).toBe('VERIFIED');
      expect(verified.completedAt).toBe(now);
      expect(verified.reviewerUid).toBe('admin-1');

      const failed = applyReviewDecision({
        current: { status: 'REVIEW_REQUIRED' },
        decision: 'FAILED',
        reason: 'Selfie does not match registration photo',
        reviewerUid: 'admin-1',
        nowMs: now,
      });
      expect(failed.status).toBe('FAILED');
      expect(failed.completedAt).toBe(now);

      const retry = applyReviewDecision({
        current: { status: 'REVIEW_REQUIRED' },
        decision: 'RETRY_REQUIRED',
        reason: 'Ask driver to retake with better lighting',
        reviewerUid: 'admin-1',
        nowMs: now,
      });
      expect(retry.status).toBe('RETRY_REQUIRED');
      expect(retry.completedAt).toBeNull();
    }
  );

  test('review decision rejects short reasons',
    () => {
      expect(() =>
        applyReviewDecision({
          current: { status: 'REVIEW_REQUIRED' },
          decision: 'VERIFIED',
          reason: 'ok',
          reviewerUid: 'admin-1',
        })
      ).toThrow(/at least 5 characters/i);
    }
  );

  test('gallery capture is rejected; stub comparator never invents provider success',
    () => {
      const gallery = compareSelfieStub({
        registrationSelfiePath: 'users/d1/selfie.jpg',
        submittedSelfiePath: 'users/d1/challenge.jpg',
        captureSource: 'GALLERY',
      });
      expect(gallery.status).toBe('RETRY_REQUIRED');
      expect(gallery.evidence.rejectedReason).toBe('GALLERY_CAPTURE_REJECTED');

      const camera = compareSelfieStub({
        registrationSelfiePath: 'users/d1/selfie.jpg',
        submittedSelfiePath: 'users/d1/challenge.jpg',
        captureSource: 'CAMERA',
      });
      expect(camera.status).toBe('REVIEW_REQUIRED');
      expect(camera.evidence.provider).toBe('UNAVAILABLE');
      expect(String(camera.evidence.notice)).toMatch(/human review/i);
    }
  );
});
