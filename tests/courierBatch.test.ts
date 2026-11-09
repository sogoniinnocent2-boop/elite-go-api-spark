import { assessCourierBatch, CourierStop } from '../src/services/courierBatch';

const rust = { latitude: -25.67, longitude: 27.24 };
const boit = { latitude: -25.62, longitude: 27.15 };
const jhb = { latitude: -26.2, longitude: 28.04 };

function stop(collection: typeof rust, delivery: typeof rust, category = 'SMALL', weightKg = 1): CourierStop {
  return { collection, delivery, category, weightKg };
}

describe('courier batch compatibility', () => {
  it('allows a nearby second parcel and rejects a distant one', () => {
    const first = stop(boit, rust);
    const nearby = stop(
      { latitude: -25.63, longitude: 27.16 },
      { latitude: -25.66, longitude: 27.25 }
    );
    const far = stop(boit, jhb);
    expect(assessCourierBatch([first], nearby).compatible).toBe(true);
    expect(assessCourierBatch([first], far).reason).toBe('ROUTE_INCOMPATIBLE');
  });

  it('rejects a fifth parcel and an overweight add', () => {
    const base = stop(boit, rust);
    expect(assessCourierBatch([base, base, base, base], base).reason).toBe('PARCEL_LIMIT');
    expect(assessCourierBatch([stop(boit, rust, 'LARGE', 20)], stop(boit, rust, 'MEDIUM', 10)).reason).toBe(
      'WEIGHT_LIMIT'
    );
  });
});
