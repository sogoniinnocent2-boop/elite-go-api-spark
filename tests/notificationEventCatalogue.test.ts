import {
  catalogueEventIds,
  isPrivacySensitiveEvent,
  privacySafePreview,
  NOTIFICATION_EVENT_CATALOGUE,
} from '../src/services/notificationEventCatalogue';
import { channelForEvent, screenHintForEvent } from '../src/services/alertChannels';

describe('notificationEventCatalogue (M6)', () => {
  it('includes rating, support, and safety report events', () => {
    const ids = catalogueEventIds();
    expect(ids).toEqual(expect.arrayContaining([
      'RATING_REQUESTED',
      'RATING_RECEIVED',
      'SUPPORT_CASE_UPDATED',
      'SUPPORT_CASE_RESOLVED',
      'LOST_ITEM_CASE_UPDATED',
      'SAFETY_REPORT_RECEIVED',
      'SAFETY_REPORT_UPDATED',
      'SAFETY_REPORT_RESOLVED',
      'CHAT_MESSAGE',
      'CHAT_ACCESS_CHANGED',
    ]));
    expect(NOTIFICATION_EVENT_CATALOGUE.length).toBeGreaterThan(20);
  });

  it('keeps privacy-safe previews free of chat and safety detail', () => {
    const chat = privacySafePreview('CHAT_MESSAGE');
    expect(chat.body).toMatch(/new message/i);
    expect(chat.body.toLowerCase()).not.toMatch(/said:|password|10111/);

    const safety = privacySafePreview('SAFETY_REPORT_UPDATED');
    expect(safety.body).toMatch(/safety update/i);
    expect(safety.body.toLowerCase()).not.toMatch(/dispatch|ambulance|assault/);

    const support = privacySafePreview('SUPPORT_CASE_UPDATED');
    expect(support.body).toMatch(/support case/i);

    expect(isPrivacySensitiveEvent('CHAT_MESSAGE')).toBe(true);
    expect(isPrivacySensitiveEvent('SAFETY_SOS')).toBe(true);
    expect(isPrivacySensitiveEvent('TRIP_COMPLETED')).toBe(false);
  });

  it('maps new events to channels and screens without PII hints', () => {
    expect(channelForEvent('RATING_REQUESTED')).toBe('eg_ride_updates_v2');
    expect(channelForEvent('SAFETY_REPORT_UPDATED')).toBe('eg_safety_emergency_v2');
    expect(channelForEvent('SUPPORT_CASE_RESOLVED')).toBe('eg_general_updates_v2');
    expect(screenHintForEvent('RATING_REQUESTED', 'DRIVER')).toBe('DriverRatePassenger');
    expect(screenHintForEvent('RATING_REQUESTED', 'PASSENGER')).toBe('PassengerRateTrip');
    expect(screenHintForEvent('SUPPORT_CASE_UPDATED', 'PASSENGER')).toBe('Support');
    expect(screenHintForEvent('SAFETY_REPORT_UPDATED', 'PASSENGER')).toBe('Safety');
  });
});
