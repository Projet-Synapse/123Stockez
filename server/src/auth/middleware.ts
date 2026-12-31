import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config.js';
import { verifyAccessToken } from './crypto.js';
import type { AuthService, TokenScope } from './service.js';

export interface AuthContext {
  userId: string;
  email: string;
  role: 'user' | 'admin';
  authKind: 'jwt' | 'api_token';
  appSlug: string | null;
  scopes: string[];
  pathPrefix: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export function createAuthGuard(config: ServerConfig, authService: AuthService) {
  return async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    const queryToken =
      typeof (request.query as Record<string, unknown> | undefined)?.token === 'string'
        ? ((request.query as Record<string, unknown>).token as string)
        : undefined;
    const raw = header?.startsWith('Bearer ') ? header.slice(7).trim() : queryToken;

    if (!raw) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentification requise' });
    }

    if (raw.startsWith('stk_')) {
      const resolved = await authService.authenticateApiToken(raw);
      if (!resolved) {
        return reply
          .code(401)
          .send({ error: 'INVALID_TOKEN', message: 'Jeton applicatif invalide ou révoqué' });
      }
      request.auth = {
        userId: resolved.userId,
        email: resolved.email,
        role: resolved.role,
        authKind: 'api_token',
        appSlug: resolved.appSlug,
        scopes: resolved.scopes,
        pathPrefix: resolved.pathPrefix,
      };
      return;
    }

    try {
      const payload = await verifyAccessToken(raw, config.JWT_SECRET, config.JWT_ISSUER);
      request.auth = {
        userId: payload.sub,
        email: payload.email,
        role: payload.role,
        authKind: 'jwt',
        appSlug: null,
        scopes: ['data:read', 'data:write', 'files:read', 'files:write'],
        pathPrefix: null,
      };
    } catch {
      return reply.code(401).send({ error: 'INVALID_TOKEN', message: 'Jeton expiré ou invalide' });
    }
  };
}

export function assertAppAccess(
  auth: AuthContext,
  appSlug: string,
  requiredScope: TokenScope,
  filePath?: string,
): { ok: true } | { ok: false; statusCode: number; message: string } {
  if (auth.authKind === 'api_token') {
    if (auth.appSlug && auth.appSlug !== appSlug) {
      return { ok: false, statusCode: 403, message: 'Ce jeton est restreint à une autre application' };
    }
    if (!auth.scopes.includes(requiredScope)) {
      return { ok: false, statusCode: 403, message: `Permission manquante: ${requiredScope}` };
    }
    if (auth.pathPrefix && filePath !== undefined) {
      const normalized = filePath.replace(/^\/+/, '');
      const prefix = auth.pathPrefix.replace(/^\/+/, '');
      if (!normalized.startsWith(prefix)) {
        return { ok: false, statusCode: 403, message: 'Accès restreint à un autre préfixe de fichiers' };
      }
    }
  }
  return { ok: true };
}
