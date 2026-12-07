import { callSessionAuditRecord } from '../src/services/passengerPortalService';

describe('callSessionAuditRecord', () => {
  it('never persists the peer phone number used for direct dial', () => {
    const audit = callSessionAuditRecord({
      tripId: 't1',
      dialMode: 'DIRECT_DIAL' as const,
      proxyNumber: null,
      dialNumber: '+27820000000',
      reason: 'fallback'
    });
    expect(audit).not.toHaveProperty('dialNumber');
    expect(JSON.stringify(audit)).not.toContain('+27820000000');
    expect(audit.dialNumberPresent).toBe(true);
    expect(audit.tripId).toBe('t1');
  });

  it('records absence when no number was available', () => {
    const audit = callSessionAuditRecord({ tripId: 't2', proxyNumber: null, dialNumber: null });
    expect(audit.dialNumberPresent).toBe(false);
  });
});
