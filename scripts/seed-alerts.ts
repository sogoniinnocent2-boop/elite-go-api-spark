import { admin } from "../src/config/firebase";
import { sendNotificationToUser, drainPendingNotifications } from "../src/services/notificationService";

async function main() {
  const pax = (await admin.auth().getUserByEmail("replacement.passenger@elitego.test")).uid;
  const drv = (await admin.auth().getUserByEmail("replacement.driver@elitego.test")).uid;
  console.log("pax", pax, "drv", drv);
  const stamp = Date.now();
  console.log("accepted", await sendNotificationToUser(pax, "PASSENGER", { title: "Driver assigned", body: "Your driver has accepted the trip and is on the way." }, { eventType: "TRIP_ACCEPTED", tripId: "pilot-alert-trip-1", idempotencyKey: `TRIP_ACCEPTED-${pax}-pilot-${stamp}` }));
  console.log("payment", await sendNotificationToUser(pax, "PASSENGER", { title: "Payment successful", body: "Your trip payment was confirmed." }, { eventType: "PAYMENT_SUCCESS", subjectId: `pay-${stamp}`, idempotencyKey: `PAYMENT_SUCCESS-${pax}-pay-${stamp}` }));
  console.log("request", await sendNotificationToUser(drv, "DRIVER", { title: "New Trip Request", body: "New Standard request about 3 km away" }, { eventType: "TRIP_REQUESTED", tripId: `pilot-req-${stamp}`, offerExpiresAt: Date.now() + 90000, idempotencyKey: `TRIP_REQUESTED-${drv}-pilot-${stamp}` }));
  await drainPendingNotifications();
  console.log("seeded ok");
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
