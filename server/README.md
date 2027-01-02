# 123Stockez — Serveur auto-hébergé

Serveur central du **Projet Synapse** : remplace entièrement Supabase pour tes 8 applications (authentification, URL d'API par application, bases de données isolées par schéma PostgreSQL, stockage de fichiers + fichiers des appareils, flux de synchronisation temps réel).

## Pourquoi cette architecture ?

| Critère          | Supabase auto-hébergé | Appwrite | PocketBase         | **123Stockez (ce serveur)**                         |
| ---------------- | --------------------- | -------- | ------------------ | --------------------------------------------------- |
| Conteneurs       | 12 à 15               | 15+      | 1                  | **2** (PostgreSQL 17 + API TypeScript)              |
| Mémoire au repos | 4 à 8 Go              | 4+ Go    | ~50 Mo             | **~200 Mo**                                         |
| Base de données  | PostgreSQL            | MariaDB  | SQLite (1 fichier) | **PostgreSQL 17** (1 schéma `app_<slug>` par appli) |
| Personnalisation | Rigide                | Rigide   | Go uniquement      | **100 % TypeScript**, aligné sur tes applis         |

- **2 briques seulement** : PostgreSQL 17 (isolation logique par schéma `app_<slug>` + sauvegardes atomiques) et une API Fastify TypeScript avec stockage de fichiers sur disque local (atomique + SHA-256) ou S3/Garage via variable d'environnement.
- **Bibliothèques éprouvées** : `argon2` (Argon2id) pour les mots de passe, `jose` pour les JWT, `pg` pour PostgreSQL, `zod` pour la validation.

## Endpoints principaux

- `GET /health` — état du serveur, de PostgreSQL et du stockage.
- `/v1/auth/*` — inscription, connexion, rafraîchissement avec rotation de jeton, déconnexion, Google OAuth (PKCE), jetons révocables par appli/appareil/préfixe (`stk_...`).
- `/v1/apps` — registre des applications ; chaque appli reçoit sa base `/v1/apps/:slug`.
- `/v1/apps/:slug/data/:collection` — API REST JSONB par utilisateur, filtres, verrouillage optimiste (`expectedVersion` -> `409`), suppression logique.
- `/v1/apps/:slug/files` et `/v1/apps/:slug/uploads` — envoi direct ou reprenable par morceaux de 4 Mio (adapté Android 32 bits), téléchargement en flux, déplacement par ID stable, corbeille 30 jours et restauration.
- `/v1/apps/:slug/changes` et `/changes/stream` — synchronisation incrémentale par curseur + temps réel SSE.
- `/v1/apps/:slug/spaces/*` — espaces partagés entre utilisateurs (voir plus bas).

## Espaces partagés entre utilisateurs

Par défaut, chaque enregistrement, fichier et événement reste **privé** : visible uniquement par son propriétaire. Les routes historiques (`/data`, `/files`, `/changes`) gardent ce comportement.

Un **espace partagé** est un groupe borné appartenant à un utilisateur dans une application :

- les **fichiers** du propriétaire situés sous un préfixe de chemin (`pathPrefix`), sur frontière de dossier : `CoffrePartage` contient `CoffrePartage/note.md`, mais pas `CoffrePartage2/…` ;
- des **enregistrements de données** associés explicitement par le propriétaire (ou créés dans l'espace par un éditeur).

C'est le modèle générique des coffres partagés de 123Écriture, réutilisable par toutes les applis du Projet Synapse. Le propriétaire partage l'espace par adresse e-mail avec un compte existant, en rôle `editor` (lecture et écriture dans le groupe) ou `viewer` (lecture seule).

| Méthode et route                                                                                                          | Qui                                                     | Rôle                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/apps/:slug/spaces` `{ name, pathPrefix }`                                                                       | propriétaire                                            | Crée un espace (privé tant qu'il n'est pas partagé).                                                                                                                                                                                                |
| `GET /v1/apps/:slug/spaces`                                                                                               | tous                                                    | Liste `owned` (mes espaces) et `sharedWithMe` (espaces partagés avec moi, avec mon rôle).                                                                                                                                                           |
| `GET /v1/apps/:slug/spaces/:id`                                                                                           | propriétaire, membres                                   | Détail et rôle.                                                                                                                                                                                                                                     |
| `DELETE /v1/apps/:slug/spaces/:id`                                                                                        | propriétaire                                            | Supprime l'espace et ses partages ; fichiers et enregistrements restent intacts.                                                                                                                                                                    |
| `POST /v1/apps/:slug/spaces/:id/members` `{ email, role }`                                                                | propriétaire                                            | Partage ou change le rôle d'un membre.                                                                                                                                                                                                              |
| `GET /v1/apps/:slug/spaces/:id/members`                                                                                   | propriétaire, membres                                   | Liste le propriétaire et les membres.                                                                                                                                                                                                               |
| `PATCH /v1/apps/:slug/spaces/:id/members/:userId` `{ role }`                                                              | propriétaire                                            | Change le rôle.                                                                                                                                                                                                                                     |
| `DELETE /v1/apps/:slug/spaces/:id/members/:userId`                                                                        | propriétaire, ou le membre lui-même                     | Retire un membre.                                                                                                                                                                                                                                   |
| `DELETE /v1/apps/:slug/spaces/:id/members/me`                                                                             | membre                                                  | Quitte l'espace.                                                                                                                                                                                                                                    |
| `PUT /v1/apps/:slug/spaces/:id/records` `{ collection, id }`                                                              | propriétaire                                            | Associe un de ses enregistrements existants.                                                                                                                                                                                                        |
| `DELETE /v1/apps/:slug/spaces/:id/records/:collection/:recordId`                                                          | propriétaire                                            | Dissocie un enregistrement (il n'est pas supprimé).                                                                                                                                                                                                 |
| `GET /v1/apps/:slug/spaces/:id/records`                                                                                   | propriétaire, membres                                   | Liste les enregistrements associés.                                                                                                                                                                                                                 |
| `GET/PUT/PATCH/DELETE /v1/apps/:slug/spaces/:id/data/:collection[/:recordId]`                                             | lecture : membres ; écriture : propriétaire et éditeurs | Données associées uniquement. Un éditeur ne peut pas écraser un enregistrement privé du propriétaire portant le même identifiant (`403 NOT_IN_SPACE`) ; un enregistrement créé par un éditeur appartient au propriétaire et est associé à l'espace. |
| `GET /v1/apps/:slug/spaces/:id/files`, `GET …/files/:fileId/content`                                                      | propriétaire, membres                                   | Fichiers du groupe.                                                                                                                                                                                                                                 |
| `PUT …/files/content?path=…`, `POST …/files/:fileId/move`, `DELETE …/files/:fileId`, `POST …/files/:fileId/restore`       | propriétaire et éditeurs                                | Écriture dans le groupe ; un déplacement hors du préfixe est refusé (`403 OUTSIDE_SPACE`).                                                                                                                                                          |
| `POST …/uploads`, `PUT …/uploads/:uploadId/chunks/:index`, `GET …/uploads/:uploadId`, `POST …/uploads/:uploadId/complete` | propriétaire et éditeurs                                | Envoi reprenable par morceaux dans l'espace.                                                                                                                                                                                                        |

Règles appliquées :

- **Révocation immédiate** : l'appartenance est relue à chaque requête et à chaque événement SSE ; un membre retiré, parti, ou dont l'espace est supprimé, perd aussitôt l'accès, y compris à l'historique partagé du flux de changements.
- **Flux de changements** : `/changes` et `/changes/stream` renvoient les événements de l'utilisateur **et** ceux des espaces actuellement partagés avec lui, sans rien laisser fuiter hors du groupe. Quand un fichier sort de l'espace, l'événement `move` reçu par le membre masque le chemin de destination (`toPath: null`, `leftSpace: true`).
- **Traçabilité** : fichiers et enregistrements portent `updatedBy`, l'auteur de la dernière modification (aussi dans `payload.updatedBy` des événements).
- **Jetons `stk_` restreints** : la restriction d'application et les portées (`files:read`, `data:write`…) s'appliquent aussi aux espaces. Un jeton limité à un préfixe de chemin n'accède à un espace que si le préfixe de l'espace est contenu dans celui du jeton, et ne voit que les fichiers autorisés par son préfixe ; il ne peut ni voir ni gérer un espace hors de son préfixe. Les flux de changements appliquent aussi ce préfixe aux événements de fichiers.
- Un tiers, ou un espace d'une autre application, reçoit `404`.

Côté SDK `@synapse/stockez` :

```ts
const espaces = await client.spaces.list(); // { owned, sharedWithMe }
const espace = await client.spaces.create({ name: 'Coffre partagé', pathPrefix: 'CoffrePartage' });
await client.spaces.attachRecord(espace.id, 'vaults', 'meta-partage');
await client.spaces.share(espace.id, 'papa@exemple.fr', 'editor');
await client.spaces.files(espace.id).upload({ path: 'CoffrePartage/note.md', data });
await client.spaces.data(espace.id, 'vaults').patch('meta-partage', { title: 'Nouveau titre' });
await client.spaces.leave(espace.id); // côté membre
```

Limites actuelles : pas d'invitation par e-mail si le compte n'existe pas encore ; pas de notification de révocation dans le flux (le client le constate à la requête suivante, qui répond `404`) ; la dissociation d'un enregistrement ou sa sortie de l'espace n'émet pas d'événement de retrait ; pas de transfert de propriété.

## Déploiement sur le serveur de ton père (Docker + Tailscale Serve)

### 1. Préparer la configuration

```bash
cp server/.env.example server/.env
# Générer un secret JWT et un mot de passe PostgreSQL forts :
openssl rand -hex 32
```

Renseigner `JWT_SECRET` et `POSTGRES_PASSWORD` dans `server/.env`, puis démarrer :

```bash
docker compose up -d --build
curl http://127.0.0.1:3100/health
```

### 2. Initialiser les applications et ton compte administrateur

```bash
docker compose exec server node dist/cli.js seed-synapse
# Ajouter tes 2 autres projets (remplacer les slugs et noms) :
docker compose exec server node dist/cli.js create-app --slug projet7 --name "Projet 7"
docker compose exec server node dist/cli.js create-app --slug projet8 --name "Projet 8"
# Créer ton compte admin :
docker compose exec server node dist/cli.js create-user --email toi@exemple.fr --password "MOT_DE_PASSE_FORT" --admin
```

Une fois tous les comptes créés, passer `ALLOW_REGISTRATION=false` dans `server/.env` et relancer `docker compose up -d`.

### 3. Exposer uniquement sur ton réseau privé Tailscale (HTTPS, zéro port ouvert)

```bash
tailscale serve --bg http://127.0.0.1:3100
tailscale serve status
```

Tes appareils connectés à Tailscale (LORDI, Samsung Galaxy A13) joignent le serveur à la même adresse HTTPS (`https://<nom-serveur>.<tailnet>.ts.net`) à la maison comme en 4G/5G.

### 4. Sauvegardes chiffrées 3-2-1 avec restic

Chaque nuit (cron/systemd timer sur le serveur) :

```bash
# 1. Dump cohérent de PostgreSQL
docker compose exec -T postgres pg_dump -U stockez stockez > /tmp/stockez.sql
# 2. Sauvegarde chiffrée sur disque USB local + copie hors domicile (ex. Backblaze B2)
restic -r /mnt/usb-backup/123stockez backup /tmp/stockez.sql /var/lib/docker/volumes/123stockez_stockez_blobs
restic -r s3:https://s3.eu-central-003.backblazeb2.com/mon-bucket-stockez backup /tmp/stockez.sql /var/lib/docker/volumes/123stockez_stockez_blobs
rm -f /tmp/stockez.sql
```

Garder la clé de chiffrement restic ailleurs que sur le serveur et tester une restauration chaque mois.

## Développement et tests

```bash
pnpm --dir packages/sdk install && pnpm --dir packages/sdk test
pnpm --dir server install && pnpm --dir server test
```

Si `DATABASE_URL` est défini (ex. PostgreSQL Docker ou CI), les tests d'intégration s'exécutent contre PostgreSQL réel ; sinon ils utilisent PGlite (PostgreSQL 17 embarqué) pour tourner sans Docker.
