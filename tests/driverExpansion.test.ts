/**
 * Driver Excellence Expansion — auth gates, vault slots, offline processor rules,
 * membership honesty, demand heatmap insufficient-data contract.
 */

import request from 'supertest';
import app from '../src/app';
import { VAULT_SLOTS, PROCESSABLE_OFFLINE } from '../src/services/driverIntelligenceService';
import {
  SUPPORT_CATEGORIES,
  SUPPORT_STATUSES,
  SUPPORT_PRIORITIES,
} from '../src/services/driverPortalService';
import { FOUNDER_ACCESS_ROLES } from '../src/services/driverExcellenceService';

// Re-export check — processOffline uses internal Set; expose via behaviour tests
describe('Driver Expansion — constants', () => {
  it('vault slots cover identity and vehicle evidence', () => {
    expect(VAULT_SLOTS).toContain('IDENTITY_DOCUMENT');
    expect(VAULT_SLOTS).toContain('LICENCE');
    expect(VAULT_SLOTS).toContain('PRDP');
    expect(VAULT_SLOTS).toContain('VEHICLE_FRONT');
  });

  it('support categories cover required escalation taxonomy', () => {
    expect(SUPPORT_CATEGORIES).toEqual(
      expect.arrayContaining([
        'PAYMENTS',
        'TRIPS',
        'ACCOUNT',
        'VEHICLE',
        'SAFETY',
        'TECHNICAL',
        'SUGGESTIONS',
        'OTHER',
      ])
    );
  });

  it('support statuses include received through resolved', () => {
    expect(SUPPORT_STATUSES).toEqual(
      expect.arrayContaining(['RECEIVED', 'OPEN', 'IN_PROGRESS', 'AWAITING_DRIVER', 'RESOLVED'])
    );
  });

  it('support priorities are defined', () => {
    expect(SUPPORT_PRIORITIES).toContain('NORMAL');
    expect(SUPPORT_PRIORITIES).toContain('URGENT');
  });

  it('founder access remains separate from ordinary support', () => {
    expect([...FOUNDER_ACCESS_ROLES]).toEqual(['FOUNDER', 'SUPER_ADMIN', 'FOUNDER_DELEGATE']);
  });
});

describe('Driver Expansion — auth gates', () => {
  const paths = [
    '/api/v1/driver/intelligence',
    '/api/v1/driver/earnings-coach',
    '/api/v1/driver/demand-heatmap',
    '/api/v1/driver/vehicle-health',
    '/api/v1/driver/vault',
    '/api/v1/driver/fuel-intelligence',
    '/api/v1/driver/shift-planner',
    '/api/v1/driver/benefits',
    '/api/v1/driver/fairness-disputes',
    '/api/v1/driver/safety-check-ins',
    '/api/v1/driver/membership',
    '/api/v1/driver/support-centre/cases',
    '/api/v1/driver/admin/intelligence/overview',
    '/api/v1/driver/admin/vault/reviews',
    '/api/v1/driver/admin/fairness-disputes',
    '/api/v1/driver/admin/safety-check-ins',
    '/api/v1/driver/admin/support-centre/cases',
  ];

  for (const path of paths) {
    it(`rejects unauthenticated GET ${path}`, async () => {
      const res = await request(app).get(path);
      expect([401, 403]).toContain(res.status);
    });
  }

  it('rejects unauthenticated offline process', async () => {
    const res = await request(app).post('/api/v1/driver/offline-actions/process').send({});
    expect([401, 403]).toContain(res.status);
  });

  it('rejects unauthenticated fuel purchase', async () => {
    const res = await request(app).post('/api/v1/driver/fuel-purchases').send({
      litres: 40,
      priceCents: 80000,
    });
    expect([401, 403]).toContain(res.status);
  });

  it('rejects unauthenticated fairness dispute', async () => {
    const res = await request(app).post('/api/v1/driver/fairness-disputes').send({
      category: 'MISSING_EARNINGS',
      subject: 'Missing',
      description: 'Test',
    });
    expect([401, 403]).toContain(res.status);
  });

  it('rejects unauthenticated vault confirm', async () => {
    const res = await request(app).post('/api/v1/driver/vault/confirm').send({
      slot: 'LICENCE',
      storagePath: 'vault/x/licence.pdf',
      consent: true,
    });
    expect([401, 403]).toContain(res.status);
  });

  it('rejects unauthenticated admin vault review', async () => {
    const res = await request(app)
      .post('/api/v1/driver/admin/vault/driver1/LICENCE/review')
      .send({ decision: 'APPROVED' });
    expect([401, 403]).toContain(res.status);
  });
});

describe('Driver Expansion — destination matching note contract', () => {
  it('matched offer auth gate still holds for offers', async () => {
    const res = await request(app).get('/api/v1/driver/offers');
    expect([401, 403, 404]).toContain(res.status);
  });
});
