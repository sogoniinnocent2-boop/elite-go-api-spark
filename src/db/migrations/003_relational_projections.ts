export const version = '003_relational_projections';

export const up = `
ALTER TABLE trips ADD COLUMN IF NOT EXISTS pickup_address text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS dropoff_address text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS booking_reference text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS payment_status text;
CREATE INDEX IF NOT EXISTS idx_trips_created ON trips(created_at DESC);

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE safety_incidents ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE system_audit_logs ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE system_audit_logs ADD COLUMN IF NOT EXISTS target text;
ALTER TABLE system_audit_logs ADD COLUMN IF NOT EXISTS outcome text NOT NULL DEFAULT 'RECORDED';
ALTER TABLE saved_places ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE emergency_contacts ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE elite_scan_records ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE trip_messages ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE identity_shield_records ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE elite_play_records ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE ride_fare_quotes ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE payment_records ADD CONSTRAINT payment_records_no_live_collection CHECK (collected_live = false);
ALTER TABLE subscription_records ADD CONSTRAINT subscription_records_billing_off CHECK (billing_activated = false);
ALTER TABLE subscription_records ADD COLUMN IF NOT EXISTS source_id text UNIQUE;
ALTER TABLE subscription_records ADD COLUMN IF NOT EXISTS amount_cents bigint;
ALTER TABLE city_to_city_requests ADD COLUMN IF NOT EXISTS trip_id uuid UNIQUE REFERENCES trips(id);
ALTER TABLE shared_rides ADD CONSTRAINT shared_rides_trip_unique UNIQUE (trip_id);
ALTER TABLE driver_documents ADD CONSTRAINT driver_documents_user_type_unique UNIQUE (user_id, document_type);
ALTER TABLE driver_documents ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE taxi_subscriptions ADD CONSTRAINT taxi_subscriptions_billing_off CHECK (billing_activated = false);

CREATE TABLE dispatch_events (
  source_id text PRIMARY KEY,
  trip_id uuid REFERENCES trips(id),
  driver_user_id uuid REFERENCES users(id),
  outcome text NOT NULL,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_dispatch_events_trip ON dispatch_events(trip_id);
CREATE INDEX idx_trip_events_trip ON trip_events(trip_id, created_at);
CREATE INDEX idx_trip_requests_trip ON trip_requests(trip_id);
CREATE INDEX idx_trip_assignments_trip ON trip_assignments(trip_id);
CREATE INDEX idx_support_tickets_status ON support_tickets(status, created_at DESC);
CREATE INDEX idx_safety_incidents_status ON safety_incidents(status, created_at DESC);
CREATE INDEX idx_system_audit_logs_time ON system_audit_logs(created_at DESC);
CREATE INDEX idx_payment_records_user ON payment_records(user_id, created_at DESC);

CREATE TABLE driver_vehicle_assignments (
  source_id text PRIMARY KEY,
  fleet_owner_id uuid REFERENCES fleet_owners(user_id),
  driver_user_id uuid REFERENCES users(id),
  vehicle_source_id text NOT NULL,
  status text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_dva_fleet ON driver_vehicle_assignments(fleet_owner_id);
CREATE INDEX idx_dva_driver ON driver_vehicle_assignments(driver_user_id);

DO $$
DECLARE tname text;
BEGIN
  FOR tname IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'taxi\\_%' AND tablename NOT IN ('taxi_profiles','taxi_commercial_config') LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN source_id text UNIQUE, ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now()', tname);
  END LOOP;
END $$;

CREATE TABLE projection_failures (
  id bigserial PRIMARY KEY,
  path text NOT NULL,
  error text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION eg_user_id(p_uid text) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT id FROM users WHERE uid = p_uid
$$;

CREATE OR REPLACE FUNCTION eg_num(v jsonb) RETURNS double precision LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(v) = 'number' THEN RETURN (v #>> '{}')::double precision; END IF;
  IF jsonb_typeof(v) = 'string' AND (v #>> '{}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN RETURN (v #>> '{}')::double precision; END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION eg_time(v jsonb) RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE n double precision;
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(v) = 'object' AND v->>'__eg' = 'ts' THEN
    RETURN to_timestamp((v->>'s')::double precision);
  END IF;
  n := eg_num(v);
  IF n IS NULL OR n <= 0 OR n > 1e14 THEN RETURN NULL; END IF;
  IF n > 1e11 THEN RETURN to_timestamp(n / 1000.0); END IF;
  RETURN to_timestamp(n);
END $$;

CREATE OR REPLACE FUNCTION eg_set_role(p_user uuid, p_code text, p_admin boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r uuid;
BEGIN
  SELECT id INTO r FROM roles WHERE code = p_code;
  IF r IS NULL THEN RETURN; END IF;
  DELETE FROM user_roles ur USING roles x
   WHERE ur.user_id = p_user AND ur.role_id = x.id AND x.id <> r
     AND (x.code IN ('SUPER_ADMIN','FOUNDER','FOUNDER_DELEGATE','OPERATIONS_ADMIN','SAFETY_OFFICER','SUPPORT_AGENT','FINANCE_ADMIN','MARKETING_ADMIN')) = p_admin
     AND (p_admin OR x.code IN ('PASSENGER','DRIVER') OR NOT EXISTS (
       SELECT 1 FROM taxi_operators o WHERE o.user_id = p_user));
  INSERT INTO user_roles(user_id, role_id) VALUES (p_user, r) ON CONFLICT DO NOTHING;
END $$;

CREATE OR REPLACE FUNCTION eg_project_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d jsonb;
  c text;
  k text;
  u uuid;
  drv uuid;
  t uuid;
  role_code text;
  parts text[];
  old_status text;
  yr double precision;
  doc_key text;
  doc_val jsonb;
  test_acct boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    c := OLD.collection_path; k := OLD.doc_id;
    BEGIN
      IF c = 'trips' THEN
        UPDATE trips SET status = 'DELETED', updated_at = now() WHERE firestore_id = k;
      ELSIF c = 'admin_users' THEN
        u := eg_user_id(k);
        IF u IS NOT NULL THEN
          DELETE FROM user_roles ur USING roles x WHERE ur.user_id = u AND ur.role_id = x.id
            AND x.code IN ('SUPER_ADMIN','FOUNDER','FOUNDER_DELEGATE','OPERATIONS_ADMIN','SAFETY_OFFICER','SUPPORT_AGENT','FINANCE_ADMIN','MARKETING_ADMIN');
        END IF;
      ELSIF c = 'taxi_commercial_config' THEN DELETE FROM taxi_commercial_config WHERE id = k;
      ELSIF c LIKE 'taxi\\_%' AND to_regclass('public.' || c) IS NOT NULL AND c <> 'taxi_profiles' THEN
        EXECUTE format('DELETE FROM %I WHERE source_id = $1', c) USING k;
      ELSIF c LIKE 'users/%/savedPlaces' THEN DELETE FROM saved_places WHERE source_id = OLD.path;
      ELSIF c LIKE 'users/%/emergencyContacts' THEN DELETE FROM emergency_contacts WHERE source_id = OLD.path;
      ELSIF c LIKE 'user_notifications/%/items' THEN
        DELETE FROM notification_delivery_attempts WHERE notification_id IN (SELECT id FROM notifications WHERE source_id = OLD.path);
        DELETE FROM notifications WHERE source_id = OLD.path;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO projection_failures(path, error) VALUES (OLD.path, SQLERRM);
    END;
    RETURN OLD;
  END IF;

  d := NEW.data; c := NEW.collection_path; k := NEW.doc_id;
  BEGIN
    IF c = 'users' THEN
      u := eg_user_id(k);
      IF u IS NOT NULL THEN
        UPDATE users SET
          display_name = COALESCE(NULLIF(d->>'fullName',''), display_name),
          phone = COALESCE(NULLIF(d->>'phone',''), phone),
          account_status = CASE
            WHEN account_status IN ('DISABLED','DELETED') THEN account_status
            WHEN d->>'accountStatus' = 'SUSPENDED' OR d->>'status' = 'SUSPENDED' THEN 'SUSPENDED'
            ELSE 'ACTIVE' END,
          updated_at = now()
        WHERE id = u;
        role_code := upper(COALESCE(d->>'role',''));
        IF role_code = 'ELITE_DRIVER' THEN role_code := 'DRIVER'; END IF;
        IF role_code IN ('PASSENGER','DRIVER','TAXI_DRIVER','FLEET_OWNER','FLEET_DRIVER') THEN
          PERFORM eg_set_role(u, role_code, false);
        END IF;
        yr := eg_num(d->'vehicleInfo'->'year');
        IF role_code = 'PASSENGER' THEN
          INSERT INTO passenger_profiles(user_id) VALUES (u) ON CONFLICT (user_id) DO UPDATE SET updated_at = now();
        ELSIF role_code = 'DRIVER' THEN
          INSERT INTO driver_profiles(user_id, verification_status, is_online, vehicle_year)
          VALUES (u, COALESCE(d->>'verificationStatus','PENDING'), COALESCE(d->>'isOnline','false') = 'true',
                  CASE WHEN yr BETWEEN 1900 AND 2200 THEN yr::int END)
          ON CONFLICT (user_id) DO UPDATE SET verification_status = EXCLUDED.verification_status,
            is_online = EXCLUDED.is_online, vehicle_year = EXCLUDED.vehicle_year, updated_at = now();
          IF d->'vehicleInfo'->>'registrationNumber' IS NOT NULL THEN
            INSERT INTO vehicles(source_id, owner_user_id, registration, year, status)
            VALUES (NEW.path, u, d->'vehicleInfo'->>'registrationNumber',
                    CASE WHEN yr BETWEEN 1900 AND 2200 THEN yr::int END,
                    COALESCE(d->'vehicleInfo'->>'vehicleApprovalStatus','PENDING'))
            ON CONFLICT (source_id) DO UPDATE SET registration = EXCLUDED.registration, year = EXCLUDED.year, status = EXCLUDED.status;
          END IF;
        ELSIF role_code IN ('TAXI_DRIVER','FLEET_DRIVER') THEN
          INSERT INTO taxi_profiles(user_id, operator_status) VALUES (u, COALESCE(d->>'verificationStatus','PENDING'))
          ON CONFLICT (user_id) DO UPDATE SET operator_status = EXCLUDED.operator_status, updated_at = now();
        ELSIF role_code = 'FLEET_OWNER' THEN
          INSERT INTO fleet_owners(user_id, company_name) VALUES (u, d->>'companyName')
          ON CONFLICT (user_id) DO UPDATE SET company_name = COALESCE(EXCLUDED.company_name, fleet_owners.company_name), updated_at = now();
        END IF;
        IF jsonb_typeof(d->'documentReview') = 'object' THEN
          SELECT staging_test_account INTO test_acct FROM users WHERE id = u;
          FOR doc_key, doc_val IN SELECT * FROM jsonb_each(d->'documentReview') LOOP
            IF jsonb_typeof(doc_val) = 'object' AND doc_val ? 'status' THEN
              INSERT INTO driver_documents(user_id, document_type, storage_key, review_status, legal_verification, staging_test_data)
              VALUES (u, doc_key, doc_val->>'storagePath', doc_val->>'status',
                      doc_val->>'status' = 'APPROVED' AND NOT test_acct, test_acct)
              ON CONFLICT (user_id, document_type) DO UPDATE SET storage_key = EXCLUDED.storage_key,
                review_status = EXCLUDED.review_status, legal_verification = EXCLUDED.legal_verification,
                staging_test_data = EXCLUDED.staging_test_data, updated_at = now();
            END IF;
          END LOOP;
        END IF;
      END IF;

    ELSIF c = 'admin_users' THEN
      u := eg_user_id(k);
      IF u IS NOT NULL AND d->>'role' IS NOT NULL THEN
        INSERT INTO admin_users(user_id, admin_role, founder)
        VALUES (u, d->>'role', d->>'role' IN ('FOUNDER','SUPER_ADMIN'))
        ON CONFLICT (user_id) DO UPDATE SET admin_role = EXCLUDED.admin_role, founder = EXCLUDED.founder;
        IF d->>'isActive' = 'true' AND d->>'status' = 'ACTIVE' THEN
          PERFORM eg_set_role(u, d->>'role', true);
        ELSE
          DELETE FROM user_roles ur USING roles x WHERE ur.user_id = u AND ur.role_id = x.id
            AND x.code IN ('SUPER_ADMIN','FOUNDER','FOUNDER_DELEGATE','OPERATIONS_ADMIN','SAFETY_OFFICER','SUPPORT_AGENT','FINANCE_ADMIN','MARKETING_ADMIN');
        END IF;
      END IF;

    ELSIF c = 'trips' THEN
      u := eg_user_id(d->>'passengerUid');
      IF u IS NOT NULL THEN
        drv := eg_user_id(d->>'driverUid');
        SELECT status INTO old_status FROM trips WHERE firestore_id = k;
        INSERT INTO trips(firestore_id, passenger_user_id, driver_user_id, service_line, status,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, pickup_address, dropoff_address,
          fare_cents, payment_mode, payment_status, booking_reference, scheduled_at, created_at)
        VALUES (k, u, drv, COALESCE(d->>'rideCategory', d->>'rideProduct', 'RIDE'), COALESCE(d->>'status','UNKNOWN'),
          eg_num(d->'pickupLocation'->'latitude'), eg_num(d->'pickupLocation'->'longitude'),
          eg_num(d->'destination'->'latitude'), eg_num(d->'destination'->'longitude'),
          d->'pickupLocation'->>'address', d->'destination'->>'address',
          COALESCE(eg_num(d->'fareEstimateCents'), eg_num(d->'fareEstimate') * 100)::bigint,
          COALESCE(d->>'paymentMethod','CASH'), d->>'paymentStatus', d->>'bookingReference',
          eg_time(d->'scheduledFor'), COALESCE(eg_time(d->'createdAt'), now()))
        ON CONFLICT (firestore_id) DO UPDATE SET driver_user_id = EXCLUDED.driver_user_id, status = EXCLUDED.status,
          service_line = EXCLUDED.service_line, fare_cents = EXCLUDED.fare_cents, payment_status = EXCLUDED.payment_status,
          pickup_lat = EXCLUDED.pickup_lat, pickup_lng = EXCLUDED.pickup_lng, dropoff_lat = EXCLUDED.dropoff_lat,
          dropoff_lng = EXCLUDED.dropoff_lng, pickup_address = EXCLUDED.pickup_address, dropoff_address = EXCLUDED.dropoff_address,
          scheduled_at = EXCLUDED.scheduled_at, updated_at = now()
        RETURNING id INTO t;
        IF old_status IS DISTINCT FROM COALESCE(d->>'status','UNKNOWN') THEN
          INSERT INTO trip_events(trip_id, event_type, payload)
          VALUES (t, COALESCE(d->>'status','UNKNOWN'), jsonb_build_object('from', old_status, 'driverUid', d->>'driverUid'));
          IF old_status IS NULL THEN
            INSERT INTO trip_requests(trip_id, passenger_user_id, status) VALUES (t, u, COALESCE(d->>'status','UNKNOWN'));
          ELSE
            UPDATE trip_requests SET status = COALESCE(d->>'status','UNKNOWN') WHERE trip_id = t;
          END IF;
          IF drv IS NOT NULL AND d->>'status' = 'ACCEPTED' THEN
            INSERT INTO trip_assignments(trip_id, driver_user_id, status) VALUES (t, drv, 'ACCEPTED');
          END IF;
        END IF;
        IF eg_time(d->'scheduledFor') IS NOT NULL THEN
          INSERT INTO scheduled_rides(trip_id, scheduled_at) VALUES (t, eg_time(d->'scheduledFor'))
          ON CONFLICT (trip_id) DO UPDATE SET scheduled_at = EXCLUDED.scheduled_at;
        END IF;
        IF d->>'rideProduct' = 'CITY_TO_CITY' OR d->>'tripCategory' = 'CITY_TO_CITY' THEN
          INSERT INTO city_to_city_requests(trip_id, passenger_user_id, origin_city, destination_city, status)
          VALUES (t, u, COALESCE(d->>'departureCity',''), COALESCE(d->>'destinationCity',''), COALESCE(d->>'status','UNKNOWN'))
          ON CONFLICT (trip_id) DO UPDATE SET status = EXCLUDED.status;
        END IF;
        IF d->>'rideProduct' = 'SHARE' THEN
          INSERT INTO shared_rides(trip_id, status) VALUES (t, COALESCE(d->>'shareStatus', d->>'status', 'UNKNOWN'))
          ON CONFLICT (trip_id) DO UPDATE SET status = EXCLUDED.status;
        END IF;
      END IF;

    ELSIF c = 'driverOfferEvents' THEN
      INSERT INTO dispatch_events(source_id, trip_id, driver_user_id, outcome, history)
      VALUES (k, (SELECT id FROM trips WHERE firestore_id = d->>'tripId'), eg_user_id(d->>'driverUid'),
              COALESCE(d->>'outcome','UNKNOWN'), COALESCE(d->'history','[]'::jsonb))
      ON CONFLICT (source_id) DO UPDATE SET outcome = EXCLUDED.outcome, history = EXCLUDED.history, updated_at = now();

    ELSIF c = 'fareQuotes' THEN
      INSERT INTO ride_fare_quotes(source_id, passenger_user_id, service_line, amount_cents)
      VALUES (k, eg_user_id(d->>'passengerUid'), COALESCE(d->>'selectedCategoryId', d->>'rideProduct','STANDARD'),
              COALESCE(eg_num(d->'selectedFareCents'),0)::bigint)
      ON CONFLICT (source_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents;

    ELSIF c = 'taxi_commercial_config' THEN
      INSERT INTO taxi_commercial_config(id, payload) VALUES (k, d) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload;

    ELSIF c LIKE 'taxi\\_%' AND c <> 'taxi_profiles' AND to_regclass('public.' || c) IS NOT NULL THEN
      EXECUTE format('INSERT INTO %I(source_id, payload) VALUES ($1, $2) ON CONFLICT (source_id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()', c)
        USING k, d;
      IF c = 'taxi_operators' THEN
        u := eg_user_id(k);
        IF u IS NOT NULL THEN
          UPDATE taxi_operators SET user_id = u WHERE source_id = k;
          role_code := CASE d->>'accountKind' WHEN 'FLEET_OWNER' THEN 'FLEET_OWNER' WHEN 'FLEET_DRIVER' THEN 'FLEET_DRIVER'
                         WHEN 'FLEET_DRIVER_APPLICATION' THEN 'FLEET_DRIVER' ELSE 'TAXI_DRIVER' END;
          INSERT INTO user_roles(user_id, role_id) SELECT u, id FROM roles WHERE code = role_code ON CONFLICT DO NOTHING;
          IF role_code = 'FLEET_OWNER' THEN
            INSERT INTO fleet_owners(user_id, company_name) VALUES (u, d->>'businessName')
            ON CONFLICT (user_id) DO UPDATE SET company_name = EXCLUDED.company_name, updated_at = now();
          ELSE
            INSERT INTO taxi_profiles(user_id, operator_status) VALUES (u, COALESCE(d->>'accountStatus','PENDING'))
            ON CONFLICT (user_id) DO UPDATE SET operator_status = EXCLUDED.operator_status, updated_at = now();
            drv := eg_user_id(d->>'sponsoredByFleetId');
            IF drv IS NOT NULL AND EXISTS (SELECT 1 FROM fleet_owners WHERE user_id = drv) THEN
              INSERT INTO fleet_members(fleet_owner_id, user_id, member_role) VALUES (drv, u, 'FLEET_DRIVER') ON CONFLICT DO NOTHING;
            END IF;
          END IF;
        END IF;
      ELSIF c = 'taxi_fleets' THEN
        u := eg_user_id(d->>'ownerUid');
        UPDATE taxi_fleets SET owner_user_id = u WHERE source_id = k;
        IF u IS NOT NULL THEN
          INSERT INTO fleet_owners(user_id, company_name) VALUES (u, d->>'businessName')
          ON CONFLICT (user_id) DO UPDATE SET company_name = EXCLUDED.company_name, updated_at = now();
        END IF;
      ELSIF c = 'taxi_vehicles' THEN
        UPDATE taxi_vehicles SET fleet_id = (SELECT id FROM taxi_fleets WHERE source_id = d->>'fleetId') WHERE source_id = k;
      ELSIF c = 'taxi_bookings' THEN
        UPDATE taxi_bookings SET passenger_user_id = eg_user_id(d->>'passengerUid') WHERE source_id = k;
      ELSIF c = 'taxi_assignments' THEN
        INSERT INTO driver_vehicle_assignments(source_id, fleet_owner_id, driver_user_id, vehicle_source_id, status)
        VALUES (k, (SELECT user_id FROM fleet_owners WHERE user_id = eg_user_id(d->>'ownerUid')), eg_user_id(d->>'driverUid'),
                COALESCE(d->>'vehicleId',''), COALESCE(d->>'status','UNKNOWN'))
        ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status, driver_user_id = EXCLUDED.driver_user_id, updated_at = now();
      ELSIF c = 'taxi_subscriptions' THEN
        INSERT INTO subscription_records(source_id, user_id, product, status, amount_cents, billing_activated)
        VALUES (k, eg_user_id(d->>'uid'), COALESCE(d->>'kind','TAXI'), COALESCE(d->>'status','UNKNOWN'),
                eg_num(d->'amountCents')::bigint, false)
        ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status, amount_cents = EXCLUDED.amount_cents;
      END IF;

    ELSIF c LIKE 'trips/%/messages' THEN
      parts := string_to_array(c, '/');
      SELECT id INTO t FROM trips WHERE firestore_id = parts[2];
      u := eg_user_id(d->>'senderUid');
      IF t IS NOT NULL AND u IS NOT NULL THEN
        INSERT INTO trip_messages(source_id, trip_id, sender_user_id, body) VALUES (NEW.path, t, u, COALESCE(d->>'text',''))
        ON CONFLICT (source_id) DO NOTHING;
      END IF;

    ELSIF c LIKE 'user_notifications/%/items' THEN
      parts := string_to_array(c, '/');
      u := eg_user_id(parts[2]);
      IF u IS NOT NULL THEN
        INSERT INTO notifications(source_id, user_id, title, body, read_at, created_at)
        VALUES (NEW.path, u, COALESCE(d->>'title',''), d->>'body', CASE WHEN d->>'read' = 'true' THEN now() END,
                COALESCE(eg_time(d->'createdAt'), now()))
        ON CONFLICT (source_id) DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body,
          read_at = CASE WHEN EXCLUDED.read_at IS NULL THEN NULL ELSE COALESCE(notifications.read_at, EXCLUDED.read_at) END;
      END IF;

    ELSIF c LIKE 'users/%/savedPlaces' THEN
      parts := string_to_array(c, '/');
      u := eg_user_id(parts[2]);
      IF u IS NOT NULL THEN
        INSERT INTO saved_places(source_id, user_id, label, lat, lng)
        VALUES (NEW.path, u, COALESCE(d->>'title',''), eg_num(d->'latitude'), eg_num(d->'longitude'))
        ON CONFLICT (source_id) DO UPDATE SET label = EXCLUDED.label, lat = EXCLUDED.lat, lng = EXCLUDED.lng;
      END IF;

    ELSIF c LIKE 'users/%/emergencyContacts' THEN
      parts := string_to_array(c, '/');
      u := eg_user_id(parts[2]);
      IF u IS NOT NULL THEN
        INSERT INTO emergency_contacts(source_id, user_id, name, phone)
        VALUES (NEW.path, u, COALESCE(d->>'name',''), COALESCE(d->>'phone',''))
        ON CONFLICT (source_id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone;
      END IF;

    ELSIF c = 'support_cases' THEN
      u := eg_user_id(COALESCE(d->>'reporterUid', d->>'passengerUid', d->>'driverUid'));
      IF u IS NOT NULL THEN
        INSERT INTO support_tickets(source_id, user_id, status, subject)
        VALUES (k, u, COALESCE(d->>'status','OPEN'), d->>'subject')
        ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status, subject = EXCLUDED.subject;
      END IF;

    ELSIF c = 'safety_incidents' THEN
      INSERT INTO safety_incidents(source_id, user_id, trip_id, status)
      VALUES (k, eg_user_id(d->>'passengerUid'), (SELECT id FROM trips WHERE firestore_id = d->>'tripId'), COALESCE(d->>'status','SUBMITTED'))
      ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status;

    ELSIF c = 'admin_audit_logs' THEN
      INSERT INTO system_audit_logs(source_id, actor_user_id, action, target, outcome, detail, created_at)
      VALUES (k, eg_user_id(d->>'adminUid'), COALESCE(d->>'action','UNKNOWN'),
              concat_ws('/', d->>'targetCollection', d->>'targetId'), COALESCE(d->>'outcome','RECORDED'),
              jsonb_build_object('adminUid', d->>'adminUid'), COALESCE(eg_time(d->'timestamp'), now()))
      ON CONFLICT (source_id) DO NOTHING;

    ELSIF c = 'paystack_transactions' THEN
      INSERT INTO payment_records(firestore_id, user_id, provider, status, amount_cents, sandbox, collected_live)
      VALUES (k, eg_user_id(d->>'uid'), COALESCE(d->>'provider','PAYSTACK'), COALESCE(d->>'status','UNKNOWN'),
              COALESCE(eg_num(d->'amountCents'),0)::bigint, true, false)
      ON CONFLICT (firestore_id) DO UPDATE SET status = EXCLUDED.status, amount_cents = EXCLUDED.amount_cents;

    ELSIF c = 'elite_send_deliveries' THEN
      u := eg_user_id(d->>'passengerUid');
      IF u IS NOT NULL THEN
        INSERT INTO courier_requests(firestore_id, sender_user_id, status) VALUES (k, u, COALESCE(d->>'status','UNKNOWN'))
        ON CONFLICT (firestore_id) DO UPDATE SET status = EXCLUDED.status;
      END IF;

    ELSIF c = 'elite_scans' THEN
      u := eg_user_id(d->>'driverUid');
      IF u IS NOT NULL THEN
        INSERT INTO elite_scan_records(source_id, user_id, status) VALUES (k, u, COALESCE(d->>'reviewStatus','SUBMITTED'))
        ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status;
      END IF;

    ELSIF c = 'identity_challenges' THEN
      u := eg_user_id(COALESCE(d->>'driverUid', d->>'uid'));
      IF u IS NOT NULL THEN
        INSERT INTO identity_shield_records(source_id, user_id, status, storage_key)
        VALUES (k, u, COALESCE(d->>'status','UNKNOWN'), d->>'selfiePath')
        ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status, storage_key = EXCLUDED.storage_key;
      END IF;

    ELSIF c = 'elitePlayLedger' THEN
      u := eg_user_id(COALESCE(d->>'uid', d->>'userId'));
      IF u IS NOT NULL THEN
        INSERT INTO elite_play_records(source_id, user_id, record_type, payload)
        VALUES (k, u, COALESCE(d->>'type','LEDGER'), d)
        ON CONFLICT (source_id) DO UPDATE SET payload = EXCLUDED.payload;
      END IF;

    ELSIF c IN ('config','platformConfig') THEN
      INSERT INTO operational_settings(key, value) VALUES (NEW.path, d)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    END IF;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO projection_failures(path, error) VALUES (NEW.path, SQLERRM);
  END;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_eg_project_document
AFTER INSERT OR UPDATE OR DELETE ON app_documents
FOR EACH ROW EXECUTE FUNCTION eg_project_document();
`;
