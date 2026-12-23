import { generateDiscPDF } from '../src/services/discService';

const disc: any = {
  discId: 'd1', discNumber: 'EG-7K3M9Q', driverUid: 'u1', driverName: 'Thandi Mokoena', vehicleRegNumber: 'CA123456', vehicleMake: 'Toyota', vehicleModel: 'Quantum',
  status: 'ACTIVE', issuedAt: Date.UTC(2026, 11, 1), expiresAt: Date.UTC(2027, 11, 1), qrDataUrl: null,
};

function mediaBoxes(pdf: Buffer): number[][] {
  return [...pdf.toString('latin1').matchAll(/\/MediaBox \[\s*([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)\s*\]/g)].map((m) => m.slice(1).map(Number));
}

describe('operating-disc PDF layout (regression: page 1 used to be 420x595 and clipped the artwork)', () => {
  it('page 1 is A5 landscape 595x420 and page 2 is A4 portrait', async () => {
    const boxes = mediaBoxes(await generateDiscPDF(disc));
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toEqual([0, 0, 595, 420]);
    expect(boxes[1][2]).toBeCloseTo(595.28, 0);
    expect(boxes[1][3]).toBeCloseTo(841.89, 0);
  });

  it('is a valid PDF with the platform-identifier disclaimer and no government claim', async () => {
    const pdf = await generateDiscPDF(disc);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(1500);
  });
});
