import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { HubDatabase } from './db.ts';
import { fetchDriveMediaResponse } from './drive.ts';
import {
  NUDENET_MODEL_METADATA,
  type LocalMediaAnalysisResult,
  analyzeLocalMediaFile,
  getAdultDetectorEnvironment,
} from './nudenet.ts';
import { isSafeArchiveEntryPath, openZipEntryStream } from './takeout.ts';
import type { AdultAnalysisJobDTO, AdultAnalysisScope, MediaItemDTO } from './types.ts';

export const ADULT_TEMP_DIR = path.join(os.tmpdir(), 'hubfotos-adult-tmp');
export const DEFAULT_MAX_TEMP_ANALYSIS_BYTES = 1024 * 1024 * 1024; // 1 GiB

export type MediaAnalyzerFn = (params: {
  filePath: string;
  mediaType: 'photo' | 'video';
  denseVideo?: boolean;
  threshold?: number;
  signal?: AbortSignal;
}) => Promise<LocalMediaAnalysisResult>;

export interface StartAdultAnalysisInput {
  scopeType: AdultAnalysisScope;
  accountSub?: string | null;
  albumOrFolder?: string | null;
  mediaIds?: string[];
  onlyNewOrChanged?: boolean;
  denseVideo?: boolean;
}

function getMaxTempBytes(): number {
  const raw = Number(process.env['HUB_ADULT_MAX_FILE_BYTES']);
  if (Number.isFinite(raw) && raw >= 1024 * 1024) {
    return raw;
  }
  return DEFAULT_MAX_TEMP_ANALYSIS_BYTES;
}

function getBatchConcurrency(): number {
  const raw = Number(process.env['HUB_ADULT_CONCURRENCY']);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.min(Math.floor(raw), 2);
  }
  return 1;
}

async function writeStreamToBoundedTempFile(
  readable: Readable,
  destPath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  let totalBytes = 0;

  return new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      readable.destroy();
      out.destroy();
      fs.rmSync(destPath, { force: true });
      reject(err);
    };

    const onAbort = () => {
      fail(new Error('Análise pausada ou cancelada pelo usuário.'));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    readable.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(
          new Error(
            `Arquivo excede o limite temporário de análise (${Math.round(maxBytes / (1024 * 1024))} MB).`,
          ),
        );
      }
    });

    readable.once('error', (err) => fail(err));
    out.once('error', (err) => fail(err));
    out.once('finish', () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    });

    readable.pipe(out);
  });
}

export class AdultAnalysisManager {
  private readonly db: HubDatabase;
  private readonly analyzer: MediaAnalyzerFn;
  private readonly fetchImpl: typeof fetch;
  private activeAbortController: AbortController | null = null;
  private activeRunPromise: Promise<void> | null = null;
  private pauseRequested = false;
  private cancelRequested = false;
  private disposed = false;

  constructor(
    db: HubDatabase,
    options?: {
      analyzer?: MediaAnalyzerFn;
      fetchImpl?: typeof fetch;
      autoResumeOnBoot?: boolean;
    },
  ) {
    this.db = db;
    this.analyzer = options?.analyzer ?? analyzeLocalMediaFile;
    this.fetchImpl = options?.fetchImpl ?? fetch;

    this.cleanupStaleTempDir();
    const interrupted = this.db.healInterruptedAdultAnalysisOnBoot();
    if (
      options?.autoResumeOnBoot !== false &&
      interrupted &&
      (interrupted.status === 'em_andamento' || interrupted.status === 'aguardando')
    ) {
      this.launchLoop(interrupted.id);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.activeAbortController?.abort();
  }

  private cleanupStaleTempDir(): void {
    try {
      if (fs.existsSync(ADULT_TEMP_DIR)) {
        for (const entry of fs.readdirSync(ADULT_TEMP_DIR)) {
          fs.rmSync(path.join(ADULT_TEMP_DIR, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // ignore temp cleanup best effort
    }
  }

  public getCurrentOrLatestJob(): AdultAnalysisJobDTO | null {
    return this.db.getActiveOrPausedAdultAnalysisJob() ?? this.db.getLatestAdultAnalysisJob();
  }

  public startJob(input: StartAdultAnalysisInput): AdultAnalysisJobDTO {
    if (!this.analyzer || this.analyzer === analyzeLocalMediaFile) {
      const env = getAdultDetectorEnvironment();
      if (!env.available) {
        const err = new Error(env.reason) as Error & { statusCode?: number };
        err.statusCode = 400;
        throw err;
      }
    }

    const existingActive = this.db.getActiveOrPausedAdultAnalysisJob();
    if (existingActive) {
      const err = new Error(
        existingActive.status === 'pausado'
          ? 'Existe um lote pausado. Retome ou cancele o lote atual antes de iniciar outro.'
          : 'Já existe uma análise automática em andamento.',
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }

    const selection = this.db.selectTargetMediaIdsForAdultAnalysis({
      scopeType: input.scopeType,
      accountSub: input.accountSub ?? null,
      albumOrFolder: input.albumOrFolder ?? null,
      mediaIds: input.mediaIds,
      onlyNewOrChanged: Boolean(input.onlyNewOrChanged),
      denseVideo: Boolean(input.denseVideo),
    });

    const scopeLabel = this.buildScopeLabel(input);
    const job = this.db.createAdultAnalysisJob({
      id: crypto.randomUUID(),
      scopeType: input.scopeType,
      scopeLabel,
      accountSub: input.accountSub ?? null,
      albumOrFolder: input.albumOrFolder ?? null,
      onlyNewOrChanged: Boolean(input.onlyNewOrChanged),
      denseVideo: Boolean(input.denseVideo),
      mediaIds: selection.mediaIds,
      skippedManualCount: selection.skippedManualCount,
    });

    if (job.status === 'em_andamento') {
      this.launchLoop(job.id);
    }

    return job;
  }

  public pauseJob(jobId: string): AdultAnalysisJobDTO {
    const job = this.db.getAdultAnalysisJob(jobId);
    if (!job) {
      throw new Error('Lote de análise não encontrado.');
    }
    if (job.status === 'pausado') return job;
    if (job.status !== 'em_andamento' && job.status !== 'aguardando') {
      throw new Error('Apenas lotes em andamento podem ser pausados.');
    }
    this.pauseRequested = true;
    this.activeAbortController?.abort();
    const updated = this.db.updateAdultJobState(jobId, {
      status: 'pausado',
      currentItemId: null,
      currentItemName: null,
    });
    return updated!;
  }

  public resumeJob(jobId: string): AdultAnalysisJobDTO {
    if (!this.analyzer || this.analyzer === analyzeLocalMediaFile) {
      const env = getAdultDetectorEnvironment();
      if (!env.available) {
        throw new Error(env.reason);
      }
    }
    const job = this.db.getAdultAnalysisJob(jobId);
    if (!job) {
      throw new Error('Lote de análise não encontrado.');
    }
    if (job.status !== 'pausado' && job.status !== 'em_andamento') {
      throw new Error('Este lote não pode mais ser retomado.');
    }
    const updated = this.db.updateAdultJobState(jobId, {
      status: 'em_andamento',
      errorMessage: null,
    })!;
    this.launchLoop(jobId);
    return updated;
  }

  public cancelJob(jobId: string): AdultAnalysisJobDTO {
    const job = this.db.getAdultAnalysisJob(jobId);
    if (!job) {
      throw new Error('Lote de análise não encontrado.');
    }
    if (job.status === 'concluido' || job.status === 'cancelado' || job.status === 'erro') {
      return job;
    }
    this.cancelRequested = true;
    this.activeAbortController?.abort();
    this.db.revertJobAnalyzingItemsToPending(jobId);
    const updated = this.db.updateAdultJobState(jobId, {
      status: 'cancelado',
      currentItemId: null,
      currentItemName: null,
      finishedAt: new Date().toISOString(),
    });
    return updated!;
  }

  private buildScopeLabel(input: StartAdultAnalysisInput): string {
    switch (input.scopeType) {
      case 'selected':
        return `Itens selecionados (${input.mediaIds?.length ?? 0})`;
      case 'folder':
        return `Pasta/Álbum: ${input.albumOrFolder || 'Não informado'}`;
      case 'account': {
        const acc = input.accountSub ? this.db.getAccountInternal(input.accountSub) : null;
        return `Conta: ${acc?.email || input.accountSub || 'Desconhecida'}`;
      }
      case 'all':
        return 'Toda a mídia indexada';
    }
  }

  private launchLoop(jobId: string): void {
    if (this.activeRunPromise) return;
    this.pauseRequested = false;
    this.cancelRequested = false;
    this.activeAbortController = new AbortController();

    this.activeRunPromise = this.runJobLoop(jobId)
      .catch((err) => {
        if (!this.disposed) {
          this.db.updateAdultJobState(jobId, {
            status: 'erro',
            currentItemId: null,
            currentItemName: null,
            errorMessage: err instanceof Error ? err.message : String(err),
            finishedAt: new Date().toISOString(),
          });
        }
      })
      .finally(() => {
        this.activeRunPromise = null;
        this.activeAbortController = null;
      });
  }

  private async runJobLoop(jobId: string): Promise<void> {
    const concurrency = getBatchConcurrency();
    const signal = this.activeAbortController!.signal;

    const worker = async (): Promise<void> => {
      while (!this.disposed && !this.pauseRequested && !this.cancelRequested) {
        const job = this.db.getAdultAnalysisJob(jobId);
        if (!job || job.status !== 'em_andamento') return;

        const next = this.db.getNextPendingJobItem(jobId);
        if (!next) return;

        await this.processSingleItem(job, next.mediaId, signal);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const finalJob = this.db.getAdultAnalysisJob(jobId);
    if (!finalJob) return;

    if (this.cancelRequested || finalJob.status === 'cancelado') {
      this.db.updateAdultJobState(jobId, {
        status: 'cancelado',
        currentItemId: null,
        currentItemName: null,
        finishedAt: finalJob.finishedAt || new Date().toISOString(),
      });
      return;
    }

    if (this.pauseRequested || finalJob.status === 'pausado') {
      this.db.updateAdultJobState(jobId, {
        status: 'pausado',
        currentItemId: null,
        currentItemName: null,
      });
      return;
    }

    if (!this.disposed && !this.db.getNextPendingJobItem(jobId)) {
      this.db.updateAdultJobState(jobId, {
        status: 'concluido',
        currentItemId: null,
        currentItemName: null,
        finishedAt: new Date().toISOString(),
      });
    }
  }

  private async processSingleItem(
    job: AdultAnalysisJobDTO,
    mediaId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const item = this.db.getMediaById(mediaId);
    if (!item) {
      this.db.markJobItemDone(job.id, mediaId, 'ignorado', 'Mídia removida do índice.');
      this.db.updateAdultJobState(job.id, { incProcessed: 1 });
      return;
    }

    if (item.adultManualOverride) {
      this.db.markJobItemDone(job.id, mediaId, 'ignorado', 'Revisão manual preservada.');
      this.db.updateAdultJobState(job.id, {
        incProcessed: 1,
        incSkippedManual: 1,
      });
      return;
    }

    const marked = this.db.markItemAnalyzing(mediaId);
    if (!marked) {
      this.db.markJobItemDone(job.id, mediaId, 'ignorado', 'Revisão manual preservada.');
      this.db.updateAdultJobState(job.id, {
        incProcessed: 1,
        incSkippedManual: 1,
      });
      return;
    }

    this.db.updateAdultJobState(job.id, {
      currentItemId: item.id,
      currentItemName: item.name,
    });

    const fingerprint = this.db.computeMediaFingerprint(item);
    let tempFileToCleanup: string | null = null;

    try {
      const source = await this.acquireReadableLocalPath(item, signal);
      tempFileToCleanup = source.tempFileToCleanup;

      const result = await this.analyzer({
        filePath: source.filePath,
        mediaType: item.mediaType,
        denseVideo: job.denseVideo,
        signal,
      });

      const saved = this.db.saveAutomatedAdultResult({
        mediaId: item.id,
        status: result.status,
        score: result.score,
        lowConfidence: result.lowConfidence,
        modelVersion: result.modelVersion,
        timestampsSec: result.timestampsSec,
        error: null,
        sourceFingerprint: fingerprint,
        denseVideo: item.mediaType === 'video' && job.denseVideo,
      });

      if (saved === 'skipped_manual') {
        this.db.markJobItemDone(job.id, mediaId, 'ignorado', 'Revisão manual preservada.');
        this.db.updateAdultJobState(job.id, {
          incProcessed: 1,
          incSkippedManual: 1,
        });
      } else {
        this.db.markJobItemDone(job.id, mediaId, 'concluido', null);
        this.db.updateAdultJobState(job.id, {
          incProcessed: 1,
          incFlagged: result.status === 'possivel_conteudo_adulto' ? 1 : 0,
          incClean: result.status === 'sem_sinal_detectado' ? 1 : 0,
        });
      }
    } catch (err) {
      if (this.pauseRequested || this.cancelRequested || this.disposed || signal.aborted) {
        this.db.revertAnalyzingToPending(item.id);
        return;
      }

      const reason =
        err instanceof Error ? err.message : 'Erro desconhecido ao analisar conteúdo adulto.';
      const saved = this.db.saveAutomatedAdultResult({
        mediaId: item.id,
        status: 'falha_na_analise',
        score: null,
        lowConfidence: false,
        modelVersion: NUDENET_MODEL_METADATA.version,
        timestampsSec: [],
        error: reason,
        sourceFingerprint: fingerprint,
      });

      if (saved === 'skipped_manual') {
        this.db.markJobItemDone(job.id, mediaId, 'ignorado', 'Revisão manual preservada.');
        this.db.updateAdultJobState(job.id, {
          incProcessed: 1,
          incSkippedManual: 1,
        });
      } else {
        this.db.markJobItemDone(job.id, mediaId, 'erro', reason);
        this.db.updateAdultJobState(job.id, {
          incProcessed: 1,
          incFailed: 1,
        });
      }
    } finally {
      if (tempFileToCleanup) {
        fs.rmSync(tempFileToCleanup, { force: true });
      }
    }
  }

  private async acquireReadableLocalPath(
    item: MediaItemDTO,
    signal: AbortSignal,
  ): Promise<{ filePath: string; tempFileToCleanup: string | null }> {
    const maxTempBytes = getMaxTempBytes();
    const ext = path.extname(item.name) || (item.mediaType === 'video' ? '.mp4' : '.jpg');

    if (item.origin === 'takeout') {
      if (!item.takeoutSourcePath || !item.takeoutEntryPath) {
        throw new Error('Caminho de origem do Google Takeout ausente no índice.');
      }

      if (item.takeoutSourceType === 'folder') {
        if (!isSafeArchiveEntryPath(item.takeoutEntryPath)) {
          throw new Error('Caminho relativo do arquivo Takeout inválido.');
        }
        const root = path.resolve(item.takeoutSourcePath);
        const fullPath = path.resolve(root, item.takeoutEntryPath);
        if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
          throw new Error('Caminho de origem fora da pasta autorizada do Takeout.');
        }
        if (!fs.existsSync(fullPath)) {
          throw new Error(`Arquivo local do Takeout não encontrado: ${fullPath}`);
        }
        return { filePath: fullPath, tempFileToCleanup: null };
      }

      if (!fs.existsSync(item.takeoutSourcePath)) {
        throw new Error(`Arquivo ZIP do Takeout não encontrado: ${item.takeoutSourcePath}`);
      }
      const { stream, cleanup } = await openZipEntryStream(
        item.takeoutSourcePath,
        item.takeoutEntryPath,
      );
      const tmpPath = path.join(ADULT_TEMP_DIR, `${crypto.randomUUID()}${ext}`);
      try {
        await writeStreamToBoundedTempFile(stream, tmpPath, maxTempBytes, signal);
        return { filePath: tmpPath, tempFileToCleanup: tmpPath };
      } finally {
        cleanup();
      }
    }

    if (!item.driveFileId) {
      throw new Error('ID do arquivo no Google Drive ausente.');
    }

    const resp = await fetchDriveMediaResponse({
      db: this.db,
      accountSub: item.accountSub,
      driveFileId: item.driveFileId,
      mode: 'media',
      signal,
      fetchImpl: this.fetchImpl,
    });

    if (!resp.ok || !resp.body) {
      throw new Error(`Google Drive retornou HTTP ${resp.status} ao ler a mídia sob demanda.`);
    }

    const tmpPath = path.join(ADULT_TEMP_DIR, `${crypto.randomUUID()}${ext}`);
    const readable = Readable.fromWeb(
      resp.body as unknown as import('node:stream/web').ReadableStream,
    );
    await writeStreamToBoundedTempFile(readable, tmpPath, maxTempBytes, signal);
    return { filePath: tmpPath, tempFileToCleanup: tmpPath };
  }
}
