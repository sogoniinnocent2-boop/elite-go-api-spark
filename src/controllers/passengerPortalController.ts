import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import * as portal from '../services/passengerPortalService';
import { CANCEL_REASON_CODES } from '../services/passengerPortalService';

function mapErr(error: any, res: Response) {
  const msg = String(error?.message || 'Request failed.');
  const status =
    typeof error?.status === 'number'
      ? error.status
      : msg.includes('NOT_FOUND') || msg.includes('not found')
        ? 404
        : msg.includes('PERMISSION') || msg.includes('ownership') || msg.includes('suspended')
          ? 403
          : msg.includes('INVALID') || msg.includes('required') || msg.includes('must')
            ? 400
            : msg.includes('Too many')
              ? 429
              : 400;
  res.status(status).json({ error: msg.replace(/^[A-Z_]+:\s*/, '') });
}

export async function providers(req: AuthenticatedRequest, res: Response) {
  res.status(200).json(portal.getProviderStatus());
}

export async function listTrips(req: AuthenticatedRequest, res: Response) {
  try {
    const limitRaw = Number(req.query?.limit ?? 20);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 20;
    const trips = await portal.listPassengerTrips(req.uid!, limit);
    res.status(200).json({ trips });
  } catch (e: any) {
    mapErr(e, res);
  }
}

/**
 * Privacy-preserving nearby eligible drivers for Ride Now map markers.
 * Authenticated passengers only; never returns driver PII or Firebase uids.
 */
export async function nearbyDrivers(req: AuthenticatedRequest, res: Response) {
  try {
    const { listNearbyEligibleDrivers } = await import('../services/nearbyDriversService');
    const lat = Number(req.query.lat ?? req.query.latitude);
    const lng = Number(req.query.lng ?? req.query.longitude);
    const radiusKm = req.query.radiusKm != null ? Number(req.query.radiusKm) : undefined;
    const category = req.query.category != null ? String(req.query.category) : null;
    const result = await listNearbyEligibleDrivers({
      latitude: lat,
      longitude: lng,
      radiusKm,
      category,
    });
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function fareQuote(req: AuthenticatedRequest, res: Response) {
  try {
    const quote = await portal.quoteFare(req.uid!, {
      pickup: req.body.pickup,
      destination: req.body.destination,
      distanceKm: req.body.distanceKm,
      routeIsEstimated: req.body.routeIsEstimated === true,
      selectedCategory: req.body.selectedCategory,
      stops: req.body.stops,
      passengerCount: req.body.passengerCount,
      scheduledAt: req.body.scheduledAt,
      rideProduct: req.body.rideProduct,
      promoCode: req.body.promoCode,
      paymentMethod: req.body.paymentMethod,
      paymentProvider: req.body.paymentProvider,
      paymentOption: req.body.paymentOption,
    });
    res.status(201).json(quote);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function driverCard(req: AuthenticatedRequest, res: Response) {
  try {
    const card = await portal.getPublicDriverCard(req.uid!, String(req.params.tripId || ''));
    res.status(200).json(card);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function pinCentre(req: AuthenticatedRequest, res: Response) {
  try {
    const pin = await portal.getPickupPinCentre(req.uid!, String(req.params.tripId || ''));
    res.status(200).json(pin);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function cancelReasons(_req: AuthenticatedRequest, res: Response) {
  res.status(200).json({ reasons: CANCEL_REASON_CODES });
}

export async function verifyContactStart(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.requestContactVerification(req.uid!, String(req.params.contactId || ''));
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function verifyContactConfirm(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.confirmContactVerification(
      req.uid!,
      String(req.params.contactId || ''),
      String(req.body.code || ''),
      req.body.consentToNotify === true
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function maskedCall(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.createMaskedCallSession(req.uid!, String(req.body.tripId || ''));
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function safetyCheckIn(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.submitSafetyCheckIn(req.uid!, {
      tripId: String(req.body.tripId || ''),
      feelingSafe: req.body.feelingSafe === true,
      note: req.body.note,
      latitude: req.body.latitude,
      longitude: req.body.longitude
    });
    res.status(201).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function rewards(req: AuthenticatedRequest, res: Response) {
  try {
    const wallet = await portal.getOrCreateRewardsWallet(req.uid!);
    res.status(200).json(wallet);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function membership(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await portal.getMembership(req.uid!));
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function promotions(req: AuthenticatedRequest, res: Response) {
  try {
    const [catalogue, account] = await Promise.all([
      portal.listPromotions(req.uid!),
      import('../services/passengerPromotionsService').then((m) => m.listAccountPromotions(req.uid!)),
    ]);
    res.status(200).json({ promotions: catalogue, account });
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function accountPromotions(req: AuthenticatedRequest, res: Response) {
  try {
    const account = await import('../services/passengerPromotionsService').then((m) =>
      m.listAccountPromotions(req.uid!)
    );
    res.status(200).json(account);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function savePromoCode(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await import('../services/passengerPromotionsService').then((m) =>
      m.addPromoCodeToAccount(req.uid!, req.body?.code ?? req.body?.promoCode)
    );
    res.status(result.alreadySaved ? 200 : 201).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function removeSavedPromoCode(req: AuthenticatedRequest, res: Response) {
  try {
    await import('../services/passengerPromotionsService').then((m) =>
      m.removePromoCodeFromAccount(req.uid!, String(req.params.promotionId || ''))
    );
    res.status(200).json({ removed: true });
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function validateVoucher(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(
      await portal.validateVoucher(
        req.uid!,
        String(req.body.code || ''),
        typeof req.body.fareCents === 'number' ? req.body.fareCents : undefined,
        typeof req.body.rideCategory === 'string' ? req.body.rideCategory : undefined,
        typeof req.body.rideProduct === 'string' ? req.body.rideProduct : undefined,
        req.body.pickup && Number.isFinite(req.body.pickup.latitude) && Number.isFinite(req.body.pickup.longitude)
          ? { latitude: req.body.pickup.latitude, longitude: req.body.pickup.longitude }
          : undefined
      )
    );
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function rateTrip(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.submitTripRating(req.uid!, {
      tripId: String(req.body.tripId || ''),
      rating: Number(req.body.rating),
      compliments: req.body.compliments,
      improvements: req.body.improvements,
      comment: req.body.comment,
      otherFeedback: req.body.otherFeedback
    });
    res.status(201).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function insights(req: AuthenticatedRequest, res: Response) {
  try {
    const limitRaw = req.query.limit != null ? Number(req.query.limit) : undefined;
    const sinceRaw = req.query.sinceCreatedAt != null ? Number(req.query.sinceCreatedAt) : undefined;
    const beforeRaw = req.query.beforeCreatedAt != null ? Number(req.query.beforeCreatedAt) : undefined;
    const beforeTripId =
      typeof req.query.beforeTripId === 'string' ? req.query.beforeTripId : undefined;
    res.status(200).json(
      await portal.getJourneyInsights(req.uid!, {
        limit: Number.isFinite(limitRaw as number) ? (limitRaw as number) : undefined,
        sinceCreatedAt: Number.isFinite(sinceRaw as number) ? (sinceRaw as number) : null,
        beforeCreatedAt: Number.isFinite(beforeRaw as number) ? (beforeRaw as number) : null,
        beforeTripId: beforeTripId || null,
      })
    );
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function getPreferences(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await portal.getPassengerPreferences(req.uid!));
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function putPreferences(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await portal.updatePassengerPreferences(req.uid!, req.body || {}));
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function createSupport(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.createSupportCase(req.uid!, {
      subject: String(req.body.subject || ''),
      category: String(req.body.category || 'GENERAL'),
      message: String(req.body.message || ''),
      tripId: req.body.tripId,
      sourceContext: req.body.sourceContext ? String(req.body.sourceContext) : 'PASSENGER_SUPPORT',
      idempotencyKey: req.body.idempotencyKey
        ? String(req.body.idempotencyKey)
        : req.header('Idempotency-Key') || undefined,
    });
    res.status(201).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** POST /passenger/vehicle-defects — structured vehicle condition report. */
export async function reportVehicleDefect(req: AuthenticatedRequest, res: Response) {
  try {
    const { reportVehicleDefect: report } = await import('../services/vehicleDefectReportService');
    const result = await report({
      passengerUid: req.uid!,
      tripId: req.body.tripId ? String(req.body.tripId) : undefined,
      defectType: String(req.body.defectType || ''),
      description: String(req.body.description || ''),
      photoPaths: Array.isArray(req.body.photoPaths) ? req.body.photoPaths.map(String) : undefined,
      idempotencyKey: req.body.idempotencyKey
        ? String(req.body.idempotencyKey)
        : req.header('Idempotency-Key') || undefined,
    });
    res.status(201).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function listSafetyCategories(_req: AuthenticatedRequest, res: Response) {
  try {
    const { listSafetyReportCategoriesPayload } = await import('../safety/safetyReportCategories');
    res.status(200).json(listSafetyReportCategoriesPayload());
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function listSupport(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json({ cases: await portal.listSupportCases(req.uid!) });
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function followUpSupport(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.addSupportCaseFollowUp(
      req.uid!,
      String(req.params.caseId || ''),
      String(req.body?.message || ''),
      req.body?.idempotencyKey ? String(req.body.idempotencyKey) : req.header('Idempotency-Key') || undefined
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function assistant(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await portal.runPersonalAssistant(req.uid!, String(req.body.prompt || '')));
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function suggestions(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(await portal.getSuggestions(req.uid!));
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function pickupIntelligence(req: AuthenticatedRequest, res: Response) {
  try {
    res.status(200).json(
      await portal.getPickupIntelligence(req.uid!, {
        address: req.body?.address,
        latitude: req.body?.latitude,
        longitude: req.body?.longitude,
        pickupNotes: req.body?.pickupNotes,
        confirmed: req.body?.confirmed === true
      })
    );
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function profilePhoto(req: AuthenticatedRequest, res: Response) {
  try {
    const result = await portal.confirmPassengerProfilePhoto(req.uid!, {
      storagePath: String(req.body?.storagePath || ''),
      mimeType: req.body?.mimeType ? String(req.body.mimeType) : undefined,
      byteSize: typeof req.body?.byteSize === 'number' ? req.body.byteSize : undefined
    });
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** Authenticated binary stream of assigned driver selfie / vehicle photo. */
export async function driverMedia(req: AuthenticatedRequest, res: Response) {
  try {
    const kindRaw = String(req.query.kind || 'selfie').toLowerCase();
    const kind = kindRaw === 'vehicle' ? 'vehicle' : 'selfie';
    const { loadDriverMediaBytes } = await import('../services/driverPublicMedia');
    const media = await loadDriverMediaBytes(req.uid!, String(req.params.tripId || ''), kind);
    res.setHeader('Content-Type', media.contentType);
    res.setHeader('Cache-Control', 'private, max-age=120');
    res.status(200).send(media.bytes);
  } catch (e: any) {
    mapErr(e, res);
  }
}
