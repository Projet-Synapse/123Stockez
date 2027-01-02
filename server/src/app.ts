import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAppRoutes } from './apps/routes.js';
import { AppRegistryService } from './apps/service.js';
import { createAuthGuard } from './auth/middleware.js';
import { registerAuthRoutes } from './auth/routes.js';
import { AuthService, type GoogleCodeExchanger } from './auth/service.js';
import { ChangeHub } from './changes/hub.js';
import { registerChangeRoutes } from './changes/routes.js';
import type { ServerConfig } from './config.js';
import { registerDataRoutes } from './data/routes.js';
import type { DbClient } from './db/client.js';
import { createBlobStore, type BlobStore } from './files/blobStore.js';
import { registerFileRoutes } from './files/routes.js';
import { FileService } from './files/service.js';
import { registerShareRoutes } from './shares/routes.js';

export interface BuildServerDeps {
  config: ServerConfig;
  db: DbClient;
  blobs?: BlobStore;
  googleExchanger?: GoogleCodeExchanger;
}

export async function buildServer(deps: BuildServerDeps): Promise<{
  app: FastifyInstance;
  authService: AuthService;
  appRegistry: AppRegistryService;
  fileService: FileService;
  changeHub: ChangeHub;
}> {
  const { config, db } = deps;
  const blobs = deps.blobs ?? createBlobStore(config);
  const startedAt = Date.now();

  const app = Fastify({
    logger:
      config.LOG_LEVEL === 'silent'
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                '*.password',
                '*.refreshToken',
                '*.token',
              ],
              censor: '[REDACTED]',
            },
          },
    bodyLimit: Math.max(config.MAX_DIRECT_UPLOAD_BYTES, config.MAX_CHUNK_BYTES),
  });

  // Support binaire brut pour les téléversements de fichiers et morceaux
  const binaryContentTypes = [
    'application/octet-stream',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'application/pdf',
    'audio/mpeg',
    'audio/ogg',
    'audio/flac',
    'video/mp4',
  ];
  for (const ct of binaryContentTypes) {
    app.addContentTypeParser(ct, { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
  }
  app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('text/markdown', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  const origins =
    config.CORS_ORIGINS === '*'
      ? true
      : config.CORS_ORIGINS.split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  await app.register(cors, { origin: origins, credentials: true });

  if (config.NODE_ENV !== 'test') {
    await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  }

  const authService = new AuthService(db, config, deps.googleExchanger);
  const appRegistry = new AppRegistryService(db);
  const changeHub = new ChangeHub();
  const fileService = new FileService(db, blobs, changeHub);
  const requireAuth = createAuthGuard(config, authService);

  app.get('/health', async (_request, reply) => {
    let dbOk = false;
    try {
      await db.query('SELECT 1');
      dbOk = true;
    } catch {
      dbOk = false;
    }
    const storageOk = await blobs.healthCheck();
    const ok = dbOk && storageOk;
    return reply.code(ok ? 200 : 503).send({
      status: ok ? 'ok' : 'degraded',
      service: '123stockez-server',
      version: '0.1.0',
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      checks: { database: dbOk, storage: storageOk },
    });
  });

  registerAuthRoutes(app, config, authService, requireAuth);
  registerAppRoutes(app, appRegistry, requireAuth);
  registerDataRoutes(app, db, appRegistry, changeHub, requireAuth);
  registerFileRoutes(app, config, appRegistry, fileService, requireAuth);
  registerChangeRoutes(app, db, appRegistry, changeHub, requireAuth);
  registerShareRoutes(app, config, db, appRegistry, fileService, changeHub, requireAuth);

  return { app, authService, appRegistry, fileService, changeHub };
}
