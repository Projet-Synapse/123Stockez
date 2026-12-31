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
