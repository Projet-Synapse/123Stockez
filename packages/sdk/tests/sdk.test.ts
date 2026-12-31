import { describe, expect, it } from 'vitest';
import { createStockezClient, StockezError } from '../src/index.js';

describe('@synapse/stockez SDK', () => {
  it('sends Bearer token, performs data CRUD, and surfaces StockezError on 409', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization') });
      if (url.endsWith('/data/notes/n1') && init?.method === 'PUT') {
        return new Response(
          JSON.stringify({ error: 'VERSION_CONFLICT', message: 'Conflit', currentVersion: 3 }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ items: [], limit: 100, offset: 0, hasMore: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = createStockezClient({
      baseUrl: 'https://serveur.mon-tailnet.ts.net/',
      appSlug: '123ecriture',
      getToken: () => 'stk_demo_token',
      fetchImpl: mockFetch,
    });

    const list = await client.data('notes').list({ filter: { pinned: true } });
    expect(list.items).toEqual([]);
    expect(calls[0].auth).toBe('Bearer stk_demo_token');
    expect(calls[0].url).toContain('/v1/apps/123ecriture/data/notes?filter=');

    await expect(client.data('notes').upsert('n1', { title: 'Test' }, 1)).rejects.toMatchObject({
      name: 'StockezError',
      status: 409,
      code: 'VERSION_CONFLICT',
    } satisfies Partial<StockezError>);
  });

  it('automatically switches to chunked upload when file exceeds threshold', async () => {
    const steps: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      steps.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      if (url.endsWith('/uploads')) {
        return new Response(JSON.stringify({ uploadId: 'u1', chunkSize: 4, totalChunks: 3 }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/chunks/')) {
        return new Response(JSON.stringify({ uploadId: 'u1' }), { status: 200 });
      }
      if (url.endsWith('/complete')) {
        return new Response(
          JSON.stringify({
            id: 'f1',
            appSlug: '123stockez',
            path: 'big.bin',
            sizeBytes: 10,
            sha256: '0'.repeat(64),
            contentType: 'application/octet-stream',
            version: 1,
            deviceId: null,
            metadata: {},
            trashedAt: null,
            createdAt: '',
            updatedAt: '',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const progress: number[] = [];
    const client = createStockezClient({
      baseUrl: 'https://serveur.mon-tailnet.ts.net',
      appSlug: '123stockez',
      fetchImpl: mockFetch,
      chunkThresholdBytes: 5,
      chunkSizeBytes: 4,
    });

    const uploaded = await client.files.upload({
      path: 'big.bin',
      data: new Uint8Array(10),
      onProgress: (sent) => progress.push(sent),
    });

    expect(uploaded.id).toBe('f1');
    expect(steps).toEqual([
      'POST /v1/apps/123stockez/uploads',
      'PUT /v1/apps/123stockez/uploads/u1/chunks/0',
      'PUT /v1/apps/123stockez/uploads/u1/chunks/1',
      'PUT /v1/apps/123stockez/uploads/u1/chunks/2',
      'POST /v1/apps/123stockez/uploads/u1/complete',
    ]);
    expect(progress).toEqual([4, 8, 10]);
  });
});
