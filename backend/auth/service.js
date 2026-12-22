import { randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { digest, newRefresh, sessionMillis } from './tokens.js';

const profile = { id: true, email: true, name: true, role: true };
const hashOptions = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };

async function newSession(tx, user) {
  const familyId = randomUUID();
  const refresh = newRefresh();
  const expiresAt = new Date(Date.now() + sessionMillis);
  await tx.refreshSession.create({ data: {
    id: familyId, familyId, userId: user.id, digest: digest(refresh), expiresAt
  } });
  return { user, familyId, refresh, expiresAt };
}

export async function register(db, { email, name, password }) {
  const passwordHash = await argon2.hash(password, hashOptions);
  return db.$transaction(async tx => {
    const user = await tx.user.create({ data: { email, name, passwordHash }, select: profile });
    return newSession(tx, user);
  });
}

const dummyHash = argon2.hash(randomUUID(), hashOptions);

export async function login(db, { email, password }) {
  const account = await db.user.findUnique({ where: { email }, select: { ...profile, passwordHash: true } });
  const matches = await argon2.verify(account?.passwordHash ?? await dummyHash, password);
  if (!matches || !account) return null;
  const { passwordHash, ...user } = account;
  return newSession(db, user);
}

export async function changeSession(db, refresh, action) {
  const tokenDigest = digest(refresh);
  return db.$transaction(async tx => {
    const row = await tx.refreshSession.findUnique({ where: { digest: tokenDigest } });
    if (!row) return null;
    // Every generation locks the original row, including concurrent logout and replay.
    await tx.$queryRaw`SELECT id FROM auth.refresh_sessions WHERE id = ${row.familyId}::uuid FOR UPDATE`;
    const current = await tx.refreshSession.findUniqueOrThrow({
      where: { id: row.id }, include: { user: { select: profile } }
    });
    const now = new Date();
    if (current.revokedAt || current.expiresAt <= now) return null;
    if (action === 'logout' || current.usedAt) {
      await tx.refreshSession.updateMany({
        where: { familyId: current.familyId, revokedAt: null }, data: { revokedAt: now }
      });
      return null;
    }

    const nextRefresh = newRefresh();
    await tx.refreshSession.update({ where: { id: current.id }, data: { usedAt: now } });
    await tx.refreshSession.create({ data: {
      familyId: current.familyId, userId: current.userId,
      expiresAt: current.expiresAt, digest: digest(nextRefresh)
    } });
    return { user: current.user, familyId: current.familyId, refresh: nextRefresh, expiresAt: current.expiresAt };
  });
}

export async function activeProfile(db, claims) {
  const session = await db.refreshSession.findFirst({
    where: { id: claims.sid, userId: claims.sub, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { user: { select: profile } }
  });
  return session?.user;
}
