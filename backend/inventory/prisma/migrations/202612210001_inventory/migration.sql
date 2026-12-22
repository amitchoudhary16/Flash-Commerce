CREATE TABLE "Stock" (
  "productId" uuid PRIMARY KEY,
  "onHand" integer NOT NULL CHECK ("onHand" >= 0)
);
CREATE TABLE "Reservation" (
  id uuid PRIMARY KEY,
  "expiresAt" timestamptz(3) NOT NULL,
  state text NOT NULL DEFAULT 'HELD' CHECK (state IN ('HELD','COMMITTED','CANCELLED'))
);
CREATE TABLE "ReservationLine" (
  "reservationId" uuid NOT NULL REFERENCES "Reservation"(id) ON UPDATE CASCADE,
  "productId" uuid NOT NULL REFERENCES "Stock"("productId") ON UPDATE CASCADE,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY ("reservationId","productId")
);
CREATE INDEX "ReservationLine_productId_idx" ON "ReservationLine" ("productId");
