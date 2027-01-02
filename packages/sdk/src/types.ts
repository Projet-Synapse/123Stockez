export type TokenScope = 'data:read' | 'data:write' | 'files:read' | 'files:write';

export interface StockezUser {
  id: string;
  email: string;
  display_name: string | null;
  role: 'user' | 'admin';
  created_at: string;
}

export interface SessionResponse {
  user: StockezUser;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface ApiTokenInfo {
  id: string;
  name: string;
  token_prefix: string;
  app_slug: string | null;
  device_name: string | null;
  scopes: string[];
  path_prefix: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface CreatedApiToken {
  id: string;
  token: string;
  tokenPrefix: string;
  name: string;
  appSlug: string | null;
  deviceName: string | null;
  scopes: TokenScope[];
  pathPrefix: string | null;
  expiresAt: string | null;
}

export interface AppInfo {
  id: string;
  slug: string;
  name: string;
  description: string;
  schema_name: string;
  quota_bytes: number | null;
  apiBasePath: string;
  created_at: string;
  usage?: {
    fileCount: number;
    fileBytes: number;
    trashedCount: number;
    recordCount: number;
  };
}

export interface DataRecord<T extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  collection: string;
  data: T;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  /** Auteur de la dernière modification (présent si le serveur gère les espaces partagés). */
  updatedBy?: string | null;
  /** Propriétaire de l'enregistrement (renvoyé par les routes d'espaces partagés). */
  ownerId?: string;
}

export interface FileRecord {
  id: string;
  appSlug: string;
  path: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  version: number;
  deviceId: string | null;
  metadata: Record<string, unknown>;
  trashedAt: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string | null;
  ownerId?: string;
}

export type SpaceRole = 'owner' | 'editor' | 'viewer';

export interface SpaceInfo {
  id: string;
  appSlug: string;
  ownerId: string;
  name: string;
  pathPrefix: string;
  role: SpaceRole;
  canWrite: boolean;
  createdAt: string;
  updatedAt: string;
  ownerEmail?: string;
}

export interface SpaceMember {
  spaceId?: string;
  userId: string;
  email: string | null;
  role: SpaceRole;
  createdAt: string;
}

export interface ChangeEvent {
  seq: number;
  appSlug: string;
  ownerId: string;
  entityType: 'record' | 'file';
  collectionOrPath: string;
  entityId: string;
  op: 'upsert' | 'delete' | 'move' | 'trash' | 'restore';
  version: number;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface StockezClientOptions {
  baseUrl: string;
  appSlug: string;
  getToken?: () => string | null | Promise<string | null>;
  fetchImpl?: typeof fetch;
  /** Seuil au-delà duquel upload() bascule automatiquement en envoi reprenable par morceaux (défaut 4 Mio). */
  chunkThresholdBytes?: number;
  chunkSizeBytes?: number;
}
