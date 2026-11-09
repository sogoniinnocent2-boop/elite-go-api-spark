import { Response, Request } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import * as svc from '../services/eliteSendService';

function mapError(error: any, res: Response) {
  const msg = String(error?.message || 'Internal error');
  const status =
    typeof error?.status === 'number'
      ? error.status
      : msg.startsWith('INVALID_ARGUMENT')
        ? 400
        : msg.startsWith('PERMISSION_DENIED')
          ? 403
          : msg.startsWith('NOT_FOUND')
            ? 404
            : msg.startsWith('FAILED_PRECONDITION')
              ? 409
              : 500;
  res.status(status).json({
    error: msg,
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    ...(Array.isArray(error?.reasons) ? { reasons: error.reasons } : {}),
  });
}

export async function createEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.createEliteSend({
      passengerUid: req.uid!,
      serviceLine: req.body.serviceLine === 'ELITE_SEND' ? 'ELITE_SEND' : 'ELITE_COURIER',
      collectionWindow: req.body.collectionWindow,
      deliveryWindow: req.body.deliveryWindow,
      sender: req.body.sender,
      recipient: req.body.recipient,
      collection: req.body.collection,
      delivery: req.body.delivery,
      parcel: {
        ...(req.body.parcel || {}),
        photoRefs: Array.isArray(req.body.parcel?.photoRefs)
          ? req.body.parcel.photoRefs
          : Array.isArray(req.body.photoRefs)
            ? req.body.photoRefs
            : [],
      },
      prohibitedItemsAccepted: req.body.prohibitedItemsAccepted === true,
      idempotencyKey: req.body.idempotencyKey,
    });
    res.status(201).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listMyEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.listPassengerEliteSend(req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function getMyEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.getEliteSendForActor(req.params.id, req.uid!, 'PASSENGER'));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function cancelMyEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.cancelEliteSend(req.params.id, req.uid!, req.body?.reason));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function requestReturnEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.requestReturn(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listEliteSendOffers(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.listEliteSendOffers(req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function listDriverActiveEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.listDriverActiveEliteSend(req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function trackEliteCourier(req: Request, res: Response) {
  try {
    res.status(200).json(await svc.trackEliteCourier(String(req.params.token || '')));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function acceptEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.acceptEliteSend(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function declineEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.declineEliteSend(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function arrivingEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.markDriverArriving(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function verifyCollection(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.verifyCollectionPin(req.params.id, req.uid!, String(req.body?.pin || '')));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function collectedEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.markCollected(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function inTransitEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.markInTransit(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function arrivedEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.markArrivedAtDestination(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function verifyDelivery(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.verifyDeliveryPin(req.params.id, req.uid!, String(req.body?.pin || '')));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function completeEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.completeDelivery(req.params.id, req.uid!, req.body?.proof));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function failEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.failDelivery(req.params.id, req.uid!, String(req.body?.reason || '')));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function returnedEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.markReturned(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function adminListEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(
      await svc.adminListEliteSend({
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        bookingReference:
          typeof req.query.bookingReference === 'string' ? req.query.bookingReference : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 50,
      })
    );
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function adminEliteSendOverview(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.adminEliteSendOverview());
  } catch (e: any) {
    mapError(e, res);
  }
}
