import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import type { DbClient } from '../../src/db/client.js';
import { createTestDb } from '../helpers/testDb.js';

describe('123Stockez server end-to-end', () => {
  let db: DbClient;
  let blobDir: string;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let adminAccess: string;
  let adminRefresh: string;
  let userBAccess: string;

  beforeAll(async () => {
    blobDir = await mkdtemp(join(tmpdir(), 'stockez-blobs-'));
    const created = await createTestDb();
    db = created.db;

    const config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      JWT_SECRET: 'integration-test-jwt-secret-at-least-32-chars!!',
      STORAGE_BACKEND: 'local',
      STORAGE_LOCAL_DIR: blobDir,
      ALLOW_REGISTRATION: 'true',
    });

    server = await buildServer({
      config,
      db,
      googleExchanger: async (code) => ({
        sub: `google-sub-${code}`,
        email: `${code}@gmail.example`,
        name: 'Utilisateur Google',
      }),
    });
    await server.app.ready();
  });

  afterAll(async () => {
    await server?.app.close();
    await db?.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  it('responds healthy on GET /health', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.checks).toEqual({ database: true, storage: true });
  });

  it('handles register, login, refresh rotation + reuse detection, and Google OAuth', async () => {
    // 1er utilisateur = admin automatiquement
    const regA = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'marianne@synapse.local', password: 'PasswordSolide123!', displayName: 'Marianne' },
    });
    expect(regA.statusCode).toBe(201);
    const bodyA = regA.json();
    expect(bodyA.user.role).toBe('admin');
    adminAccess = bodyA.accessToken;
    adminRefresh = bodyA.refreshToken;

    // 2e utilisateur = rôle user
    const regB = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'invite@synapse.local', password: 'PasswordInvite123!' },
    });
    expect(regB.statusCode).toBe(201);
    expect(regB.json().user.role).toBe('user');
    userBAccess = regB.json().accessToken;

    // Rotation du refresh token
    const refreshed = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: adminRefresh },
    });
    expect(refreshed.statusCode).toBe(200);
    const newRefresh = refreshed.json().refreshToken;
    expect(newRefresh).not.toBe(adminRefresh);

    // Réutilisation de l'ancien refresh token -> rejet + révocation de la famille
    const reused = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: adminRefresh },
    });
    expect(reused.statusCode).toBe(401);
    expect(reused.json().error).toBe('REFRESH_REUSED');

    const afterReuse = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: newRefresh },
    });
    expect(afterReuse.statusCode).toBe(401);

    // Google OAuth exchange
    const gRes = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/google/exchange',
      payload: { code: 'marianne-google', deviceName: 'Galaxy A13' },
    });
    expect(gRes.statusCode).toBe(200);
    expect(gRes.json().user.email).toBe('marianne-google@gmail.example');
  });

  it('registers the 6 Synapse apps + 2 custom apps with isolated Postgres schemas', async () => {
    await server.appRegistry.seedSynapseDefaults();

    // Non-admin refusé
    const forbidden = await server.app.inject({
      method: 'POST',
      url: '/v1/apps',
      headers: { authorization: `Bearer ${userBAccess}` },
      payload: { slug: 'projet7', name: 'Projet 7' },
    });
    expect(forbidden.statusCode).toBe(403);

    // Admin crée projet7 et projet8
    for (const p of [
      { slug: 'projet7', name: 'Projet 7' },
      { slug: 'projet8', name: 'Projet 8' },
    ]) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/v1/apps',
        headers: { authorization: `Bearer ${adminAccess}` },
        payload: p,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().apiBasePath).toBe(`/v1/apps/${p.slug}`);
    }

    const list = await server.app.inject({
      method: 'GET',
      url: '/v1/apps',
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().apps.length).toBe(8);
  });

  it('enforces per-user data isolation, JSONB filtering, optimistic locking, and soft delete', async () => {
    const put1 = await server.app.inject({
      method: 'PUT',
      url: '/v1/apps/123creez/data/canvases/canvas-1',
      headers: { authorization: `Bearer ${adminAccess}` },
      payload: { data: { name: 'Paysage', folderId: 'f1', width: 1024 } },
    });
    expect(put1.statusCode).toBe(201);
    expect(put1.json().version).toBe(1);

    // Conflit de version optimiste
    const conflict = await server.app.inject({
      method: 'PUT',
      url: '/v1/apps/123creez/data/canvases/canvas-1',
      headers: { authorization: `Bearer ${adminAccess}` },
      payload: { data: { name: 'Autre' }, expectedVersion: 99 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().currentVersion).toBe(1);

    // Patch réussi
    const patched = await server.app.inject({
      method: 'PATCH',
      url: '/v1/apps/123creez/data/canvases/canvas-1',
      headers: { authorization: `Bearer ${adminAccess}` },
      payload: { patch: { width: 2048 }, expectedVersion: 1 },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().version).toBe(2);
    expect(patched.json().data.width).toBe(2048);

    // Filtre JSONB
    const filtered = await server.app.inject({
      method: 'GET',
      url: '/v1/apps/123creez/data/canvases?filter=' + encodeURIComponent(JSON.stringify({ folderId: 'f1' })),
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().items.length).toBe(1);

    // Isolation stricte : user B ne voit PAS les données de Marianne
    const userBGet = await server.app.inject({
      method: 'GET',
      url: '/v1/apps/123creez/data/canvases/canvas-1',
      headers: { authorization: `Bearer ${userBAccess}` },
    });
    expect(userBGet.statusCode).toBe(404);

    // Soft-delete
    const del = await server.app.inject({
      method: 'DELETE',
      url: '/v1/apps/123creez/data/canvases/canvas-1?expectedVersion=2',
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().deleted).toBe(true);
  });

  it('supports direct upload, chunked resumable upload, move, trash/restore, and scoped Murphy token', async () => {
    // 1. Envoi direct
    const content = Buffer.from('# Chapitre 1\nIl était une fois…', 'utf8');
    const up = await server.app.inject({
      method: 'PUT',
      url: '/v1/apps/123ecriture/files/content?path=' + encodeURIComponent('WORLDBUILDING/chap1.md'),
      headers: { authorization: `Bearer ${adminAccess}`, 'content-type': 'text/markdown' },
      payload: content,
    });
    expect(up.statusCode).toBe(201);
    const file = up.json();
    expect(file.sha256).toBe(createHash('sha256').update(content).digest('hex'));

    // Téléchargement
    const dl = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/123ecriture/files/${file.id}/content`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload.equals(content)).toBe(true);

    // Isolation utilisateur B
    const dlB = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/123ecriture/files/${file.id}/content`,
      headers: { authorization: `Bearer ${userBAccess}` },
    });
    expect(dlB.statusCode).toBe(404);

    // 2. Jeton applicatif restreint pour Murphy : lecture seule sur WORLDBUILDING/
    const tokRes = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/tokens',
      headers: { authorization: `Bearer ${adminAccess}` },
      payload: {
        name: 'Murphy lecture coffre',
        appSlug: '123ecriture',
        scopes: ['files:read'],
        pathPrefix: 'WORLDBUILDING/',
      },
    });
    expect(tokRes.statusCode).toBe(201);
    const murphyToken = tokRes.json().token as string;
    const murphyTokenId = tokRes.json().id as string;

    // Murphy peut lire WORLDBUILDING/chap1.md
    const murphyRead = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/123ecriture/files/${file.id}/content`,
      headers: { authorization: `Bearer ${murphyToken}` },
    });
    expect(murphyRead.statusCode).toBe(200);

    // Murphy ne peut PAS écrire ni accéder à une autre appli
    const murphyWrite = await server.app.inject({
      method: 'PUT',
      url: '/v1/apps/123ecriture/files/content?path=WORLDBUILDING/hack.md',
      headers: { authorization: `Bearer ${murphyToken}`, 'content-type': 'text/plain' },
      payload: Buffer.from('nope'),
    });
    expect(murphyWrite.statusCode).toBe(403);

    const murphyOtherApp = await server.app.inject({
      method: 'GET',
      url: '/v1/apps/123promptez/files',
      headers: { authorization: `Bearer ${murphyToken}` },
    });
    expect(murphyOtherApp.statusCode).toBe(403);

    // Révocation immédiate du jeton Murphy
    const revoke = await server.app.inject({
      method: 'DELETE',
      url: `/v1/auth/tokens/${murphyTokenId}`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(revoke.statusCode).toBe(204);
    const murphyAfterRevoke = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/123ecriture/files/${file.id}/content`,
      headers: { authorization: `Bearer ${murphyToken}` },
    });
    expect(murphyAfterRevoke.statusCode).toBe(401);

    // 3. Déplacement (conserve le même ID) + corbeille + restauration
    const moved = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/123ecriture/files/${file.id}/move`,
      headers: { authorization: `Bearer ${adminAccess}` },
      payload: { newPath: 'WORLDBUILDING/archive/chap1.md', expectedVersion: 1 },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().id).toBe(file.id);
    expect(moved.json().path).toBe('WORLDBUILDING/archive/chap1.md');

    const trashed = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/123ecriture/files/${file.id}`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(trashed.statusCode).toBe(200);
    expect(trashed.json().trashedAt).toBeTruthy();

    const restored = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/123ecriture/files/${file.id}/restore`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().trashedAt).toBeNull();

    // 4. Envoi reprenable par morceaux (3 morceaux) + vérification SHA-256
    const bigData = Buffer.concat([
      Buffer.alloc(2048, 0x41),
      Buffer.alloc(2048, 0x42),
      Buffer.alloc(512, 0x43),
    ]);
    const expectedSha = createHash('sha256').update(bigData).digest('hex');

    const init = await server.app.inject({
      method: 'POST',
      url: '/v1/apps/123stockez/uploads',
      headers: { authorization: `Bearer ${adminAccess}` },
      payload: {
        path: 'devices/galaxy-a13/DCIM/photo-001.jpg',
        contentType: 'image/jpeg',
        totalSize: bigData.byteLength,
        chunkSize: 2048,
        expectedSha256: expectedSha,
        deviceId: 'galaxy-a13',
      },
    });
    expect(init.statusCode).toBe(201);
    const { uploadId, totalChunks } = init.json();
    expect(totalChunks).toBe(3);

    for (let i = 0; i < totalChunks; i++) {
      const slice = bigData.subarray(i * 2048, Math.min(bigData.byteLength, (i + 1) * 2048));
      const ch = await server.app.inject({
        method: 'PUT',
        url: `/v1/apps/123stockez/uploads/${uploadId}/chunks/${i}`,
        headers: { authorization: `Bearer ${adminAccess}`, 'content-type': 'application/octet-stream' },
        payload: slice,
      });
      expect(ch.statusCode).toBe(200);
    }

    const status = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/123stockez/uploads/${uploadId}`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(status.json().receivedChunks).toEqual([0, 1, 2]);

    const done = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/123stockez/uploads/${uploadId}/complete`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(done.statusCode).toBe(201);
    expect(done.json().sha256).toBe(expectedSha);
    expect(done.json().sizeBytes).toBe(bigData.byteLength);
  });

  it('tracks incremental change feed cursor for offline sync', async () => {
    const feed1 = await server.app.inject({
      method: 'GET',
      url: '/v1/apps/123ecriture/changes?since=0',
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(feed1.statusCode).toBe(200);
    const { events, nextCursor } = feed1.json();
    expect(events.length).toBeGreaterThanOrEqual(4); // upsert, move, trash, restore
    expect(events.map((e: { op: string }) => e.op)).toEqual(['upsert', 'move', 'trash', 'restore']);

    const feed2 = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/123ecriture/changes?since=${nextCursor}`,
      headers: { authorization: `Bearer ${adminAccess}` },
    });
    expect(feed2.json().events.length).toBe(0);
  });
  it('works end-to-end over real HTTP with @synapse/stockez SDK including live SSE changes', async () => {
    const { createStockezClient } = await import('../../../packages/sdk/dist/index.js');
    const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
    const client = createStockezClient({
      baseUrl: address,
      appSlug: '123promptez',
      getToken: () => adminAccess,
    });

    const health = await client.health();
    expect(health.status).toBe('ok');

    // Abonnement temps réel SSE
    const received: Array<{ entityId: string; op: string }> = [];
    const unsubscribe = client.changes.subscribe(0, (ev) => {
      received.push({ entityId: ev.entityId, op: ev.op });
    });

    // Petite attente pour ouvrir le flux SSE, puis écriture via le SDK
    await new Promise((r) => setTimeout(r, 80));
    const saved = await client.data('workspaces').upsert('ws-1', { title: 'Mon espace' });
    expect(saved.version).toBe(1);

    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    unsubscribe();

    expect(received.some((e) => e.entityId === 'ws-1' && e.op === 'upsert')).toBe(true);
  });
});
