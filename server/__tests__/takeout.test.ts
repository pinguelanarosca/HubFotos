import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { HubDatabase } from '../db.ts';
import {
  extractAlbumFromTakeoutPath,
  findUnambiguousSidecarJson,
  importTakeoutFromPath,
  isSafeArchiveEntryPath,
} from '../takeout.ts';

test('blocks Zip-Slip traversal paths and extracts Takeout album names cleanly', () => {
  assert.equal(isSafeArchiveEntryPath('Takeout/Google Fotos/Viagem/foto.jpg'), true);
  assert.equal(isSafeArchiveEntryPath('../etc/passwd'), false);
  assert.equal(isSafeArchiveEntryPath('Takeout/../../segredo.txt'), false);
  assert.equal(isSafeArchiveEntryPath('/abs/path/foto.jpg'), false);
  assert.equal(isSafeArchiveEntryPath('a\\b\\foto.jpg'), false);

  assert.equal(extractAlbumFromTakeoutPath('Takeout/Google Fotos/Praia 2024/img.jpg'), 'Praia 2024');
  assert.equal(extractAlbumFromTakeoutPath('Takeout/Google Fotos/img.jpg'), null);
});

test('matches unambiguous sidecar JSONs and ignores ambiguous matches', () => {
  const exact = findUnambiguousSidecarJson('IMG_10.jpg', [
    'IMG_10.jpg.supplemental-metadata.json',
    'OUTRA.jpg.json',
  ]);
  assert.equal(exact.status, 'ok');
  assert.equal(exact.match, 'IMG_10.jpg.supplemental-metadata.json');

  const amb = findUnambiguousSidecarJson('IMG_10.jpg', [
    'IMG_10.jpg.supplemental-metadata.json',
    'IMG_10.jpg.json',
  ]);
  assert.equal(amb.status, 'ambiguo');
  assert.equal(amb.match, null);

  const missing = findUnambiguousSidecarJson('SEM_JSON.jpg', ['OUTRO.json']);
  assert.equal(missing.status, 'sem_metadados');
});

test('streams ZIP import without duplicating records on re-import and reports ignored/no-metadata items', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-takeout-test-'));
  const zipPath = path.join(tmpDir, 'takeout-sample.zip');
  const db = new HubDatabase(':memory:');

  try {
    const acc = db.createLocalTakeoutAccountSlot('takeout@gmail.com', null);

    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 1 } });
      out.on('close', resolve);
      archive.on('error', reject);
      archive.pipe(out);

      archive.append(Buffer.from('fake-jpeg-bytes'), {
        name: 'Takeout/Google Fotos/Natal 2023/foto_com_json.jpg',
      });
      archive.append(
        JSON.stringify({
          title: 'foto_com_json.jpg',
          photoTakenTime: { timestamp: '1703505600' },
        }),
        {
          name: 'Takeout/Google Fotos/Natal 2023/foto_com_json.jpg.supplemental-metadata.json',
        },
      );
      archive.append(Buffer.from('fake-png-bytes'), {
        name: 'Takeout/Google Fotos/Natal 2023/foto_sem_json.png',
      });
      archive.append(Buffer.from('readme-text'), {
        name: 'Takeout/Google Fotos/Natal 2023/leia-me.txt',
      });
      void archive.finalize();
    });

    const first = await importTakeoutFromPath({
      db,
      accountSub: acc.sub,
      sourcePath: zipPath,
    });

    assert.equal(first.importedCount, 2);
    assert.equal(first.updatedCount, 0);
    assert.equal(first.ignoredCount, 1);
    assert.equal(first.missingMetadataCount, 1);

    const second = await importTakeoutFromPath({
      db,
      accountSub: acc.sub,
      sourcePath: zipPath,
    });

    assert.equal(second.importedCount, 0);
    assert.equal(second.updatedCount, 2);

    const media = db.queryMedia({ accountSub: acc.sub });
    assert.equal(media.total, 2);
    const withJson = media.items.find((i) => i.name === 'foto_com_json.jpg');
    assert.equal(withJson?.albumOrFolder, 'Natal 2023');
    assert.equal(withJson?.hasSidecarMetadata, true);
    assert.equal(withJson?.takenAt, new Date(1703505600 * 1000).toISOString());
  } finally {
    db.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
