ALTER TABLE partner_demo_contacts
  ADD COLUMN business_id uuid REFERENCES businesses ON DELETE CASCADE,
  ADD CHECK (business_id IS NULL OR created_by IS NOT NULL);

CREATE INDEX partner_demo_business ON partner_demo_contacts(business_id, created_by)
  WHERE business_id IS NOT NULL;
