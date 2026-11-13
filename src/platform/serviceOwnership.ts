/**
 * Authoritative ownership for overlapping Elite Go operations.
 *
 * Cloud Functions remain deployed for existing callable clients and scheduled
 * jobs. New Android, admin and taxi work must call Express on :3001/api/v1.
 * Do not delete a Function until every consumer has been migrated.
 */
export const SERVICE_OWNERSHIP = {
  sos: {
    authoritative: 'EXPRESS',
    express: [
      'POST /api/v1/safety/sos',
      'PATCH /api/v1/safety/admin/safety-incidents/:incidentId/status',
      'GET /api/v1/admin/passenger-sos-incidents',
      'POST /api/v1/taxi/incidents',
    ],
    cloudFunctions: ['triggerPassengerSos'],
    note:
      'FREEZE 2026-11-12: Current Android passenger SOS uses Express POST /api/v1/safety/sos (SafetyRepositoryImpl). ' +
      'Creates safety_incidents for Elite Go operations — does NOT contact police or ambulance. ' +
      'Confirmation: incident recorded; call 10111 or 112. ' +
      'Legacy callable triggerPassengerSos remains deployed for old clients; new work must not call it. ' +
      'Do not delete the Function until all callable consumers are migrated.',
  },
  eliteCourier: {
    authoritative: 'EXPRESS',
    express: [
      '/api/v1/passenger/elite-courier/*',
      '/api/v1/driver/elite-courier/*',
      '/api/v1/admin/elite-courier*',
      'GET /api/v1/elite-courier/track/:token',
    ],
    cloudFunctions: [],
    note:
      'Elite Courier is Express-only (eliteSendService + courierPayments). CARD sandbox. Dual /elite-send aliases are compatibility only — serviceLine separates products.',
  },
  journeySharing: {
    authoritative: 'CLOUD_FUNCTIONS',
    express: ['POST /taxi/bookings/:bookingId/share', 'GET /taxi/shares/public/:token'],
    cloudFunctions: ['generateTripShareToken', 'revokeTripShareToken', 'getPassengerTripShares', 'resolveTripShare'],
    note: 'E-hailing trip shares are Function-authored. Taxi booking shares are Express-authored. They write different collections and must not be mixed.',
  },
  adminApproval: {
    authoritative: 'EXPRESS',
    express: ['POST /admin/drivers/:driverUid/approve', 'POST /admin/drivers/:driverUid/reject', 'PATCH /admin/passengers/:passengerUid/status'],
    cloudFunctions: ['approveDriverApplication', 'rejectDriverApplication', 'updatePassengerStatus', 'listAdminStaff', 'updateSafetyIncidentStatus', 'updateSupportCaseStatus', 'sendBroadcastNotification'],
    note: 'Admin dashboard uses Express requireRole. Callable admin Functions are legacy and must not be used to bypass Express permission checks.',
  },
  taxiOperations: {
    authoritative: 'EXPRESS',
    express: ['/api/v1/taxi/*'],
    cloudFunctions: [],
    note: 'Taxi collections are API-authoritative. Firestore taxi rules are deny-all for clients.',
  },
  notifications: {
    authoritative: 'EXPRESS',
    express: ['src/services/notificationService.ts', 'POST /admin/notifications/broadcast'],
    cloudFunctions: ['sendBroadcastNotification'],
    note: 'FCM send path is Express NotificationService. Emulator mode records EMULATOR_SKIP and does not claim device delivery.',
  },
  pickupPin: {
    authoritative: 'EXPRESS',
    express: ['POST /api/v1/trips/verify-pin', 'src/services/tripLifecycle.ts#verifyPickupPinTrusted'],
    cloudFunctions: ['verifyPickupPin'],
    note: 'Android e-hailing PIN uses TripRepositoryImpl → Express POST /api/v1/trips/verify-pin. Legacy callable verifyPickupPin remains deployed for older clients but is not the current Android path and must not be removed without a separate impact assessment.',
  },
  accountDeletion: {
    authoritative: 'CLOUD_FUNCTIONS',
    express: [],
    cloudFunctions: ['requestAccountDeletion', 'processOrphanedAccountDeletions'],
    note: 'Scheduled orphan recovery is Function-owned.',
  },
  authentication: {
    authoritative: 'FIREBASE_AUTH',
    express: ['middleware/auth.ts'],
    cloudFunctions: [],
    note: 'Firebase Auth issues ID tokens. Express verifies them. Role lives on users/{uid} and cannot be escalated by the client.',
  },
  userProfiles: {
    authoritative: 'FIRESTORE_USERS',
    express: ['POST /admin/drivers/:driverUid/approve'],
    cloudFunctions: [],
    note: 'users/{uid} is the identity document. Taxi also writes role on register and fleet-driver activate.',
  },
  trips: {
    authoritative: 'EXPRESS',
    express: ['src/services/tripLifecycle.ts', 'POST /api/v1/trips/verify-pin'],
    cloudFunctions: ['verifyPickupPin'],
    note: 'Trip create/accept/complete and Android pickup PIN verification are Express. Legacy Functions verifyPickupPin is not used by current Android.',
  },
  taxiBookings: {
    authoritative: 'EXPRESS',
    express: ['/api/v1/taxi/*'],
    cloudFunctions: [],
    note: 'taxi_* collections are deny-all for clients.',
  },
  fleetApplications: {
    authoritative: 'EXPRESS',
    express: ['/api/v1/taxi/operators', '/api/v1/taxi/fleet/*'],
    cloudFunctions: [],
    note: 'Fleet owner, taxi driver and fleet driver stay separate accountKind values.',
  },
  vehicles: {
    authoritative: 'EXPRESS',
    express: ['taxi vehicles + users.vehicleInfo for Elite Drivers'],
    cloudFunctions: [],
    note: 'Elite Driver vehicles live on users/{uid}.vehicleInfo. Taxi vehicles live in taxi_vehicles.',
  },
  driverAssignments: {
    authoritative: 'EXPRESS',
    express: ['POST /taxi/assignments'],
    cloudFunctions: [],
    note: 'Fleet owner cannot approve identity. Assignment still requires an eligible driver.',
  },
  financialRecords: {
    authoritative: 'EXPRESS',
    express: ['commissionService', 'companyTripFinancials', 'ledgerService', 'financialReconciliationService'],
    cloudFunctions: [],
    note: 'Company commission is stored outside trip documents. Payments remain SANDBOX_ONLY.',
  },
  wallets: {
    authoritative: 'EXPRESS',
    express: ['ledgerService', '/api/v1/financial/*'],
    cloudFunctions: [],
    note: 'driverWallets and driverTransactions are Admin SDK only.',
  },
  statements: {
    authoritative: 'EXPRESS',
    express: ['statementService', 'GET /financial/statements'],
    cloudFunctions: [],
    note: 'PDF statements are generated by Express. Disc PDFs are separate.',
  },
  operatingDisc: {
    authoritative: 'EXPRESS',
    express: ['/api/v1/disc/*'],
    cloudFunctions: [],
    note: 'Platform identifier only. First issue free, renewal R85 from wallet. Admin suspend/revoke require a reason.',
  },
  eliteScan: {
    authoritative: 'EXPRESS_AND_FIRESTORE',
    express: ['eliteScanService', '/admin/elite-scan'],
    cloudFunctions: [],
    note: 'Photo capture is on-device. Review status is written by Express/Admin SDK to elite_scans.',
  },
  taxiBoardingScan: {
    authoritative: 'EXPRESS',
    express: ['POST /taxi/scan', 'scanTicket()'],
    cloudFunctions: [],
    note: 'Camera/gallery decode on device. Boarding decision is server-side and once-only.',
  },
} as const;

export type OwnedCapability = keyof typeof SERVICE_OWNERSHIP;
