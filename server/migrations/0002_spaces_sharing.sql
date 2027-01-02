-- 123Stockez — partage entre utilisateurs (« espaces partagés »)
-- Migration additive et idempotente. Introduit un concept générique d'« espace » :
-- un groupe borné de fichiers (préfixe de chemin du propriétaire) et
-- d'enregistrements associés, partageable avec d'autres comptes en rôle
-- 'editor' (lecture/écriture) ou 'viewer' (lecture seule).
-- Tout reste privé par défaut : sans espace ni membre, rien ne change.

CREATE TABLE IF NOT EXISTS stockez_core.spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_slug text NOT NULL REFERENCES stockez_core.apps(slug) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  path_prefix text NOT NULL CHECK (length(path_prefix) BETWEEN 1 AND 512),
  created_at timestamptz not null DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_spaces_owner ON stockez_core.spaces (app_slug, owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_owner_prefix
  ON stockez_core.spaces (app_slug, owner_id, path_prefix);

CREATE TABLE IF NOT EXISTS stockez_core.space_members (
  space_id uuid NOT NULL REFERENCES stockez_core.spaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'editor' CHECK (role IN ('editor', 'viewer')),
  invited_by uuid REFERENCES stockez_core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_space_members_user ON stockez_core.space_members (user_id, space_id);

-- Enregistrements de données associés explicitement à un espace.
-- owner_id = propriétaire de l'espace (les enregistrements restent les siens).
CREATE TABLE IF NOT EXISTS stockez_core.space_records (
  space_id uuid NOT NULL REFERENCES stockez_core.spaces(id) ON DELETE CASCADE,
  app_slug text NOT NULL REFERENCES stockez_core.apps(slug) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  collection text NOT NULL CHECK (collection ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  record_id text NOT NULL CHECK (length(record_id) BETWEEN 1 AND 200),
  attached_by uuid REFERENCES stockez_core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, collection, record_id)
);

CREATE INDEX IF NOT EXISTS idx_space_records_lookup
  ON stockez_core.space_records (app_slug, owner_id, collection, record_id);

-- Traçabilité de l'auteur de la dernière modification.
ALTER TABLE stockez_core.files ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES stockez_core.users(id) ON DELETE SET NULL;
UPDATE stockez_core.files SET updated_by = owner_id WHERE updated_by IS NULL;

-- Envois par morceaux faits par un éditeur dans un espace partagé.
ALTER TABLE stockez_core.upload_sessions ADD COLUMN IF NOT EXISTS space_id uuid REFERENCES stockez_core.spaces(id) ON DELETE CASCADE;
ALTER TABLE stockez_core.upload_sessions ADD COLUMN IF NOT EXISTS target_owner_id uuid REFERENCES stockez_core.users(id) ON DELETE CASCADE;

-- Appartenance d'un chemin à un préfixe, sur frontière de dossier :
-- 'Coffre' contient 'Coffre' et 'Coffre/a.md', mais pas 'Coffre2/a.md'.
CREATE OR REPLACE FUNCTION stockez_core.path_in_prefix(p_path text, p_prefix text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_path IS NOT NULL
     AND p_prefix IS NOT NULL
     AND (p_path = p_prefix OR left(p_path, length(p_prefix) + 1) = p_prefix || '/');
$$;

-- Colonnes updated_by sur les tables records de chaque application existante.
DO $$
DECLARE
  s text;
BEGIN
  FOR s IN
    SELECT n.nspname
    FROM pg_namespace n
    JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = 'records' AND c.relkind = 'r'
    WHERE n.nspname LIKE 'app\_%'
  LOOP
    EXECUTE format(
      'ALTER TABLE %I.records ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES stockez_core.users(id) ON DELETE SET NULL',
      s
    );
    EXECUTE format('UPDATE %I.records SET updated_by = owner_id WHERE updated_by IS NULL', s);
  END LOOP;
END $$;
