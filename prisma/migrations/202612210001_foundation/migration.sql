BEGIN;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "auth";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "checkout";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "inventory";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "product";

-- CreateTable
CREATE TABLE "auth"."users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'CUSTOMER',

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."refresh_sessions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "familyId" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "usedAt" TIMESTAMPTZ,
    "revokedAt" TIMESTAMPTZ,

    CONSTRAINT "refresh_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product"."categories" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product"."products" (
    "id" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "imageUrl" TEXT,
    "price" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "retiredAt" TIMESTAMPTZ,

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory"."stock" (
    "productId" UUID NOT NULL,
    "onHand" INTEGER NOT NULL DEFAULT 0,
    "held" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "stock_pkey" PRIMARY KEY ("productId")
);

-- CreateTable
CREATE TABLE "inventory"."adjustments" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "delta" INTEGER NOT NULL,
    "actorId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory"."reservations" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "state" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "requestDigest" TEXT NOT NULL,

    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory"."reservation_items" (
    "reservationId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "reservation_items_pkey" PRIMARY KEY ("reservationId","productId")
);

-- CreateTable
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

-- CreateTable
CREATE TABLE "checkout"."order_items" (
    "orderId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("orderId","productId")
);

-- CreateTable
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

-- CreateTable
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

-- CreateTable
CREATE TABLE "checkout"."processed_events" (
    "source" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("source","eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "auth"."users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_sessions_digest_key" ON "auth"."refresh_sessions"("digest");

-- CreateIndex
CREATE INDEX "refresh_sessions_familyId_idx" ON "auth"."refresh_sessions"("familyId");

-- CreateIndex
CREATE INDEX "refresh_sessions_expiresAt_idx" ON "auth"."refresh_sessions"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "categories_slug_key" ON "product"."categories"("slug");

-- CreateIndex
CREATE INDEX "products_categoryId_price_id_idx" ON "product"."products"("categoryId", "price", "id");

-- CreateIndex
CREATE UNIQUE INDEX "adjustments_requestKey_key" ON "inventory"."adjustments"("requestKey");

-- CreateIndex
CREATE INDEX "adjustments_productId_createdAt_idx" ON "inventory"."adjustments"("productId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "reservations_orderId_key" ON "inventory"."reservations"("orderId");

-- CreateIndex
CREATE INDEX "reservations_state_expiresAt_idx" ON "inventory"."reservations"("state", "expiresAt");

-- CreateIndex
CREATE INDEX "orders_userId_createdAt_id_idx" ON "checkout"."orders"("userId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_userId_idempotencyKey_key" ON "checkout"."orders"("userId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "payments_mode_providerOrderId_key" ON "checkout"."payments"("mode", "providerOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "payments_mode_providerPaymentId_key" ON "checkout"."payments"("mode", "providerPaymentId");

-- CreateIndex
CREATE INDEX "outbox_events_publishedAt_nextAttempt_idx" ON "checkout"."outbox_events"("publishedAt", "nextAttempt");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_aggregateId_sequence_key" ON "checkout"."outbox_events"("aggregateId", "sequence");

-- AddForeignKey
ALTER TABLE "auth"."refresh_sessions" ADD CONSTRAINT "refresh_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product"."products" ADD CONSTRAINT "products_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "product"."categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory"."adjustments" ADD CONSTRAINT "adjustments_productId_fkey" FOREIGN KEY ("productId") REFERENCES "inventory"."stock"("productId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory"."reservation_items" ADD CONSTRAINT "reservation_items_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "inventory"."reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory"."reservation_items" ADD CONSTRAINT "reservation_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "inventory"."stock"("productId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkout"."order_items" ADD CONSTRAINT "order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "checkout"."orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkout"."payments" ADD CONSTRAINT "payments_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "checkout"."orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE auth.users ADD CHECK (email = lower(trim(email)) AND email <> ''),
    ADD CHECK (role IN ('CUSTOMER', 'ADMIN'));
ALTER TABLE product.products ADD CHECK (price >= 0 AND currency = 'INR');
ALTER TABLE inventory.stock ADD CHECK ("onHand" >= held AND held >= 0);
ALTER TABLE inventory.adjustments ADD CHECK (delta <> 0);
ALTER TABLE inventory.reservation_items ADD CHECK (quantity > 0);
ALTER TABLE checkout.orders ADD CHECK (total >= 0);
ALTER TABLE checkout.order_items ADD CHECK (quantity > 0 AND "unitPrice" >= 0);
ALTER TABLE checkout.payments ADD CHECK (amount >= 0 AND currency = 'INR');

GRANT USAGE ON SCHEMA auth TO fc_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO fc_auth;
GRANT USAGE ON SCHEMA product TO fc_product;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA product TO fc_product;
GRANT USAGE ON SCHEMA inventory TO fc_inventory;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA inventory TO fc_inventory;
GRANT USAGE ON SCHEMA checkout TO fc_checkout;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA checkout TO fc_checkout;

COMMIT;
