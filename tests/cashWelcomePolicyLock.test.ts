import {
  DEFAULT_GROWTH_CONFIG,
  evaluatePassengerBestDiscount,
  isPassengerCashWelcomeActive,
} from '../src/services/growth/growthPolicy';

describe('M29 cash welcome policy lock', () => {
  it('keeps cash welcome configured but inactive by default', () => {
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeCashPercent).toBe(20);
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeCashLimit).toBe(3);
    expect(DEFAULT_GROWTH_CONFIG.cashWelcomePolicyConflictResolved).toBe(false);
    expect(isPassengerCashWelcomeActive(DEFAULT_GROWTH_CONFIG)).toBe(false);
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeCardPercent).toBe(30);
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeCardLimit).toBe(2);
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeElitePayPercent).toBe(50);
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeElitePayLimit).toBe(3);
  });

  it('does not apply cash welcome while policy conflict is unresolved', () => {
    const result = evaluatePassengerBestDiscount({
      originalFareCents: 10_000,
      paymentChannel: 'CASH',
      welcomeCardRemaining: 0,
      welcomeCashRemaining: 3,
      referralRemaining: 0,
      config: { ...DEFAULT_GROWTH_CONFIG },
    });
    expect(result.promoKind).not.toBe('PASSENGER_WELCOME_CASH');
    expect(result.eligible && result.promoKind === 'PASSENGER_WELCOME_CASH').toBe(false);
  });

  it('applies cash welcome only after explicit policy resolution and enablement', () => {
    const cfg = {
      ...DEFAULT_GROWTH_CONFIG,
      cashWelcomePolicyConflictResolved: true,
      passengerWelcomeCashEnabled: true,
    };
    expect(isPassengerCashWelcomeActive(cfg)).toBe(true);
    const result = evaluatePassengerBestDiscount({
      originalFareCents: 10_000,
      paymentChannel: 'CASH',
      welcomeCardRemaining: 0,
      welcomeCashRemaining: 3,
      referralRemaining: 0,
      config: cfg,
    });
    expect(result.promoKind).toBe('PASSENGER_WELCOME_CASH');
    expect(result.eligible).toBe(true);
    expect(result.discountPercent).toBe(20);
    expect(result.finalFareCents).toBeLessThan(result.originalFareCents);
  });
});
