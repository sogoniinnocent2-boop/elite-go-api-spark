import { tripBookingReference, tripDisplayReference } from '../src/services/tripReference';

describe('trip display reference', () => {
  test('derives EG- plus the first 8 id characters in upper case', () => {
    expect(tripBookingReference('AyaCoBqzQx838XZtA3S2')).toBe('EG-AYACOBQZ');
    expect(tripBookingReference('abc')).toBe('EG-ABC');
  });

  test('stored reference wins and is normalised; blank or missing falls back to the derived one', () => {
    expect(tripDisplayReference(' eg-ayacobqz ', 'AyaCoBqzQx838XZtA3S2')).toBe('EG-AYACOBQZ');
    expect(tripDisplayReference('', 'AyaCoBqzQx838XZtA3S2')).toBe('EG-AYACOBQZ');
    expect(tripDisplayReference(null, 'AyaCoBqzQx838XZtA3S2')).toBe('EG-AYACOBQZ');
    expect(tripDisplayReference(42, 'AyaCoBqzQx838XZtA3S2')).toBe('EG-AYACOBQZ');
  });
});
