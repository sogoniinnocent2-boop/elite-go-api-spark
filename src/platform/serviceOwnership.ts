/**
 * Authoritative ownership for Elite Go operations.
 *
 * Railway Express is the runtime owner for SOS, trip sharing, pickup PIN,
 * account deletion, admin operations, and scheduled recovery.
 * Firebase Cloud Functions are retired. Firebase Auth, Firestore, and Storage
 * remain the identity and data layer used by the Railway API.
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
    cloudFunctions: [],
    note:
      'Current Android passenger SOS uses Express POST /api/v1/safety/sos (SafetyRepositoryImpl). ' +
      'Creates safety_incidents for Elite Go operations — does NOT contact police or ambulance. ' +
      'Confirmation: incident recorded; call 10111 or 112. ' +
      'The retired callable triggerPassengerSos is not a runtime owner.',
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
    authoritative: 'EXPRESS',
    express: [
      'POST /api/v1/trips/share',
      'DELETE /api/v1/trips/share/:shareId',
      'GET /api/v1/trips/share',
      'GET /api/v1/trips/share/resolve/:token',
      'POST /taxi/bookings/:bookingId/share',
      'GET /taxi/shares/public/:token',
    ],
    cloudFunctions: [],
    note: 'E-hailing trip shares and taxi booking shares are both Express-authored on Railway. They write different collections and must not be mixed.',
  },
  adminApproval: {
    authoritative: 'EXPRESS',
    express: ['POST /admin/drivers/:driverUid/approve', 'POST /admin/drivers/:driverUid/reject', 'PATCH /admin/passengers/:passengerUid/status'],
    cloudFunctions: [],
    note: 'Admin dashboard uses Express requireRole. Retired callable admin Functions must not be used to bypass Express permission checks.',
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
    cloudFunctions: [],
    note: 'FCM send path is Express NotificationService. Emulator mode records EMULATOR_SKIP and does not claim device delivery.',
  },
  pickupPin: {
    authoritative: 'EXPRESS',
    express: ['POST /api/v1/trips/verify-pin', 'src/services/tripLifecycle.ts#verifyPickupPinTrusted'],
    cloudFunctions: [],
    note: 'Android e-hailing PIN uses TripRepositoryImpl → Express POST /api/v1/trips/verify-pin on Railway.',
  },
  accountDeletion: {
    authoritative: 'EXPRESS',
    express: [
      'POST /api/v1/users/delete-request',
      'POST /api/v1/admin/cleanup-accounts',
      'src/services/accountDeletionRecovery.ts',
    ],
    cloudFunctions: [],
    note: 'Account deletion request, Auth/Firestore cleanup, and hourly orphan recovery run on the Railway API.',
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
    cloudFunctions: [],
    note: 'Trip create/accept/complete and Android pickup PIN verification are Express on Railway.',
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
  driverDocumentMedia: {
    authoritative: 'EXPRESS',
    express: [
      'POST /api/v1/users/driver-documents/upload',
      'POST /api/v1/users/driver-documents',
      'GET /api/v1/driver/admin/document-reviews/:driverUid/file',
    ],
    cloudFunctions: [],
    note:
      'Driver registration and renewal files upload to the Railway API. Bytes are stored by the Admin SDK. ' +
      'Admin preview is an audited API route. Upload never approves a driver.',
  },
  identityShieldMedia: {
    authoritative: 'EXPRESS',
    express: [
      'POST /api/v1/driver/identity-shield/challenges/:challengeId/selfie',
      'POST /api/v1/driver/identity-shield/challenges/:challengeId/submit',
      'GET /api/v1/identity-shield/media/:token',
    ],
    cloudFunctions: [],
    note:
      'Identity Shield camera selfies upload to the Railway API. Bytes are stored by the Admin SDK. ' +
      'Human review remains required when no live liveness provider is configured.',
  },
  taxiBoardingScan: {
    authoritative: 'EXPRESS',
    express: ['POST /taxi/scan', 'scanTicket()'],
    cloudFunctions: [],
    note: 'Camera/gallery decode on device. Boarding decision is server-side and once-only.',
  },
} as const;

export type OwnedCapability = keyof typeof SERVICE_OWNERSHIP;
