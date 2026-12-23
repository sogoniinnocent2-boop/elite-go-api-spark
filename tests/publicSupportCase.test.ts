import { publicSupportCase } from '../src/services/publicSupportCase';

describe('publicSupportCase', () => {
  it('returns passenger-safe fields and drops audit and staff identifiers', () => {
    const view = publicSupportCase({
      caseId: 'abc',
      referenceNumber: 'SUP-ABC',
      subject: 'Lost bag',
      category: 'LOST_ITEM',
      status: 'OPEN',
      tripId: 'trip1',
      message: 'Black backpack',
      reporterUid: 'pax-1',
      passengerUid: 'pax-1',
      auditHistory: [{ byUid: 'staff-9', action: 'CREATED' }],
      staffingNote: 'internal',
      followUps: [{ at: 1, message: 'Still missing', byUid: 'pax-1', byRole: 'PASSENGER' }],
      staffReplies: [{ at: 2, message: 'We are checking', byUid: 'staff-9' }],
      thread: [{ body: 'Driver reply', authorUid: 'drv-1', authorRole: 'DRIVER', createdAt: 3 }],
    });
    expect(view.caseId).toBe('abc');
    expect(view.followUps[0].message).toBe('Still missing');
    expect(view.staffReplies[0].message).toBe('We are checking');
    expect(view).not.toHaveProperty('auditHistory');
    expect(view).not.toHaveProperty('reporterUid');
    expect(view).not.toHaveProperty('staffingNote');
    expect(JSON.stringify(view)).not.toContain('staff-9');
    expect(JSON.stringify(view)).not.toContain('pax-1');
    expect(view.thread[0].body).toBe('Driver reply');
    expect(JSON.stringify(view)).not.toContain('drv-1');
  });
});
