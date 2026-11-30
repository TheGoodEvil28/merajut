CREATE TABLE partner_demo_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by uuid REFERENCES users ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  participant_digest text UNIQUE,
  participant_closed_at timestamptz,
  pairing_digest text UNIQUE,
  pairing_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 day',
  queued_at timestamptz,
  delivered_at timestamptz,
  accepted_at timestamptz,
  cancelled_at timestamptz,
  CHECK ((pairing_digest IS NULL) = (pairing_expires_at IS NULL)),
  CHECK (participant_digest IS NULL OR pairing_digest IS NULL),
  CHECK (participant_closed_at IS NULL OR participant_digest IS NOT NULL),
  CHECK (delivered_at IS NULL OR queued_at IS NOT NULL),
  CHECK (accepted_at IS NULL OR (delivered_at IS NOT NULL AND participant_digest IS NOT NULL AND cancelled_at IS NULL))
);

CREATE INDEX partner_demo_owner ON partner_demo_contacts(created_by, created_at DESC);
CREATE INDEX partner_demo_expiry ON partner_demo_contacts(expires_at);
CREATE INDEX partner_demo_queue ON partner_demo_contacts(queued_at, id)
  WHERE queued_at IS NOT NULL AND delivered_at IS NULL AND cancelled_at IS NULL;

CREATE TABLE partner_pilot_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pilot_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  business_id uuid REFERENCES businesses ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  phone text NOT NULL CHECK (phone ~ '^[1-9][0-9]{7,14}$'),
  consented_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  code_digest text UNIQUE,
  proof_session_digest text,
  proof_created_at timestamptz,
  proof_expires_at timestamptz,
  proof_received_at timestamptz,
  verified_at timestamptz,
  approved_at timestamptz,
  approved_group_digest text,
  joined_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pilot_id,user_id),
  CHECK (approved_at IS NULL OR (verified_at IS NOT NULL AND approved_group_digest IS NOT NULL)),
  CHECK (joined_at IS NULL OR approved_at IS NOT NULL)
);

CREATE UNIQUE INDEX partner_pilot_verified_phone ON partner_pilot_enrollments(pilot_id,phone)
  WHERE verified_at IS NOT NULL AND withdrawn_at IS NULL;
CREATE INDEX partner_pilot_updated ON partner_pilot_enrollments(updated_at);
