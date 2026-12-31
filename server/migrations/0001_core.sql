-- 123Stockez core schema
CREATE SCHEMA IF NOT EXISTS stockez_core;

CREATE TABLE IF NOT EXISTS stockez_core.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text,
  display_name text,
  google_sub text,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON stockez_core.users (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON stockez_core.users (google_sub) WHERE google_sub IS NOT NULL;

CREATE TABLE IF NOT EXISTS stockez_core.refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  family_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  device_name text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  replaced_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON stockez_core.refresh_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family_id ON stockez_core.refresh_tokens (family_id);

CREATE TABLE IF NOT EXISTS stockez_core.apps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,38}$'),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  schema_name text NOT NULL UNIQUE,
  quota_bytes bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stockez_core.api_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  app_slug text REFERENCES stockez_core.apps(slug) ON DELETE CASCADE,
  device_name text,
  scopes text[] NOT NULL DEFAULT ARRAY['data:read', 'data:write', 'files:read', 'files:write'],
  path_prefix text,
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user_id ON stockez_core.api_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_api_tokens_app_slug ON stockez_core.api_tokens (app_slug) WHERE app_slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS stockez_core.files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_slug text NOT NULL REFERENCES stockez_core.apps(slug) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  path text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL,
  content_type text NOT NULL DEFAULT 'application/octet-stream',
  blob_key text NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  device_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  trashed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_files_live_path
  ON stockez_core.files (app_slug, owner_id, path)
  WHERE trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_files_owner_updated
  ON stockez_core.files (app_slug, owner_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_files_trashed_at
  ON stockez_core.files (trashed_at)
  WHERE trashed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS stockez_core.upload_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_slug text NOT NULL REFERENCES stockez_core.apps(slug) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  path text NOT NULL,
  content_type text NOT NULL DEFAULT 'application/octet-stream',
  total_size bigint NOT NULL CHECK (total_size >= 0),
  chunk_size integer NOT NULL CHECK (chunk_size > 0),
  total_chunks integer NOT NULL CHECK (total_chunks > 0),
  expected_sha256 text,
  expected_version bigint,
  device_id text,
  received_chunks integer[] NOT NULL DEFAULT ARRAY[]::integer[],
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'aborted')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_upload_sessions_owner
  ON stockez_core.upload_sessions (app_slug, owner_id)
  WHERE status = 'open';

CREATE TABLE IF NOT EXISTS stockez_core.change_events (
  seq bigserial PRIMARY KEY,
  app_slug text NOT NULL REFERENCES stockez_core.apps(slug) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('record', 'file')),
  collection_or_path text NOT NULL,
  entity_id text NOT NULL,
  op text NOT NULL CHECK (op IN ('upsert', 'delete', 'move', 'trash', 'restore')),
  version bigint NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_change_events_feed
  ON stockez_core.change_events (app_slug, owner_id, seq);
