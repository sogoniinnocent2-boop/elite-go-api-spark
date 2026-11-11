/**
 * Fails the build/CI when source and compiled offer TTL drift apart.
 * Run after `tsc` (see package.json build:verify).
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const srcIntegrity = fs.readFileSync(
  path.join(root, 'src/services/driverPortalIntegrity.ts'),
  'utf8'
);
const distIntegrity = fs.readFileSync(
  path.join(root, 'dist/services/driverPortalIntegrity.js'),
  'utf8'
);
const srcLifecycle = fs.readFileSync(
  path.join(root, 'src/services/tripLifecycle.ts'),
  'utf8'
);
const distLifecycle = fs.readFileSync(
  path.join(root, 'dist/services/tripLifecycle.js'),
  'utf8'
);

const errors = [];

if (!/DRIVER_OFFER_TTL_MS\s*=\s*90\s*\*\s*1000/.test(srcIntegrity)) {
  errors.push('src driverPortalIntegrity.ts must set DRIVER_OFFER_TTL_MS = 90 * 1000');
}
if (!/DRIVER_OFFER_TTL_MS\s*=\s*90\s*\*\s*1000/.test(distIntegrity)) {
  errors.push('dist driverPortalIntegrity.js must set DRIVER_OFFER_TTL_MS = 90 * 1000 (run npm run build)');
}
if (/DRIVER_OFFER_TTL_MS\s*=\s*15\s*\*\s*1000/.test(distIntegrity)) {
  errors.push('dist still contains stale DRIVER_OFFER_TTL_MS = 15 * 1000');
}
if (!/OFFER_TTL_MS\s*=\s*DRIVER_OFFER_TTL_MS/.test(srcLifecycle)) {
  errors.push('src tripLifecycle.ts must alias OFFER_TTL_MS = DRIVER_OFFER_TTL_MS');
}
if (!/OFFER_TTL_MS\s*=\s*driverPortalIntegrity_1\.DRIVER_OFFER_TTL_MS|OFFER_TTL_MS\s*=\s*[\w.]*DRIVER_OFFER_TTL_MS/.test(distLifecycle)) {
  // tsc emits: exports.OFFER_TTL_MS = driverPortalIntegrity_1.DRIVER_OFFER_TTL_MS;
  if (!/OFFER_TTL_MS\s*=\s*.*DRIVER_OFFER_TTL_MS/.test(distLifecycle)) {
    errors.push('dist tripLifecycle.js must alias OFFER_TTL_MS from DRIVER_OFFER_TTL_MS');
  }
}
if (/OFFER_TTL_MS\s*=\s*15\s*\*\s*1000/.test(distLifecycle)) {
  errors.push('dist tripLifecycle.js still hardcodes OFFER_TTL_MS = 15 * 1000');
}

if (!fs.existsSync(path.join(root, 'dist/services/driverPortalIntegrity.js'))) {
  errors.push('dist/services/driverPortalIntegrity.js missing — run npm run build');
}

if (errors.length) {
  console.error('[verifyOfferTtlConsistency] FAILED:');
  for (const e of errors) console.error(' -', e);
  process.exit(1);
}

console.log('[verifyOfferTtlConsistency] OK — src and dist agree on 90s DRIVER_OFFER_TTL_MS');
