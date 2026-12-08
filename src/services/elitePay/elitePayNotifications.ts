/**
 * M22 payment notifications. Every send goes through sendNotificationToUser with a stable idempotency
 * key, so a retried webhook, verify call or completion never produces a second notification.
 * Payment events are privacy-sensitive: the push shows a generic line and the in-app inbox holds the
 * detail (amounts only — never card data or provider references).
 */
import { db } from '../../config/firebase';
import { sendNotificationToUser } from '../notificationService';
import { TOKEN_VALUE_CENTS } from '../pricing/tokenEconomics';
import { paymentConfirmationOf, paymentRailOf } from '../payments/paymentPresentation';
import { ELITE_PAY_TOPUP_PURPOSE, getEliteWallet } from './elitePayService';

/** Below this available balance the passenger is told their wallet is running low (R25 = 10 tokens). */
export const ELITE_PAY_LOW_BALANCE_CENTS = 2500;

const zar = (cents: number) => `R${(cents / 100).toFixed(2)}`;
const tokens = (cents: number) => (cents / TOKEN_VALUE_CENTS).toFixed(2).replace(/\.00$/, '');

const WALLET_SCREEN = { screen: 'ElitePayWallet' };

export async function notifyEliteTopUpCredited(uid: string, reference: string, amountCents: number): Promise<void> {
  await sendNotificationToUser(
    uid,
    'PASSENGER',
    {
      title: 'Tokens added',
      body: `${tokens(amountCents)} Elite Pay tokens (${zar(amountCents)}) were added to your wallet.`,
      data: WALLET_SCREEN,
    },
    { eventType: 'PAYMENT_SUCCESS', subjectId: reference, idempotencyKey: `ELITE_PAY_TOPUP_CREDITED-${reference}` }
  );
}

/** Sends the failed-purchase notice only when the verified record says the top-up did not succeed. */
export async function notifyEliteTopUpFailedIfApplicable(reference: string): Promise<boolean> {
  const snap = await db.collection('paystack_transactions').doc(reference).get();
  if (!snap.exists) return false;
  const d = snap.data()!;
  if (d.purpose !== ELITE_PAY_TOPUP_PURPOSE) return false;
  if (d.status !== 'FAILED' && d.status !== 'ABANDONED') return false;
  const uid = String(d.uid || '');
  if (!uid) return false;
  await sendNotificationToUser(
    uid,
    'PASSENGER',
    {
      title: 'Token purchase not completed',
      body: 'Your Elite Pay token purchase was not successful. No tokens were added and you can try again.',
      data: WALLET_SCREEN,
    },
    { eventType: 'PAYMENT_FAILED', subjectId: reference, idempotencyKey: `ELITE_PAY_TOPUP_FAILED-${reference}` }
  );
  return true;
}

export async function notifyEliteWalletAdjusted(
  uid: string,
  adjustmentId: string,
  bucket: 'PURCHASED' | 'PROMO',
  amountCents: number
): Promise<void> {
  const promo = bucket === 'PROMO';
  const credit = amountCents > 0;
  await sendNotificationToUser(
    uid,
    'PASSENGER',
    {
      title: promo && credit ? 'Promotional tokens added' : 'Elite Pay wallet updated',
      body: credit
        ? `${tokens(amountCents)} ${promo ? 'promotional ' : ''}tokens (${zar(amountCents)}) were added to your Elite Pay wallet.`
        : `Elite Go adjusted your Elite Pay wallet by ${zar(amountCents)}. Contact support if you have questions.`,
      data: WALLET_SCREEN,
    },
    {
      eventType: promo && credit ? 'PROMOTION_UPDATE' : 'PAYMENT_REFUND',
      subjectId: adjustmentId,
      idempotencyKey: `ELITE_PAY_ADJUSTMENT-${adjustmentId}`,
    }
  );
}

/**
 * After a trip completes: tell the passenger how it was paid (or that payment is pending / short) and
 * tell the driver their confirmed ZAR earnings. Amounts are read from the stored financial snapshot.
 */
export async function notifyRidePaymentOutcome(tripId: string): Promise<void> {
  const [tripSnap, finSnap] = await Promise.all([
    db.collection('trips').doc(tripId).get(),
    db.collection('company_trip_financials').doc(tripId).get(),
  ]);
  if (!tripSnap.exists) return;
  const trip = tripSnap.data()!;
  if (trip.status !== 'COMPLETED') return;
  const fin = finSnap.data() ?? {};
  const rail = paymentRailOf(trip);
  const confirmation = paymentConfirmationOf(trip);
  const payable = Number.isInteger(fin.passengerPayableCents)
    ? (fin.passengerPayableCents as number)
    : Number(trip.receipt?.passengerPayableCents ?? trip.finalFareCents ?? 0);
  const passengerUid = String(trip.passengerUid || '');
  const driverUid = String(trip.driverUid || '');

  if (passengerUid) {
    if (rail === 'ELITE_PAY') {
      const captured = Number(trip.elitePayCapturedCents ?? 0);
      const shortfall = Number(trip.elitePayShortfallCents ?? 0);
      if (shortfall > 0) {
        await sendNotificationToUser(
          passengerUid,
          'PASSENGER',
          {
            title: 'Elite Pay payment issue',
            body: `Your Elite Pay balance covered ${zar(captured)} of this ride. ${zar(shortfall)} is still outstanding — Elite Go support will contact you.`,
            data: { screen: 'PassengerTripReceipt', tripId },
          },
          { tripId, eventType: 'PAYMENT_FAILED', idempotencyKey: `RIDE_PAYMENT_SHORTFALL-${tripId}` }
        );
      } else {
        await sendNotificationToUser(
          passengerUid,
          'PASSENGER',
          {
            title: 'Paid with Elite Pay',
            body: `${tokens(captured)} tokens (${zar(captured)}) were used for your ride.`,
            data: { screen: 'PassengerTripReceipt', tripId },
          },
          { tripId, eventType: 'PAYMENT_SUCCESS', idempotencyKey: `RIDE_PAYMENT_SUCCESS-${tripId}` }
        );
      }
      await notifyEliteLowBalanceIfNeeded(passengerUid, tripId);
    } else if (rail === 'CASH') {
      await sendNotificationToUser(
        passengerUid,
        'PASSENGER',
        {
          title: 'Cash payment',
          body: `Please make sure you paid ${zar(payable)} in cash to your driver.`,
          data: { screen: 'PassengerTripReceipt', tripId },
        },
        { tripId, eventType: 'PAYMENT_SUCCESS', idempotencyKey: `RIDE_PAYMENT_CASH-${tripId}` }
      );
    } else if (confirmation.state === 'PENDING') {
      await sendNotificationToUser(
        passengerUid,
        'PASSENGER',
        {
          title: 'Payment pending',
          body: `Your ${confirmation.label.replace(/^Awaiting verified /, '')} for ${zar(payable)} is not confirmed yet. Open Elite Go to complete it.`,
          data: { screen: 'PassengerTripReceipt', tripId },
        },
        { tripId, eventType: 'PAYMENT_FAILED', idempotencyKey: `RIDE_PAYMENT_PENDING-${tripId}` }
      );
    }
  }

  if (driverUid && Number.isInteger(fin.driverNetCents)) {
    const net = fin.driverNetCents as number;
    const commission = Number(fin.commissionAmountCents ?? 0);
    const body =
      rail === 'CASH'
        ? `Collect ${zar(payable)} cash from the passenger. Your earnings are ${zar(net)}; ${zar(commission)} commission is owed to Elite Go.`
        : rail === 'ELITE_PAY'
          ? `Elite Pay ride confirmed. Your earnings are ${zar(net)}.`
          : confirmation.state === 'CONFIRMED'
            ? `Payment verified. Your earnings are ${zar(net)}.`
            : `Your earnings of ${zar(net)} will be confirmed once the passenger's payment is verified.`;
    await sendNotificationToUser(
      driverUid,
      'DRIVER',
      { title: rail === 'CASH' ? 'Collect cash payment' : 'Trip earnings', body, data: { screen: 'DriverWallet', tripId } },
      { tripId, eventType: 'EARNINGS_UPDATE', idempotencyKey: `RIDE_EARNINGS-${tripId}` }
    );
  }
}

/** One low-balance notice per trip that dropped the wallet under the threshold. */
export async function notifyEliteLowBalanceIfNeeded(uid: string, tripId: string): Promise<boolean> {
  const wallet = await getEliteWallet(uid);
  if (wallet.availableCents >= ELITE_PAY_LOW_BALANCE_CENTS) return false;
  await sendNotificationToUser(
    uid,
    'PASSENGER',
    {
      title: 'Elite Pay balance is low',
      body: `You have ${wallet.availableTokensDisplay} tokens (${zar(Math.max(0, wallet.availableCents))}) left. Buy tokens before your next ride.`,
      data: WALLET_SCREEN,
    },
    { tripId, eventType: 'PAYMENT_SUCCESS', idempotencyKey: `ELITE_PAY_LOW_BALANCE-${uid}-${tripId}` }
  );
  return true;
}

export async function notifyDriverPayoutReviewed(
  driverUid: string,
  withdrawalId: string,
  decision: 'APPROVE' | 'REJECT'
): Promise<void> {
  await sendNotificationToUser(
    driverUid,
    'DRIVER',
    {
      title: decision === 'APPROVE' ? 'Payout approved' : 'Payout not approved',
      body:
        decision === 'APPROVE'
          ? 'Your payout request was approved and is waiting for the bank transfer. It has not been paid yet.'
          : 'Your payout request was not approved. The amount is back in your Elite Go balance.',
      data: { screen: 'DriverWallet' },
    },
    { eventType: 'EARNINGS_UPDATE', subjectId: withdrawalId, idempotencyKey: `DRIVER_PAYOUT_${decision}-${withdrawalId}` }
  );
}

export async function notifyDriverSettlementConfirmed(driverUid: string, tripId: string, netReleaseCents: number): Promise<void> {
  await sendNotificationToUser(
    driverUid,
    'DRIVER',
    {
      title: 'Earnings settled',
      body: `${zar(netReleaseCents)} from an electronic trip is now settled to your Elite Go balance.`,
      data: { screen: 'DriverWallet', tripId },
    },
    { tripId, eventType: 'EARNINGS_UPDATE', idempotencyKey: `DRIVER_SETTLEMENT-${tripId}` }
  );
}
