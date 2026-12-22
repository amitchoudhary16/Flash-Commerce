ALTER TABLE public.outbox_events
  ADD COLUMN "leaseToken" UUID,
  ADD COLUMN "leaseExpiresAt" TIMESTAMPTZ,
  ADD COLUMN "relayFailures" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX outbox_active_lease_idx ON public.outbox_events ("leaseToken")
  WHERE "leaseToken" IS NOT NULL;
