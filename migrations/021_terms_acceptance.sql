-- Proof that the payer accepted the terms of use before paying (kept with the payment, for disputes and chargebacks).
ALTER TABLE payments ADD COLUMN terms_version TEXT;
ALTER TABLE payments ADD COLUMN terms_accepted_at TIMESTAMPTZ;
-- The latest version each user accepted, and when.
ALTER TABLE users ADD COLUMN terms_version TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at TIMESTAMPTZ;
