import test from 'node:test';
import assert from 'node:assert/strict';
import { HubDatabase, MAX_GOOGLE_ACCOUNTS } from '../db.ts';

test('enforces up to 9 Google accounts and keeps disconnection isolated per sub', () => {
  const db = new HubDatabase(':memory:');
  try {
    for (let i = 1; i <= MAX_GOOGLE_ACCOUNTS; i++) {
      db.upsertOAuthAccount({
        sub: `sub-${i}`,
        email: `conta${i}@gmail.com`,
        displayName: `Conta ${i}`,
        status: 'conectada',
        statusDetail: null,
        scopeMode: 'drive.readonly',
        grantedScopes: 'openid email https://www.googleapis.com/auth/drive.readonly',
        accessToken: `access-${i}`,
        refreshToken: `refresh-${i}`,
        tokenExpiresAt: Date.now() + 3600_000,
      });
    }

    assert.equal(db.countAccounts(), 9);

    assert.throws(
      () =>
        db.upsertOAuthAccount({
          sub: 'sub-10',
          email: 'conta10@gmail.com',
          displayName: 'Conta 10',
          status: 'conectada',
          statusDetail: null,
          scopeMode: 'drive.readonly',
          grantedScopes: 'https://www.googleapis.com/auth/drive.readonly',
          accessToken: 'access-10',
          refreshToken: 'refresh-10',
          tokenExpiresAt: Date.now() + 3600_000,
        }),
      /Limite máximo de 9 contas Google/,
    );

    db.disconnectAccount('sub-2', false);
    const acc1 = db.getAccountInternal('sub-1');
    const acc2 = db.getAccountInternal('sub-2');
    assert.equal(acc1?.status, 'conectada');
    assert.equal(acc1?.access_token, 'access-1');
    assert.equal(acc2?.status, 'token_expirado');
    assert.equal(acc2?.access_token, null);
    assert.equal(acc2?.refresh_token, null);

    db.disconnectAccount('sub-3', true);
    assert.equal(db.getAccountInternal('sub-3'), null);
    assert.equal(db.countAccounts(), 8);
  } finally {
    db.close();
  }
});

test('promotes local Takeout slot to official Google sub on OAuth match and supports combinable filters', () => {
  const db = new HubDatabase(':memory:');
  try {
    const localAcc = db.createLocalTakeoutAccountSlot('pessoal@gmail.com', 'Arquivo');
    assert.ok(localAcc.sub.startsWith('local:'));

    const batchId = 'batch-1';
    db.createTakeoutBatch({
      id: batchId,
      accountSub: localAcc.sub,
      sourceType: 'folder',
      sourcePath: '/tmp/takeout',
    });

    db.upsertMediaItem({
      id: 'media-1',
      accountSub: localAcc.sub,
      origin: 'takeout',
      originKey: 'Album Ferias/IMG_01.jpg',
      takeoutBatchId: batchId,
      takeoutSourceType: 'folder',
      takeoutSourcePath: '/tmp/takeout',
      takeoutEntryPath: 'Album Ferias/IMG_01.jpg',
      name: 'IMG_01.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: 1024,
      takenAt: '2024-07-15T10:00:00.000Z',
      albumOrFolder: 'Album Ferias',
    });

    db.upsertOAuthAccount({
      sub: 'google-sub-123',
      email: 'pessoal@gmail.com',
      displayName: 'Pessoal',
      status: 'conectada',
      statusDetail: null,
      scopeMode: 'drive.readonly',
      grantedScopes: 'https://www.googleapis.com/auth/drive.readonly',
      accessToken: 'tok',
      refreshToken: 'ref',
      tokenExpiresAt: Date.now() + 3600_000,
    });

    assert.equal(db.countAccounts(), 1);
    db.addTags(['media-1'], ['Viagem de julho']);
    db.addPeople(['media-1'], ['Pessoa X']);
    db.updateAdultStatus(['media-1'], 'revisado_manualmente', true);

    const filtered = db.queryMedia({
      accountSub: 'google-sub-123',
      origin: 'takeout',
      mediaType: 'photo',
      dateFrom: '2024-07-01',
      dateTo: '2024-07-31',
      albumOrFolder: 'Album Ferias',
      tag: 'Viagem de julho',
      person: 'Pessoa X',
      adultStatus: 'baixa_confianca',
    });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.items[0]?.name, 'IMG_01.jpg');

    const wiped = db.wipeDerivedLocalData();
    assert.equal(wiped.deletedPeopleCount, 1);
    assert.equal(wiped.resetAdultCount, 1);
    const afterWipe = db.getMediaById('media-1');
    assert.deepEqual(afterWipe?.people, []);
    assert.equal(afterWipe?.adultStatus, 'nao_analisado');
    assert.equal(afterWipe?.adultLowConfidence, false);
  } finally {
    db.close();
  }
});
