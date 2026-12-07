import { requestClosedRecipients } from '../src/services/tripLifecycle';

describe('requestClosedRecipients', () => {
  it('excludes the assigned driver, who gets the specific cancellation notice', () => {
    expect(requestClosedRecipients(['driverA', 'driverB'], 'driverA')).toEqual(['driverB']);
  });

  it('notifies every offered driver when nobody was assigned', () => {
    expect(requestClosedRecipients(['driverA', 'driverB'], null)).toEqual(['driverA', 'driverB']);
  });

  it('ignores duplicates and malformed entries', () => {
    expect(requestClosedRecipients(['driverB', 'driverB', '', 7, null], 'driverA')).toEqual(['driverB']);
    expect(requestClosedRecipients(undefined, 'driverA')).toEqual([]);
  });
});
