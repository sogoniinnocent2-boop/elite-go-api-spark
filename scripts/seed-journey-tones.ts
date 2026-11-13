/**
 * Paced passenger→driver alert journey for clean per-tone device verification.
 * One event at a time with gaps so MediaPlayer sessions do not overlap.
 */
import { admin } from "../src/config/firebase";
import { sendNotificationToUser, drainPendingNotifications } from "../src/services/notificationService";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pax = (await admin.auth().getUserByEmail("replacement.passenger@elitego.test")).uid;
  const drv = (await admin.auth().getUserByEmail("replacement.driver@elitego.test")).uid;
  const stamp = Date.now();
  const tripId = `journey-${stamp}`;
  const reqId = `req-${stamp}`;
  console.log(JSON.stringify({ pax, drv, stamp, tripId, reqId }));

  async function fire(
    label: string,
    uid: string,
    role: "PASSENGER" | "DRIVER",
    title: string,
    body: string,
    extra: Record<string, unknown>
  ) {
    const status = await sendNotificationToUser(uid, role, { title, body }, {
      ...extra,
      idempotencyKey: `${extra.eventType}-${uid}-${stamp}-${label}`,
    } as any);
    await drainPendingNotifications();
    console.log(`EVENT ${label} ${extra.eventType} => ${status} @ ${Date.now()}`);
    await sleep(4500);
  }

  // 1) Incoming request → driver (starts finite vib loop)
  await fire(
    "01_request",
    drv,
    "DRIVER",
    "New Trip Request",
    "Journey Standard request about 2.5 km away",
    { eventType: "TRIP_REQUESTED", tripId: reqId, offerExpiresAt: Date.now() + 120_000 }
  );

  // 2) Accept → passenger; also stop request loop on driver via TRIP_ACCEPTED with req trip id
  await fire(
    "02_accepted_pax",
    pax,
    "PASSENGER",
    "Driver assigned",
    "Your driver has accepted the trip and is on the way.",
    { eventType: "TRIP_ACCEPTED", tripId }
  );
  await fire(
    "02b_accepted_stop_drv",
    drv,
    "DRIVER",
    "Offer accepted",
    "You accepted this request.",
    { eventType: "TRIP_ACCEPTED", tripId: reqId }
  );

  // 3) Message → driver
  await fire(
    "03_message",
    drv,
    "DRIVER",
    "New message",
    "Passenger: I am waiting at the gate.",
    { eventType: "CHAT_MESSAGE", tripId }
  );

  // 4) Approaching → passenger
  await fire(
    "04_approaching",
    pax,
    "PASSENGER",
    "Driver approaching",
    "Your driver is almost at the pickup.",
    { eventType: "DRIVER_APPROACHING", tripId }
  );

  // 5) Arrived → passenger
  await fire(
    "05_arrived",
    pax,
    "PASSENGER",
    "Driver arrived",
    "Your driver is waiting at the pickup point.",
    { eventType: "DRIVER_ARRIVED", tripId }
  );

  // 6) Payment success → passenger
  await fire(
    "06_payment_ok",
    pax,
    "PASSENGER",
    "Payment successful",
    "Your trip payment was confirmed.",
    { eventType: "PAYMENT_SUCCESS", subjectId: `pay-${stamp}` }
  );

  // 7) Payment failed → passenger
  await fire(
    "07_payment_fail",
    pax,
    "PASSENGER",
    "Payment failed",
    "We could not process this payment. Please try again.",
    { eventType: "PAYMENT_FAILED", subjectId: `payfail-${stamp}` }
  );

  // 8) Safety → both
  await fire(
    "08_safety_pax",
    pax,
    "PASSENGER",
    "Safety alert",
    "A safety check-in was triggered for your trip.",
    { eventType: "SAFETY_ALERT", tripId }
  );

  // 9) Fresh request then cancel (vib stop)
  const cancelReq = `cancel-req-${stamp}`;
  await fire(
    "09_request_for_cancel",
    drv,
    "DRIVER",
    "New Trip Request",
    "Cancel-path request nearby",
    { eventType: "TRIP_REQUESTED", tripId: cancelReq, offerExpiresAt: Date.now() + 90_000 }
  );
  await fire(
    "09b_cancel",
    drv,
    "DRIVER",
    "Request cancelled",
    "Passenger cancelled the request.",
    { eventType: "TRIP_CANCELLED_BY_PASSENGER", tripId: cancelReq }
  );

  // 10) Fresh request then expire (vib stop)
  const expReq = `expire-req-${stamp}`;
  await fire(
    "10_request_for_expire",
    drv,
    "DRIVER",
    "New Trip Request",
    "Expire-path request nearby",
    { eventType: "TRIP_REQUESTED", tripId: expReq, offerExpiresAt: Date.now() + 90_000 }
  );
  await fire(
    "10b_expire",
    drv,
    "DRIVER",
    "Offer expired",
    "This ride request is no longer available.",
    { eventType: "TRIP_OFFER_EXPIRED", tripId: expReq }
  );

  console.log("JOURNEY_SEED_DONE", { stamp, tripId });
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
