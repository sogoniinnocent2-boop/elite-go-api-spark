import { admin } from "../src/config/firebase";
import { sendNotificationToUser, drainPendingNotifications } from "../src/services/notificationService";
async function main() {
  const drv = (await admin.auth().getUserByEmail("replacement.driver@elitego.test")).uid;
  const stamp = Date.now();
  const tripId = `dismiss-${stamp}`;
  console.log(await sendNotificationToUser(drv, "DRIVER", { title: "New Trip Request", body: "Dismiss-path request" }, { eventType: "TRIP_REQUESTED", tripId, offerExpiresAt: Date.now()+90000, idempotencyKey: `TRIP_REQUESTED-${drv}-dismiss-${stamp}` }));
  await drainPendingNotifications();
  console.log("DISMISS_SEED", tripId);
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1);});
