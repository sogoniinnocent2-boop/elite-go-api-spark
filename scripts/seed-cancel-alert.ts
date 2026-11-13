import { admin } from "../src/config/firebase";
import { sendNotificationToUser, drainPendingNotifications } from "../src/services/notificationService";

async function main() {
  const drv = (await admin.auth().getUserByEmail("replacement.driver@elitego.test")).uid;
  const stamp = Date.now();
  // Blank tripId → EliteNotificationPresenter.stopAll for TRIP_CANCELLED_BY_PASSENGER
  const s = await sendNotificationToUser(
    drv,
    "DRIVER",
    { title: "Request cancelled", body: "Passenger cancelled the request." },
    {
      eventType: "TRIP_CANCELLED_BY_PASSENGER",
      tripId: "",
      idempotencyKey: `CANCEL-${drv}-${stamp}`,
    }
  );
  console.log(s);
  await drainPendingNotifications();
  console.log("cancel seeded");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
