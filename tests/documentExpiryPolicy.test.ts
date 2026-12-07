import {
  applicableReminder,
  documentPushCopy,
  documentReminderId,
  planDocumentAlert,
  type DocumentSnapshot,
} from '../src/services/documentExpiryPolicy';

const TODAY = '2026-12-06';

function doc(overrides: Partial<DocumentSnapshot> = {}): DocumentSnapshot {
  return {
    kind: 'DRIVING_LICENCE',
    expiryDate: '2027-06-01',
    mandatoryForService: true,
    verified: true,
    renewalInProgress: false,
    ...overrides,
  };
}

describe('Elite Document Alerts: reminder intervals', () => {
  it('uses the most urgent interval that still covers the days remaining', () => {
    expect(applicableReminder(30)).toEqual({ intervalDays: 30, level: 'EARLY' });
    expect(applicableReminder(14)).toEqual({ intervalDays: 14, level: 'IMPORTANT' });
    expect(applicableReminder(5)).toEqual({ intervalDays: 7, level: 'URGENT' });
    expect(applicableReminder(3)).toEqual({ intervalDays: 3, level: 'CRITICAL' });
    expect(applicableReminder(1)).toEqual({ intervalDays: 1, level: 'FINAL' });
    expect(applicableReminder(0)).toEqual({ intervalDays: 0, level: 'EXPIRY' });
  });

  it('does not remind outside the 30-day window', () => {
    expect(applicableReminder(31)).toBeNull();
  });
});

describe('Elite Document Alerts: planning', () => {
  it('reminds a verified document expiring in 14 days', () => {
    const plan = planDocumentAlert(doc({ expiryDate: '2026-12-20' }), TODAY);
    expect(plan).toEqual({ action: 'REMIND', level: 'IMPORTANT', intervalDays: 14, daysUntil: 14 });
  });

  it('reminds at the expiry day itself', () => {
    expect(planDocumentAlert(doc({ expiryDate: TODAY }), TODAY)).toEqual({
      action: 'REMIND',
      level: 'EXPIRY',
      intervalDays: 0,
      daysUntil: 0,
    });
  });

  it('restricts a mandatory document after expiry', () => {
    expect(planDocumentAlert(doc({ expiryDate: '2026-12-05' }), TODAY)).toEqual({ action: 'RESTRICT', daysSinceExpiry: 1 });
  });

  it('does not restrict an expired document that is not mandatory for the service', () => {
    expect(planDocumentAlert(doc({ expiryDate: '2026-12-05', mandatoryForService: false }), TODAY)).toEqual({
      action: 'NONE',
      reason: 'EXPIRED_NOT_MANDATORY',
    });
  });

  it('never acts on unverified expiry dates', () => {
    expect(planDocumentAlert(doc({ verified: false, expiryDate: '2026-12-10' }), TODAY)).toEqual({
      action: 'NONE',
      reason: 'UNVERIFIED_EXPIRY',
    });
  });

  it('suppresses alerts while a replacement is under review', () => {
    expect(planDocumentAlert(doc({ renewalInProgress: true, expiryDate: '2026-12-10' }), TODAY)).toEqual({
      action: 'NONE',
      reason: 'RENEWAL_IN_PROGRESS',
    });
  });

  it('skips documents without or with invalid dates', () => {
    expect(planDocumentAlert(doc({ expiryDate: null }), TODAY)).toEqual({ action: 'NONE', reason: 'NO_EXPIRY_DATE' });
    expect(planDocumentAlert(doc({ expiryDate: 'banana' }), TODAY)).toEqual({ action: 'NONE', reason: 'INVALID_DATE' });
  });

  it('skips documents far outside the reminder window', () => {
    expect(planDocumentAlert(doc({ expiryDate: '2027-06-01' }), TODAY)).toEqual({
      action: 'NONE',
      reason: 'OUTSIDE_REMINDER_WINDOW',
    });
  });
});

describe('Elite Document Alerts: copy and idempotency', () => {
  it('uses different titles for each reminder level so the 14-day and 7-day copy do not collide', () => {
    const titles = ['EARLY', 'IMPORTANT', 'URGENT', 'CRITICAL', 'FINAL', 'EXPIRY', 'RESTRICTED'].map(
      (level) => documentPushCopy(level as Parameters<typeof documentPushCopy>[0], 'Driver’s licence', '2026-12-20', 5).title
    );
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('puts the days remaining into the body', () => {
    const copy = documentPushCopy('URGENT', 'Driver’s licence', '2026-12-10', 4);
    expect(copy.body).toContain('4 days');
  });

  it('creates one reminder id per driver, document, expiry date and level', () => {
    const a = documentReminderId('u1', 'PRDP', '2027-01-01', 'EARLY');
    const b = documentReminderId('u1', 'PRDP', '2027-01-01', 'IMPORTANT');
    const c = documentReminderId('u1', 'PRDP', '2027-02-01', 'EARLY');
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(a).toBe(documentReminderId('u1', 'PRDP', '2027-01-01', 'EARLY'));
  });
});
