import {
  DRIVER_QUICK_MESSAGES,
  PASSENGER_QUICK_MESSAGES,
  resolveTripChatAccess
} from '../src/services/tripMessagingService';

describe('trip chat quick messages', () => {
  it('serves the approved passenger replies', () => {
    expect(PASSENGER_QUICK_MESSAGES).toEqual([
      "I'm outside",
      "I'm coming",
      'Please wait',
      "I can't see your car",
      'Where are you?'
    ]);
  });

  it('serves the approved driver replies', () => {
    expect(DRIVER_QUICK_MESSAGES).toEqual([
      "I'm arriving",
      "I've arrived",
      'Please share your PIN',
      'Where exactly are you?',
      "I'm waiting at the pickup point"
    ]);
  });
});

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
