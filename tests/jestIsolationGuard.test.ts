import {
  assertLoopbackEmulatorHost,
  isFirestoreEmulatorReachable,
  parseEmulatorHost,
} from './helpers/emulatorReachable';

describe('Jest Firebase isolation guard', () => {
  it('accepts only loopback emulator hosts', () => {
    expect(parseEmulatorHost('127.0.0.1:8080')).toEqual({ hostname: '127.0.0.1', port: 8080 });
    expect(parseEmulatorHost('localhost:18080')).toEqual({ hostname: 'localhost', port: 18080 });
    expect(parseEmulatorHost('firestore.googleapis.com:443')).toBeNull();
    expect(parseEmulatorHost('szengo-3c533.firebaseio.com:443')).toBeNull();
    expect(() => assertLoopbackEmulatorHost('10.0.0.8:8080', 'test')).toThrow(/loopback|Refusing/i);
  });

  it('reports unreachable when nothing is listening on the probe port', async () => {
    const previous = process.env.FIRESTORE_EMULATOR_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:1';
    await expect(isFirestoreEmulatorReachable(200)).resolves.toBe(false);
    process.env.FIRESTORE_EMULATOR_HOST = previous;
  });
});
