import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { ServerConfig } from '../config.js';

export interface BlobPutResult {
  sizeBytes: number;
  sha256: string;
}

export interface BlobStore {
  putBuffer(key: string, data: Buffer): Promise<BlobPutResult>;
  putChunk(uploadId: string, chunkIndex: number, data: Buffer): Promise<void>;
  assembleChunks(uploadId: string, totalChunks: number, destKey: string): Promise<BlobPutResult>;
  cleanupChunks(uploadId: string): Promise<void>;
  getStream(key: string): Promise<{ stream: Readable; sizeBytes?: number }>;
  delete(key: string): Promise<void>;
  healthCheck(): Promise<boolean>;
}

function assertSafeKey(key: string): void {
  if (!key || key.includes('..') || key.includes('\0') || key.startsWith('/')) {
    throw new Error(`Clé de stockage invalide: ${key}`);
  }
}

/**
 * Stockage local atomique (écriture via fichier temporaire puis rename)
 * avec calcul SHA-256 en flux. Zéro conteneur supplémentaire requis en v1.
 */
export class LocalFsBlobStore implements BlobStore {
  private readonly root: string;
  private readonly chunksRoot: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
    this.chunksRoot = join(this.root, '_uploads');
  }

  private resolveKey(key: string): string {
    assertSafeKey(key);
    const full = resolve(this.root, key);
    if (!full.startsWith(this.root)) {
      throw new Error('Chemin hors du dossier de stockage');
    }
    return full;
  }

  async putBuffer(key: string, data: Buffer): Promise<BlobPutResult> {
    const target = this.resolveKey(key);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, target);
    const sha256 = createHash('sha256').update(data).digest('hex');
    return { sizeBytes: data.byteLength, sha256 };
  }

  async putChunk(uploadId: string, chunkIndex: number, data: Buffer): Promise<void> {
    assertSafeKey(uploadId);
    const dir = join(this.chunksRoot, uploadId);
    await mkdir(dir, { recursive: true });
    const target = join(dir, `${chunkIndex}.part`);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, target);
  }

  async assembleChunks(uploadId: string, totalChunks: number, destKey: string): Promise<BlobPutResult> {
    assertSafeKey(uploadId);
    const target = this.resolveKey(destKey);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    const hash = createHash('sha256');
    let sizeBytes = 0;

    const out = createWriteStream(tmp);
    try {
      for (let i = 0; i < totalChunks; i++) {
        const partPath = join(this.chunksRoot, uploadId, `${i}.part`);
        const buf = await readFile(partPath);
        hash.update(buf);
        sizeBytes += buf.byteLength;
        if (!out.write(buf)) {
          await new Promise<void>((res, rej) => {
            out.once('drain', res);
            out.once('error', rej);
          });
        }
      }
      await new Promise<void>((res, rej) => {
        out.end(() => res());
        out.once('error', rej);
      });
      await rename(tmp, target);
    } catch (err) {
      out.destroy();
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }

    await this.cleanupChunks(uploadId);
    return { sizeBytes, sha256: hash.digest('hex') };
  }

  async cleanupChunks(uploadId: string): Promise<void> {
    assertSafeKey(uploadId);
    await rm(join(this.chunksRoot, uploadId), { recursive: true, force: true });
  }

  async getStream(key: string): Promise<{ stream: Readable; sizeBytes?: number }> {
    const target = this.resolveKey(key);
    const st = await stat(target);
    return { stream: createReadStream(target), sizeBytes: st.size };
  }

  async delete(key: string): Promise<void> {
    const target = this.resolveKey(key);
    await rm(target, { force: true });
  }

  async healthCheck(): Promise<boolean> {
    try {
      await mkdir(this.root, { recursive: true });
      await access(this.root);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Adaptateur S3 compatible Garage (activable par STORAGE_BACKEND=s3).
 * Les morceaux temporaires d'upload reprenable sont tamponnés sur disque local
 * puis envoyés en flux vers le bucket S3 à la finalisation.
 */
export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly staging: LocalFsBlobStore;

  constructor(config: ServerConfig) {
    if (!config.S3_BUCKET || !config.S3_ACCESS_KEY_ID || !config.S3_SECRET_ACCESS_KEY) {
      throw new Error('Configuration S3 incomplète (S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY)');
    }
    this.bucket = config.S3_BUCKET;
    this.staging = new LocalFsBlobStore(join(config.STORAGE_LOCAL_DIR, '_s3_staging'));
    this.client = new S3Client({
      region: config.S3_REGION,
      endpoint: config.S3_ENDPOINT,
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
      credentials: {
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
      },
    });
  }

  async putBuffer(key: string, data: Buffer): Promise<BlobPutResult> {
    assertSafeKey(key);
    const sha256 = createHash('sha256').update(data).digest('hex');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
      }),
    );
    return { sizeBytes: data.byteLength, sha256 };
  }

  async putChunk(uploadId: string, chunkIndex: number, data: Buffer): Promise<void> {
    await this.staging.putChunk(uploadId, chunkIndex, data);
  }

  async assembleChunks(uploadId: string, totalChunks: number, destKey: string): Promise<BlobPutResult> {
    assertSafeKey(destKey);
    const localKey = `assembled/${uploadId}`;
    const meta = await this.staging.assembleChunks(uploadId, totalChunks, localKey);
    try {
      const { stream } = await this.staging.getStream(localKey);
      const chunks: Buffer[] = [];
      await pipeline(stream, async function* (src) {
        for await (const c of src) chunks.push(Buffer.from(c as Uint8Array));
      });
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: destKey,
          Body: Buffer.concat(chunks),
        }),
      );
      return meta;
    } finally {
      await this.staging.delete(localKey).catch(() => undefined);
    }
  }

  async cleanupChunks(uploadId: string): Promise<void> {
    await this.staging.cleanupChunks(uploadId);
  }

  async getStream(key: string): Promise<{ stream: Readable; sizeBytes?: number }> {
    assertSafeKey(key);
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!out.Body) throw new Error('Objet vide');
    return { stream: out.Body as Readable, sizeBytes: out.ContentLength };
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch {
      return false;
    }
  }
}

export function createBlobStore(config: ServerConfig): BlobStore {
  return config.STORAGE_BACKEND === 's3'
    ? new S3BlobStore(config)
    : new LocalFsBlobStore(config.STORAGE_LOCAL_DIR);
}
