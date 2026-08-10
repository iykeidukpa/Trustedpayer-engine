import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { safeFileName } from '@trustedpayer/shared';
import { env } from '../env.js';

export interface StoredObject {
  storagePath: string;
  sha256: string;
  size: number;
}

export interface StorageAdapter {
  put(key: string, body: Buffer, mimeType: string): Promise<StoredObject>;
  get(storagePath: string): Promise<Buffer>;
  stream(storagePath: string): NodeJS.ReadableStream;
  delete(storagePath: string): Promise<void>;
}

/**
 * Local disk driver. Files are content-addressed under a date prefix so a restore only needs the
 * directory, and the DB row carries the original name (master prompt §7.5: never inline file bytes
 * in JSON columns — the v220 base64-in-localStorage design is what caused the silent quota drops).
 */
class LocalStorage implements StorageAdapter {
  constructor(private readonly root: string) {}

  private abs(storagePath: string): string {
    const resolved = path.resolve(this.root, storagePath);
    if (!resolved.startsWith(path.resolve(this.root))) throw new Error('Path traversal rejected');
    return resolved;
  }

  async put(key: string, body: Buffer): Promise<StoredObject> {
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    const day = new Date().toISOString().slice(0, 10);
    const storagePath = path.posix.join(day, `${sha256.slice(0, 16)}-${safeFileName(key)}`);
    const abs = this.abs(storagePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body);
    return { storagePath, sha256, size: body.byteLength };
  }

  get(storagePath: string): Promise<Buffer> {
    return fs.readFile(this.abs(storagePath));
  }

  stream(storagePath: string): NodeJS.ReadableStream {
    return createReadStream(this.abs(storagePath));
  }

  async delete(storagePath: string): Promise<void> {
    await fs.rm(this.abs(storagePath), { force: true });
  }
}

/**
 * S3-compatible driver (AWS, MinIO, R2, Spaces). Implemented with signed REST calls rather than
 * the AWS SDK so the server image stays small and the adapter has no hard dependency; point
 * `STORAGE_DRIVER=s3` plus the S3_* variables at any bucket (docs/MIGRATION.md).
 */
class S3Storage implements StorageAdapter {
  constructor(
    private readonly cfg: {
      endpoint: string;
      region: string;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle: boolean;
    },
  ) {}

  private url(key: string): string {
    const base = this.cfg.endpoint.replace(/\/$/, '');
    return this.cfg.forcePathStyle
      ? `${base}/${this.cfg.bucket}/${key}`
      : `${base.replace('://', `://${this.cfg.bucket}.`)}/${key}`;
  }

  private sign(method: string, key: string, payloadHash: string, contentType?: string) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const host = new URL(this.url(key)).host;
    const canonicalUri = new URL(this.url(key)).pathname;
    const headerNames = contentType ? 'content-type;host;x-amz-content-sha256;x-amz-date' : 'host;x-amz-content-sha256;x-amz-date';
    const canonicalHeaders =
      (contentType ? `content-type:${contentType}\n` : '') +
      `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, headerNames, payloadHash].join('\n');
    const scope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');
    const hmac = (k: Buffer | string, d: string) => crypto.createHmac('sha256', k).update(d).digest();
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.cfg.secretAccessKey}`, dateStamp), this.cfg.region), 's3'), 'aws4_request');
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    return {
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${headerNames}, Signature=${signature}`,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...(contentType ? { 'content-type': contentType } : {}),
    };
  }

  async put(key: string, body: Buffer, mimeType: string): Promise<StoredObject> {
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    const storagePath = `${new Date().toISOString().slice(0, 10)}/${sha256.slice(0, 16)}-${safeFileName(key)}`;
    const res = await fetch(this.url(storagePath), {
      method: 'PUT',
      headers: this.sign('PUT', storagePath, sha256, mimeType),
      body,
    });
    if (!res.ok) throw new Error(`S3 PUT failed: ${res.status} ${await res.text()}`);
    return { storagePath, sha256, size: body.byteLength };
  }

  async get(storagePath: string): Promise<Buffer> {
    const empty = crypto.createHash('sha256').update('').digest('hex');
    const res = await fetch(this.url(storagePath), { headers: this.sign('GET', storagePath, empty) });
    if (!res.ok) throw new Error(`S3 GET failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  stream(storagePath: string): NodeJS.ReadableStream {
    throw new Error(`S3 streaming reads are not implemented; use get() for ${storagePath}`);
  }

  async delete(storagePath: string): Promise<void> {
    const empty = crypto.createHash('sha256').update('').digest('hex');
    const res = await fetch(this.url(storagePath), {
      method: 'DELETE',
      headers: this.sign('DELETE', storagePath, empty),
    });
    // 404 means the object is already gone, which is the outcome the caller asked for.
    if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE failed: ${res.status} ${await res.text()}`);
  }
}

function build(): StorageAdapter {
  if (env.STORAGE_DRIVER === 's3') {
    if (!env.S3_BUCKET || !env.S3_ENDPOINT || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      throw new Error('STORAGE_DRIVER=s3 requires S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY');
    }
    return new S3Storage({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    });
  }
  return new LocalStorage(path.resolve(process.cwd(), env.STORAGE_LOCAL_DIR));
}

export const storage: StorageAdapter = build();
