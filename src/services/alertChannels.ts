/**
 * Elite Go notification channel + category mapping.
 * Channel IDs must match Android NotificationChannels v2 (`eg_*_v2`).
 */

export type AlertCategory =
  | 'RIDES'
  | 'MESSAGES'
  | 'PAYMENTS'
  | 'SAFETY'
  | 'ACCOUNT'
  | 'TAXI'
  | 'GENERAL';

export type AndroidChannelId =
  | 'eg_ride_requests_v2'
  | 'eg_ride_updates_v2'
  | 'eg_messages_v2'
  | 'eg_calls_v2'
  | 'eg_payments_v2'
  | 'eg_taxi_fleet_v2'
  | 'eg_safety_emergency_v2'
  | 'eg_account_verification_v2'
  | 'eg_general_updates_v2';

export function channelForEvent(eventType: string): AndroidChannelId {
  switch (eventType) {
    case 'TRIP_REQUESTED':
      return 'eg_ride_requests_v2';
    case 'TRIP_SUBMITTED':
    case 'FINDING_DRIVER':
    case 'TRIP_ACCEPTED':
    case 'DRIVER_APPROACHING':
    case 'DRIVER_NEARBY':
    case 'DRIVER_ARRIVED':
    case 'DRIVER_ARRIVAL_UNVERIFIED':
    case 'DRIVER_WAITING':
    case 'TRIP_STARTED':
    case 'TRIP_COMPLETED':
    case 'TRIP_CANCELLED_BY_DRIVER':
    case 'TRIP_CANCELLED_BY_PASSENGER':
    case 'TRIP_REQUEST_CANCELLED':
    case 'TRIP_OFFER_EXPIRED':
    case 'NO_DRIVER_AVAILABLE':
    case 'PICKUP_CHANGED':
    case 'SCHEDULED_RIDE_REMINDER':
    // Parcel lifecycle uses ride_updates channel for importance; types stay product-specific.
    case 'ELITE_SEND_CREATED':
    case 'ELITE_SEND_ASSIGNED':
    case 'ELITE_SEND_DRIVER_ARRIVING':
    case 'ELITE_SEND_COLLECTED':
    case 'ELITE_SEND_IN_TRANSIT':
    case 'ELITE_SEND_ARRIVED_DEST':
    case 'ELITE_SEND_DELIVERED':
    case 'ELITE_SEND_FAILED':
    case 'ELITE_SEND_CANCELLED':
    case 'ELITE_COURIER_CREATED':
    case 'ELITE_COURIER_ASSIGNED':
    case 'ELITE_COURIER_DRIVER_ARRIVING':
    case 'ELITE_COURIER_COLLECTED':
    case 'ELITE_COURIER_IN_TRANSIT':
    case 'ELITE_COURIER_ARRIVED_DEST':
    case 'ELITE_COURIER_DELIVERED':
    case 'ELITE_COURIER_FAILED':
    case 'ELITE_COURIER_CANCELLED':
      return 'eg_ride_updates_v2';
    case 'CHAT_MESSAGE':
    case 'CHAT_ACCESS_CHANGED':
      return 'eg_messages_v2';
    case 'INCOMING_CALL':
      return 'eg_calls_v2';
    case 'RATING_REQUESTED':
    case 'RATING_RECEIVED':
      return 'eg_ride_updates_v2';
    case 'PAYMENT_SUCCESS':
    case 'PAYMENT_FAILED':
    case 'PAYMENT_REFUND':
    case 'RECEIPT_READY':
    case 'EARNINGS_UPDATE':
      return 'eg_payments_v2';
    case 'TAXI_BOOKING':
    case 'TAXI_CANCEL':
    case 'TAXI_BOARDING':
    case 'TAXI_DEPARTURE':
    case 'FLEET_INVITE':
    case 'FLEET_ACTIVATION':
      return 'eg_taxi_fleet_v2';
    case 'SAFETY_SOS':
    case 'SAFETY_UPDATE':
    case 'SAFETY_OPS':
    case 'SAFETY_REPORT_RECEIVED':
    case 'SAFETY_REPORT_UPDATED':
    case 'SAFETY_REPORT_RESOLVED':
      return 'eg_safety_emergency_v2';
    case 'ACCOUNT_VERIFICATION':
    case 'DOCUMENT_EXPIRY':
    case 'SUBSCRIPTION_REMINDER':
    case 'INSPECTION_UPDATE':
      return 'eg_account_verification_v2';
    case 'GROWTH_REWARD':
    case 'DRIVER_CARE_ALERT':
      return 'eg_payments_v2';
    case 'PICKUP_HOURS_REMINDER':
    case 'ELITE_PLAY_DAILY_CHALLENGE':
    case 'PROMOTION_UPDATE':
    case 'SUPPORT_CASE_CREATED':
    case 'SUPPORT_CASE_UPDATED':
    case 'SUPPORT_CASE_RESOLVED':
    case 'LOST_ITEM_CASE_UPDATED':
    case 'BROADCAST_ANNOUNCEMENT':
    case 'FOUNDER_REPLY':
    case 'SERVICE_FAILURE':
    default:
      return 'eg_general_updates_v2';
  }
}

export function categoryForEvent(eventType: string): AlertCategory {
  switch (channelForEvent(eventType)) {
    case 'eg_ride_requests_v2':
    case 'eg_ride_updates_v2':
      return 'RIDES';
    case 'eg_messages_v2':
    case 'eg_calls_v2':
      return 'MESSAGES';
    case 'eg_payments_v2':
      return 'PAYMENTS';
    case 'eg_safety_emergency_v2':
      return 'SAFETY';
    case 'eg_taxi_fleet_v2':
      return 'TAXI';
    case 'eg_account_verification_v2':
      return 'ACCOUNT';
    default:
      return 'GENERAL';
  }
}

/** Deep-link screen hints — never include PII. */
export function screenHintForEvent(eventType: string, role: string): string {
  if (eventType.startsWith('TAXI_') || eventType.startsWith('FLEET_')) return 'TaxiHome';
  if (eventType.startsWith('SAFETY_')) return role === 'ADMIN' ? 'AdminSafety' : 'Safety';
  if (eventType.startsWith('PAYMENT_') || eventType === 'EARNINGS_UPDATE' || eventType === 'RECEIPT_READY') {
    return 'Wallet';
  }
  if (eventType === 'CHAT_MESSAGE' || eventType === 'CHAT_ACCESS_CHANGED') return 'TripChat';
  if (eventType === 'RATING_REQUESTED') {
    return role === 'DRIVER' ? 'DriverRatePassenger' : 'PassengerRateTrip';
  }
  if (eventType === 'RATING_RECEIVED') return role === 'DRIVER' ? 'DriverHome' : 'PassengerHome';
  if (
    eventType.startsWith('SUPPORT_') ||
    eventType === 'LOST_ITEM_CASE_UPDATED'
  ) {
    return 'Support';
  }
  if (eventType === 'ELITE_PLAY_DAILY_CHALLENGE') return 'ElitePlay';
  if (eventType === 'PICKUP_HOURS_REMINDER') return 'PickupHours';
  if (eventType === 'DOCUMENT_EXPIRY') return 'DriverDocuments';
  if (eventType === 'DRIVER_CARE_ALERT') return 'DriverCare';
  if (eventType === 'GROWTH_REWARD') return role === 'DRIVER' ? 'DriverGrowth' : 'PassengerRewards';
  if (eventType === 'PROMOTION_UPDATE') return 'PassengerPromotions';
  if (eventType === 'TRIP_REQUESTED') return 'DriverHome';
  if (eventType.startsWith('ELITE_SEND_') || eventType.startsWith('ELITE_COURIER_')) {
    return role === 'DRIVER' ? 'DriverHome' : 'PassengerHome';
  }
  if (role === 'DRIVER') return 'DriverHome';
  return 'PassengerHome';
}

export function isCriticalSafetyEvent(eventType: string): boolean {
  return eventType === 'SAFETY_SOS' || eventType === 'SAFETY_OPS';
}

/** Non-real-time updates that should defer cleanly during quiet hours / active driving rather than buzzing silently or dropping. */
export function isDeferrableEvent(eventType: string): boolean {
  return (
    eventType === 'PICKUP_HOURS_REMINDER' ||
    eventType === 'ELITE_PLAY_DAILY_CHALLENGE' ||
    eventType === 'PROMOTION_UPDATE' ||
    eventType === 'GROWTH_REWARD' ||
    eventType === 'DRIVER_CARE_ALERT' ||
    eventType === 'BROADCAST_ANNOUNCEMENT'
  );
}
