import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';

export const accessSeconds = 600;
export const sessionMillis = 7 * 24 * 60 * 60 * 1000;
export const newRefresh = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const csrfFor = refresh => digest('flash-commerce-csrf:' + refresh);

export function accessTokens(privateKey) {
  const publicKey = createPublicKey(privateKey);
  const issuer = 'flash-commerce-auth';
  const audience = 'flash-commerce-api';
  return {
    sign(user, familyId, csrf) {
      return new SignJWT({ sid: familyId, role: user.role, csrf })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
        .setIssuer(issuer).setAudience(audience).setSubject(user.id)
        .setJti(randomUUID()).setIssuedAt().setExpirationTime(`${accessSeconds}s`).sign(privateKey);
    },
    async verify(token) {
      const { payload } = await jwtVerify(token, publicKey, {
        issuer, audience, algorithms: ['EdDSA'], requiredClaims: ['exp', 'sub', 'sid']
      });
      return payload;
    }
  };
}
