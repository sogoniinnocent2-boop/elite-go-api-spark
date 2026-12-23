import { db } from '../config/firebase';

/**
 * Server-side revocation of the private traveller phone.
 * Logs trip id and reason only — never the phone number.
 * Returns true only after a re-read confirms the document is gone.
 */
export async function revokeTravellerContact(tripId: string, reason: string): Promise<boolean> {
  const id = String(tripId || '').trim();
  if (!id) return false;
  const ref = db.collection('trip_traveller_contacts').doc(id);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await ref.delete();
    } catch {
      console.error(`[TravellerContact] delete failed tripId=${id} reason=${reason} attempt=${attempt}`);
    }
    try {
      const snap = await ref.get();
      if (!snap.exists) {
        try {
          await db.collection('trips').doc(id).set(
            { travellerContactRevokePending: false, updatedAt: Date.now() },
            { merge: true }
          );
        } catch {
          /* trip flag is operational only; contact is already gone */
        }
        return true;
      }
    } catch {
      console.error(`[TravellerContact] re-read failed tripId=${id} reason=${reason} attempt=${attempt}`);
    }
  }
  console.error(`[TravellerContact] revocation incomplete tripId=${id} reason=${reason}`);
  try {
    await db.collection('trips').doc(id).set(
      { travellerContactRevokePending: true, updatedAt: Date.now() },
      { merge: true }
    );
  } catch {
    console.error(`[TravellerContact] pending flag write failed tripId=${id} reason=${reason}`);
  }
  return false;
}
