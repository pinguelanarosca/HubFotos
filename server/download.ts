import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Response } from 'express';
import archiver from 'archiver';
import type { HubDatabase } from './db.ts';
import { fetchDriveMediaResponse } from './drive.ts';
import { isSafeArchiveEntryPath, openZipEntryStream } from './takeout.ts';
import type { MediaItemDTO } from './types.ts';

export function resolveUniqueZipFilename(usedLowercaseNames: Set<string>, rawName: string): string {
  const safeBase = path.basename(rawName.replace(/[/\\\0]/g, '_')).trim() || 'arquivo';
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;

  let candidate = safeBase;
  let counter = 2;
  while (usedLowercaseNames.has(candidate.toLowerCase())) {
    candidate = `${stem} (${counter})${ext}`;
    counter += 1;
  }
  usedLowercaseNames.add(candidate.toLowerCase());
  return candidate;
}

export async function openMediaReadableForDownload(params: {
  db: HubDatabase;
  item: MediaItemDTO;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ stream: Readable; cleanup?: () => void }> {
  const { db, item, signal, fetchImpl } = params;

  if (item.origin === 'drive') {
    if (!item.canDownload) {
      throw new Error('Permissão de download desabilitada na origem (Google Drive).');
    }
    if (!item.driveFileId) {
      throw new Error('ID do arquivo no Google Drive ausente.');
    }
    const resp = await fetchDriveMediaResponse({
      db,
      accountSub: item.accountSub,
      driveFileId: item.driveFileId,
      mode: 'media',
      signal,
      fetchImpl,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Falha ao baixar original do Google Drive (HTTP ${resp.status}).`);
    }
    const nodeStream = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream);
    return { stream: nodeStream };
  }

  if (!item.takeoutSourcePath || !item.takeoutEntryPath) {
    throw new Error('Referência de caminho local do Takeout ausente.');
  }

  if (item.takeoutSourceType === 'folder') {
    if (!isSafeArchiveEntryPath(item.takeoutEntryPath)) {
      throw new Error('Caminho relativo do Takeout inválido.');
    }
    const rootResolved = path.resolve(item.takeoutSourcePath);
    const fullPath = path.resolve(rootResolved, item.takeoutEntryPath);
    if (fullPath !== rootResolved && !fullPath.startsWith(rootResolved + path.sep)) {
      throw new Error('Caminho fora da pasta raiz do Takeout.');
    }
    try {
      await fs.promises.access(fullPath, fs.constants.R_OK);
    } catch {
      throw new Error(
        `Pasta ou arquivo original do Takeout não está mais acessível: ${fullPath}`,
      );
    }
    return { stream: fs.createReadStream(fullPath) };
  }

  try {
    await fs.promises.access(item.takeoutSourcePath, fs.constants.R_OK);
  } catch {
    throw new Error(
      `Arquivo ZIP de origem do Takeout não está mais acessível: ${item.takeoutSourcePath}`,
    );
  }
  return openZipEntryStream(item.takeoutSourcePath, item.takeoutEntryPath);
}

export interface ZipFailureItem {
  id: string;
  name: string;
  origin: string;
  accountEmail: string;
  reason: string;
}

export interface ZipSessionState {
  id: string;
  mediaIds: string[];
  status: 'aguardando' | 'baixando' | 'concluido' | 'cancelado' | 'erro';
  totalItems: number;
  completedCount: number;
  currentItemName: string | null;
  bytesStreamed: number;
  failedItems: ZipFailureItem[];
  abortController: AbortController;
  listeners: Set<(snapshot: PublicZipSessionDTO) => void>;
  createdAt: number;
}

export interface PublicZipSessionDTO {
  id: string;
  status: ZipSessionState['status'];
  totalItems: number;
  completedCount: number;
  currentItemName: string | null;
  bytesStreamed: number;
  failedItems: ZipFailureItem[];
}

export class ZipDownloadManager {
  private sessions = new Map<string, ZipSessionState>();

  public createSession(mediaIds: string[]): ZipSessionState {
    const cleanIds = Array.from(new Set(mediaIds.filter(Boolean)));
    if (cleanIds.length === 0) {
      throw new Error('Selecione ao menos uma mídia para download em lote.');
    }
    this.pruneOldSessions();

    const session: ZipSessionState = {
      id: crypto.randomUUID(),
      mediaIds: cleanIds,
      status: 'aguardando',
      totalItems: cleanIds.length,
      completedCount: 0,
      currentItemName: null,
      bytesStreamed: 0,
      failedItems: [],
      abortController: new AbortController(),
      listeners: new Set(),
      createdAt: Date.now(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  public getSession(id: string): ZipSessionState | undefined {
    return this.sessions.get(id);
  }

  public toPublicDTO(session: ZipSessionState): PublicZipSessionDTO {
    return {
      id: session.id,
      status: session.status,
      totalItems: session.totalItems,
      completedCount: session.completedCount,
      currentItemName: session.currentItemName,
      bytesStreamed: session.bytesStreamed,
      failedItems: session.failedItems,
    };
  }

  public subscribe(
    sessionId: string,
    listener: (snapshot: PublicZipSessionDTO) => void,
  ): () => void {
    const session = this.sessions.get(sessionId);
    if (!session) return () => {};
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  private notify(session: ZipSessionState): void {
    const dto = this.toPublicDTO(session);
    for (const listener of session.listeners) {
      listener(dto);
    }
  }

  public cancelSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.status = 'cancelado';
    session.abortController.abort();
    this.notify(session);
    return true;
  }

  public async streamSessionZip(
    db: HubDatabase,
    sessionId: string,
    res: Response,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Sessão de download não encontrada.' });
      return;
    }

    session.status = 'baixando';
    this.notify(session);

    const archive = archiver('zip', { zlib: { level: 1 } });
    const usedNames = new Set<string>();

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="hub-midia-selecao.zip"');
    res.setHeader('Cache-Control', 'no-store');

    const onAbort = () => {
      archive.abort();
      if (!res.writableEnded) {
        res.destroy();
      }
    };
    session.abortController.signal.addEventListener('abort', onAbort, { once: true });
    res.on('close', () => {
      if (!res.writableFinished && session.status === 'baixando') {
        session.status = 'cancelado';
        session.abortController.abort();
        this.notify(session);
      }
    });

    archive.on('progress', (prog) => {
      session.bytesStreamed = prog.fs.processedBytes;
      this.notify(session);
    });

    archive.on('error', (err) => {
      if (session.status !== 'cancelado') {
        session.status = 'erro';
        this.notify(session);
      }
      if (!res.headersSent) {
        res.status(500).json({ error: err.message });
      }
    });

    archive.pipe(res);

    for (const mediaId of session.mediaIds) {
      if (session.abortController.signal.aborted) break;

      const item = db.getMediaById(mediaId);
      if (!item) {
        session.failedItems.push({
          id: mediaId,
          name: mediaId,
          origin: 'desconhecida',
          accountEmail: '-',
          reason: 'Item não encontrado no índice local.',
        });
        session.completedCount += 1;
        this.notify(session);
        continue;
      }

      session.currentItemName = item.name;
      this.notify(session);

      try {
        const { stream, cleanup } = await openMediaReadableForDownload({
          db,
          item,
          signal: session.abortController.signal,
          fetchImpl,
        });

        const entryName = resolveUniqueZipFilename(usedNames, item.name);
        await new Promise<void>((resolveEntry, rejectEntry) => {
          stream.on('error', (err) => {
            cleanup?.();
            rejectEntry(err);
          });
          stream.on('end', () => {
            cleanup?.();
            resolveEntry();
          });
          archive.append(stream, { name: entryName });
        });
      } catch (err) {
        if (session.abortController.signal.aborted) break;
        session.failedItems.push({
          id: item.id,
          name: item.name,
          origin: item.origin,
          accountEmail: item.accountEmail,
          reason: err instanceof Error ? err.message : 'Falha desconhecida ao ler original.',
        });
      }

      session.completedCount += 1;
      this.notify(session);
    }

    if (!session.abortController.signal.aborted) {
      if (session.failedItems.length > 0) {
        const reportLines = [
          'Relatório de falhas no download em lote — Hub de Mídia',
          `Data: ${new Date().toISOString()}`,
          `Total selecionado: ${session.totalItems}`,
          `Falhas: ${session.failedItems.length}`,
          '',
          ...session.failedItems.map(
            (f, idx) =>
              `${idx + 1}. ${f.name} [${f.origin} · ${f.accountEmail}] -> ${f.reason}`,
          ),
        ];
        archive.append(reportLines.join('\n'), { name: '_relatorio_falhas.txt' });
      }
      await archive.finalize();
      session.status = 'concluido';
      session.currentItemName = null;
      this.notify(session);
    }

    session.abortController.signal.removeEventListener('abort', onAbort);
  }

  private pruneOldSessions(): void {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, session] of this.sessions.entries()) {
      if (session.createdAt < cutoff && session.status !== 'baixando') {
        this.sessions.delete(id);
      }
    }
  }
}
