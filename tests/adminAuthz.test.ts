import { isRoleAllowed } from '../src/middleware/authorization';
import { TAXI_ADMIN_CASH_ROLES, TAXI_ADMIN_REVIEW_ROLES } from '../src/taxi/identity';

describe('admin authorisation gates', () => {
  it('lets SAFETY_OFFICER review taxi operators and blocks cash', () => {
    expect(isRoleAllowed('SAFETY_OFFICER', [...TAXI_ADMIN_REVIEW_ROLES])).toBe(true);
    expect(isRoleAllowed('SAFETY_OFFICER', [...TAXI_ADMIN_CASH_ROLES])).toBe(false);
  });

  it('lets FINANCE_ADMIN read cash and blocks operator review', () => {
    expect(isRoleAllowed('FINANCE_ADMIN', [...TAXI_ADMIN_CASH_ROLES])).toBe(true);
    expect(isRoleAllowed('FINANCE_ADMIN', [...TAXI_ADMIN_REVIEW_ROLES])).toBe(false);
  });

  it('lets OPERATIONS_ADMIN do both review and cash', () => {
    expect(isRoleAllowed('OPERATIONS_ADMIN', [...TAXI_ADMIN_REVIEW_ROLES])).toBe(true);
    expect(isRoleAllowed('OPERATIONS_ADMIN', [...TAXI_ADMIN_CASH_ROLES])).toBe(true);
  });

  it('lets SUPER_ADMIN through any gate', () => {
    expect(isRoleAllowed('SUPER_ADMIN', ['FINANCE_ADMIN'])).toBe(true);
    expect(isRoleAllowed('SUPER_ADMIN', ['SAFETY_OFFICER'])).toBe(true);
  });

  it('lets FOUNDER through staff gates but not SUPER_ADMIN-only ones, and does not widen FOUNDER_DELEGATE', () => {
    expect(isRoleAllowed('FOUNDER', [...TAXI_ADMIN_REVIEW_ROLES])).toBe(true);
    expect(isRoleAllowed('FOUNDER', [...TAXI_ADMIN_CASH_ROLES])).toBe(true);
    expect(isRoleAllowed('FOUNDER', ['SUPER_ADMIN'])).toBe(false);
    expect(isRoleAllowed('FOUNDER', ['SUPER_ADMIN', 'FOUNDER'])).toBe(true);
    expect(isRoleAllowed('FOUNDER_DELEGATE', [...TAXI_ADMIN_CASH_ROLES])).toBe(false);
  });

  it('rejects a missing or inactive-shaped role string', () => {
    expect(isRoleAllowed(undefined, [...TAXI_ADMIN_REVIEW_ROLES])).toBe(false);
    expect(isRoleAllowed('', [...TAXI_ADMIN_CASH_ROLES])).toBe(false);
    expect(isRoleAllowed('SUPPORT_AGENT', [...TAXI_ADMIN_CASH_ROLES])).toBe(false);
  });
});
