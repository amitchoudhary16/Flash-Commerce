BEGIN;

CREATE SCHEMA IF NOT EXISTS "auth";

CREATE TABLE "auth"."users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'CUSTOMER',

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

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

CREATE UNIQUE INDEX "users_email_key" ON "auth"."users"("email");

CREATE UNIQUE INDEX "refresh_sessions_digest_key" ON "auth"."refresh_sessions"("digest");

CREATE INDEX "refresh_sessions_familyId_idx" ON "auth"."refresh_sessions"("familyId");

CREATE INDEX "refresh_sessions_expiresAt_idx" ON "auth"."refresh_sessions"("expiresAt");

ALTER TABLE "auth"."refresh_sessions" ADD CONSTRAINT "refresh_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE auth.users ADD CHECK (email = lower(trim(email)) AND email <> ''),
    ADD CHECK (role IN ('CUSTOMER', 'ADMIN'));

GRANT USAGE ON SCHEMA auth TO fc_auth;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO fc_auth;
COMMIT;
