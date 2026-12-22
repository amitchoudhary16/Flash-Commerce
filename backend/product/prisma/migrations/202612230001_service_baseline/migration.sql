BEGIN;

CREATE SCHEMA IF NOT EXISTS "product";

CREATE TABLE "product"."categories" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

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

CREATE UNIQUE INDEX "categories_slug_key" ON "product"."categories"("slug");

CREATE INDEX "products_categoryId_price_id_idx" ON "product"."products"("categoryId", "price", "id");

ALTER TABLE "product"."products" ADD CONSTRAINT "products_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "product"."categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE product.products ADD CHECK (price >= 0 AND currency = 'INR');

GRANT USAGE ON SCHEMA product TO fc_product;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA product TO fc_product;

CREATE TABLE "product"."outbox_events" (
    "id" UUID NOT NULL,
    "aggregateId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "nextAttempt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "outbox_events_publishedAt_nextAttempt_idx" ON "product"."outbox_events"("publishedAt", "nextAttempt");
CREATE UNIQUE INDEX "outbox_events_aggregateId_sequence_key" ON "product"."outbox_events"("aggregateId", "sequence");
GRANT SELECT, INSERT, UPDATE ON product.outbox_events TO fc_product;

-- Cover every Product writer, including imports and the existing seed script.
CREATE FUNCTION product.record_creation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO product.outbox_events (id, "aggregateId", sequence, type, payload)
  VALUES (gen_random_uuid(), NEW.id, 1, 'PRODUCT_CREATED', jsonb_build_object('productId', NEW.id));
  RETURN NEW;
END $$;
CREATE TRIGGER product_created AFTER INSERT ON product.products
FOR EACH ROW EXECUTE FUNCTION product.record_creation();

-- Initialize Inventory for products that predate this migration.
INSERT INTO product.outbox_events (id, "aggregateId", sequence, type, payload)
SELECT gen_random_uuid(), id, 1, 'PRODUCT_CREATED', jsonb_build_object('productId', id) FROM product.products;


CREATE TABLE product.cache_version (id integer PRIMARY KEY CHECK(id=1), version uuid NOT NULL);
INSERT INTO product.cache_version VALUES (1,gen_random_uuid());
GRANT SELECT,UPDATE ON product.cache_version TO fc_product;
CREATE FUNCTION product.invalidate_catalogue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE product.cache_version SET version=gen_random_uuid() WHERE id=1;
  RETURN NULL;
END $$;
CREATE TRIGGER products_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON product.products
FOR EACH STATEMENT EXECUTE FUNCTION product.invalidate_catalogue();
CREATE TRIGGER categories_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON product.categories
FOR EACH STATEMENT EXECUTE FUNCTION product.invalidate_catalogue();

COMMIT;
