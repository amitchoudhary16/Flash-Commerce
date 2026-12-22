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
