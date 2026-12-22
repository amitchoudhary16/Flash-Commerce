CREATE TABLE outbox_events (
  id uuid PRIMARY KEY, "aggregateId" uuid NOT NULL, sequence integer NOT NULL,
  type text NOT NULL, payload jsonb NOT NULL, "nextAttempt" timestamptz NOT NULL DEFAULT now(),
  "publishedAt" timestamptz, UNIQUE ("aggregateId", sequence)
);
CREATE INDEX ON outbox_events ("publishedAt","nextAttempt");
CREATE TABLE processed_events (
  source text NOT NULL, "eventId" text NOT NULL, "receivedAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source,"eventId")
);
ALTER TABLE "Reservation" DROP CONSTRAINT "Reservation_state_check";
ALTER TABLE "Reservation" ADD CHECK (state IN ('HELD','COMMITTED','CANCELLED','EXPIRED'));

-- Derive events from the very same transaction as each stock transition.
CREATE FUNCTION record_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.state = OLD.state THEN RETURN NEW; END IF;
  kind := CASE NEW.state WHEN 'HELD' THEN 'STOCK_RESERVED' WHEN 'EXPIRED' THEN 'RESERVATION_EXPIRED'
          WHEN 'COMMITTED' THEN 'STOCK_COMMITTED' END;
  IF kind IS NOT NULL THEN
    INSERT INTO outbox_events (id,"aggregateId",sequence,type,payload)
    VALUES (gen_random_uuid(), NEW.id, CASE WHEN NEW.state='HELD' THEN 1 ELSE 2 END,
            kind,jsonb_build_object('expiresAt',NEW."expiresAt"));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_transition AFTER INSERT OR UPDATE OF state ON "Reservation"
FOR EACH ROW EXECUTE FUNCTION record_reservation();
CREATE INDEX ON "Reservation" ("expiresAt") WHERE state='HELD';
