import type {
  ApiTokenInfo,
  AppInfo,
  ChangeEvent,
  CreatedApiToken,
  DataRecord,
  FileRecord,
  SessionResponse,
  SpaceInfo,
  SpaceMember,
  SpaceRole,
  StockezClientOptions,
  TokenScope,
} from './types.js';

export class StockezError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'StockezError';
  }
}

const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

export function createStockezClient(options: StockezClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const appSlug = options.appSlug;
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const chunkThreshold = options.chunkThresholdBytes ?? DEFAULT_CHUNK_SIZE;
  const chunkSize = options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE;

  async function request<T>(path: string, init: RequestInit & { rawResponse?: false } = {}): Promise<T> {
    const headers = new Headers(init.headers);
    const token = options.getToken ? await options.getToken() : null;
    if (token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${token}`);
    }
    if (init.body && typeof init.body === 'string' && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }

    const res = await fetchFn(`${baseUrl}${path}`, { ...init, headers });
    if (res.status === 204) return undefined as T;

    const text = await res.text();
    const json = text ? safeJsonParse(text) : undefined;
    if (!res.ok) {
      const obj = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
      throw new StockezError(
        res.status,
        typeof obj.error === 'string' ? obj.error : 'HTTP_ERROR',
        typeof obj.message === 'string' ? obj.message : `Erreur HTTP ${res.status}`,
        obj,
      );
    }
    return json as T;
  }

  const spacesBase = () => `/v1/apps/${encodeURIComponent(appSlug)}/spaces`;
  const spacePath = (spaceId: string) => `${spacesBase()}/${encodeURIComponent(spaceId)}`;

  return {
    baseUrl,
    appSlug,

    health() {
      return request<{ status: string; version: string; checks: { database: boolean; storage: boolean } }>(
        '/health',
      );
    },

    auth: {
      register(input: { email: string; password: string; displayName?: string; deviceName?: string }) {
        return request<SessionResponse>('/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify(input),
        });
      },
      login(input: { email: string; password: string; deviceName?: string }) {
        return request<SessionResponse>('/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify(input),
        });
      },
      refresh(refreshToken: string, deviceName?: string) {
        return request<SessionResponse>('/v1/auth/refresh', {
          method: 'POST',
          body: JSON.stringify({ refreshToken, deviceName }),
        });
      },
      logout(refreshToken: string) {
        return request<void>('/v1/auth/logout', {
          method: 'POST',
          body: JSON.stringify({ refreshToken }),
        });
      },
      me() {
        return request<{
          userId: string;
          email: string;
          role: 'user' | 'admin';
          authKind: 'jwt' | 'api_token';
          appSlug: string | null;
          scopes: string[];
          pathPrefix: string | null;
        }>('/v1/auth/me');
      },
      createToken(input: {
        name: string;
        appSlug?: string | null;
        deviceName?: string | null;
        scopes?: TokenScope[];
        pathPrefix?: string | null;
        expiresInDays?: number | null;
      }) {
        return request<CreatedApiToken>('/v1/auth/tokens', {
          method: 'POST',
          body: JSON.stringify(input),
        });
      },
      listTokens() {
        return request<{ tokens: ApiTokenInfo[] }>('/v1/auth/tokens');
      },
      revokeToken(tokenId: string) {
        return request<void>(`/v1/auth/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' });
      },
    },

    apps: {
      list() {
        return request<{ apps: AppInfo[] }>('/v1/apps');
      },
      get(slug: string = appSlug) {
        return request<AppInfo>(`/v1/apps/${encodeURIComponent(slug)}`);
      },
      create(input: { slug: string; name: string; description?: string; quotaBytes?: number | null }) {
        return request<AppInfo>('/v1/apps', {
          method: 'POST',
          body: JSON.stringify(input),
        });
      },
    },

    data<T extends Record<string, unknown> = Record<string, unknown>>(collection: string) {
      const col = encodeURIComponent(collection);
      const prefix = `/v1/apps/${encodeURIComponent(appSlug)}/data/${col}`;
      return {
        list(params?: {
          limit?: number;
          offset?: number;
          updatedAfter?: string;
          includeDeleted?: boolean;
          filter?: Record<string, unknown>;
        }) {
          const qs = new URLSearchParams();
          if (params?.limit !== undefined) qs.set('limit', String(params.limit));
          if (params?.offset !== undefined) qs.set('offset', String(params.offset));
          if (params?.updatedAfter) qs.set('updatedAfter', params.updatedAfter);
          if (params?.includeDeleted) qs.set('includeDeleted', 'true');
          if (params?.filter) qs.set('filter', JSON.stringify(params.filter));
          const q = qs.toString();
          return request<{ items: Array<DataRecord<T>>; limit: number; offset: number; hasMore: boolean }>(
            `${prefix}${q ? `?${q}` : ''}`,
          );
        },
        get(id: string) {
          return request<DataRecord<T>>(`${prefix}/${encodeURIComponent(id)}`);
        },
        upsert(id: string, data: T, expectedVersion?: number) {
          return request<DataRecord<T>>(`${prefix}/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: JSON.stringify({ data, expectedVersion }),
          });
        },
        patch(id: string, patch: Partial<T>, expectedVersion?: number) {
          return request<DataRecord<T>>(`${prefix}/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ patch, expectedVersion }),
          });
        },
        delete(id: string, expectedVersion?: number) {
          const q = expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : '';
          return request<{ deleted: boolean; version: number }>(`${prefix}/${encodeURIComponent(id)}${q}`, {
            method: 'DELETE',
          });
        },
      };
    },

    files: {
      list(params?: { prefix?: string; includeTrashed?: boolean; limit?: number; offset?: number }) {
        const qs = new URLSearchParams();
        if (params?.prefix) qs.set('prefix', params.prefix);
        if (params?.includeTrashed) qs.set('includeTrashed', 'true');
        if (params?.limit !== undefined) qs.set('limit', String(params.limit));
        if (params?.offset !== undefined) qs.set('offset', String(params.offset));
        const q = qs.toString();
        return request<{ items: FileRecord[]; limit: number; offset: number; hasMore: boolean }>(
          `/v1/apps/${encodeURIComponent(appSlug)}/files${q ? `?${q}` : ''}`,
        );
      },

      async upload(input: {
        path: string;
        data: Uint8Array;
        contentType?: string;
        expectedVersion?: number;
        deviceId?: string;
        expectedSha256?: string;
        onProgress?: (uploadedBytes: number, totalBytes: number) => void;
      }): Promise<FileRecord> {
        const contentType = input.contentType ?? 'application/octet-stream';
        if (input.data.byteLength <= chunkThreshold) {
          const qs = new URLSearchParams({ path: input.path });
          if (input.expectedVersion !== undefined) qs.set('expectedVersion', String(input.expectedVersion));
          if (input.deviceId) qs.set('deviceId', input.deviceId);
          const file = await request<FileRecord>(
            `/v1/apps/${encodeURIComponent(appSlug)}/files/content?${qs.toString()}`,
            {
              method: 'PUT',
              headers: { 'content-type': contentType },
              body: new Uint8Array(input.data),
            },
          );
          input.onProgress?.(input.data.byteLength, input.data.byteLength);
          return file;
        }

        // Envoi reprenable par morceaux (adapté Android 32 bits et gros fichiers)
        const init = await request<{ uploadId: string; chunkSize: number; totalChunks: number }>(
          `/v1/apps/${encodeURIComponent(appSlug)}/uploads`,
          {
            method: 'POST',
            body: JSON.stringify({
              path: input.path,
              contentType,
              totalSize: input.data.byteLength,
              chunkSize,
              expectedVersion: input.expectedVersion,
              expectedSha256: input.expectedSha256,
              deviceId: input.deviceId,
            }),
          },
        );

        let sent = 0;
        for (let i = 0; i < init.totalChunks; i++) {
          const start = i * init.chunkSize;
          const end = Math.min(input.data.byteLength, start + init.chunkSize);
          const slice = input.data.subarray(start, end);
          await request(
            `/v1/apps/${encodeURIComponent(appSlug)}/uploads/${encodeURIComponent(init.uploadId)}/chunks/${i}`,
            {
              method: 'PUT',
              headers: { 'content-type': 'application/octet-stream' },
              body: new Uint8Array(slice),
            },
          );
          sent += slice.byteLength;
          input.onProgress?.(sent, input.data.byteLength);
        }

        return request<FileRecord>(
          `/v1/apps/${encodeURIComponent(appSlug)}/uploads/${encodeURIComponent(init.uploadId)}/complete`,
          { method: 'POST' },
        );
      },

      async download(
        fileId: string,
      ): Promise<{ data: Uint8Array; contentType: string; etag: string | null }> {
        const headers = new Headers();
        const token = options.getToken ? await options.getToken() : null;
        if (token) headers.set('authorization', `Bearer ${token}`);
        const res = await fetchFn(
          `${baseUrl}/v1/apps/${encodeURIComponent(appSlug)}/files/${encodeURIComponent(fileId)}/content`,
          { headers },
        );
        if (!res.ok) {
          throw new StockezError(
            res.status,
            'DOWNLOAD_FAILED',
            `Téléchargement impossible (HTTP ${res.status})`,
          );
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        return {
          data: buf,
          contentType: res.headers.get('content-type') ?? 'application/octet-stream',
          etag: res.headers.get('etag'),
        };
      },

      move(fileId: string, newPath: string, expectedVersion?: number) {
        return request<FileRecord>(
          `/v1/apps/${encodeURIComponent(appSlug)}/files/${encodeURIComponent(fileId)}/move`,
          {
            method: 'POST',
            body: JSON.stringify({ newPath, expectedVersion }),
          },
        );
      },

      trash(fileId: string) {
        return request<FileRecord>(
          `/v1/apps/${encodeURIComponent(appSlug)}/files/${encodeURIComponent(fileId)}`,
          { method: 'DELETE' },
        );
      },

      restore(fileId: string) {
        return request<FileRecord>(
          `/v1/apps/${encodeURIComponent(appSlug)}/files/${encodeURIComponent(fileId)}/restore`,
          { method: 'POST' },
        );
      },
    },

    /**
     * Espaces partagés : un groupe borné de fichiers (préfixe de chemin du propriétaire)
     * et d'enregistrements associés, partagé avec d'autres comptes (editor / viewer).
     */
    spaces: {
      create(input: { name: string; pathPrefix: string }) {
        return request<SpaceInfo>(`${spacesBase()}`, { method: 'POST', body: JSON.stringify(input) });
      },
      list() {
        return request<{ owned: SpaceInfo[]; sharedWithMe: Array<SpaceInfo & { ownerEmail: string }> }>(
          spacesBase(),
        );
      },
      get(spaceId: string) {
        return request<SpaceInfo>(spacePath(spaceId));
      },
      delete(spaceId: string) {
        return request<{ deleted: boolean }>(spacePath(spaceId), { method: 'DELETE' });
      },
      share(spaceId: string, email: string, role: Exclude<SpaceRole, 'owner'> = 'editor') {
        return request<SpaceMember>(`${spacePath(spaceId)}/members`, {
          method: 'POST',
          body: JSON.stringify({ email, role }),
        });
      },
      listMembers(spaceId: string) {
        return request<{ members: SpaceMember[] }>(`${spacePath(spaceId)}/members`);
      },
      setRole(spaceId: string, userId: string, role: Exclude<SpaceRole, 'owner'>) {
        return request<{ spaceId: string; userId: string; role: SpaceRole }>(
          `${spacePath(spaceId)}/members/${encodeURIComponent(userId)}`,
          { method: 'PATCH', body: JSON.stringify({ role }) },
        );
      },
      /** Le propriétaire retire un membre. */
      removeMember(spaceId: string, userId: string) {
        return request<{ removed: boolean; userId: string }>(
          `${spacePath(spaceId)}/members/${encodeURIComponent(userId)}`,
          { method: 'DELETE' },
        );
      },
      /** Le membre quitte lui-même l'espace. */
      leave(spaceId: string) {
        return request<{ removed: boolean; userId: string }>(`${spacePath(spaceId)}/members/me`, {
          method: 'DELETE',
        });
      },
      attachRecord(spaceId: string, collection: string, id: string) {
        return request<{ attached: boolean; collection: string; id: string }>(
          `${spacePath(spaceId)}/records`,
          {
            method: 'PUT',
            body: JSON.stringify({ collection, id }),
          },
        );
      },
      detachRecord(spaceId: string, collection: string, id: string) {
        return request<{ detached: boolean }>(
          `${spacePath(spaceId)}/records/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
          { method: 'DELETE' },
        );
      },
      listRecords(spaceId: string) {
        return request<{ items: Array<{ collection: string; id: string; attachedAt: string }> }>(
          `${spacePath(spaceId)}/records`,
        );
      },
      data<T extends Record<string, unknown> = Record<string, unknown>>(spaceId: string, collection: string) {
        const prefix = `${spacePath(spaceId)}/data/${encodeURIComponent(collection)}`;
        return {
          list(params?: { limit?: number; offset?: number; includeDeleted?: boolean }) {
            const qs = new URLSearchParams();
            if (params?.limit !== undefined) qs.set('limit', String(params.limit));
            if (params?.offset !== undefined) qs.set('offset', String(params.offset));
            if (params?.includeDeleted) qs.set('includeDeleted', 'true');
            const q = qs.toString();
            return request<{ items: Array<DataRecord<T>>; limit: number; offset: number; hasMore: boolean }>(
              `${prefix}${q ? `?${q}` : ''}`,
            );
          },
          get(id: string) {
            return request<DataRecord<T>>(`${prefix}/${encodeURIComponent(id)}`);
          },
          upsert(id: string, data: T, expectedVersion?: number) {
            return request<DataRecord<T>>(`${prefix}/${encodeURIComponent(id)}`, {
              method: 'PUT',
              body: JSON.stringify({ data, expectedVersion }),
            });
          },
          patch(id: string, patch: Partial<T>, expectedVersion?: number) {
            return request<DataRecord<T>>(`${prefix}/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ patch, expectedVersion }),
            });
          },
          delete(id: string, expectedVersion?: number) {
            const q = expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : '';
            return request<{ deleted: boolean; version: number }>(`${prefix}/${encodeURIComponent(id)}${q}`, {
              method: 'DELETE',
            });
          },
        };
      },
      files(spaceId: string) {
        const prefix = `${spacePath(spaceId)}/files`;
        return {
          list(params?: { prefix?: string; includeTrashed?: boolean; limit?: number; offset?: number }) {
            const qs = new URLSearchParams();
            if (params?.prefix) qs.set('prefix', params.prefix);
            if (params?.includeTrashed) qs.set('includeTrashed', 'true');
            if (params?.limit !== undefined) qs.set('limit', String(params.limit));
            if (params?.offset !== undefined) qs.set('offset', String(params.offset));
            const q = qs.toString();
            return request<{ items: FileRecord[]; limit: number; offset: number; hasMore: boolean }>(
              `${prefix}${q ? `?${q}` : ''}`,
            );
          },
          async upload(input: {
            path: string;
            data: Uint8Array;
            contentType?: string;
            expectedVersion?: number;
            deviceId?: string;
            onProgress?: (uploadedBytes: number, totalBytes: number) => void;
          }): Promise<FileRecord> {
            const contentType = input.contentType ?? 'application/octet-stream';
            if (input.data.byteLength <= chunkThreshold) {
              const qs = new URLSearchParams({ path: input.path });
              if (input.expectedVersion !== undefined)
                qs.set('expectedVersion', String(input.expectedVersion));
              if (input.deviceId) qs.set('deviceId', input.deviceId);
              const file = await request<FileRecord>(`${prefix}/content?${qs.toString()}`, {
                method: 'PUT',
                headers: { 'content-type': contentType },
                body: new Uint8Array(input.data),
              });
              input.onProgress?.(input.data.byteLength, input.data.byteLength);
              return file;
            }
            const init = await request<{ uploadId: string; chunkSize: number; totalChunks: number }>(
              `${spacePath(spaceId)}/uploads`,
              {
                method: 'POST',
                body: JSON.stringify({
                  path: input.path,
                  contentType,
                  totalSize: input.data.byteLength,
                  chunkSize,
                  expectedVersion: input.expectedVersion,
                  deviceId: input.deviceId,
                }),
              },
            );
            let sent = 0;
            for (let i = 0; i < init.totalChunks; i++) {
              const start = i * init.chunkSize;
              const end = Math.min(input.data.byteLength, start + init.chunkSize);
              const slice = input.data.subarray(start, end);
              await request(
                `${spacePath(spaceId)}/uploads/${encodeURIComponent(init.uploadId)}/chunks/${i}`,
                {
                  method: 'PUT',
                  headers: { 'content-type': 'application/octet-stream' },
                  body: new Uint8Array(slice),
                },
              );
              sent += slice.byteLength;
              input.onProgress?.(sent, input.data.byteLength);
            }
            return request<FileRecord>(
              `${spacePath(spaceId)}/uploads/${encodeURIComponent(init.uploadId)}/complete`,
              { method: 'POST' },
            );
          },
          async download(
            fileId: string,
          ): Promise<{ data: Uint8Array; contentType: string; etag: string | null }> {
            const headers = new Headers();
            const token = options.getToken ? await options.getToken() : null;
            if (token) headers.set('authorization', `Bearer ${token}`);
            const res = await fetchFn(`${baseUrl}${prefix}/${encodeURIComponent(fileId)}/content`, {
              headers,
            });
            if (!res.ok) {
              throw new StockezError(
                res.status,
                'DOWNLOAD_FAILED',
                `Téléchargement impossible (HTTP ${res.status})`,
              );
            }
            const buf = new Uint8Array(await res.arrayBuffer());
            return {
              data: buf,
              contentType: res.headers.get('content-type') ?? 'application/octet-stream',
              etag: res.headers.get('etag'),
            };
          },
          move(fileId: string, newPath: string, expectedVersion?: number) {
            return request<FileRecord>(`${prefix}/${encodeURIComponent(fileId)}/move`, {
              method: 'POST',
              body: JSON.stringify({ newPath, expectedVersion }),
            });
          },
          trash(fileId: string) {
            return request<FileRecord>(`${prefix}/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
          },
          restore(fileId: string) {
            return request<FileRecord>(`${prefix}/${encodeURIComponent(fileId)}/restore`, { method: 'POST' });
          },
        };
      },
    },

    changes: {
      pull(since = 0, limit = 200) {
        return request<{ events: ChangeEvent[]; nextCursor: number; hasMore: boolean }>(
          `/v1/apps/${encodeURIComponent(appSlug)}/changes?since=${since}&limit=${limit}`,
        );
      },

      subscribe(
        since: number,
        onEvent: (event: ChangeEvent) => void,
        onError?: (err: unknown) => void,
      ): () => void {
        const controller = new AbortController();
        void (async () => {
          try {
            const headers = new Headers({ accept: 'text/event-stream' });
            const token = options.getToken ? await options.getToken() : null;
            if (token) headers.set('authorization', `Bearer ${token}`);
            const res = await fetchFn(
              `${baseUrl}/v1/apps/${encodeURIComponent(appSlug)}/changes/stream?since=${since}`,
              { headers, signal: controller.signal },
            );
            if (!res.ok || !res.body) {
              throw new StockezError(res.status, 'SSE_FAILED', `Flux temps réel refusé (HTTP ${res.status})`);
            }
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const frames = buffer.split('\n\n');
              buffer = frames.pop() ?? '';
              for (const frame of frames) {
                const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
                if (dataLine) {
                  const parsed = safeJsonParse(dataLine.slice(6));
                  if (parsed) onEvent(parsed as ChangeEvent);
                }
              }
            }
          } catch (err) {
            if (!controller.signal.aborted) onError?.(err);
          }
        })();
        return () => controller.abort();
      },
    },
  };
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
