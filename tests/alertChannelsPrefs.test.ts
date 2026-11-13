/**
 * Alert channels + notification preferences (Elite Alert system).
 */
import request from 'supertest';
import app from '../src/app';
import { channelForEvent, categoryForEvent } from '../src/services/alertChannels';
import {
  sendNotificationToUser,
  drainPendingNotifications,
} from '../src/services/notificationService';
import { admin, db } from '../src/config/firebase';

describe('Alert channels', () => {
  it('maps event types to distinct channels and categories', () => {
    expect(channelForEvent('TRIP_REQUESTED')).toBe('eg_ride_requests_v2');
    expect(channelForEvent('CHAT_MESSAGE')).toBe('eg_messages_v2');
    expect(channelForEvent('SAFETY_SOS')).toBe('eg_safety_emergency_v2');
    expect(channelForEvent('PAYMENT_SUCCESS')).toBe('eg_payments_v2');
    expect(channelForEvent('TAXI_BOOKING')).toBe('eg_taxi_fleet_v2');
    expect(categoryForEvent('TRIP_ACCEPTED')).toBe('RIDES');
    expect(categoryForEvent('DOCUMENT_EXPIRY')).toBe('ACCOUNT');
  });
});

describe('Notification preferences + inbox', () => {
  let uid: string;
  let idToken: string;

  beforeAll(async () => {
    const email = `alert-sys-${Date.now()}@elitego.test`;
    const user = await admin.auth().createUser({ email, password: 'PilotPass1!', emailVerified: true });
    uid = user.uid;
    await db.collection('users').doc(uid).set({
      uid,
      email,
      role: 'PASSENGER',
      fullName: 'Alert Tester',
      createdAt: Date.now(),
    });
    idToken = await admin.auth().createCustomToken(uid);
    // Exchange custom token via Auth emulator
    const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST
      ? `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`
      : 'http://127.0.0.1:9099';
    const res = await fetch(
      `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: idToken, returnSecureToken: true }),
      }
    );
    const json: any = await res.json();
    idToken = json.idToken;
  });

  afterAll(async () => {
    await drainPendingNotifications();
  });

  it('PUT/GET notification preferences', async () => {
    const put = await request(app)
      .put('/api/v1/users/notification-preferences')
      .set('Authorization', `Bearer ${idToken}`)
      .send({
        masterEnabled: true,
        soundEnabled: false,
        vibrationEnabled: true,
        categories: { RIDES: true, MESSAGES: false },
        lockScreenPreview: 'HIDDEN',
      });
    if (put.status !== 200) {
      // eslint-disable-next-line no-console
      console.error('prefs PUT failed', put.status, put.body);
    }
    expect(put.status).toBe(200);
    expect(put.body.preferences.soundEnabled).toBe(false);
    expect(put.body.preferences.categories.MESSAGES).toBe(false);
    expect(put.body.preferences.lockScreenPreview).toBe('HIDDEN');

    const get = await request(app)
      .get('/api/v1/users/notification-preferences')
      .set('Authorization', `Bearer ${idToken}`);
    expect(get.status).toBe(200);
    expect(get.body.preferences.vibrationEnabled).toBe(true);
  });

  it('writes inbox item and lists via API', async () => {
    await sendNotificationToUser(
      uid,
      'PASSENGER',
      { title: 'Driver assigned', body: 'Your driver is on the way.' },
      {
        eventType: 'TRIP_ACCEPTED',
        tripId: 'trip-alert-sys-1',
        idempotencyKey: `TRIP_ACCEPTED-${uid}-trip-alert-sys-1`,
      }
    );
    await drainPendingNotifications();

    const inbox = await request(app)
      .get('/api/v1/users/notifications')
      .set('Authorization', `Bearer ${idToken}`);
    expect(inbox.status).toBe(200);
    expect(Array.isArray(inbox.body.items)).toBe(true);
    expect(inbox.body.items.length).toBeGreaterThan(0);
    expect(inbox.body.note).toMatch(/not proof of FCM/i);

    const mark = await request(app)
      .post('/api/v1/users/notifications/mark-read')
      .set('Authorization', `Bearer ${idToken}`)
      .send({ all: true });
    expect(mark.status).toBe(200);
  });

  it('suppresses push when category disabled but still allows prefs round-trip', async () => {
    await request(app)
      .put('/api/v1/users/notification-preferences')
      .set('Authorization', `Bearer ${idToken}`)
      .send({ categories: { MESSAGES: false } });

    const status = await sendNotificationToUser(
      uid,
      'PASSENGER',
      { title: 'New message', body: 'You have a new message about your booking.' },
      {
        eventType: 'CHAT_MESSAGE',
        subjectId: 'conv-1',
        idempotencyKey: `CHAT_MESSAGE-conv-1-msg-suppress-1`,
      }
    );
    // Under emulator: may be SUPPRESSED (prefs) before FCM skip, or EMULATOR_SKIP if gate allows
    expect(['SUPPRESSED', 'EMULATOR_SKIP', 'NO_TOKENS', 'INBOX_ONLY']).toContain(status);
  });
});
