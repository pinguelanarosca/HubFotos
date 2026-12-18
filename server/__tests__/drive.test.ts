import test from 'node:test';
import assert from 'node:assert/strict';
import { HubDatabase } from '../db.ts';
import { buildDriveMediaQuery, parseExifOrIsoTimestamp, syncDriveAccount } from '../drive.ts';

test('builds read-only Drive query with optional folder restriction', () => {
  const allQuery = buildDriveMediaQuery([]);
  assert.equal(
    allQuery,
    "trashed = false and (mimeType contains 'image/' or mimeType contains 'video/')",
  );

  const folderQuery = buildDriveMediaQuery(['folder_A', 'folder-B']);
  assert.ok(folderQuery.includes("'folder_A' in parents or 'folder-B' in parents"));

  assert.throws(() => buildDriveMediaQuery(["bad'id"]), /ID de pasta do Drive inválido/);
});

test('parses EXIF timestamps and syncs paginated Drive v3 metadata respecting canDownload', async () => {
  assert.equal(parseExifOrIsoTimestamp('2025:02:10 14:30:00'), '2025-02-10T14:30:00.000Z');

  const db = new HubDatabase(':memory:');
  try {
    db.upsertOAuthAccount({
      sub: 'sub-drive',
      email: 'drive@gmail.com',
      displayName: 'Drive User',
      status: 'conectada',
      statusDetail: null,
      scopeMode: 'drive.readonly',
      grantedScopes: 'https://www.googleapis.com/auth/drive.readonly',
      accessToken: 'valid-token',
      refreshToken: 'ref-token',
      tokenExpiresAt: Date.now() + 3600_000,
    });
    db.setSelectedDriveFolders('sub-drive', [{ id: 'pasta1', name: 'Viagem' }]);

    let callCount = 0;
    const fakeDriveFetch: typeof fetch = async (input, init) => {
      assert.equal(init?.method ?? 'GET', 'GET');
      const url = new URL(String(input));
      callCount += 1;
      if (callCount === 1) {
        assert.equal(url.searchParams.get('pageToken'), null);
        return new Response(
          JSON.stringify({
            nextPageToken: 'page-2',
            files: [
              {
                id: 'file-1',
                name: 'foto1.jpg',
                mimeType: 'image/jpeg',
                size: '2048',
                parents: ['pasta1'],
                capabilities: { canDownload: true },
                imageMediaMetadata: { time: '2025:01:05 09:00:00', width: 1920, height: 1080 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      assert.equal(url.searchParams.get('pageToken'), 'page-2');
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file-2',
              name: 'video-restrito.mp4',
              mimeType: 'video/mp4',
              size: '50000',
              parents: ['pasta1'],
              capabilities: { canDownload: false },
              videoMediaMetadata: { width: 1280, height: 720, durationMillis: '12000' },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await syncDriveAccount(db, 'sub-drive', fakeDriveFetch);
    assert.equal(res.pages, 2);
    assert.equal(res.totalSynced, 2);
    assert.equal(res.inserted, 2);

    const media = db.queryMedia({ accountSub: 'sub-drive' });
    assert.equal(media.total, 2);
    const restricted = media.items.find((i) => i.name === 'video-restrito.mp4');
    assert.equal(restricted?.canDownload, false);
    assert.equal(restricted?.albumOrFolder, 'Viagem');
  } finally {
    db.close();
  }
});
