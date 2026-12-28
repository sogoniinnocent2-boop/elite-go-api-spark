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

function resolvePlace(body: any, primary: string, alias: string) {
  const raw = body?.[primary] || body?.[alias] || {};
  const latitude = Number(raw.latitude ?? raw.lat);
  const longitude = Number(raw.longitude ?? raw.lng);
  return {
    address: String(raw.address || raw.label || '').slice(0, 240),
    latitude,
    longitude,
  };
}

function resolveServiceLineFromRequest(req: AuthenticatedRequest): 'ELITE_SEND' | 'ELITE_COURIER' {
  const path = String(req.originalUrl || req.path || '');
  if (path.includes('/elite-send')) return 'ELITE_SEND';
  if (path.includes('/elite-courier')) return 'ELITE_COURIER';
  return req.body?.serviceLine === 'ELITE_SEND' ? 'ELITE_SEND' : 'ELITE_COURIER';
}

export async function createEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    const collection = resolvePlace(req.body, 'collection', 'pickup');
    const delivery = resolvePlace(req.body, 'delivery', 'dropoff');
    if (!Number.isFinite(collection.latitude) || !Number.isFinite(collection.longitude)) {
      throw Object.assign(new Error('INVALID_ARGUMENT: collection/pickup latitude and longitude are required.'), {
        status: 400,
      });
    }
    if (!Number.isFinite(delivery.latitude) || !Number.isFinite(delivery.longitude)) {
      throw Object.assign(new Error('INVALID_ARGUMENT: delivery/dropoff latitude and longitude are required.'), {
        status: 400,
      });
    }
    const sender = req.body.sender || {
      name: String(req.body.senderName || req.user?.name || 'Sender').slice(0, 120),
      phone: String(req.body.senderPhone || '').slice(0, 32),
      collectionInstructions: String(req.body.collectionInstructions || '').slice(0, 400),
    };
    const recipient = req.body.recipient || {
      name: String(req.body.recipientName || '').slice(0, 120),
      phone: String(req.body.recipientPhone || '').slice(0, 32),
      deliveryInstructions: String(req.body.deliveryInstructions || '').slice(0, 400),
    };
    const parcel =
      req.body.parcel ||
      ({
        category: req.body.parcelCategory || req.body.category || 'SMALL',
        description: req.body.parcelDescription || req.body.description || '',
        weightKg: req.body.weightKg,
        fragile: req.body.fragile === true,
        photoRefs: req.body.photoRefs,
      } as Record<string, unknown>);

    const result = await svc.createEliteSend({
      passengerUid: req.uid!,
      serviceLine: resolveServiceLineFromRequest(req),
      collectionWindow: req.body.collectionWindow,
      deliveryWindow: req.body.deliveryWindow,
      sender,
      recipient,
      collection,
      delivery,
      parcel: {
        ...(parcel as any),
        photoRefs: Array.isArray((parcel as any)?.photoRefs)
          ? (parcel as any).photoRefs
          : Array.isArray(req.body.photoRefs)
            ? req.body.photoRefs
            : [],
      },
      prohibitedItemsAccepted:
        req.body.prohibitedItemsAccepted === true || req.body.declarationAccepted === true,
      idempotencyKey: req.body.idempotencyKey,
      paymentMethod: req.body.paymentMethod,
    });
    const { dispatchEliteSendCreated } = await import('../services/emailDispatch');
    dispatchEliteSendCreated(req.uid!, result as Record<string, any>);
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

export async function editMyEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(
      await svc.requestEliteSendEdit(req.params.id, req.uid!, {
        collection: req.body?.collection,
        delivery: req.body?.delivery,
        parcelNotes: req.body?.parcelNotes,
        recipientName: req.body?.recipientName,
        recipientPhone: req.body?.recipientPhone,
        reason: req.body?.reason,
      })
    );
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
    const result = await svc.markCollected(req.params.id, req.uid!);
    const { dispatchEliteSendStatus } = await import('../services/emailDispatch');
    dispatchEliteSendStatus(result as Record<string, any>, 'PARCEL_PICKUP');
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function inTransitEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await svc.markInTransit(req.params.id, req.uid!);
    const { dispatchEliteSendStatus } = await import('../services/emailDispatch');
    dispatchEliteSendStatus(result as Record<string, any>, 'PARCEL_TRACKING');
    res.status(200).json(result);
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
    const result = await svc.completeDelivery(req.params.id, req.uid!, req.body?.proof);
    const { dispatchEliteSendStatus } = await import('../services/emailDispatch');
    dispatchEliteSendStatus(result as Record<string, any>, 'PARCEL_DELIVERY');
    res.status(200).json(result);
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function failEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(
      await svc.failDelivery(
        req.params.id,
        req.uid!,
        String(req.body?.reason || ''),
        req.body?.failCode || req.body?.code
      )
    );
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function requestRedeliveryEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.requestRedelivery(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function requestRefundEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.requestCourierRefund(req.params.id, req.uid!, req.body?.reason));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function confirmRefundEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res
      .status(200)
      .json(await svc.confirmCourierRefund(req.params.id, req.uid!, req.body?.reason));
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function recordConditionEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    const phase = String(req.body?.phase || '').toUpperCase() === 'DELIVERY' ? 'DELIVERY' : 'COLLECTION';
    res.status(200).json(
      await svc.recordParcelCondition(req.params.id, req.uid!, phase, {
        condition: String(req.body?.condition || ''),
        note: req.body?.note,
        photoStoragePath: req.body?.photoStoragePath,
        damageReported: req.body?.damageReported === true,
      })
    );
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function attachEvidenceEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    const role = String(req.body?.asDriver || req.query.asDriver) === 'true' ? 'DRIVER' : 'PASSENGER';
    // Prefer explicit role from route context when present.
    const actorRole =
      (req as any).courierActorRole === 'DRIVER' || (req as any).courierActorRole === 'PASSENGER'
        ? (req as any).courierActorRole
        : role;
    res.status(200).json(
      await svc.attachCourierEvidence(req.params.id, req.uid!, actorRole, {
        type: String(req.body?.type || 'OTHER'),
        storagePath: String(req.body?.storagePath || ''),
        mimeType: req.body?.mimeType,
        byteSize: req.body?.byteSize != null ? Number(req.body.byteSize) : undefined,
      })
    );
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function attachEvidenceAsPassenger(req: AuthenticatedRequest, res: Response) {
  (req as any).courierActorRole = 'PASSENGER';
  return attachEvidenceEliteSend(req, res);
}

export async function attachEvidenceAsDriver(req: AuthenticatedRequest, res: Response) {
  (req as any).courierActorRole = 'DRIVER';
  return attachEvidenceEliteSend(req, res);
}

export async function returnedEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await svc.markReturned(req.params.id, req.uid!));
  } catch (e: any) {
    mapError(e, res);
  }
}

function parseAdminServiceLine(
  raw: unknown,
  defaultLine: 'ELITE_COURIER' | 'ELITE_SEND' | 'ALL'
): 'ELITE_COURIER' | 'ELITE_SEND' | 'ALL' {
  const v = String(raw || '').toUpperCase();
  if (v === 'ALL' || v === 'ELITE_SEND' || v === 'ELITE_COURIER') return v;
  return defaultLine;
}

export async function adminListEliteSend(req: AuthenticatedRequest, res: Response) {
  try {
    const path = String((req as any).originalUrl || req.baseUrl || '');
    const courierRoute = path.includes('elite-courier');
    res.status(200).json(
      await svc.adminListEliteSend({
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        bookingReference:
          typeof req.query.bookingReference === 'string' ? req.query.bookingReference : undefined,
        serviceLine: parseAdminServiceLine(
          req.query.serviceLine,
          courierRoute ? 'ELITE_COURIER' : 'ALL'
        ),
        limit: req.query.limit ? Number(req.query.limit) : 50,
      })
    );
  } catch (e: any) {
    mapError(e, res);
  }
}

export async function adminEliteSendOverview(req: AuthenticatedRequest, res: Response) {
  try {
    const path = String((req as any).originalUrl || req.baseUrl || '');
    const courierRoute = path.includes('elite-courier');
    res.status(200).json(
      await svc.adminEliteSendOverview({
        serviceLine: parseAdminServiceLine(
          req.query.serviceLine,
          courierRoute ? 'ELITE_COURIER' : 'ALL'
        ),
      })
    );
  } catch (e: any) {
    mapError(e, res);
  }
}
