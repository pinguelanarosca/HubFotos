import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import { HubDatabase } from '../db.ts';
import { ZipDownloadManager, resolveUniqueZipFilename } from '../download.ts';

test('resolves filename collisions cleanly while preserving extensions', () => {
  const used = new Set<string>();
  assert.equal(resolveUniqueZipFilename(used, 'IMG_01.jpg'), 'IMG_01.jpg');
  assert.equal(resolveUniqueZipFilename(used, 'img_01.jpg'), 'img_01 (2).jpg');
  assert.equal(resolveUniqueZipFilename(used, 'IMG_01.jpg'), 'IMG_01 (3).jpg');
  assert.equal(resolveUniqueZipFilename(used, 'semextensao'), 'semextensao');
  assert.equal(resolveUniqueZipFilename(used, 'semextensao'), 'semextensao (2)');
});

test('streams ZIP batch with failure report when Takeout source is missing and supports cancellation', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-dl-test-'));
  const db = new HubDatabase(':memory:');
  const manager = new ZipDownloadManager();

  try {
    const acc = db.createLocalTakeoutAccountSlot('dl@gmail.com', null);
    const existingFile = path.join(tmpDir, 'ok.jpg');
    await fs.promises.writeFile(existingFile, Buffer.from('real-bytes-here'));

    db.upsertMediaItem({
      id: 'm-ok',
      accountSub: acc.sub,
      origin: 'takeout',
      originKey: 'ok.jpg',
      takeoutSourceType: 'folder',
      takeoutSourcePath: tmpDir,
      takeoutEntryPath: 'ok.jpg',
      name: 'ok.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: 15,
    });

    db.upsertMediaItem({
      id: 'm-missing',
      accountSub: acc.sub,
      origin: 'takeout',
      originKey: 'faltando.jpg',
      takeoutSourceType: 'folder',
      takeoutSourcePath: tmpDir,
      takeoutEntryPath: 'faltando.jpg',
      name: 'faltando.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: 15,
    });

    const session = manager.createSession(['m-ok', 'm-missing']);

    const chunks: Buffer[] = [];
    const mockRes = new PassThrough() as unknown as Response & {
      headersSent: boolean;
      writableFinished: boolean;
      setHeader: (k: string, v: string) => Response;
      status: (c: number) => Response;
      json: (b: unknown) => Response;
    };
    mockRes.headersSent = false;
    mockRes.setHeader = () => mockRes;
    mockRes.status = () => mockRes;
    mockRes.json = () => mockRes;
    (mockRes as unknown as PassThrough).on('data', (c: Buffer) => chunks.push(c));

    await manager.streamSessionZip(db, session.id, mockRes);

    const dto = manager.toPublicDTO(session);
    assert.equal(dto.status, 'concluido');
    assert.equal(dto.completedCount, 2);
    assert.equal(dto.failedItems.length, 1);
    assert.equal(dto.failedItems[0]?.name, 'faltando.jpg');
    assert.ok(Buffer.concat(chunks).length > 0);

    // Verifica cancelamento
    const cancelSession = manager.createSession(['m-ok']);
    assert.equal(manager.cancelSession(cancelSession.id), true);
    assert.equal(manager.toPublicDTO(cancelSession).status, 'cancelado');
  } finally {
    db.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
