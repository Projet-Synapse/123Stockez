import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { SignJWT, jwtVerify } from 'jose';

export interface AccessTokenPayload {
  sub: string;
  email: string;
  role: 'user' | 'admin';
  type: 'access';
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generateOpaqueToken(prefix: string): {
  token: string;
  tokenPrefix: string;
  tokenHash: string;
} {
  const raw = randomBytes(32).toString('base64url');
  const token = `${prefix}_${raw}`;
  return {
    token,
    tokenPrefix: token.slice(0, prefix.length + 9),
    tokenHash: sha256Hex(token),
  };
}

export async function signAccessToken(
  payload: Omit<AccessTokenPayload, 'type'>,
  secret: string,
  issuer: string,
  ttlSeconds: number,
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ email: payload.email, role: payload.role, type: 'access' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.sub)
    .setIssuer(issuer)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(key);
}

export async function verifyAccessToken(
  token: string,
  secret: string,
  issuer: string,
): Promise<AccessTokenPayload> {
  const key = new TextEncoder().encode(secret);
  const { payload } = await jwtVerify(token, key, { issuer });
  if (payload.type !== 'access' || typeof payload.sub !== 'string' || typeof payload.email !== 'string') {
    throw new Error('Jeton invalide');
  }
  const role = payload.role === 'admin' ? 'admin' : 'user';
  return { sub: payload.sub, email: payload.email, role, type: 'access' };
}
