CREATE FUNCTION checkout.attach_outbox_trace() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent text := nullif(current_setting('flash.traceparent', true), '');
BEGIN
  IF parent IS NOT NULL THEN
    NEW.payload := NEW.payload || jsonb_build_object('_flashTraceparent', parent);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER outbox_trace BEFORE INSERT ON checkout.outbox_events
FOR EACH ROW EXECUTE FUNCTION checkout.attach_outbox_trace();
