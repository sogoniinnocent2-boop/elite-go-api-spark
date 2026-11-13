import { admin } from "../src/config/firebase";
import { sendNotificationToUser, drainPendingNotifications } from "../src/services/notificationService";
const drv = (await admin.auth().getUserByEmail("replacement.driver@elitego.test")).uid;
const stamp = Date.now();
const s = await sendNotificationToUser(drv, "DRIVER", { title: "New Trip Request", body: "New Standard request about 2 km away" }, { eventType: "TRIP_REQUESTED", tripId: "honor-req-"+stamp, offerExpiresAt: Date.now()+90000, idempotencyKey: "TRIP_REQUESTED-"+drv+"-honor-"+stamp });
console.log("status", s);
await drainPendingNotifications();
