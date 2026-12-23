import { createHmac } from 'crypto';
import {
  verifyPaystackSignature,
  verifyPaystackWebhookRequest,
  resolvePaystackMode,
} from '../src/platform/paystackProvider';

/**
 * Pure semantics for webhook success / fail / cancel / duplicate without Firestore.
 * Mirror paymentWebhookController: a success *claim* still requires Paystack verify API
 * before paid=true is persisted — never trust redirect or unsigned payload alone.
 */

function classifyPaystackEvent(payload: {
  event?: string;
  data?: { status?: string; reference?: string; amount?: number; id?: string };
}): {
  claimsSuccess: boolean;
  requiresProviderVerify: boolean;
  abandoned: boolean;
  failed: boolean;
  pending: boolean;
  reference: string | null;
  eventId: string;
} {
  const event = String(payload.event || '');
  const data = payload.data || {};
  const reference = String(data.reference || '').trim() || null;
  const providerStatus = String(data.status || '').toLowerCase();
  const claimsSuccess = event === 'charge.success' || providerStatus === 'success';
  const abandoned = providerStatus === 'abandoned' || event === 'charge.abandoned';
  const pending =
    !claimsSuccess &&
    !abandoned &&
    (providerStatus === 'pending' || providerStatus === 'ongoing' || providerStatus === 'processing');
  const failed =
    !claimsSuccess && !abandoned && !pending && (providerStatus === 'failed' || event === 'charge.failed');
  const eventId = String(payload.data?.id || `${event}:${reference || 'none'}`);
  return {
    claimsSuccess,
    requiresProviderVerify: claimsSuccess,
    abandoned,
    failed,
    pending,
    reference,
    eventId,
  };
}

describe('paystack webhook semantics', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });

  it('classifies charge.success as success-claim requiring provider verify (not auto-paid)', () => {
    const c = classifyPaystackEvent({
      event: 'charge.success',
      data: { status: 'success', reference: 'EG_1', amount: 15000, id: 'evt_1' },
    });
    expect(c.claimsSuccess).toBe(true);
    expect(c.requiresProviderVerify).toBe(true);
    expect(c.abandoned).toBe(false);
    expect(c.failed).toBe(false);
    expect(c.reference).toBe('EG_1');
  });

  it('classifies abandoned as cancelled path', () => {
    const c = classifyPaystackEvent({
      event: 'charge.abandoned',
      data: { status: 'abandoned', reference: 'EG_2' },
    });
    expect(c.claimsSuccess).toBe(false);
    expect(c.abandoned).toBe(true);
  });

  it('classifies failed charge', () => {
    const c = classifyPaystackEvent({
      event: 'charge.failed',
      data: { status: 'failed', reference: 'EG_3' },
    });
    expect(c.claimsSuccess).toBe(false);
    expect(c.failed).toBe(true);
  });

  it('classifies pending / ongoing', () => {
    const c = classifyPaystackEvent({
      event: 'charge.pending',
      data: { status: 'ongoing', reference: 'EG_P' },
    });
    expect(c.pending).toBe(true);
    expect(c.claimsSuccess).toBe(false);
  });

  it('duplicate event ids are stable for idempotency keys', () => {
    const a = classifyPaystackEvent({
      event: 'charge.success',
      data: { status: 'success', reference: 'EG_DUP', id: 'same' },
    });
    const b = classifyPaystackEvent({
      event: 'charge.success',
      data: { status: 'success', reference: 'EG_DUP', id: 'same' },
    });
    expect(a.eventId).toBe(b.eventId);
  });

  it('rejects unsigned webhook bodies (legacy + unified)', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit';
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
    const body = JSON.stringify({ event: 'charge.success' });
    expect(verifyPaystackSignature(body, undefined).ok).toBe(false);
    expect(verifyPaystackSignature(body, 'nope').ok).toBe(false);
    expect(verifyPaystackWebhookRequest(body, {}).ok).toBe(false);
    const sig = createHmac('sha512', 'sk_test_unit').update(body).digest('hex');
    expect(verifyPaystackSignature(body, sig).ok).toBe(true);
    expect(verifyPaystackWebhookRequest(body, { 'x-paystack-signature': sig }).ok).toBe(true);
  });

  it('never treats sk_live as callable while LIVE gate is false', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_not_for_prod_yet';
    expect(resolvePaystackMode()).toBe('LIVE_BLOCKED');
  });
});
