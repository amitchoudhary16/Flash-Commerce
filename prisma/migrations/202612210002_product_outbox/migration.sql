CREATE TABLE product.outbox_events (LIKE checkout.outbox_events INCLUDING ALL);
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
