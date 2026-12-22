BEGIN;

CREATE SCHEMA IF NOT EXISTS "checkout";

CREATE TABLE "checkout"."orders" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "cartVersion" TEXT NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "checkout"."order_items" (
    "orderId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("orderId","productId")
);

CREATE TABLE "checkout"."payments" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "mode" TEXT NOT NULL,
    "providerOrderId" TEXT,
    "providerPaymentId" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" TEXT NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "checkout"."outbox_events" (
    "id" UUID NOT NULL,
    "aggregateId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "nextAttempt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "checkout"."processed_events" (
    "source" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("source","eventId")
);

CREATE INDEX "orders_userId_createdAt_id_idx" ON "checkout"."orders"("userId", "createdAt", "id");

CREATE UNIQUE INDEX "orders_userId_idempotencyKey_key" ON "checkout"."orders"("userId", "idempotencyKey");

CREATE UNIQUE INDEX "payments_mode_providerOrderId_key" ON "checkout"."payments"("mode", "providerOrderId");

CREATE UNIQUE INDEX "payments_mode_providerPaymentId_key" ON "checkout"."payments"("mode", "providerPaymentId");

CREATE INDEX "outbox_events_publishedAt_nextAttempt_idx" ON "checkout"."outbox_events"("publishedAt", "nextAttempt");

CREATE UNIQUE INDEX "outbox_events_aggregateId_sequence_key" ON "checkout"."outbox_events"("aggregateId", "sequence");

ALTER TABLE "checkout"."order_items" ADD CONSTRAINT "order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "checkout"."orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "checkout"."payments" ADD CONSTRAINT "payments_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "checkout"."orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE checkout.orders ADD CHECK (total >= 0);

ALTER TABLE checkout.order_items ADD CHECK (quantity > 0 AND "unitPrice" >= 0);

ALTER TABLE checkout.payments ADD CHECK (amount >= 0 AND currency = 'INR');

GRANT USAGE ON SCHEMA checkout TO fc_checkout;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA checkout TO fc_checkout;

ALTER TABLE checkout.payments
 ADD COLUMN "reconcileAt" timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN "reconcileAttempts" integer NOT NULL DEFAULT 0,
 ADD COLUMN "reconcileLease" uuid,
 ADD COLUMN "refundId" text;
CREATE INDEX payments_reconcile_due ON checkout.payments ("reconcileAt") WHERE mode = 'razorpay';

COMMIT;
