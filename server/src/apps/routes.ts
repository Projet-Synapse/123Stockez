import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppRegistryService } from './service.js';

const createAppBody = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,38}$/),
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  quotaBytes: z.number().int().positive().nullable().optional(),
});

export function registerAppRoutes(
  app: FastifyInstance,
  apps: AppRegistryService,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  app.get('/v1/apps', { preHandler: requireAuth }, async (request) => {
    const all = await apps.list();
    // Si un jeton applicatif est restreint à une appli, ne renvoyer que celle-là.
    const visible =
      request.auth!.authKind === 'api_token' && request.auth!.appSlug
        ? all.filter((a) => a.slug === request.auth!.appSlug)
        : all;
    return {
      apps: visible.map((a) => ({
        ...a,
        apiBasePath: `/v1/apps/${a.slug}`,
      })),
    };
  });

  app.get('/v1/apps/:appSlug', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    if (
      request.auth!.authKind === 'api_token' &&
      request.auth!.appSlug &&
      request.auth!.appSlug !== appSlug
    ) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Accès interdit à cette application' });
    }
    const found = await apps.getBySlug(appSlug);
    if (!found) {
      return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });
    }
    const usage = await apps.getUsageForUser(appSlug, request.auth!.userId);
    return { ...found, apiBasePath: `/v1/apps/${found.slug}`, usage };
  });

  app.post('/v1/apps', { preHandler: requireAuth }, async (request, reply) => {
    if (request.auth!.role !== 'admin') {
      return reply.code(403).send({ error: 'ADMIN_REQUIRED', message: 'Droits administrateur requis' });
    }
    const parsed = createAppBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const existing = await apps.getBySlug(parsed.data.slug);
    if (existing) {
      return reply.code(409).send({ error: 'APP_EXISTS', message: 'Cette application existe déjà' });
    }
    const created = await apps.create(parsed.data);
    return reply.code(201).send({ ...created, apiBasePath: `/v1/apps/${created.slug}` });
  });
}
