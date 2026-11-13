/**
 * Elite Go notification channel + category mapping (Phase 2–3).
 * Channel IDs must match Android NotificationChannels.
 */

import type { NotificationEventType } from './notificationService';

export type AlertCategory =
  | 'RIDES'
  | 'MESSAGES'
  | 'PAYMENTS'
  | 'SAFETY'
  | 'ACCOUNT'
  | 'TAXI'
  | 'GENERAL';

export type AndroidChannelId =
  | 'ride_requests'
  | 'ride_updates'
  | 'messages'
  | 'calls'
  | 'payments'
  | 'taxi_fleet'
  | 'safety_emergency'
  | 'account_verification'
  | 'general_updates'
  /** Legacy aliases kept for older client installs */
  | 'trip_updates'
  | 'chat_messages'
  | 'announcements';

export function channelForEvent(eventType: string): AndroidChannelId {
  switch (eventType) {
    case 'TRIP_REQUESTED':
      return 'ride_requests';
    case 'TRIP_ACCEPTED':
    case 'DRIVER_APPROACHING':
    case 'DRIVER_ARRIVED':
    case 'TRIP_STARTED':
    case 'TRIP_COMPLETED':
    case 'TRIP_CANCELLED_BY_DRIVER':
    case 'TRIP_CANCELLED_BY_PASSENGER':
    case 'TRIP_REQUEST_CANCELLED':
    case 'TRIP_OFFER_EXPIRED':
    case 'PICKUP_CHANGED':
    case 'SCHEDULED_RIDE_REMINDER':
      return 'ride_updates';
    case 'CHAT_MESSAGE':
      return 'messages';
    case 'INCOMING_CALL':
      return 'calls';
    case 'PAYMENT_SUCCESS':
    case 'PAYMENT_FAILED':
    case 'PAYMENT_REFUND':
    case 'EARNINGS_UPDATE':
      return 'payments';
    case 'TAXI_BOOKING':
    case 'TAXI_CANCEL':
    case 'TAXI_BOARDING':
    case 'TAXI_DEPARTURE':
    case 'FLEET_INVITE':
    case 'FLEET_ACTIVATION':
      return 'taxi_fleet';
    case 'SAFETY_SOS':
    case 'SAFETY_UPDATE':
    case 'SAFETY_OPS':
      return 'safety_emergency';
    case 'ACCOUNT_VERIFICATION':
    case 'DOCUMENT_EXPIRY':
    case 'SUBSCRIPTION_REMINDER':
    case 'INSPECTION_UPDATE':
      return 'account_verification';
    case 'BROADCAST_ANNOUNCEMENT':
    case 'FOUNDER_REPLY':
    case 'SERVICE_FAILURE':
    default:
      return 'general_updates';
  }
}

export function categoryForEvent(eventType: string): AlertCategory {
  switch (channelForEvent(eventType)) {
    case 'ride_requests':
    case 'ride_updates':
      return 'RIDES';
    case 'messages':
    case 'calls':
      return 'MESSAGES';
    case 'payments':
      return 'PAYMENTS';
    case 'safety_emergency':
      return 'SAFETY';
    case 'taxi_fleet':
      return 'TAXI';
    case 'account_verification':
      return 'ACCOUNT';
    default:
      return 'GENERAL';
  }
}

/** Deep-link screen hints — never include PII. */
export function screenHintForEvent(eventType: string, role: string): string {
  if (eventType.startsWith('TAXI_') || eventType.startsWith('FLEET_')) return 'TaxiHome';
  if (eventType.startsWith('SAFETY_')) return role === 'ADMIN' ? 'AdminSafety' : 'Safety';
  if (eventType.startsWith('PAYMENT_') || eventType === 'EARNINGS_UPDATE') return 'Wallet';
  if (eventType === 'CHAT_MESSAGE') return 'TripChat';
  if (eventType === 'TRIP_REQUESTED') return 'DriverHome';
  if (role === 'DRIVER') return 'DriverHome';
  return 'PassengerHome';
}

export function isCriticalSafetyEvent(eventType: string): boolean {
  return eventType === 'SAFETY_SOS' || eventType === 'SAFETY_OPS';
}
