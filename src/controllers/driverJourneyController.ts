import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import * as svc from '../services/driverJourneyService';

function mapError(e: any, res: Response) {
  const status = e.status || 500;
  const payload: Record<string, unknown> = { error: e.message || 'Internal error' };
  if (e.code) payload.code = e.code;
  if (e.proposedAgreedPriceZar != null) payload.proposedAgreedPriceZar = e.proposedAgreedPriceZar;
  if (e.publishedTotalZar != null) payload.publishedTotalZar = e.publishedTotalZar;
  if (e.deviationKm != null) payload.deviationKm = e.deviationKm;
  res.status(status).json(payload);
}

export async function createJourney(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(201).json(await svc.createJourney(req.uid!, req.body));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listMyJourneys(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json({ journeys: await svc.listDriverJourneys(req.uid!) });
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function getJourney(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.getJourney(req.params.id));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function updateJourneyStatus(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.updateJourneyStatus(req.uid!, req.params.id, req.body.status));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function duplicateJourney(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(201).json(await svc.duplicateJourneyNextWeek(req.uid!, req.params.id));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function reconfirmJourney(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.reconfirmJourney(req.uid!, req.params.id));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function searchJourneys(req: AuthenticatedRequest, res: Response) {
  try {
    const q = {
      journeyType: req.query.journeyType as string | undefined,
      originLat: req.query.originLat != null ? Number(req.query.originLat) : undefined,
      originLng: req.query.originLng != null ? Number(req.query.originLng) : undefined,
      destLat: req.query.destLat != null ? Number(req.query.destLat) : undefined,
      destLng: req.query.destLng != null ? Number(req.query.destLng) : undefined,
      departureFrom: req.query.departureFrom != null ? Number(req.query.departureFrom) : undefined,
      departureTo: req.query.departureTo != null ? Number(req.query.departureTo) : undefined,
      seatsNeeded: req.query.seatsNeeded != null ? Number(req.query.seatsNeeded) : undefined,
      maxPriceZar: req.query.maxPriceZar != null ? Number(req.query.maxPriceZar) : undefined,
      radiusKm: req.query.radiusKm != null ? Number(req.query.radiusKm) : undefined,
    };
    res.status(200).json(await svc.searchJourneys(q));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function requestSeat(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(201).json(await svc.requestSeatBooking(req.uid!, req.body));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function joinWaitlist(req: AuthenticatedRequest, res: Response) {
  try {
    const journeyId = String(req.params.id || req.body?.journeyId || '');
    const seats = Number(req.body?.seatsRequested || 1);
    res.status(201).json(await svc.joinJourneyWaitlist(req.uid!, journeyId, seats));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function acceptSeat(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.acceptSeatBooking(req.uid!, req.params.id));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function rejectSeat(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.rejectSeatBooking(req.uid!, req.params.id));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function cancelPassengerSeat(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.cancelPassengerBooking(req.uid!, req.params.id, req.body?.reason));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listDriverBookings(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json({ bookings: await svc.listJourneyBookingsForDriver(req.uid!, req.query.journeyId as string) });
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listPassengerBookings(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json({ bookings: await svc.listMySeatBookings(req.uid!) });
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function getPassengerBooking(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.getSeatBooking(req.uid!, req.params.id, 'PASSENGER'));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function getDriverBooking(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.getSeatBooking(req.uid!, req.params.id, 'DRIVER'));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function verifyPickup(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.verifyPickupCode(req.uid!, req.params.id, String(req.body.code || '')));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function verifyDropoff(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.verifyDropoffCode(req.uid!, req.params.id, String(req.body.code || '')));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function adminJourneys(_req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json({ journeys: await svc.adminListJourneys() });
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function adminBookings(_req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json({ bookings: await svc.adminListBookings() });
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function updateJourneyDetails(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.updateJourneyDetails(req.uid!, req.params.id, req.body));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function approveDeviation(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.approveBookingDeviation(req.uid!, req.params.id));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function acceptPriceIncrease(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(
        await svc.acceptJourneyPriceIncrease(
          req.uid!,
          req.params.id,
          Number(req.body.acceptedPricePerSeatZar)
        )
      );
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function runMaintenance(_req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.runEliteRidesMaintenance());
  } catch (e: any) {
    mapError(e, res);
  }
}
