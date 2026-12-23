/**
 * Payment-method catalogue by use case. Honest by construction: a method is `available` only when the server
 * can actually process it for that use case today, and every unavailable method carries a plain-language reason.
 *
 * Read-only. It never moves money, never enables a provider and never changes a gate. Amounts are NOT decided here:
 * rides use the server fare quote, top-ups use server pricing, memberships use the server commercial config.
 */

export type PaymentUseCase =
  | 'RIDE_FARE'
  | 'ELITE_PAY_TOPUP'
  | 'TAXI_SUBSCRIPTION'
  | 'FLEET_SUBSCRIPTION'
  | 'DISC_RENEWAL'
  | 'COURIER';

export type PaymentMethodId = 'CASH' | 'ELITE_PAY_WALLET' | 'CARD_PAYSTACK' | 'INSTANT_EFT' | 'PAYSHAP' | 'STAFF_RECORDED_PAYMENT';

export type PaymentFlow = 'CASH' | 'DIGITAL' | 'WALLET' | 'MANUAL';

export interface CatalogueEnv {
  /** Paystack mode as resolved from the server secret (never the secret itself). */
  paystackMode: 'DISABLED' | 'TEST' | 'LIVE_BLOCKED' | 'LIVE';
  liveChargingEnabled: boolean;
  payshapLive: boolean;
  /** True in the local emulator / sandbox pilot only. */
  sandboxPilot: boolean;
}

export interface MethodEntry {
  id: PaymentMethodId;
  label: string;
  flow: PaymentFlow;
  available: boolean;
  /** TEST means no real money moves. */
  mode: 'LIVE' | 'TEST' | 'SANDBOX' | 'NONE';
  /** Shown to the person. Plain language. */
  explanation: string;
  /** Why it cannot be used right now (only when available is false). */
  unavailableReason: string | null;
  confirmation: string;
}

export interface UseCaseCatalogue {
  useCase: PaymentUseCase;
  currency: 'ZAR';
  states: readonly string[];
  methods: MethodEntry[];
  available: PaymentMethodId[];
  noMethodMessage: string | null;
}

export const PAYMENT_STATES = ['PENDING', 'SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED'] as const;

const card = (env: CatalogueEnv, purposeText: string): MethodEntry => {
  const usable = env.paystackMode === 'TEST' || env.paystackMode === 'LIVE';
  return {
    id: 'CARD_PAYSTACK',
    label: 'Card',
    flow: 'DIGITAL',
    available: usable,
    mode: env.paystackMode === 'LIVE' ? 'LIVE' : env.paystackMode === 'TEST' ? 'TEST' : 'NONE',
    explanation: env.paystackMode === 'TEST' ? `${purposeText} Test mode: no real money is taken.` : purposeText,
    unavailableReason: usable ? null : 'Card payments are not switched on yet.',
    confirmation: 'Confirmed only after our server checks the payment with the card provider. Returning from the payment page alone never counts.',
  };
};

const unavailableEft = (): MethodEntry => ({
  id: 'INSTANT_EFT',
  label: 'Instant EFT',
  flow: 'DIGITAL',
  available: false,
  mode: 'NONE',
  explanation: 'Pay straight from your bank account.',
  unavailableReason: 'Instant EFT is not set up with a payment provider yet, so we do not offer it.',
  confirmation: 'Not applicable.',
});

const payshap = (env: CatalogueEnv): MethodEntry => ({
  id: 'PAYSHAP',
  label: 'PayShap',
  flow: 'DIGITAL',
  available: env.payshapLive,
  mode: env.payshapLive ? 'LIVE' : 'NONE',
  explanation: 'Pay with a PayShap ID or number.',
  unavailableReason: env.payshapLive ? null : 'PayShap is not live yet, so we do not offer it.',
  confirmation: env.payshapLive ? 'Confirmed by the provider before it counts.' : 'Not applicable.',
});

export function buildCatalogue(useCase: PaymentUseCase, env: CatalogueEnv): UseCaseCatalogue {
  const methods: MethodEntry[] = [];
  switch (useCase) {
    case 'RIDE_FARE':
      methods.push(
        {
          id: 'CASH',
          label: 'Cash',
          flow: 'CASH',
          available: true,
          mode: 'NONE',
          explanation: 'Pay your driver in cash at drop-off. The ride only shows as paid once your driver confirms they collected it.',
          unavailableReason: null,
          confirmation: 'Your driver confirms the cash they collected.',
        },
        {
          id: 'ELITE_PAY_WALLET',
          label: 'Elite Pay wallet',
          flow: 'WALLET',
          available: true,
          mode: env.paystackMode === 'LIVE' ? 'LIVE' : 'SANDBOX',
          explanation: 'Pay from the tokens in your Elite Pay wallet. Tokens are reserved when you book and taken when the ride is completed.',
          unavailableReason: null,
          confirmation: 'Taken from your wallet by our server when the ride is completed.',
        },
        card(env, 'Pay the fare with a card.'),
        unavailableEft(),
        payshap(env)
      );
      break;
    case 'ELITE_PAY_TOPUP':
      methods.push(card(env, 'Add tokens to your Elite Pay wallet with a card.'), unavailableEft(), payshap(env));
      break;
    case 'TAXI_SUBSCRIPTION':
    case 'FLEET_SUBSCRIPTION':
      methods.push(
        {
          id: 'STAFF_RECORDED_PAYMENT',
          label: 'Pay Elite Go and send your payment reference',
          flow: 'MANUAL',
          available: true,
          mode: 'NONE',
          explanation: 'Elite Go does not collect membership fees in the app yet. Pay as agreed and staff record your verified payment reference.',
          unavailableReason: null,
          confirmation: 'Staff verify the payment before your membership is marked paid.',
        },
        {
          ...card(env, 'Pay your membership with a card.'),
          available: false,
          mode: env.sandboxPilot ? 'SANDBOX' : 'NONE',
          unavailableReason: env.sandboxPilot
            ? 'Test checkout only (no real money). Real card payment of memberships is not switched on.'
            : 'Card payment of memberships is not switched on yet.',
        },
        unavailableEft()
      );
      break;
    case 'DISC_RENEWAL':
      methods.push({
        id: 'ELITE_PAY_WALLET',
        label: 'Elite Go balance',
        flow: 'WALLET',
        available: true,
        mode: 'NONE',
        explanation: 'The disc fee is taken from your Elite Go driver balance when the disc is issued.',
        unavailableReason: null,
        confirmation: 'Recorded in your balance history with a reference.',
      });
      break;
    case 'COURIER':
      methods.push(
        {
          id: 'CASH',
          label: 'Cash',
          flow: 'CASH',
          available: true,
          mode: 'NONE',
          explanation: 'Pay on collection or delivery as shown when you book.',
          unavailableReason: null,
          confirmation: 'The courier confirms the cash they collected.',
        },
        card(env, 'Pay for the delivery with a card.')
      );
      break;
  }
  const available = methods.filter((m) => m.available).map((m) => m.id);
  return {
    useCase,
    currency: 'ZAR',
    states: PAYMENT_STATES,
    methods,
    available,
    noMethodMessage: available.length === 0 ? 'No payment method is available for this right now. Please try again later or contact support.' : null,
  };
}

export function isPaymentUseCase(v: unknown): v is PaymentUseCase {
  return ['RIDE_FARE', 'ELITE_PAY_TOPUP', 'TAXI_SUBSCRIPTION', 'FLEET_SUBSCRIPTION', 'DISC_RENEWAL', 'COURIER'].includes(String(v));
}

export interface SubscriptionDisclosureInput {
  kind: 'INDEPENDENT' | 'FLEET_VEHICLE';
  vehicleCount: number;
  independentMonthlyCents: number;
  fleetVehicleMonthlyCents: number;
  status: string;
  periodStartMs?: number | null;
  periodEndMs?: number | null;
  method: PaymentMethodId;
}

/**
 * What a person must see BEFORE confirming a membership payment. Memberships are invoiced per period: nothing is
 * charged automatically, and no card is stored for repeat charging.
 */
export function subscriptionDisclosure(i: SubscriptionDisclosureInput) {
  const vehicles = i.kind === 'INDEPENDENT' ? 1 : Math.max(0, Math.floor(i.vehicleCount));
  const perVehicle = i.kind === 'INDEPENDENT' ? i.independentMonthlyCents : i.fleetVehicleMonthlyCents;
  const amountCents = perVehicle * vehicles;
  const start = i.periodStartMs ?? null;
  const end = i.periodEndMs ?? (start ? start + 30 * 86_400_000 : null);
  return {
    amountCents,
    perVehicleCents: perVehicle,
    vehicleCount: vehicles,
    currency: 'ZAR' as const,
    period: 'MONTHLY' as const,
    periodStartMs: start,
    periodEndMs: end,
    nextRenewalMs: end,
    method: i.method,
    status: i.status,
    automaticCharging: false,
    summary:
      `R${(amountCents / 100).toFixed(2)} for one month` +
      (i.kind === 'FLEET_VEHICLE' ? ` (${vehicles} vehicle${vehicles === 1 ? '' : 's'} at R${(perVehicle / 100).toFixed(2)})` : '') +
      '. We will ask you again next month. Nothing is charged automatically and no card is saved for repeat charges.',
  };
}
