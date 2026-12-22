ALTER TABLE checkout.payments
 ADD COLUMN "reconcileAt" timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN "reconcileAttempts" integer NOT NULL DEFAULT 0,
 ADD COLUMN "reconcileLease" uuid,
 ADD COLUMN "refundId" text;
CREATE INDEX payments_reconcile_due ON checkout.payments ("reconcileAt") WHERE mode = 'razorpay';
