import fs from 'fs';
import path from 'path';
import { DRIVER_OFFER_TTL_MS } from '../src/services/driverPortalIntegrity';
import { OFFER_TTL_MS } from '../src/services/tripLifecycle';

describe('Build consistency — offer TTL (src vs dist)', () => {
  const root = path.join(__dirname, '..');

  it('source runtime constants agree on 90 seconds',
    () => {
      expect(DRIVER_OFFER_TTL_MS).toBe(90_000);
      expect(OFFER_TTL_MS).toBe(DRIVER_OFFER_TTL_MS);
    }
  );

  it('compiled dist matches the 90s TTL and does not keep the stale 15s value',
    () => {
      const distIntegrity = path.join(root, 'dist/services/driverPortalIntegrity.js');
      const distLifecycle = path.join(root, 'dist/services/tripLifecycle.js');
      expect(fs.existsSync(distIntegrity)).toBe(true);
      expect(fs.existsSync(distLifecycle)).toBe(true);

      const integrityJs = fs.readFileSync(distIntegrity, 'utf8');
      const lifecycleJs = fs.readFileSync(distLifecycle, 'utf8');

      expect(integrityJs).toMatch(/DRIVER_OFFER_TTL_MS\s*=\s*90\s*\*\s*1000/);
      expect(integrityJs).not.toMatch(/DRIVER_OFFER_TTL_MS\s*=\s*15\s*\*\s*1000/);
      expect(lifecycleJs).toMatch(/OFFER_TTL_MS\s*=\s*.*DRIVER_OFFER_TTL_MS/);
      expect(lifecycleJs).not.toMatch(/OFFER_TTL_MS\s*=\s*15\s*\*\s*1000/);
    }
  );
});
