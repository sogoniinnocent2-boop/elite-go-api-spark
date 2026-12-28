import { SmtpMailboxId } from './smtpMailboxes';

export type EmailAudience =
  | 'PASSENGER'
  | 'DRIVER'
  | 'TAXI'
  | 'FLEET'
  | 'PAYMENTS'
  | 'SAFETY'
  | 'ADMIN'
  | 'OTP';

export interface EmailEventDefinition {
  type: string;
  audience: EmailAudience;
  mailbox: SmtpMailboxId;
  subject: string;
  heading: string;
}

export const EMAIL_EVENTS: Record<string, EmailEventDefinition> = {
  PASSENGER_WELCOME: { type: 'PASSENGER_WELCOME', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Welcome to Elite Go', heading: 'Welcome to Elite Go' },
  DRIVER_WELCOME: { type: 'DRIVER_WELCOME', audience: 'DRIVER', mailbox: 'drivers', subject: 'Welcome to the Elite Go Driver Community', heading: 'Driver registration received' },
  EMAIL_OTP: { type: 'EMAIL_OTP', audience: 'OTP', mailbox: 'noreply', subject: 'Your Elite Go verification code', heading: 'Verify your email' },
  PASSWORD_RESET: { type: 'PASSWORD_RESET', audience: 'OTP', mailbox: 'noreply', subject: 'Reset your Elite Go password', heading: 'Password reset' },
  ACCOUNT_SECURITY: { type: 'ACCOUNT_SECURITY', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go account security notice', heading: 'Account security' },
  REGISTRATION_CONFIRMATION: { type: 'REGISTRATION_CONFIRMATION', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go registration received', heading: 'Registration received' },
  BOOKING_CONFIRMATION: { type: 'BOOKING_CONFIRMATION', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go booking confirmation', heading: 'Booking confirmed' },
  COMFORT_BOOKING: { type: 'COMFORT_BOOKING', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go Comfort booking confirmation', heading: 'Comfort booking confirmed' },
  XL_BOOKING: { type: 'XL_BOOKING', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go XL booking confirmation', heading: 'XL booking confirmed' },
  FEMALE_BOOKING: { type: 'FEMALE_BOOKING', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go Female booking confirmation', heading: 'Female booking confirmed' },
  FAST_BOOKING: { type: 'FAST_BOOKING', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go Fast booking confirmation', heading: 'Fast booking confirmed' },
  ELITE_REQUEST: { type: 'ELITE_REQUEST', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Request confirmation', heading: 'Elite Request confirmed' },
  BOOKING_CANCELLED: { type: 'BOOKING_CANCELLED', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go booking cancelled', heading: 'Booking cancelled' },
  DRIVER_ASSIGNED: { type: 'DRIVER_ASSIGNED', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Your Elite Go driver is assigned', heading: 'Driver assigned' },
  DRIVER_APPROACHING: { type: 'DRIVER_APPROACHING', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Your Elite Go driver is approaching', heading: 'Driver approaching' },
  TRIP_STARTED: { type: 'TRIP_STARTED', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Your Elite Go trip has started', heading: 'Trip started' },
  TRIP_COMPLETED: { type: 'TRIP_COMPLETED', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Your Elite Go trip is complete', heading: 'Trip completed' },
  TRIP_RECEIPT_CASH: { type: 'TRIP_RECEIPT_CASH', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go cash trip receipt', heading: 'Cash trip receipt' },
  SCHEDULED_RIDE: { type: 'SCHEDULED_RIDE', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go scheduled ride confirmation', heading: 'Scheduled ride confirmed' },
  CITY_TO_CITY: { type: 'CITY_TO_CITY', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go city-to-city booking confirmation', heading: 'City-to-city booking confirmed' },
  SHARE_RIDE: { type: 'SHARE_RIDE', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Go Share a Ride confirmation', heading: 'Share a Ride confirmed' },
  ELITE_SEND: { type: 'ELITE_SEND', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Send parcel confirmation', heading: 'Parcel booking confirmed' },
  PARCEL_PICKUP: { type: 'PARCEL_PICKUP', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Send parcel pickup', heading: 'Parcel pickup' },
  PARCEL_DELIVERY: { type: 'PARCEL_DELIVERY', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Send parcel delivered', heading: 'Parcel delivered' },
  PARCEL_TRACKING: { type: 'PARCEL_TRACKING', audience: 'PASSENGER', mailbox: 'noreply', subject: 'Elite Send parcel update', heading: 'Parcel update' },
  SUPPORT_ACK: { type: 'SUPPORT_ACK', audience: 'PASSENGER', mailbox: 'passengers', subject: 'Elite Go received your enquiry', heading: 'Support enquiry received' },
  COMPLAINT_ACK: { type: 'COMPLAINT_ACK', audience: 'PASSENGER', mailbox: 'passengers', subject: 'Elite Go received your complaint', heading: 'Complaint received' },
  SAFETY_ACK: { type: 'SAFETY_ACK', audience: 'SAFETY', mailbox: 'safety', subject: 'Elite Go received your safety report', heading: 'Safety report received' },
  DRIVER_DOCUMENT_SUBMITTED: { type: 'DRIVER_DOCUMENT_SUBMITTED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go received your documents', heading: 'Documents received' },
  DRIVER_APPROVED: { type: 'DRIVER_APPROVED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Your Elite Go driver account is approved', heading: 'Driver approved' },
  DRIVER_REJECTED: { type: 'DRIVER_REJECTED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go driver application update', heading: 'Driver application update' },
  DRIVER_BOOKING_RECEIVED: { type: 'DRIVER_BOOKING_RECEIVED', audience: 'DRIVER', mailbox: 'drivers', subject: 'New Elite Go booking request', heading: 'Booking received' },
  DRIVER_BOOKING_ACCEPTED: { type: 'DRIVER_BOOKING_ACCEPTED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go booking accepted', heading: 'Booking accepted' },
  TAXI_REGISTRATION: { type: 'TAXI_REGISTRATION', audience: 'TAXI', mailbox: 'drivers', subject: 'Elite Go taxi registration received', heading: 'Taxi registration received' },
  FLEET_REGISTRATION: { type: 'FLEET_REGISTRATION', audience: 'FLEET', mailbox: 'drivers', subject: 'Elite Go fleet registration received', heading: 'Fleet registration received' },
  ADMIN_NEW_DRIVER: { type: 'ADMIN_NEW_DRIVER', audience: 'ADMIN', mailbox: 'drivers', subject: 'Elite Go admin: new driver registration', heading: 'New driver registration' },
  ADMIN_NEW_TAXI: { type: 'ADMIN_NEW_TAXI', audience: 'ADMIN', mailbox: 'drivers', subject: 'Elite Go admin: new taxi registration', heading: 'New taxi registration' },
  ADMIN_NEW_FLEET: { type: 'ADMIN_NEW_FLEET', audience: 'ADMIN', mailbox: 'drivers', subject: 'Elite Go admin: new fleet registration', heading: 'New fleet registration' },
  ADMIN_SAFETY: { type: 'ADMIN_SAFETY', audience: 'ADMIN', mailbox: 'safety', subject: 'Elite Go admin: safety incident', heading: 'Safety incident alert' },
  ADMIN_EMAIL_FAILURE: { type: 'ADMIN_EMAIL_FAILURE', audience: 'ADMIN', mailbox: 'noreply', subject: 'Elite Go admin: email delivery failure', heading: 'Email delivery failure' },
  DRIVER_DOCUMENT_APPROVED: { type: 'DRIVER_DOCUMENT_APPROVED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go approved a driver document', heading: 'Document approved' },
  DRIVER_DOCUMENT_REJECTED: { type: 'DRIVER_DOCUMENT_REJECTED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go driver document update', heading: 'Document update' },
  DRIVER_DOCUMENT_REMINDER: { type: 'DRIVER_DOCUMENT_REMINDER', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go document reminder', heading: 'Document reminder' },
  DRIVER_ACTIVATED: { type: 'DRIVER_ACTIVATED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go driver account activated', heading: 'Driver activated' },
  DRIVER_SUSPENDED: { type: 'DRIVER_SUSPENDED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go driver account suspended', heading: 'Driver suspended' },
  DRIVER_REINSTATED: { type: 'DRIVER_REINSTATED', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go driver account reinstated', heading: 'Driver reinstated' },
  IDENTITY_VERIFICATION_UPDATE: { type: 'IDENTITY_VERIFICATION_UPDATE', audience: 'DRIVER', mailbox: 'drivers', subject: 'Elite Go identity verification update', heading: 'Identity verification update' },
  TAXI_DECISION: { type: 'TAXI_DECISION', audience: 'TAXI', mailbox: 'drivers', subject: 'Elite Go taxi application update', heading: 'Taxi application update' },
  FLEET_DECISION: { type: 'FLEET_DECISION', audience: 'FLEET', mailbox: 'drivers', subject: 'Elite Go fleet application update', heading: 'Fleet application update' },
  VEHICLE_REGISTERED: { type: 'VEHICLE_REGISTERED', audience: 'FLEET', mailbox: 'drivers', subject: 'Elite Go vehicle registration received', heading: 'Vehicle registration received' },
  MEMBERSHIP_NOTICE: { type: 'MEMBERSHIP_NOTICE', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go membership notice', heading: 'Membership notice' },
  MEMBERSHIP_RECEIPT: { type: 'MEMBERSHIP_RECEIPT', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go membership receipt', heading: 'Membership receipt' },
  PAYMENT_INITIATED: { type: 'PAYMENT_INITIATED', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go payment initiated', heading: 'Payment initiated' },
  PAYMENT_SUCCESSFUL: { type: 'PAYMENT_SUCCESSFUL', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go payment successful', heading: 'Payment successful' },
  PAYMENT_FAILED: { type: 'PAYMENT_FAILED', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go payment failed', heading: 'Payment failed' },
  REFUND_INITIATED: { type: 'REFUND_INITIATED', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go refund initiated', heading: 'Refund initiated' },
  REFUND_COMPLETED: { type: 'REFUND_COMPLETED', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go refund completed', heading: 'Refund completed' },
  PAYMENT_SUPPORT_ACK: { type: 'PAYMENT_SUPPORT_ACK', audience: 'PAYMENTS', mailbox: 'payments', subject: 'Elite Go received your payment enquiry', heading: 'Payment enquiry received' },
  ADMIN_PENDING_APPROVAL: { type: 'ADMIN_PENDING_APPROVAL', audience: 'ADMIN', mailbox: 'drivers', subject: 'Elite Go admin: pending approval', heading: 'Pending approval' },
  ADMIN_SECURITY: { type: 'ADMIN_SECURITY', audience: 'ADMIN', mailbox: 'safety', subject: 'Elite Go admin: security alert', heading: 'Security alert' },
};

export function emailEventDefinition(type: string): EmailEventDefinition {
  return EMAIL_EVENTS[type] || {
    type,
    audience: 'PASSENGER',
    mailbox: 'noreply',
    subject: 'Elite Go notification',
    heading: 'Elite Go notification',
  };
}
