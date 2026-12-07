import { assertWithinServiceArea, parseServiceAreaBbox } from '../src/services/serviceArea';

const SA = parseServiceAreaBbox('-35,16,-22,33')!;
const SANDTON = { label: 'Pickup', latitude: -26.1076, longitude: 28.0567 };

describe('service area guard', () => {
  test('unset configuration imposes no restriction', () => {
    expect(parseServiceAreaBbox(undefined)).toBeNull();
    expect(() => assertWithinServiceArea([{ label: 'Pickup', latitude: 51.5, longitude: -0.12 }], null)).not.toThrow();
  });

  test('accepts points inside the box', () => {
    expect(() => assertWithinServiceArea([SANDTON], SA)).not.toThrow();
  });

  test('flags swapped latitude/longitude explicitly', () => {
    expect(() =>
      assertWithinServiceArea([{ label: 'Pickup', latitude: SANDTON.longitude, longitude: SANDTON.latitude }], SA)
    ).toThrow(/appear to be swapped/);
  });

  test('rejects points outside the box', () => {
    expect(() => assertWithinServiceArea([{ label: 'Destination', latitude: 51.5, longitude: -0.12 }], SA)).toThrow(
      /outside the Elite Go service area/
    );
  });

  test('rejects malformed configuration instead of silently ignoring it', () => {
    expect(() => parseServiceAreaBbox('-35,16,-22')).toThrow();
    expect(() => parseServiceAreaBbox('-22,16,-35,33')).toThrow();
  });
});
