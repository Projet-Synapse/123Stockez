#!/usr/bin/env node
import { AppRegistryService } from './apps/service.js';
import { ALL_SCOPES, AuthService, type TokenScope } from './auth/service.js';
import { ChangeHub } from './changes/hub.js';
import { loadConfig } from './config.js';
import { PgDbClient } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createBlobStore } from './files/blobStore.js';
import { FileService } from './files/service.js';

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

async function run() {
  const [, , cmd, ...args] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(`CLI d'administration 123Stockez

Commandes :
  migrate                                    Applique les migrations SQL
  seed-synapse                               Crée les 6 applis Synapse connues (idempotent)
  create-app --slug <slug> --name <nom> [--description <desc>]
  list-apps                                  Liste les applications enregistrées
  create-user --email <email> --password <mdp> [--name <nom>] [--admin]
  create-token --email <email> --name <nom> [--app <slug>] [--device <nom>] [--scopes s1,s2] [--prefix <chemin>]
  revoke-token --id <uuid>
  purge-trash [--days 30]                    Supprime les fichiers en corbeille expirés
`);
    return;
  }

  const config = loadConfig();
  const db = new PgDbClient(config.DATABASE_URL);
  try {
    if (cmd === 'migrate') {
      const applied = await runMigrations(db);
      console.log(applied.length ? `Migrations appliquées : ${applied.join(', ')}` : 'Base déjà à jour.');
      return;
    }

    await runMigrations(db);
    const apps = new AppRegistryService(db);
    const auth = new AuthService(db, config);

    if (cmd === 'seed-synapse') {
      const created = await apps.seedSynapseDefaults();
      console.log(
        created.length
          ? `Applications créées : ${created.map((a) => a.slug).join(', ')}`
          : 'Toutes les applications Synapse par défaut existent déjà.',
      );
      return;
    }

    if (cmd === 'create-app') {
      const slug = getFlag(args, 'slug');
      const name = getFlag(args, 'name');
      const description = getFlag(args, 'description');
      if (!slug || !name) throw new Error('--slug et --name sont requis');
      const created = await apps.create({ slug, name, description });
      console.log(`Application créée : ${created.slug} (schéma ${created.schema_name})`);
      return;
    }

    if (cmd === 'list-apps') {
      const list = await apps.list();
      for (const a of list) {
        console.log(`${a.slug}\t${a.schema_name}\t${a.name}`);
      }
      return;
    }

    if (cmd === 'create-user') {
      const email = getFlag(args, 'email');
      const password = getFlag(args, 'password');
      const displayName = getFlag(args, 'name');
      const forceAdmin = args.includes('--admin');
      if (!email || !password) throw new Error('--email et --password sont requis');
      const session = await auth.register({ email, password, displayName, forceAdmin });
      console.log(`Compte créé : ${session.user.email} (id=${session.user.id}, rôle=${session.user.role})`);
      return;
    }

    if (cmd === 'create-token') {
      const email = getFlag(args, 'email');
      const name = getFlag(args, 'name');
      const appSlug = getFlag(args, 'app') ?? null;
      const deviceName = getFlag(args, 'device') ?? null;
      const pathPrefix = getFlag(args, 'prefix') ?? null;
      const scopesRaw = getFlag(args, 'scopes');
      if (!email || !name) throw new Error('--email et --name sont requis');
      const userRes = await db.query<{ id: string }>(
        'SELECT id FROM stockez_core.users WHERE lower(email) = $1',
        [email.trim().toLowerCase()],
      );
      if (!userRes.rows[0]) throw new Error(`Utilisateur introuvable : ${email}`);
      const scopes = scopesRaw ? (scopesRaw.split(',').map((s) => s.trim()) as TokenScope[]) : ALL_SCOPES;
      const token = await auth.createApiToken({
        userId: userRes.rows[0].id,
        name,
        appSlug,
        deviceName,
        scopes,
        pathPrefix,
      });
      console.log(`Jeton créé (affiché une seule fois) :\n${token.token}\nID : ${token.id}`);
      return;
    }

    if (cmd === 'revoke-token') {
      const id = getFlag(args, 'id');
      if (!id) throw new Error('--id est requis');
      const ok = await auth.revokeApiToken('', id, true);
      console.log(ok ? 'Jeton révoqué.' : 'Jeton introuvable ou déjà révoqué.');
      return;
    }

    if (cmd === 'purge-trash') {
      const days = Number.parseInt(getFlag(args, 'days') ?? String(config.TRASH_RETENTION_DAYS), 10);
      const files = new FileService(db, createBlobStore(config), new ChangeHub());
      const count = await files.purgeExpiredTrash(days);
      console.log(`Fichiers purgés : ${count}`);
      return;
    }

    throw new Error(`Commande inconnue : ${cmd}`);
  } finally {
    await db.close();
  }
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
