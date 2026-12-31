import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import { ALL_SCOPES, AuthError, type AuthService } from './service.js';

const registerBody = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
  displayName: z.string().max(120).optional(),
  deviceName: z.string().max(120).optional(),
});

const loginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(200),
  deviceName: z.string().max(120).optional(),
});

const refreshBody = z.object({
  refreshToken: z.string().min(10),
  deviceName: z.string().max(120).optional(),
});

const createTokenBody = z.object({
  name: z.string().min(1).max(120),
  appSlug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{1,38}$/)
    .nullable()
    .optional(),
  deviceName: z.string().max(120).nullable().optional(),
  scopes: z.array(z.enum(['data:read', 'data:write', 'files:read', 'files:write'])).optional(),
  pathPrefix: z.string().max(255).nullable().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

const googleExchangeBody = z.object({
  code: z.string().min(1),
  codeVerifier: z.string().optional(),
  deviceName: z.string().max(120).optional(),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  authService: AuthService,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  const handleError = (err: unknown, reply: FastifyReply) => {
    if (err instanceof AuthError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
    throw err;
  };

  app.post('/v1/auth/register', async (request, reply) => {
    if (!config.ALLOW_REGISTRATION) {
      return reply
        .code(403)
        .send({ error: 'REGISTRATION_DISABLED', message: 'Création de compte désactivée' });
    }
    const parsed = registerBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    try {
      const session = await authService.register(parsed.data);
      return reply.code(201).send(session);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/auth/login', async (request, reply) => {
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    try {
      const session = await authService.login(parsed.data);
      return reply.send(session);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/auth/refresh', async (request, reply) => {
    const parsed = refreshBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    try {
      const session = await authService.refresh(parsed.data.refreshToken, parsed.data.deviceName);
      return reply.send(session);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/auth/logout', async (request, reply) => {
    const parsed = refreshBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    await authService.logout(parsed.data.refreshToken);
    return reply.code(204).send();
  });

  app.get('/v1/auth/me', { preHandler: requireAuth }, async (request) => {
    return {
      userId: request.auth!.userId,
      email: request.auth!.email,
      role: request.auth!.role,
      authKind: request.auth!.authKind,
      appSlug: request.auth!.appSlug,
      scopes: request.auth!.scopes,
      pathPrefix: request.auth!.pathPrefix,
    };
  });

  app.get('/v1/auth/google/start', async (request, reply) => {
    const q = request.query as { state?: string; code_challenge?: string };
    const state = q.state || 'synapse';
    try {
      const url = authService.getGoogleAuthUrl(state, q.code_challenge);
      return reply.send({ url });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/auth/google/exchange', async (request, reply) => {
    const parsed = googleExchangeBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    try {
      const session = await authService.loginWithGoogleCode(
        parsed.data.code,
        parsed.data.codeVerifier,
        parsed.data.deviceName,
      );
      return reply.send(session);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/auth/tokens', { preHandler: requireAuth }, async (request, reply) => {
    if (request.auth!.authKind !== 'jwt') {
      return reply
        .code(403)
        .send({ error: 'FORBIDDEN', message: 'Une session utilisateur est requise pour créer un jeton' });
    }
    const parsed = createTokenBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const created = await authService.createApiToken({
      userId: request.auth!.userId,
      name: parsed.data.name,
      appSlug: parsed.data.appSlug ?? null,
      deviceName: parsed.data.deviceName ?? null,
      scopes: parsed.data.scopes ?? ALL_SCOPES,
      pathPrefix: parsed.data.pathPrefix ?? null,
      expiresInDays: parsed.data.expiresInDays ?? null,
    });
    return reply.code(201).send(created);
  });

  app.get('/v1/auth/tokens', { preHandler: requireAuth }, async (request) => {
    const tokens = await authService.listApiTokens(request.auth!.userId);
    return { tokens };
  });

  app.delete('/v1/auth/tokens/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const revoked = await authService.revokeApiToken(
      request.auth!.userId,
      id,
      request.auth!.role === 'admin',
    );
    if (!revoked) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Jeton introuvable ou déjà révoqué' });
    }
    return reply.code(204).send();
  });
}
