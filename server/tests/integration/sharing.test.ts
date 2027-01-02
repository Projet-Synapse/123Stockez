import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import type { DbClient } from '../../src/db/client.js';
import { createTestDb } from '../helpers/testDb.js';

const APP = '123ecriture';

interface User {
  id: string;
  token: string;
  email: string;
}

describe('Espaces partagés entre utilisateurs', () => {
  let db: DbClient;
  let blobDir: string;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let owner: User;
  let editor: User;
  let viewer: User;
  let stranger: User;
  let leaver: User;
  let spaceId: string;
  let sharedFileId: string;
  let privateFileId: string;

  const auth = (u: User | string) => ({ authorization: `Bearer ${typeof u === 'string' ? u : u.token}` });

  async function register(email: string): Promise<User> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email, password: 'PasswordSolide123!' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    return { id: body.user.id, token: body.accessToken, email };
  }

  async function putOwnFile(u: User, path: string, content: string) {
    const res = await server.app.inject({
      method: 'PUT',
      url: `/v1/apps/${APP}/files/content?path=${encodeURIComponent(path)}`,
      headers: { ...auth(u), 'content-type': 'text/markdown' },
      payload: Buffer.from(content),
    });
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  beforeAll(async () => {
    blobDir = await mkdtemp(join(tmpdir(), 'stockez-share-'));
    db = (await createTestDb()).db;
    server = await buildServer({
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        JWT_SECRET: 'integration-test-jwt-secret-at-least-32-chars!!',
        STORAGE_BACKEND: 'local',
        STORAGE_LOCAL_DIR: blobDir,
        ALLOW_REGISTRATION: 'true',
      }),
      db,
    });
    await server.app.ready();
    await server.appRegistry.seedSynapseDefaults();
    owner = await register('owner@example.test');
    editor = await register('editor@example.test');
    viewer = await register('viewer@example.test');
    stranger = await register('stranger@example.test');
    leaver = await register('leaver@example.test');
  });

  afterAll(async () => {
    await server?.app.close();
    await db?.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  it('le propriétaire crée un espace, y associe un enregistrement et partage par e-mail', async () => {
    sharedFileId = (await putOwnFile(owner, 'CoffrePartage/note.md', 'v1')).id;
    privateFileId = (await putOwnFile(owner, 'CoffrePrive/secret.md', 'privé')).id;
    await putOwnFile(owner, 'CoffrePartage2/piege.md', 'hors espace');
    const rec = await server.app.inject({
      method: 'PUT',
      url: `/v1/apps/${APP}/data/vaults/meta-partage`,
      headers: auth(owner),
      payload: { data: { title: 'Coffre partagé' } },
    });
    expect(rec.statusCode).toBe(201);
    expect(rec.json().updatedBy).toBe(owner.id);
    await server.app.inject({
      method: 'PUT',
      url: `/v1/apps/${APP}/data/vaults/meta-prive`,
      headers: auth(owner),
      payload: { data: { title: 'Privé' } },
    });

    const created = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/${APP}/spaces`,
      headers: auth(owner),
      payload: { name: 'Coffre partagé', pathPrefix: '/CoffrePartage/' },
    });
    expect(created.statusCode, created.body).toBe(201);
    spaceId = created.json().id;
    expect(created.json().pathPrefix).toBe('CoffrePartage');
    expect(created.json().role).toBe('owner');

    const attach = await server.app.inject({
      method: 'PUT',
      url: `/v1/apps/${APP}/spaces/${spaceId}/records`,
      headers: auth(owner),
      payload: { collection: 'vaults', id: 'meta-partage' },
    });
    expect(attach.statusCode, attach.body).toBe(200);

    for (const [u, role] of [
      [editor, 'editor'],
      [viewer, 'viewer'],
      [leaver, 'viewer'],
    ] as Array<[User, string]>) {
      const share = await server.app.inject({
        method: 'POST',
        url: `/v1/apps/${APP}/spaces/${spaceId}/members`,
        headers: auth(owner),
        payload: { email: u.email.toUpperCase(), role },
      });
      expect(share.statusCode).toBe(200);
      expect(share.json().role).toBe(role);
    }

    const unknown = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members`,
      headers: auth(owner),
      payload: { email: 'inconnu@example.test' },
    });
    expect(unknown.statusCode).toBe(404);

    const self = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members`,
      headers: auth(owner),
      payload: { email: owner.email },
    });
    expect(self.statusCode).toBe(400);
  });

  it('les membres listent ce qui est partagé avec eux ; un tiers ne voit rien', async () => {
    const list = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces`,
      headers: auth(editor),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().owned).toEqual([]);
    expect(list.json().sharedWithMe).toHaveLength(1);
    expect(list.json().sharedWithMe[0]).toMatchObject({ id: spaceId, role: 'editor', ownerId: owner.id });

    const other = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces`,
      headers: auth(stranger),
    });
    expect(other.json()).toEqual({ owned: [], sharedWithMe: [] });

    const members = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members`,
      headers: auth(viewer),
    });
    expect(members.statusCode).toBe(200);
    expect(
      members
        .json()
        .members.map((m: { role: string }) => m.role)
        .sort(),
    ).toEqual(['editor', 'owner', 'viewer', 'viewer']);

    for (const url of [
      `/v1/apps/${APP}/spaces/${spaceId}`,
      `/v1/apps/${APP}/spaces/${spaceId}/files`,
      `/v1/apps/${APP}/spaces/${spaceId}/members`,
      `/v1/apps/${APP}/spaces/${spaceId}/files/${sharedFileId}/content`,
      `/v1/apps/${APP}/spaces/${spaceId}/data/vaults/meta-partage`,
    ]) {
      const res = await server.app.inject({ method: 'GET', url, headers: auth(stranger) });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it('seul le propriétaire gère le partage', async () => {
    const byEditor = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members`,
      headers: auth(editor),
      payload: { email: stranger.email, role: 'editor' },
    });
    expect(byEditor.statusCode).toBe(403);
    const removeByEditor = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members/${viewer.id}`,
      headers: auth(editor),
    });
    expect(removeByEditor.statusCode).toBe(403);
    const roleByViewer = await server.app.inject({
      method: 'PATCH',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members/${editor.id}`,
      headers: auth(viewer),
      payload: { role: 'editor' },
    });
    expect(roleByViewer.statusCode).toBe(403);
    const deleteByEditor = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/${APP}/spaces/${spaceId}`,
      headers: auth(editor),
    });
    expect(deleteByEditor.statusCode).toBe(403);
    const attachByEditor = await server.app.inject({
      method: 'PUT',
      url: `/v1/apps/${APP}/spaces/${spaceId}/records`,
      headers: auth(editor),
      payload: { collection: 'vaults', id: 'meta-prive' },
    });
    expect(attachByEditor.statusCode).toBe(403);
  });

  it('éditeur : lecture/écriture dans le groupe seulement, updated_by renseigné', async () => {
    const base = `/v1/apps/${APP}/spaces/${spaceId}`;
    const list = await server.app.inject({ method: 'GET', url: `${base}/files`, headers: auth(editor) });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((f: { path: string }) => f.path)).toEqual(['CoffrePartage/note.md']);

    const dl = await server.app.inject({
      method: 'GET',
      url: `${base}/files/${sharedFileId}/content`,
      headers: auth(editor),
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe('v1');

    // Fichier privé du propriétaire, même via la route d'espace : introuvable
    const priv = await server.app.inject({
      method: 'GET',
      url: `${base}/files/${privateFileId}/content`,
      headers: auth(editor),
    });
    expect(priv.statusCode).toBe(404);
    // Les routes historiques restent strictement propriétaires
    const legacy = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/files/${sharedFileId}/content`,
      headers: auth(editor),
    });
    expect(legacy.statusCode).toBe(404);
    const legacyData = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/data/vaults/meta-partage`,
      headers: auth(editor),
    });
    expect(legacyData.statusCode).toBe(404);

    const edit = await server.app.inject({
      method: 'PUT',
      url: `${base}/files/content?path=${encodeURIComponent('CoffrePartage/note.md')}`,
      headers: { ...auth(editor), 'content-type': 'text/markdown' },
      payload: Buffer.from('v2 par éditeur'),
    });
    expect(edit.statusCode).toBe(200);
    expect(edit.json().updatedBy).toBe(editor.id);
    expect(edit.json().ownerId).toBe(owner.id);

    const outside = await server.app.inject({
      method: 'PUT',
      url: `${base}/files/content?path=${encodeURIComponent('CoffrePrive/intrus.md')}`,
      headers: { ...auth(editor), 'content-type': 'text/markdown' },
      payload: Buffer.from('x'),
    });
    expect(outside.statusCode).toBe(403);
    const sibling = await server.app.inject({
      method: 'PUT',
      url: `${base}/files/content?path=${encodeURIComponent('CoffrePartage2/intrus.md')}`,
      headers: { ...auth(editor), 'content-type': 'text/markdown' },
      payload: Buffer.from('x'),
    });
    expect(sibling.statusCode).toBe(403);

    // Déplacement hors de l'espace refusé, déplacement interne accepté
    const moveOut = await server.app.inject({
      method: 'POST',
      url: `${base}/files/${sharedFileId}/move`,
      headers: auth(editor),
      payload: { newPath: 'CoffrePrive/note.md' },
    });
    expect(moveOut.statusCode).toBe(403);
    const moveIn = await server.app.inject({
      method: 'POST',
      url: `${base}/files/${sharedFileId}/move`,
      headers: auth(editor),
      payload: { newPath: 'CoffrePartage/sous/note.md' },
    });
    expect(moveIn.statusCode).toBe(200);
    expect(moveIn.json().updatedBy).toBe(editor.id);

    // Le propriétaire voit la modification de l'éditeur dans ses propres fichiers
    const ownerView = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/files?prefix=CoffrePartage`,
      headers: auth(owner),
    });
    expect(ownerView.json().items[0]).toMatchObject({
      path: 'CoffrePartage/sous/note.md',
      updatedBy: editor.id,
    });

    // Enregistrements associés
    const rec = await server.app.inject({
      method: 'PATCH',
      url: `${base}/data/vaults/meta-partage`,
      headers: auth(editor),
      payload: { patch: { title: 'Modifié par éditeur' } },
    });
    expect(rec.statusCode).toBe(200);
    expect(rec.json().updatedBy).toBe(editor.id);
    const privRec = await server.app.inject({
      method: 'GET',
      url: `${base}/data/vaults/meta-prive`,
      headers: auth(editor),
    });
    expect(privRec.statusCode).toBe(404);
    const overwritePriv = await server.app.inject({
      method: 'PUT',
      url: `${base}/data/vaults/meta-prive`,
      headers: auth(editor),
      payload: { data: { title: 'vol' } },
    });
    expect(overwritePriv.statusCode).toBe(403);
    const newRec = await server.app.inject({
      method: 'PUT',
      url: `${base}/data/vaults/meta-nouveau`,
      headers: auth(editor),
      payload: { data: { title: 'Créé par éditeur' } },
    });
    expect(newRec.statusCode).toBe(201);
    const ownerRec = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/data/vaults/meta-nouveau`,
      headers: auth(owner),
    });
    expect(ownerRec.statusCode).toBe(200);
    expect(ownerRec.json().updatedBy).toBe(editor.id);
    const listRec = await server.app.inject({
      method: 'GET',
      url: `${base}/data/vaults`,
      headers: auth(editor),
    });
    expect(
      listRec
        .json()
        .items.map((r: { id: string }) => r.id)
        .sort(),
    ).toEqual(['meta-nouveau', 'meta-partage']);
  });

  it('lecteur : lecture seule', async () => {
    const base = `/v1/apps/${APP}/spaces/${spaceId}`;
    const dl = await server.app.inject({
      method: 'GET',
      url: `${base}/files/${sharedFileId}/content`,
      headers: auth(viewer),
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe('v2 par éditeur');
    const rec = await server.app.inject({
      method: 'GET',
      url: `${base}/data/vaults/meta-partage`,
      headers: auth(viewer),
    });
    expect(rec.statusCode).toBe(200);

    const writes = [
      server.app.inject({
        method: 'PUT',
        url: `${base}/files/content?path=${encodeURIComponent('CoffrePartage/lecteur.md')}`,
        headers: { ...auth(viewer), 'content-type': 'text/markdown' },
        payload: Buffer.from('x'),
      }),
      server.app.inject({ method: 'DELETE', url: `${base}/files/${sharedFileId}`, headers: auth(viewer) }),
      server.app.inject({
        method: 'POST',
        url: `${base}/files/${sharedFileId}/move`,
        headers: auth(viewer),
        payload: { newPath: 'CoffrePartage/autre.md' },
      }),
      server.app.inject({
        method: 'PUT',
        url: `${base}/data/vaults/meta-partage`,
        headers: auth(viewer),
        payload: { data: {} },
      }),
      server.app.inject({
        method: 'PATCH',
        url: `${base}/data/vaults/meta-partage`,
        headers: auth(viewer),
        payload: { patch: {} },
      }),
      server.app.inject({ method: 'DELETE', url: `${base}/data/vaults/meta-partage`, headers: auth(viewer) }),
      server.app.inject({
        method: 'POST',
        url: `${base}/uploads`,
        headers: auth(viewer),
        payload: { path: 'CoffrePartage/gros.bin', totalSize: 10 },
      }),
    ];
    for (const res of await Promise.all(writes)) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('READ_ONLY');
    }
  });

  it('envoi par morceaux par un éditeur dans l’espace', async () => {
    const base = `/v1/apps/${APP}/spaces/${spaceId}`;
    const init = await server.app.inject({
      method: 'POST',
      url: `${base}/uploads`,
      headers: auth(editor),
      payload: { path: 'CoffrePartage/gros.bin', totalSize: 6, chunkSize: 1024 },
    });
    expect(init.statusCode).toBe(201);
    const uploadId = init.json().uploadId;
    const chunk = await server.app.inject({
      method: 'PUT',
      url: `${base}/uploads/${uploadId}/chunks/0`,
      headers: { ...auth(editor), 'content-type': 'application/octet-stream' },
      payload: Buffer.from('abcdef'),
    });
    expect(chunk.statusCode).toBe(200);
    // La session d'espace ne peut pas être terminée par la route historique
    const legacy = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/${APP}/uploads/${uploadId}/complete`,
      headers: auth(editor),
    });
    expect(legacy.statusCode).toBe(404);
    const done = await server.app.inject({
      method: 'POST',
      url: `${base}/uploads/${uploadId}/complete`,
      headers: auth(editor),
    });
    expect(done.statusCode).toBe(201);
    expect(done.json().updatedBy).toBe(editor.id);
    const ownerList = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/files?prefix=CoffrePartage/gros`,
      headers: auth(owner),
    });
    expect(ownerList.json().items).toHaveLength(1);
  });

  it('jetons stk_ restreints : application, portée et préfixe restent appliqués', async () => {
    const mk = async (u: User, payload: Record<string, unknown>) => {
      const res = await server.app.inject({
        method: 'POST',
        url: '/v1/auth/tokens',
        headers: auth(u),
        payload,
      });
      expect(res.statusCode).toBe(201);
      return res.json().token as string;
    };
    const base = `/v1/apps/${APP}/spaces/${spaceId}`;

    const readOnly = await mk(editor, { name: 'lecture', appSlug: APP, scopes: ['files:read', 'data:read'] });
    const ro = await server.app.inject({
      method: 'PUT',
      url: `${base}/files/content?path=${encodeURIComponent('CoffrePartage/tok.md')}`,
      headers: { ...auth(readOnly), 'content-type': 'text/markdown' },
      payload: Buffer.from('x'),
    });
    expect(ro.statusCode).toBe(403);
    const roRead = await server.app.inject({ method: 'GET', url: `${base}/files`, headers: auth(readOnly) });
    expect(roRead.statusCode).toBe(200);

    const otherApp = await mk(editor, { name: 'autre appli', appSlug: '123promptez' });
    const oa = await server.app.inject({ method: 'GET', url: `${base}/files`, headers: auth(otherApp) });
    expect(oa.statusCode).toBe(403);

    // Jeton de l'éditeur limité à un sous-dossier : ne voit que ce sous-dossier
    const narrowed = await mk(editor, {
      name: 'sous-dossier',
      appSlug: APP,
      pathPrefix: 'CoffrePartage/sous/',
    });
    const narrowedList = await server.app.inject({
      method: 'GET',
      url: `${base}/files`,
      headers: auth(narrowed),
    });
    expect(narrowedList.statusCode).toBe(403); // l'espace entier n'est pas couvert par le préfixe du jeton

    // Jeton du propriétaire limité à son coffre privé : ne peut ni voir ni partager l'espace partagé
    const ownerPriv = await mk(owner, { name: 'privé', appSlug: APP, pathPrefix: 'CoffrePrive/' });
    const op = await server.app.inject({ method: 'GET', url: `${base}/files`, headers: auth(ownerPriv) });
    expect(op.statusCode).toBe(403);
    const opShare = await server.app.inject({
      method: 'POST',
      url: `${base}/members`,
      headers: auth(ownerPriv),
      payload: { email: stranger.email },
    });
    expect(opShare.statusCode).toBe(403);
    const opList = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces`,
      headers: auth(ownerPriv),
    });
    expect(opList.json().owned).toEqual([]);

    // Jeton du propriétaire couvrant l'espace : autorisé
    const ownerOk = await mk(owner, { name: 'partagé', appSlug: APP, pathPrefix: 'CoffrePartage' });
    const ok = await server.app.inject({ method: 'GET', url: `${base}/files`, headers: auth(ownerOk) });
    expect(ok.statusCode).toBe(200);
  });

  it('flux de changements incrémental : partagé visible, privé jamais, isolé des tiers', async () => {
    const feed = async (u: User | string, since = 0) => {
      const res = await server.app.inject({
        method: 'GET',
        url: `/v1/apps/${APP}/changes?since=${since}&limit=500`,
        headers: auth(u),
      });
      expect(res.statusCode).toBe(200);
      return res.json().events as Array<{
        ownerId: string;
        collectionOrPath: string;
        entityId: string;
        op: string;
      }>;
    };
    // Écriture privée supplémentaire du propriétaire
    await putOwnFile(owner, 'CoffrePrive/autre.md', 'privé 2');

    const editorEvents = await feed(editor);
    expect(editorEvents.length).toBeGreaterThan(0);
    for (const e of editorEvents) {
      expect(e.ownerId).toBe(owner.id);
      expect(e.collectionOrPath.startsWith('CoffrePartage/') || e.collectionOrPath === 'vaults').toBe(true);
    }
    expect(editorEvents.some((e) => e.collectionOrPath.startsWith('CoffrePrive'))).toBe(false);
    expect(editorEvents.some((e) => e.collectionOrPath.startsWith('CoffrePartage2'))).toBe(false);
    expect(editorEvents.some((e) => e.entityId === 'meta-prive')).toBe(false);
    expect(editorEvents.some((e) => e.entityId === 'meta-partage')).toBe(true);

    const viewerEvents = await feed(viewer);
    expect(viewerEvents.some((e) => e.collectionOrPath.startsWith('CoffrePartage/'))).toBe(true);

    expect(await feed(stranger)).toEqual([]);

    // Le propriétaire continue de voir tous ses événements
    const ownerEvents = await feed(owner);
    expect(ownerEvents.some((e) => e.collectionOrPath.startsWith('CoffrePrive'))).toBe(true);
  });

  it('flux SSE : les modifications partagées arrivent en direct, sans fuite hors du groupe', async () => {
    const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
    const open = async (u: User) => {
      const controller = new AbortController();
      const res = await fetch(`${address}/v1/apps/${APP}/changes/stream`, {
        headers: auth(u),
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const events: Array<{ collectionOrPath: string; ownerId: string; entityId: string }> = [];
      void (async () => {
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const frames = buf.split('\n\n');
            buf = frames.pop() ?? '';
            for (const f of frames) {
              const line = f.split('\n').find((l) => l.startsWith('data: '));
              if (line) events.push(JSON.parse(line.slice(6)));
            }
          }
        } catch {
          /* fermeture */
        }
      })();
      return { events, close: () => controller.abort() };
    };
    const eStream = await open(editor);
    const sStream = await open(stranger);
    const oStream = await open(owner);
    await new Promise((r) => setTimeout(r, 100));

    await putOwnFile(owner, 'CoffrePartage/direct.md', 'live');
    await putOwnFile(owner, 'CoffrePrive/direct.md', 'live privé');
    const waitUntil = async (cond: () => boolean) => {
      const deadline = Date.now() + 3000;
      while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
    };
    await waitUntil(() => eStream.events.some((e) => e.collectionOrPath === 'CoffrePartage/direct.md'));
    await waitUntil(() => oStream.events.some((e) => e.collectionOrPath === 'CoffrePrive/direct.md'));
    await new Promise((r) => setTimeout(r, 200));

    expect(eStream.events.some((e) => e.collectionOrPath === 'CoffrePartage/direct.md')).toBe(true);
    expect(eStream.events.some((e) => e.collectionOrPath.startsWith('CoffrePrive'))).toBe(false);
    expect(sStream.events).toEqual([]);
    expect(oStream.events.some((e) => e.collectionOrPath === 'CoffrePrive/direct.md')).toBe(true);

    // Révocation pendant que le flux est ouvert : plus rien n'arrive ensuite
    const revoke = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members/${editor.id}`,
      headers: auth(owner),
    });
    expect(revoke.statusCode).toBe(200);
    const before = eStream.events.length;
    await putOwnFile(owner, 'CoffrePartage/apres-revocation.md', 'après');
    await new Promise((r) => setTimeout(r, 400));
    expect(eStream.events.length).toBe(before);

    eStream.close();
    sStream.close();
    oStream.close();
  });

  it('membre révoqué : accès coupé immédiatement, historique partagé masqué', async () => {
    const base = `/v1/apps/${APP}/spaces/${spaceId}`;
    for (const url of [base, `${base}/files`, `${base}/files/${sharedFileId}/content`]) {
      const res = await server.app.inject({ method: 'GET', url, headers: auth(editor) });
      expect(res.statusCode, url).toBe(404);
    }
    const feed = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/changes?since=0&limit=500`,
      headers: auth(editor),
    });
    expect(feed.json().events).toEqual([]);
    const list = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces`,
      headers: auth(editor),
    });
    expect(list.json().sharedWithMe).toEqual([]);
  });

  it('un membre peut quitter l’espace ; le propriétaire ne peut pas être retiré', async () => {
    const leave = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members/me`,
      headers: auth(leaver),
    });
    expect(leave.statusCode).toBe(200);
    const after = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces/${spaceId}/files`,
      headers: auth(leaver),
    });
    expect(after.statusCode).toBe(404);

    const ownerLeave = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members/me`,
      headers: auth(owner),
    });
    expect(ownerLeave.statusCode).toBe(400);

    // Rétrogradation editor -> viewer par le propriétaire
    const reshare = await server.app.inject({
      method: 'POST',
      url: `/v1/apps/${APP}/spaces/${spaceId}/members`,
      headers: auth(owner),
      payload: { email: editor.email, role: 'viewer' },
    });
    expect(reshare.statusCode).toBe(200);
    const write = await server.app.inject({
      method: 'PUT',
      url: `/v1/apps/${APP}/spaces/${spaceId}/files/content?path=${encodeURIComponent('CoffrePartage/x.md')}`,
      headers: { ...auth(editor), 'content-type': 'text/markdown' },
      payload: Buffer.from('x'),
    });
    expect(write.statusCode).toBe(403);
  });

  it('supprimer l’espace retire le partage sans toucher aux fichiers du propriétaire', async () => {
    const del = await server.app.inject({
      method: 'DELETE',
      url: `/v1/apps/${APP}/spaces/${spaceId}`,
      headers: auth(owner),
    });
    expect(del.statusCode).toBe(200);
    const viewerList = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/spaces/${spaceId}/files`,
      headers: auth(viewer),
    });
    expect(viewerList.statusCode).toBe(404);
    const ownerFiles = await server.app.inject({
      method: 'GET',
      url: `/v1/apps/${APP}/files?prefix=CoffrePartage`,
      headers: auth(owner),
    });
    expect(ownerFiles.json().items.length).toBeGreaterThan(0);
  });
});
