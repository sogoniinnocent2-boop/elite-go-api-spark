import { resolveTripChatAccess } from '../src/services/tripMessagingService';

describe('resolveTripChatAccess', () => {
  it('allows send on active trip statuses', () => {
    expect(resolveTripChatAccess('ACCEPTED', null)).toBe('SEND');
    expect(resolveTripChatAccess('ARRIVED', null)).toBe('SEND');
    expect(resolveTripChatAccess('IN_PROGRESS', null)).toBe('SEND');
  });

  it('is read-only within post-trip window', () => {
    const now = 1_700_000_000_000;
    const completedAt = now - 2 * 60 * 60 * 1000;
    expect(resolveTripChatAccess('COMPLETED', completedAt, now)).toBe('READ_ONLY');
  });

  it('closes chat after the post-trip window', () => {
    const now = 1_700_000_000_000;
    const completedAt = now - 25 * 60 * 60 * 1000;
    expect(resolveTripChatAccess('COMPLETED', completedAt, now)).toBe('CLOSED');
  });

  it('closes cancelled trips', () => {
    expect(resolveTripChatAccess('CANCELLED', null)).toBe('CLOSED');
  });
});
