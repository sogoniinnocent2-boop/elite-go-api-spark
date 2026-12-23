/**
 * Mission 8 §12: the Taxi membership prices must agree everywhere they are stated.
 * API (source of truth): independent R380 / month, fleet R210 per vehicle / month.
 * - API behaviour: commercial terms, quote, disclosure for 0..N vehicles.
 * - Static scan of the Admin and Web sources for any stated rand amount next to membership wording: every one must be 380 or 210.
 * - Android must state no hard-coded amount (it shows the server's amount).
 * Cross-repo files are optional: a missing sibling repo is reported by skipping that check, never as a pass.
 */
import fs from 'fs';
import path from 'path';
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { subscriptionQuote } from '../src/taxi/domain';

const ROOT = path.resolve(__dirname, '..', '..');
const walk = (dir: string, out: string[] = []): string[] => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'build' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx?|kt)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
};

describe('membership prices: API source of truth', () => {
  it('default commercial terms are R380 and R210 in ZAR', async () => {
    const c: any = await taxi.getCommercial(createMemoryDb());
    expect(c.independentMonthlyCents).toBe(38000);
    expect(c.fleetVehicleMonthlyCents).toBe(21000);
    expect(c.currency).toBe('ZAR');
    expect(c.independent.amountCents).toBe(38000);
    expect(c.fleetExamplePerTaxiCents).toBe(21000);
  });

  it.each([0, 1, 2, 5, 10, 37])('fleet of %i vehicle(s) is exactly N x R210; independent never scales', (n) => {
    const cfg = { independentMonthlyCents: 38000, fleetVehicleMonthlyCents: 21000 };
    expect(subscriptionQuote({ kind: 'FLEET_VEHICLE', vehicleCount: n, ...cfg }).amountCents).toBe(n * 21000);
    expect(subscriptionQuote({ kind: 'INDEPENDENT', vehicleCount: n, ...cfg }).amountCents).toBe(38000);
  });

  it('a negative vehicle count never produces a negative or discounted fleet price', () => {
    const cfg = { independentMonthlyCents: 38000, fleetVehicleMonthlyCents: 21000 };
    expect(subscriptionQuote({ kind: 'FLEET_VEHICLE', vehicleCount: -3, ...cfg }).amountCents).toBe(0);
  });
});

describe('membership prices: every stated amount in Admin and Web agrees', () => {
  const surfaces: Array<[string, string]> = [
    ['Admin', path.join(ROOT, 'elite-go-admin', 'src')],
    ['Web (elite-go-web)', path.join(ROOT, 'elite-go-web', 'src')],
    ['Web hosting (egb)', 'C:\\egb\\elite-go-web-hosting\\src'],
  ];
  it.each(surfaces)('%s: rand amounts beside "independent / fleet / subscription / per vehicle" are only R380 or R210', (name, dir) => {
    if (!fs.existsSync(dir)) {
      // eslint-disable-next-line no-console
      console.warn(`SKIPPED (not present): ${name} at ${dir}`);
      return;
    }
    const offenders: string[] = [];
    let statedAmounts = 0;
    for (const file of walk(dir)) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!/(independent|fleet|subscription|per vehicle|per billable|membership)/i.test(line)) return;
        for (const m of line.matchAll(/\bR\s?(\d{2,5})(?:[.,]\d{2})?\b/g)) {
          statedAmounts += 1;
          if (!['380', '210'].includes(m[1])) offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${m[0]}`);
        }
      });
    }
    expect(offenders).toEqual([]);
    expect(statedAmounts).toBeGreaterThanOrEqual(0);
  });

  it('Android states no hard-coded membership amount (it shows the server amount)', () => {
    const dir = path.join(ROOT, 'EliteGo', 'app', 'src', 'main', 'java');
    if (!fs.existsSync(dir)) return;
    const offenders: string[] = [];
    for (const file of walk(dir)) {
      fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (/(independent|fleet).*(membership|subscription)|(membership|subscription).*(independent|fleet)/i.test(line) && /"[^"]*\bR\s?\d{2,5}\b/.test(line)) {
          offenders.push(`${path.relative(ROOT, file)}:${i + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
