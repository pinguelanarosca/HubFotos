import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { startHubServer } from '../../server.ts';
import { ADULT_TEMP_DIR, AdultAnalysisManager } from '../adult-analyzer.ts';
import { HubDatabase } from '../db.ts';
import {
  NUDENET_LABELS,
  NUDENET_MODEL_METADATA,
  NUDENET_RGB_BYTES,
  computeVideoSampleTimestamps,
  decodeNudenetOutput,
  evaluateExplicitDetections,
  getAdultDetectorEnvironment,
  rgb24ToNudenetTensor,
} from '../nudenet.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('pure NudeNet preprocessing, YOLOv8 decoding, explicit-class filtering, and video sampling', () => {
  assert.throws(() => rgb24ToNudenetTensor(Buffer.alloc(10)), /Buffer RGB24 inválido/);

  const rgb = Buffer.alloc(NUDENET_RGB_BYTES, 0);
  rgb[0] = 255;
  rgb[1] = 128;
  rgb[2] = 0;
  const tensor = rgb24ToNudenetTensor(rgb, 320);
  assert.equal(tensor.length, NUDENET_RGB_BYTES);
  assert.ok(Math.abs(tensor[0]! - 1) < 1e-5);
  assert.ok(Math.abs(tensor[320 * 320]! - 128 / 255) < 1e-5);
  assert.equal(tensor[320 * 320 * 2], 0);

  // Synthetic [1, 22, 4] output tensor:
  // anchor 0: FACE_FEMALE (benign) 0.91
  // anchor 1: FEMALE_BREAST_EXPOSED (explicit) 0.72
  // anchor 2: FEMALE_BREAST_EXPOSED overlapping anchor 1 with lower score 0.50 (suppressed by NMS)
  const anchors = 4;
  const data = new Float32Array(22 * anchors);
  const faceIdx = NUDENET_LABELS.indexOf('FACE_FEMALE');
  const breastIdx = NUDENET_LABELS.indexOf('FEMALE_BREAST_EXPOSED');

  data[0 * anchors + 0] = 40;
  data[1 * anchors + 0] = 40;
  data[2 * anchors + 0] = 30;
  data[3 * anchors + 0] = 30;
  data[(4 + faceIdx) * anchors + 0] = 0.91;

  data[0 * anchors + 1] = 160;
  data[1 * anchors + 1] = 160;
  data[2 * anchors + 1] = 80;
  data[3 * anchors + 1] = 80;
  data[(4 + breastIdx) * anchors + 1] = 0.72;

  data[0 * anchors + 2] = 162;
  data[1 * anchors + 2] = 162;
  data[2 * anchors + 2] = 78;
  data[3 * anchors + 2] = 78;
  data[(4 + breastIdx) * anchors + 2] = 0.5;

  const decoded = decodeNudenetOutput(data, [1, 22, anchors], 0.25, 0.45);
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0]?.label, 'FACE_FEMALE');
  assert.equal(decoded[0]?.isExplicitAdult, false);
  assert.equal(decoded[1]?.label, 'FEMALE_BREAST_EXPOSED');
  assert.equal(decoded[1]?.isExplicitAdult, true);

  const evalExplicit = evaluateExplicitDetections(decoded, 0.4, 0.55);
  assert.equal(evalExplicit.detected, true);
  assert.ok(evalExplicit.maxExplicitScore >= 0.71);
  assert.equal(evalExplicit.lowConfidence, false);

  const evalBenignOnly = evaluateExplicitDetections([decoded[0]!], 0.4, 0.55);
  assert.equal(evalBenignOnly.detected, false);
  assert.equal(evalBenignOnly.maxExplicitScore, 0);

  const stdStamps = computeVideoSampleTimestamps(30, false);
  const denseStamps = computeVideoSampleTimestamps(30, true);
  assert.ok(denseStamps.length > stdStamps.length);
  assert.ok(stdStamps.length >= 3 && stdStamps.length <= 10);
  assert.ok(denseStamps.length <= 45);
});

test('batch manager enforces pause/resume across restart, onlyNewOrChanged, failure handling, and manual review protection', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-adult-unit-'));
  const dbPath = path.join(tmpDir, 'unit.sqlite');
  let db = new HubDatabase(dbPath);
  try {
    const acc = db.createLocalTakeoutAccountSlot('lote@gmail.com', 'Lote');
    const folder = path.join(tmpDir, 'takeout');
    await fs.promises.mkdir(folder, { recursive: true });
    const f1 = path.join(folder, 'a.jpg');
    const f2 = path.join(folder, 'b.jpg');
    const f3 = path.join(folder, 'manual.jpg');
    const f4 = path.join(folder, 'missing.jpg');
    await fs.promises.writeFile(f1, 'img1');
    await fs.promises.writeFile(f2, 'img2');
    await fs.promises.writeFile(f3, 'img3');
    // f4 intentionally missing

    for (const [id, name] of [
      ['m1', 'a.jpg'],
      ['m2', 'b.jpg'],
      ['m3', 'manual.jpg'],
      ['m4', 'missing.jpg'],
    ] as const) {
      db.upsertMediaItem({
        id,
        accountSub: acc.sub,
        origin: 'takeout',
        originKey: name,
        takeoutSourceType: 'folder',
        takeoutSourcePath: folder,
        takeoutEntryPath: name,
        name,
        mimeType: 'image/jpeg',
        mediaType: 'photo',
        sizeBytes: 4,
        modifiedTime: '2025-01-01T00:00:00.000Z',
        albumOrFolder: 'Pasta Teste',
      });
    }

    // User manually reviewed m3 before automated run
    db.updateAdultStatus(['m3'], 'revisado_manualmente', false);

    let callCount = 0;
    let manager = new AdultAnalysisManager(db, {
      autoResumeOnBoot: false,
      analyzer: async ({ filePath }) => {
        callCount += 1;
        await sleep(30);
        if (filePath.endsWith('b.jpg')) {
          return {
            status: 'possivel_conteudo_adulto',
            score: 0.88,
            lowConfidence: false,
            timestampsSec: [],
            framesAnalyzed: 1,
            modelVersion: NUDENET_MODEL_METADATA.version,
            detectedLabels: ['FEMALE_BREAST_EXPOSED'],
          };
        }
        return {
          status: 'sem_sinal_detectado',
          score: 0.02,
          lowConfidence: false,
          timestampsSec: [],
          framesAnalyzed: 1,
          modelVersion: NUDENET_MODEL_METADATA.version,
          detectedLabels: [],
        };
      },
    });

    const job = manager.startJob({
      scopeType: 'all',
      onlyNewOrChanged: false,
      denseVideo: false,
    });
    // m3 should already be excluded as manual override
    assert.equal(job.totalItems, 3);
    assert.equal(job.skippedManualCount, 1);

    // Pause quickly after first item starts
    await sleep(15);
    const paused = manager.pauseJob(job.id);
    assert.equal(paused.status, 'pausado');
    manager.dispose();
    db.close();

    // Simulate process restart by reopening SQLite + constructing fresh manager
    db = new HubDatabase(dbPath);
    let resumedCalls = 0;
    manager = new AdultAnalysisManager(db, {
      autoResumeOnBoot: true,
      analyzer: async ({ filePath }) => {
        resumedCalls += 1;
        if (filePath.endsWith('b.jpg')) {
          return {
            status: 'possivel_conteudo_adulto',
            score: 0.88,
            lowConfidence: false,
            timestampsSec: [],
            framesAnalyzed: 1,
            modelVersion: NUDENET_MODEL_METADATA.version,
            detectedLabels: ['FEMALE_BREAST_EXPOSED'],
          };
        }
        return {
          status: 'sem_sinal_detectado',
          score: 0.02,
          lowConfidence: false,
          timestampsSec: [],
          framesAnalyzed: 1,
          modelVersion: NUDENET_MODEL_METADATA.version,
          detectedLabels: [],
        };
      },
    });

    // Since job was explicitly paused, boot keeps it paused until user resumes
    const afterBoot = manager.getCurrentOrLatestJob()!;
    assert.equal(afterBoot.status, 'pausado');
    manager.resumeJob(afterBoot.id);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const curr = manager.getCurrentOrLatestJob()!;
      if (curr.status === 'concluido') break;
      await sleep(30);
    }

    const done = manager.getCurrentOrLatestJob()!;
    assert.equal(done.status, 'concluido');
    assert.equal(done.failedCount, 1);
    assert.ok(resumedCalls >= 1 || callCount >= 2);

    assert.equal(db.getMediaById('m1')?.adultStatus, 'sem_sinal_detectado');
    assert.equal(db.getMediaById('m2')?.adultStatus, 'possivel_conteudo_adulto');
    assert.equal(db.getMediaById('m3')?.adultStatus, 'revisado_manualmente');
    assert.equal(db.getMediaById('m3')?.adultManualOverride, true);
    assert.equal(db.getMediaById('m4')?.adultStatus, 'falha_na_analise');
    assert.ok(db.getMediaById('m4')?.adultError?.includes('não encontrado'));

    // onlyNewOrChanged=true should only pick up failed item (m4), skipping m1, m2 (unchanged) and m3 (manual)
    const retrySelection = db.selectTargetMediaIdsForAdultAnalysis({
      scopeType: 'all',
      onlyNewOrChanged: true,
    });
    assert.deepEqual(retrySelection.mediaIds, ['m4']);
    assert.equal(retrySelection.skippedManualCount, 1);
    assert.equal(retrySelection.skippedUnchangedCount, 2);

    manager.dispose();
  } finally {
    db.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ACCEPTANCE: real ONNX CPU inference + ffmpeg on Ubuntu (photo, video, failure), filter query, restart persistence, and manual review preservation', async (t) => {
  const env = getAdultDetectorEnvironment();
  if (!env.available) {
    t.skip(`Ambiente sem modelo/ffmpeg local pronto: ${env.reason}`);
    return;
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-adult-acceptance-'));
  const distDir = path.join(tmpDir, 'dist');
  const mediaDir = path.join(tmpDir, 'takeout-media', 'Album Teste');
  await fs.promises.mkdir(distDir, { recursive: true });
  await fs.promises.mkdir(mediaDir, { recursive: true });
  await fs.promises.writeFile(path.join(distDir, 'index.html'), '<html><body>HubFotos</body></html>');

  // Create lawful test fixtures via ffmpeg: 1 real photo, 1 real MP4 video, and 1 corrupt failure file
  const photoPath = path.join(mediaDir, 'foto_teste.jpg');
  const videoPath = path.join(mediaDir, 'video_teste.mp4');
  const brokenPath = path.join(mediaDir, 'arquivo_corrompido.jpg');

  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=1', '-frames:v', '1', photoPath],
    { timeout: 10000 },
  );
  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '3.5', '-pix_fmt', 'yuv420p', videoPath],
    { timeout: 15000 },
  );
  await fs.promises.writeFile(brokenPath, Buffer.from('not-a-valid-jpeg-stream-0000'));

  const dbPath = path.join(tmpDir, 'acceptance.sqlite');
  let port = await getFreePort();
  let handle = await startHubServer({
    port,
    host: '127.0.0.1',
    dbPath,
    appRoot: tmpDir,
    enableVite: false,
  });

  try {
    // Seed 1 local account + 3 media items (takeout folder)
    const acc = handle.db.createLocalTakeoutAccountSlot('aceite@gmail.com', 'Aceite');
    const takeoutRoot = path.join(tmpDir, 'takeout-media');
    handle.db.upsertMediaItem({
      id: 'acc-photo',
      accountSub: acc.sub,
      origin: 'takeout',
      originKey: 'Album Teste/foto_teste.jpg',
      takeoutSourceType: 'folder',
      takeoutSourcePath: takeoutRoot,
      takeoutEntryPath: 'Album Teste/foto_teste.jpg',
      name: 'foto_teste.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: fs.statSync(photoPath).size,
      albumOrFolder: 'Album Teste',
    });
    handle.db.upsertMediaItem({
      id: 'acc-video',
      accountSub: acc.sub,
      origin: 'takeout',
      originKey: 'Album Teste/video_teste.mp4',
      takeoutSourceType: 'folder',
      takeoutSourcePath: takeoutRoot,
      takeoutEntryPath: 'Album Teste/video_teste.mp4',
      name: 'video_teste.mp4',
      mimeType: 'video/mp4',
      mediaType: 'video',
      sizeBytes: fs.statSync(videoPath).size,
      albumOrFolder: 'Album Teste',
    });
    handle.db.upsertMediaItem({
      id: 'acc-broken',
      accountSub: acc.sub,
      origin: 'takeout',
      originKey: 'Album Teste/arquivo_corrompido.jpg',
      takeoutSourceType: 'folder',
      takeoutSourcePath: takeoutRoot,
      takeoutEntryPath: 'Album Teste/arquivo_corrompido.jpg',
      name: 'arquivo_corrompido.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: fs.statSync(brokenPath).size,
      albumOrFolder: 'Album Teste',
    });

    // 1. Verify /api/environment reports local detector ready with model metadata
    const envResp = await fetch(`http://127.0.0.1:${port}/api/environment`);
    assert.equal(envResp.status, 200);
    const envBody = (await envResp.json()) as {
      localAnalysis: { adultClassifierAvailable: boolean; adultModelMetadata?: { version: string; license: string } };
    };
    assert.equal(envBody.localAnalysis.adultClassifierAvailable, true);
    assert.equal(envBody.localAnalysis.adultModelMetadata?.license, 'MIT');

    // 2. Start batch job via real HTTP API
    const startResp = await fetch(`http://127.0.0.1:${port}/api/adult-analysis/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeType: 'folder',
        albumOrFolder: 'Album Teste',
        onlyNewOrChanged: false,
        denseVideo: false,
      }),
    });
    assert.equal(startResp.status, 202);
    const { job } = (await startResp.json()) as { job: { id: string; totalItems: number } };
    assert.equal(job.totalItems, 3);

    // Poll until completed
    type JobPollSnapshot = {
      status: string;
      processedCount: number;
      cleanCount: number;
      failedCount: number;
    } | null;
    let latestJob: JobPollSnapshot = null;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const stResp = await fetch(`http://127.0.0.1:${port}/api/adult-analysis/status`);
      const stBody = (await stResp.json()) as { job: JobPollSnapshot };
      latestJob = stBody.job;
      if (latestJob && latestJob.status === 'concluido') break;
      await sleep(100);
    }
    assert.ok(latestJob);
    assert.equal(latestJob.status, 'concluido');
    assert.equal(latestJob.processedCount, 3);
    assert.equal(latestJob.cleanCount, 2);
    assert.equal(latestJob.failedCount, 1);

    // Verify zero temporary files remain in ADULT_TEMP_DIR
    if (fs.existsSync(ADULT_TEMP_DIR)) {
      assert.equal(fs.readdirSync(ADULT_TEMP_DIR).length, 0);
    }

    // 3. Verify combinable filters return automated results WITHOUT manual tagging
    const cleanVideosResp = await fetch(
      `http://127.0.0.1:${port}/api/media?adultStatus=sem_sinal_detectado&mediaType=video&accountSub=${encodeURIComponent(acc.sub)}&albumOrFolder=${encodeURIComponent('Album Teste')}`,
    );
    const cleanVideos = (await cleanVideosResp.json()) as {
      total: number;
      items: Array<{
        id: string;
        adultStatus: string;
        adultModelVersion: string | null;
        adultScore: number | null;
        adultAnalyzedAt: string | null;
        adultManualOverride: boolean;
      }>;
    };
    assert.equal(cleanVideos.total, 1);
    assert.equal(cleanVideos.items[0]?.id, 'acc-video');
    assert.equal(cleanVideos.items[0]?.adultModelVersion, NUDENET_MODEL_METADATA.version);
    assert.ok(typeof cleanVideos.items[0]?.adultScore === 'number');
    assert.ok(Boolean(cleanVideos.items[0]?.adultAnalyzedAt));
    assert.equal(cleanVideos.items[0]?.adultManualOverride, false);

    // Failure case must stay 'falha_na_analise', NEVER 'sem_sinal_detectado'
    const failedResp = await fetch(`http://127.0.0.1:${port}/api/media?adultStatus=falha_na_analise`);
    const failedBody = (await failedResp.json()) as {
      total: number;
      items: Array<{ id: string; adultError: string | null }>;
    };
    assert.equal(failedBody.total, 1);
    assert.equal(failedBody.items[0]?.id, 'acc-broken');
    assert.ok(Boolean(failedBody.items[0]?.adultError));

    // 4. Close server + DB and restart server to prove persistence in SQLite
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
    handle.db.close();

    port = await getFreePort();
    handle = await startHubServer({
      port,
      host: '127.0.0.1',
      dbPath,
      appRoot: tmpDir,
      enableVite: false,
    });

    const afterRestartResp = await fetch(
      `http://127.0.0.1:${port}/api/media?adultStatus=sem_sinal_detectado`,
    );
    const afterRestart = (await afterRestartResp.json()) as { total: number };
    assert.equal(afterRestart.total, 2);

    // 5. Mark manual review on photo and run dense video re-analysis -> manual review MUST be preserved
    const manualResp = await fetch(`http://127.0.0.1:${port}/api/media/adult-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaIds: ['acc-photo'],
        adultStatus: 'possivel_conteudo_adulto',
        lowConfidence: false,
      }),
    });
    assert.equal(manualResp.status, 200);

    const denseResp = await fetch(`http://127.0.0.1:${port}/api/adult-analysis/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeType: 'all',
        onlyNewOrChanged: false,
        denseVideo: true,
      }),
    });
    assert.equal(denseResp.status, 202);
    const { job: denseJob } = (await denseResp.json()) as {
      job: { skippedManualCount: number; totalItems: number };
    };
    assert.equal(denseJob.skippedManualCount, 1);
    assert.equal(denseJob.totalItems, 2);

    const deadline2 = Date.now() + 25_000;
    while (Date.now() < deadline2) {
      const stResp = await fetch(`http://127.0.0.1:${port}/api/adult-analysis/status`);
      const stBody = (await stResp.json()) as { job: { status: string } };
      if (stBody.job.status === 'concluido') break;
      await sleep(100);
    }

    const checkPhoto = handle.db.getMediaById('acc-photo');
    assert.equal(checkPhoto?.adultStatus, 'possivel_conteudo_adulto');
    assert.equal(checkPhoto?.adultManualOverride, true);
  } finally {
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
    handle.db.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('auto-resumes interrupted em_andamento job on boot, handles cancel, and upgrades videos for denseVideo with onlyNewOrChanged', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-adult-boot-'));
  const dbPath = path.join(tmpDir, 'boot.sqlite');
  let db = new HubDatabase(dbPath);
  try {
    const acc = db.createLocalTakeoutAccountSlot('retomada@gmail.com', 'Retomada');
    const folder = path.join(tmpDir, 'media');
    await fs.promises.mkdir(folder, { recursive: true });
    await fs.promises.writeFile(path.join(folder, 'v1.mp4'), 'vid1');
    await fs.promises.writeFile(path.join(folder, 'v2.mp4'), 'vid2');
    await fs.promises.writeFile(path.join(folder, 'p1.jpg'), 'pic1');

    for (const [id, name, type] of [
      ['v1', 'v1.mp4', 'video'],
      ['v2', 'v2.mp4', 'video'],
      ['p1', 'p1.jpg', 'photo'],
    ] as const) {
      db.upsertMediaItem({
        id,
        accountSub: acc.sub,
        origin: 'takeout',
        originKey: name,
        takeoutSourceType: 'folder',
        takeoutSourcePath: folder,
        takeoutEntryPath: name,
        name,
        mimeType: type === 'video' ? 'video/mp4' : 'image/jpeg',
        mediaType: type,
        sizeBytes: 4,
        modifiedTime: '2025-02-01T00:00:00.000Z',
      });
    }

    // 1. Simulate crash mid-job: v1 already in 'analisando', job left 'em_andamento'
    const crashedJob = db.createAdultAnalysisJob({
      id: 'crashed-job-1',
      scopeType: 'all',
      scopeLabel: 'Toda a mídia indexada',
      accountSub: null,
      albumOrFolder: null,
      onlyNewOrChanged: false,
      denseVideo: false,
      mediaIds: ['v1', 'p1'],
      skippedManualCount: 0,
    });
    db.markItemAnalyzing('v1');
    db.close();

    // 2. Boot new manager with autoResumeOnBoot=true -> should heal 'analisando' and finish automatically
    db = new HubDatabase(dbPath);
    let seenDenseFlags: boolean[] = [];
    let manager = new AdultAnalysisManager(db, {
      autoResumeOnBoot: true,
      analyzer: async ({ denseVideo }) => {
        seenDenseFlags.push(Boolean(denseVideo));
        return {
          status: 'sem_sinal_detectado',
          score: 0.01,
          lowConfidence: false,
          timestampsSec: [],
          framesAnalyzed: 1,
          modelVersion: NUDENET_MODEL_METADATA.version,
          detectedLabels: [],
        };
      },
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const curr = db.getAdultAnalysisJob(crashedJob.id);
      if (curr?.status === 'concluido') break;
      await sleep(25);
    }
    assert.equal(db.getAdultAnalysisJob(crashedJob.id)?.status, 'concluido');
    assert.equal(db.getMediaById('v1')?.adultStatus, 'sem_sinal_detectado');
    assert.equal(db.getMediaById('p1')?.adultStatus, 'sem_sinal_detectado');
    manager.dispose();

    // 3. denseVideo=true + onlyNewOrChanged=true should pick up v1 (and v2), skipping p1 (already analyzed photo)
    const denseSelection = db.selectTargetMediaIdsForAdultAnalysis({
      scopeType: 'all',
      onlyNewOrChanged: true,
      denseVideo: true,
    });
    assert.deepEqual(new Set(denseSelection.mediaIds), new Set(['v1', 'v2']));
    assert.equal(denseSelection.skippedUnchangedCount, 1);

    // 4. Test cancelJob mid-flight restores in-flight item out of 'analisando'
    manager = new AdultAnalysisManager(db, {
      autoResumeOnBoot: false,
      analyzer: async () => {
        await sleep(300);
        return {
          status: 'sem_sinal_detectado',
          score: 0,
          lowConfidence: false,
          timestampsSec: [],
          framesAnalyzed: 1,
          modelVersion: NUDENET_MODEL_METADATA.version,
          detectedLabels: [],
        };
      },
    });
    const job2 = manager.startJob({
      scopeType: 'selected',
      mediaIds: ['v2'],
      onlyNewOrChanged: false,
      denseVideo: true,
    });
    await sleep(30);
    const canceled = manager.cancelJob(job2.id);
    assert.equal(canceled.status, 'cancelado');
    assert.equal(db.getMediaById('v2')?.adultStatus, 'nao_analisado');
    manager.dispose();
  } finally {
    db.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ACCEPTANCE: real ONNX inference on Takeout ZIP, Drive HTTP stream, and 0-frame video failure leaves zero temp copies', async (t) => {
  const env = getAdultDetectorEnvironment();
  if (!env.available) {
    t.skip(`Ambiente sem modelo/ffmpeg local pronto: ${env.reason}`);
    return;
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-adult-sources-'));
  const photoPath = path.join(tmpDir, 'zip_foto.jpg');
  const drivePhotoPath = path.join(tmpDir, 'drive_foto.jpg');
  const audioOnlyMp4 = path.join(tmpDir, 'audio_sem_video.mp4');
  const zipPath = path.join(tmpDir, 'takeout.zip');

  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=1', '-frames:v', '1', photoPath],
    { timeout: 10000 },
  );
  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240', '-frames:v', '1', drivePhotoPath],
    { timeout: 10000 },
  );
  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', '-c:a', 'aac', audioOnlyMp4],
    { timeout: 10000 },
  );

  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 6 } });
    output.on('close', () => resolve());
    archive.on('error', reject);
    archive.pipe(output);
    archive.file(photoPath, { name: 'Takeout/Google Fotos/Viagem/zip_foto.jpg' });
    void archive.finalize();
  });

  const driveBytes = await fs.promises.readFile(drivePhotoPath);
  const driveServer = http.createServer((req, res) => {
    if (req.url === '/drive/v3/files/drive-file-1?alt=media&supportsAllDrives=true') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(driveBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => driveServer.listen(0, '127.0.0.1', () => resolve()));
  const drivePort = (driveServer.address() as net.AddressInfo).port;

  const dbPath = path.join(tmpDir, 'sources.sqlite');
  const db = new HubDatabase(dbPath);
  let manager: AdultAnalysisManager | null = null;
  try {
    const oauthAcc = db.upsertOAuthAccount({
      sub: 'google-sub-drive',
      email: 'drive@gmail.com',
      displayName: 'Drive Real',
      status: 'conectada',
      statusDetail: null,
      scopeMode: 'drive.readonly',
      grantedScopes: 'openid email https://www.googleapis.com/auth/drive.readonly',
      accessToken: 'fake-access-token',
      refreshToken: 'fake-refresh-token',
      tokenExpiresAt: Date.now() + 3600_000,
    });

    db.upsertMediaItem({
      id: 'zip-photo-1',
      accountSub: oauthAcc.sub,
      origin: 'takeout',
      originKey: 'Takeout/Google Fotos/Viagem/zip_foto.jpg',
      takeoutSourceType: 'zip',
      takeoutSourcePath: zipPath,
      takeoutEntryPath: 'Takeout/Google Fotos/Viagem/zip_foto.jpg',
      name: 'zip_foto.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: fs.statSync(photoPath).size,
      albumOrFolder: 'Viagem',
    });

    db.upsertMediaItem({
      id: 'drive-photo-1',
      accountSub: oauthAcc.sub,
      origin: 'drive',
      originKey: 'drive-file-1',
      driveFileId: 'drive-file-1',
      name: 'drive_foto.jpg',
      mimeType: 'image/jpeg',
      mediaType: 'photo',
      sizeBytes: driveBytes.length,
      albumOrFolder: 'Drive Pasta',
    });

    db.upsertMediaItem({
      id: 'audio-only-video-1',
      accountSub: oauthAcc.sub,
      origin: 'takeout',
      originKey: 'audio_sem_video.mp4',
      takeoutSourceType: 'folder',
      takeoutSourcePath: tmpDir,
      takeoutEntryPath: 'audio_sem_video.mp4',
      name: 'audio_sem_video.mp4',
      mimeType: 'video/mp4',
      mediaType: 'video',
      sizeBytes: fs.statSync(audioOnlyMp4).size,
    });

    const mockDriveFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rewritten = url.replace('https://www.googleapis.com', `http://127.0.0.1:${drivePort}`);
      return fetch(rewritten, init);
    };

    manager = new AdultAnalysisManager(db, {
      autoResumeOnBoot: false,
      fetchImpl: mockDriveFetch,
    });

    const job = manager.startJob({
      scopeType: 'all',
      onlyNewOrChanged: false,
      denseVideo: false,
    });
    assert.equal(job.totalItems, 3);

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const curr = manager.getCurrentOrLatestJob()!;
      if (curr.status === 'concluido') break;
      await sleep(100);
    }

    const done = manager.getCurrentOrLatestJob()!;
    assert.equal(done.status, 'concluido');
    assert.equal(done.cleanCount, 2);
    assert.equal(done.failedCount, 1);

    assert.equal(db.getMediaById('zip-photo-1')?.adultStatus, 'sem_sinal_detectado');
    assert.equal(db.getMediaById('drive-photo-1')?.adultStatus, 'sem_sinal_detectado');
    const audioFailed = db.getMediaById('audio-only-video-1');
    assert.equal(audioFailed?.adultStatus, 'falha_na_analise');
    assert.ok(Boolean(audioFailed?.adultError));

    if (fs.existsSync(ADULT_TEMP_DIR)) {
      assert.equal(fs.readdirSync(ADULT_TEMP_DIR).length, 0);
    }
  } finally {
    manager?.dispose();
    await new Promise<void>((resolve) => driveServer.close(() => resolve()));
    db.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
