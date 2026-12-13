import { createHash, randomUUID } from 'node:crypto';
import { access, link, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

export interface StorageAdapter {
  put(key: string, data: Buffer): Promise<{ sha256: string; bytes: number }>;
  read(key: string, sha256: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
  removeIncomplete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export function attachmentKey(tenantId: string, appId: string, fileId: string) {
  return [tenantId, appId, fileId, 1].join('/').toLowerCase();
}

/**
 * Space-domain storage keys (R7 wave 2 SPA): same shape as attachmentKey
 * but version segment 2, so the app and space key namespaces can never
 * collide even if an app id and a space id were ever equal.
 */
export function spaceAttachmentKey(tenantId: string, spaceId: string, fileId: string) {
  return [tenantId, spaceId, fileId, 2].join('/').toLowerCase();
}

export function localAttachmentStorage(): StorageAdapter {
  return new LocalStorageAdapter(process.env.ATTACHMENT_DIRECTORY ?? './attachments');
}

export function contentHash(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

export class LocalStorageAdapter implements StorageAdapter {
  constructor(private readonly root: string) {}

  private path(key: string) {
    const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
    if (!new RegExp(`^${uuid}/${uuid}/${uuid}/[1-9][0-9]{0,8}$`).test(key)) throw new Error('Invalid storage key');
    return resolve(this.root, key);
  }

  async put(key: string, data: Buffer) {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const staging = path + '.' + randomUUID();
    try {
      const file = await open(staging, 'wx', 0o600);
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
      await link(staging, path);
      return { sha256: contentHash(data), bytes: data.length };
    } finally {
      await rm(staging, { force: true });
    }
  }

  async read(key: string, sha256: string) {
    const data = await readFile(this.path(key));
    if (contentHash(data) !== sha256) throw new Error('Stored attachment checksum mismatch');
    return data;
  }

  async remove(key: string) {
    await rm(this.path(key), { force: true });
  }

  async exists(key: string) {
    try {
      await access(this.path(key));
      return true;
    } catch (error) {
      // Q11-CODE-04: only ENOENT proves the object is gone. EACCES, EIO,
      // ENOTDIR and every other failure mean the storage state is UNKNOWN;
      // callers (purge verification) must not sign completion on unknown.
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw error;
    }
  }

  async removeIncomplete(key: string) {
    const path = this.path(key);
    const directory = dirname(path);
    const staged = new RegExp('^' + basename(path) + '\\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$');
    const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (staged.test(entry)) await rm(resolve(directory, entry), { force: true });
    }
    await this.remove(key);
  }
}

/**
 * People-domain storage keys (Batch 4): same shape, version segment 3,
 * scoped by the uploader user id, so the app (1), space (2) and people
 * (3) key namespaces can never collide.
 */
export function peopleAttachmentKey(tenantId: string, userId: string, fileId: string) {
  return [tenantId, userId, fileId, 3].join('/').toLowerCase();
}

/**
 * Mail-domain storage keys (J4): attachment bytes ride segment 4 scoped
 * by the mail application id; the raw MIME of a message rides segment 5
 * under the message id. Segments 1 (app), 2 (space) and 3 (people) are
 * taken, so the mail namespaces can never collide with them.
 */
export function mailAttachmentKey(tenantId: string, applicationId: string, fileId: string) {
  return [tenantId, applicationId, fileId, 4].join('/').toLowerCase();
}

export function mailRawKey(tenantId: string, applicationId: string, messageId: string) {
  return [tenantId, applicationId, messageId, 5].join('/').toLowerCase();
}
