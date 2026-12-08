/**
 * SOS is an Elite Go operations incident record.
 * It never contacts the police, an ambulance, or any other emergency service.
 */
export const SOS_INCIDENT_CONFIRMATION =
  'Incident recorded for Elite Go operations. Elite Go does not contact the police or an ambulance. If you are in danger, call 10111 or 112.';

export function sosHonestyFields() {
  return {
    recorded: true,
    emergencyServicesContacted: false as const,
    emergencyDispatch: 'UNAVAILABLE' as const,
    message: SOS_INCIDENT_CONFIRMATION,
    note: SOS_INCIDENT_CONFIRMATION,
  };
}
