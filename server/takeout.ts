import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import yauzl from 'yauzl';
import type { HubDatabase } from './db.ts';
import type { MediaType, MetadataStatus, TakeoutIssueItem } from './types.ts';

export const MAX_ZIP_ENTRIES = 100_000;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 10 * 1024 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 200 * 1024 * 1024 * 1024;
export const MAX_JSON_SIDECAR_BYTES = 5 * 1024 * 1024;
export const MAX_ZIP_COMPRESSION_RATIO = 200;

const IMAGE_EXTENSIONS = new Map<string, string>([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
  ['.dng', 'image/x-adobe-dng'],
  ['.raw', 'image/x-raw'],
]);

const VIDEO_EXTENSIONS = new Map<string, string>([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'],
  ['.avi', 'video/x-msvideo'],
  ['.3gp', 'video/3gpp'],
  ['.mts', 'video/mp2t'],
]);

export function detectMediaMime(fileName: string): { mediaType: MediaType; mimeType: string } | null {
  const ext = path.extname(fileName).toLowerCase();
  const img = IMAGE_EXTENSIONS.get(ext);
  if (img) return { mediaType: 'photo', mimeType: img };
  const vid = VIDEO_EXTENSIONS.get(ext);
  if (vid) return { mediaType: 'video', mimeType: vid };
  return null;
}

export function isSafeArchiveEntryPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return false;
  if (rawPath.includes('\\')) return false;
  if (rawPath.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(rawPath)) return false;

  const segments = rawPath.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return false;
  }

  const normalized = path.posix.normalize(rawPath);
  if (normalized.startsWith('..') || normalized.startsWith('/')) return false;
  return true;
}

export function isPathWithinAllowedRoots(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const rawRoots = (process.env['HUB_LOCAL_IMPORT_ROOTS'] || '').trim();
  if (!rawRoots) {
    return path.isAbsolute(resolved);
  }
  const roots = rawRoots
    .split(':')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => path.resolve(r));
  return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
}

export function extractAlbumFromTakeoutPath(relativePath: string): string | null {
  const clean = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 1) return null;

  const folder = parts[parts.length - 2];
  if (!folder) return null;
  if (/^(takeout|google fotos|google photos)$/i.test(folder)) {
    return null;
  }
  return folder;
}

export function findUnambiguousSidecarJson(
  mediaFileName: string,
  jsonFilesInSameDir: string[],
): { match: string | null; status: MetadataStatus } {
  if (jsonFilesInSameDir.length === 0) {
    return { match: null, status: 'sem_metadados' };
  }

  const byLower = new Map<string, string>();
  for (const f of jsonFilesInSameDir) {
    byLower.set(f.toLowerCase(), f);
  }

  const exactCandidates = [
    `${mediaFileName}.supplemental-metadata.json`,
    `${mediaFileName}.json`,
  ];

  const dupMatch = /^(.*?)(\(\d+\))(\.[^.]+)$/.exec(mediaFileName);
  if (dupMatch) {
    const [, stem, dupNum, ext] = dupMatch;
    exactCandidates.push(
      `${stem}${ext}${dupNum}.supplemental-metadata.json`,
      `${stem}${ext}${dupNum}.json`,
    );
  }

  const exactHits: string[] = [];
  for (const candidate of exactCandidates) {
    const hit = byLower.get(candidate.toLowerCase());
    if (hit && !exactHits.includes(hit)) {
      exactHits.push(hit);
    }
  }

  if (exactHits.length === 1) {
    return { match: exactHits[0]!, status: 'ok' };
  }
  if (exactHits.length > 1) {
    return { match: null, status: 'ambiguo' };
  }

  if (mediaFileName.length >= 40) {
    const prefix = mediaFileName.slice(0, 36).toLowerCase();
    const prefixHits = jsonFilesInSameDir.filter((jf) =>
      jf.toLowerCase().startsWith(prefix),
    );
    if (prefixHits.length === 1) {
      return { match: prefixHits[0]!, status: 'ok' };
    }
    if (prefixHits.length > 1) {
      return { match: null, status: 'ambiguo' };
    }
  }

  return { match: null, status: 'sem_metadados' };
}

export interface ParsedTakeoutSidecar {
  takenAt: string | null;
  createdAt: string | null;
  title: string | null;
}

export function parseTakeoutSidecarJson(rawText: string): ParsedTakeoutSidecar | null {
  try {
    const data = JSON.parse(rawText) as {
      title?: string;
      photoTakenTime?: { timestamp?: string };
      creationTime?: { timestamp?: string };
    };
    const takenTs = data.photoTakenTime?.timestamp
      ? Number(data.photoTakenTime.timestamp) * 1000
      : null;
    const createdTs = data.creationTime?.timestamp
      ? Number(data.creationTime.timestamp) * 1000
      : null;

    return {
      takenAt: takenTs && Number.isFinite(takenTs) ? new Date(takenTs).toISOString() : null,
      createdAt: createdTs && Number.isFinite(createdTs) ? new Date(createdTs).toISOString() : null,
      title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : null,
    };
  } catch {
    return null;
  }
}

export interface TakeoutImportSummary {
  batchId: string;
  sourceType: 'zip' | 'folder';
  sourcePath: string;
  totalEntries: number;
  importedCount: number;
  updatedCount: number;
  ignoredCount: number;
  missingMetadataCount: number;
  ignoredItems: TakeoutIssueItem[];
  missingMetadataItems: TakeoutIssueItem[];
}

export async function importTakeoutFromPath(params: {
  db: HubDatabase;
  accountSub: string;
  sourcePath: string;
}): Promise<TakeoutImportSummary> {
  const account = params.db.getAccountInternal(params.accountSub);
  if (!account) {
    throw new Error('Conta selecionada não encontrada.');
  }

  const resolvedPath = path.resolve(params.sourcePath);
  if (!isPathWithinAllowedRoots(resolvedPath)) {
    throw new Error('Caminho fora dos diretórios locais permitidos em HUB_LOCAL_IMPORT_ROOTS.');
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(resolvedPath);
  } catch {
    throw new Error(`Caminho não encontrado no sistema de arquivos local: ${resolvedPath}`);
  }

  const sourceType: 'zip' | 'folder' = stat.isDirectory() ? 'folder' : 'zip';
  if (sourceType === 'zip' && path.extname(resolvedPath).toLowerCase() !== '.zip') {
    throw new Error('Selecione uma pasta extraída do Google Takeout ou um arquivo .zip válido.');
  }

  const batchId = crypto.randomUUID();
  params.db.createTakeoutBatch({
    id: batchId,
    accountSub: params.accountSub,
    sourceType,
    sourcePath: resolvedPath,
  });

  try {
    const summary =
      sourceType === 'folder'
        ? await importFromLocalFolder(params.db, batchId, params.accountSub, resolvedPath)
        : await importFromLocalZip(params.db, batchId, params.accountSub, resolvedPath);

    params.db.finishTakeoutBatch({
      id: batchId,
      status: 'concluido',
      ...summary,
    });

    return {
      batchId,
      sourceType,
      sourcePath: resolvedPath,
      ...summary,
    };
  } catch (err) {
    params.db.finishTakeoutBatch({
      id: batchId,
      status: 'erro',
      totalEntries: 0,
      importedCount: 0,
      updatedCount: 0,
      ignoredCount: 0,
      missingMetadataCount: 0,
      ignoredItems: [],
      missingMetadataItems: [],
      errorMessage: err instanceof Error ? err.message : 'Erro desconhecido na importação.',
    });
    throw err;
  }
}

async function importFromLocalFolder(
  db: HubDatabase,
  batchId: string,
  accountSub: string,
  rootFolder: string,
): Promise<{
  totalEntries: number;
  importedCount: number;
  updatedCount: number;
  ignoredCount: number;
  missingMetadataCount: number;
  ignoredItems: TakeoutIssueItem[];
  missingMetadataItems: TakeoutIssueItem[];
}> {
  const dirMedia = new Map<string, Array<{ relPath: string; fullPath: string; name: string; size: number; mtimeIso: string }>>();
  const dirJsons = new Map<string, Array<{ name: string; fullPath: string }>>();
  const ignoredItems: TakeoutIssueItem[] = [];
  const missingMetadataItems: TakeoutIssueItem[] = [];
  let totalEntries = 0;

  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      totalEntries += 1;
      if (totalEntries > MAX_ZIP_ENTRIES) {
        throw new Error(`Limite máximo de ${MAX_ZIP_ENTRIES} entradas excedido durante leitura da pasta.`);
      }
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootFolder, fullPath).split(path.sep).join('/');

      if (!isSafeArchiveEntryPath(relPath)) {
        ignoredItems.push({ path: relPath, reason: 'Caminho inválido ou inseguro.' });
        continue;
      }

      if (entry.isSymbolicLink()) {
        ignoredItems.push({ path: relPath, reason: 'Link simbólico ignorado por segurança.' });
        continue;
      }

      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        ignoredItems.push({ path: relPath, reason: 'Tipo de entrada não suportado.' });
        continue;
      }

      const dirKey = path.posix.dirname(relPath);
      if (entry.name.toLowerCase().endsWith('.json')) {
        const list = dirJsons.get(dirKey) ?? [];
        list.push({ name: entry.name, fullPath });
        dirJsons.set(dirKey, list);
        continue;
      }

      const detected = detectMediaMime(entry.name);
      if (!detected) {
        ignoredItems.push({ path: relPath, reason: 'Arquivo não é foto nem vídeo suportado.' });
        continue;
      }

      const st = await fs.promises.stat(fullPath);
      const list = dirMedia.get(dirKey) ?? [];
      list.push({
        relPath,
        fullPath,
        name: entry.name,
        size: st.size,
        mtimeIso: st.mtime.toISOString(),
      });
      dirMedia.set(dirKey, list);
    }
  }

  await walk(rootFolder);

  let importedCount = 0;
  let updatedCount = 0;

  for (const [dirKey, mediaList] of dirMedia.entries()) {
    const jsonFiles = dirJsons.get(dirKey) ?? [];
    const jsonNames = jsonFiles.map((j) => j.name);

    for (const item of mediaList) {
      const detected = detectMediaMime(item.name)!;
      const sidecarLookup = findUnambiguousSidecarJson(item.name, jsonNames);
      let parsedSidecar: ParsedTakeoutSidecar | null = null;
      let metadataStatus: MetadataStatus = sidecarLookup.status;

      if (sidecarLookup.match) {
        const jsonEntry = jsonFiles.find((j) => j.name === sidecarLookup.match);
        if (jsonEntry) {
          const st = await fs.promises.stat(jsonEntry.fullPath);
          if (st.size <= MAX_JSON_SIDECAR_BYTES) {
            const raw = await fs.promises.readFile(jsonEntry.fullPath, 'utf8');
            parsedSidecar = parseTakeoutSidecarJson(raw);
            if (!parsedSidecar) {
              metadataStatus = 'sem_metadados';
            }
          }
        }
      }

      if (metadataStatus !== 'ok') {
        missingMetadataItems.push({
          path: item.relPath,
          reason:
            metadataStatus === 'ambiguo'
              ? 'Múltiplos arquivos JSON candidatos no diretório; correspondência ignorada.'
              : 'Nenhum arquivo JSON auxiliar correspondente encontrado.',
        });
      }

      const res = db.upsertMediaItem({
        id: crypto.randomUUID(),
        accountSub,
        origin: 'takeout',
        originKey: item.relPath,
        takeoutBatchId: batchId,
        takeoutSourceType: 'folder',
        takeoutSourcePath: rootFolder,
        takeoutEntryPath: item.relPath,
        name: item.name,
        mimeType: detected.mimeType,
        mediaType: detected.mediaType,
        sizeBytes: item.size,
        takenAt: parsedSidecar?.takenAt ?? parsedSidecar?.createdAt ?? item.mtimeIso,
        createdTime: parsedSidecar?.createdAt ?? item.mtimeIso,
        modifiedTime: item.mtimeIso,
        albumOrFolder: extractAlbumFromTakeoutPath(item.relPath),
        canDownload: true,
        hasSidecarMetadata: Boolean(parsedSidecar),
        metadataStatus,
      });

      if (res.action === 'inserted') importedCount += 1;
      else updatedCount += 1;
    }
  }

  return {
    totalEntries,
    importedCount,
    updatedCount,
    ignoredCount: ignoredItems.length,
    missingMetadataCount: missingMetadataItems.length,
    ignoredItems,
    missingMetadataItems,
  };
}

interface ZipMediaMeta {
  relPath: string;
  name: string;
  size: number;
  mtimeIso: string | null;
}

async function importFromLocalZip(
  db: HubDatabase,
  batchId: string,
  accountSub: string,
  zipPath: string,
): Promise<{
  totalEntries: number;
  importedCount: number;
  updatedCount: number;
  ignoredCount: number;
  missingMetadataCount: number;
  ignoredItems: TakeoutIssueItem[];
  missingMetadataItems: TakeoutIssueItem[];
}> {
  const dirMedia = new Map<string, ZipMediaMeta[]>();
  const dirJsons = new Map<string, Array<{ name: string; relPath: string }>>();
  const ignoredItems: TakeoutIssueItem[] = [];
  const missingMetadataItems: TakeoutIssueItem[] = [];
  let totalEntries = 0;
  let totalUncompressedBytes = 0;

  await scanZipCentralDirectory(zipPath, (entry) => {
    totalEntries += 1;
    if (totalEntries > MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP excede o limite de segurança de ${MAX_ZIP_ENTRIES} entradas.`);
    }

    const fileName = entry.fileName;
    if (fileName.endsWith('/')) return;

    if (!isSafeArchiveEntryPath(fileName)) {
      ignoredItems.push({ path: fileName, reason: 'Caminho malicioso ou traversal bloqueado (Zip-Slip).' });
      return;
    }

    if (entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      ignoredItems.push({
        path: fileName,
        reason: 'Entrada excede o tamanho máximo descomprimido permitido (10 GiB).',
      });
      return;
    }

    if (
      entry.compressedSize > 0 &&
      entry.uncompressedSize > 50 * 1024 * 1024 &&
      entry.uncompressedSize / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      ignoredItems.push({
        path: fileName,
        reason: 'Taxa de compressão anômala bloqueada por proteção contra Zip-Bomb.',
      });
      return;
    }

    totalUncompressedBytes += entry.uncompressedSize;
    if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('Volume total descomprimido do ZIP excede o limite de segurança (200 GiB).');
    }

    const baseName = path.posix.basename(fileName);
    const dirKey = path.posix.dirname(fileName);

    if (baseName.toLowerCase().endsWith('.json')) {
      if (entry.uncompressedSize <= MAX_JSON_SIDECAR_BYTES) {
        const list = dirJsons.get(dirKey) ?? [];
        list.push({ name: baseName, relPath: fileName });
        dirJsons.set(dirKey, list);
      } else {
        ignoredItems.push({ path: fileName, reason: 'JSON auxiliar maior que 5 MiB ignorado.' });
      }
      return;
    }

    const detected = detectMediaMime(baseName);
    if (!detected) {
      ignoredItems.push({ path: fileName, reason: 'Arquivo não é foto nem vídeo suportado.' });
      return;
    }

    const mtime = entry.getLastModDate();
    const list = dirMedia.get(dirKey) ?? [];
    list.push({
      relPath: fileName,
      name: baseName,
      size: entry.uncompressedSize,
      mtimeIso: Number.isNaN(mtime.getTime()) ? null : mtime.toISOString(),
    });
    dirMedia.set(dirKey, list);
  });

  const neededJsonRelPaths = new Set<string>();
  const resolvedMatches = new Map<
    string,
    { sidecarRelPath: string | null; status: MetadataStatus }
  >();

  for (const [dirKey, mediaList] of dirMedia.entries()) {
    const jsonFiles = dirJsons.get(dirKey) ?? [];
    const jsonNames = jsonFiles.map((j) => j.name);
    for (const item of mediaList) {
      const lookup = findUnambiguousSidecarJson(item.name, jsonNames);
      if (lookup.match) {
        const jsonObj = jsonFiles.find((j) => j.name === lookup.match);
        if (jsonObj) {
          neededJsonRelPaths.add(jsonObj.relPath);
          resolvedMatches.set(item.relPath, {
            sidecarRelPath: jsonObj.relPath,
            status: 'ok',
          });
          continue;
        }
      }
      resolvedMatches.set(item.relPath, {
        sidecarRelPath: null,
        status: lookup.status,
      });
    }
  }

  const parsedJsons = await readSelectedZipJsons(zipPath, neededJsonRelPaths);

  let importedCount = 0;
  let updatedCount = 0;

  for (const mediaList of dirMedia.values()) {
    for (const item of mediaList) {
      const detected = detectMediaMime(item.name)!;
      const matchInfo = resolvedMatches.get(item.relPath) ?? {
        sidecarRelPath: null,
        status: 'sem_metadados' as MetadataStatus,
      };
      const parsedSidecar = matchInfo.sidecarRelPath
        ? parsedJsons.get(matchInfo.sidecarRelPath) ?? null
        : null;
      const finalStatus: MetadataStatus =
        matchInfo.status === 'ok' && !parsedSidecar ? 'sem_metadados' : matchInfo.status;

      if (finalStatus !== 'ok') {
        missingMetadataItems.push({
          path: item.relPath,
          reason:
            finalStatus === 'ambiguo'
              ? 'Múltiplos arquivos JSON candidatos no ZIP; correspondência ignorada.'
              : 'Sem arquivo JSON auxiliar correspondente no ZIP.',
        });
      }

      const res = db.upsertMediaItem({
        id: crypto.randomUUID(),
        accountSub,
        origin: 'takeout',
        originKey: item.relPath,
        takeoutBatchId: batchId,
        takeoutSourceType: 'zip',
        takeoutSourcePath: zipPath,
        takeoutEntryPath: item.relPath,
        name: item.name,
        mimeType: detected.mimeType,
        mediaType: detected.mediaType,
        sizeBytes: item.size,
        takenAt: parsedSidecar?.takenAt ?? parsedSidecar?.createdAt ?? item.mtimeIso,
        createdTime: parsedSidecar?.createdAt ?? item.mtimeIso,
        modifiedTime: item.mtimeIso,
        albumOrFolder: extractAlbumFromTakeoutPath(item.relPath),
        canDownload: true,
        hasSidecarMetadata: Boolean(parsedSidecar),
        metadataStatus: finalStatus,
      });

      if (res.action === 'inserted') importedCount += 1;
      else updatedCount += 1;
    }
  }

  return {
    totalEntries,
    importedCount,
    updatedCount,
    ignoredCount: ignoredItems.length,
    missingMetadataCount: missingMetadataItems.length,
    ignoredItems,
    missingMetadataItems,
  };
}

function scanZipCentralDirectory(
  zipPath: string,
  onEntry: (entry: yauzl.Entry) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err || new Error('Não foi possível abrir o arquivo ZIP.'));
        return;
      }
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(error);
      };

      zipfile.on('error', fail);
      zipfile.on('entry', (entry: yauzl.Entry) => {
        try {
          onEntry(entry);
          zipfile.readEntry();
        } catch (cbErr) {
          fail(cbErr instanceof Error ? cbErr : new Error(String(cbErr)));
        }
      });
      zipfile.on('end', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      zipfile.readEntry();
    });
  });
}

function readSelectedZipJsons(
  zipPath: string,
  targetPaths: Set<string>,
): Promise<Map<string, ParsedTakeoutSidecar>> {
  const results = new Map<string, ParsedTakeoutSidecar>();
  if (targetPaths.size === 0) return Promise.resolve(results);

  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err || new Error('Falha ao reabrir ZIP para leitura de metadados JSON.'));
        return;
      }
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(error);
      };

      zipfile.on('error', fail);
      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (!targetPaths.has(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            zipfile.readEntry();
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let exceeded = false;
          readStream.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_JSON_SIDECAR_BYTES) {
              exceeded = true;
              readStream.destroy();
              return;
            }
            chunks.push(chunk);
          });
          readStream.on('error', () => {
            zipfile.readEntry();
          });
          readStream.on('end', () => {
            if (!exceeded) {
              const parsed = parseTakeoutSidecarJson(Buffer.concat(chunks).toString('utf8'));
              if (parsed) {
                results.set(entry.fileName, parsed);
              }
            }
            zipfile.readEntry();
          });
        });
      });
      zipfile.on('end', () => {
        if (!settled) {
          settled = true;
          resolve(results);
        }
      });
      zipfile.readEntry();
    });
  });
}

export async function openZipEntryStream(
  zipPath: string,
  entryRelPath: string,
): Promise<{ stream: Readable; cleanup: () => void }> {
  if (!isSafeArchiveEntryPath(entryRelPath)) {
    throw new Error('Caminho de entrada ZIP inválido.');
  }

  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err || new Error('Arquivo ZIP de origem do Takeout não está acessível.'));
        return;
      }
      let found = false;
      zipfile.on('error', (zErr) => {
        if (!found) reject(zErr);
      });
      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName === entryRelPath) {
          found = true;
          zipfile.openReadStream(entry, (sErr, readStream) => {
            if (sErr || !readStream) {
              try {
                zipfile.close();
              } catch {
                // ignore
              }
              reject(sErr || new Error('Falha ao abrir fluxo da entrada no ZIP.'));
              return;
            }
            const cleanup = () => {
              try {
                zipfile.close();
              } catch {
                // ignore
              }
            };
            readStream.once('end', cleanup);
            readStream.once('close', cleanup);
            resolve({ stream: readStream, cleanup });
          });
        } else {
          zipfile.readEntry();
        }
      });
      zipfile.on('end', () => {
        if (!found) {
          try {
            zipfile.close();
          } catch {
            // ignore
          }
          reject(new Error(`Entrada não encontrada dentro do ZIP: ${entryRelPath}`));
        }
      });
      zipfile.readEntry();
    });
  });
}

export async function browseLocalDirectory(requestedDir?: string): Promise<{
  currentDir: string;
  parentDir: string | null;
  entries: Array<{ name: string; path: string; kind: 'dir' | 'zip'; sizeBytes: number | null }>;
}> {
  const defaultDir = os.homedir() || process.cwd();
  const targetDir = path.resolve(requestedDir?.trim() || defaultDir);
  if (!isPathWithinAllowedRoots(targetDir)) {
    throw new Error('Diretório fora das raízes locais permitidas em HUB_LOCAL_IMPORT_ROOTS.');
  }
  const st = await fs.promises.stat(targetDir);
  if (!st.isDirectory()) {
    throw new Error('O caminho informado não é uma pasta.');
  }

  const dirents = await fs.promises.readdir(targetDir, { withFileTypes: true });
  const entries: Array<{ name: string; path: string; kind: 'dir' | 'zip'; sizeBytes: number | null }> =
    [];

  for (const d of dirents) {
    if (d.name.startsWith('.')) continue;
    const fullPath = path.join(targetDir, d.name);
    if (d.isDirectory()) {
      entries.push({ name: d.name, path: fullPath, kind: 'dir', sizeBytes: null });
    } else if (d.isFile() && d.name.toLowerCase().endsWith('.zip')) {
      const fStat = await fs.promises.stat(fullPath).catch(() => null);
      entries.push({
        name: d.name,
        path: fullPath,
        kind: 'zip',
        sizeBytes: fStat ? fStat.size : null,
      });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, 'pt-BR');
  });

  const parent = path.dirname(targetDir);
  const parentDir = parent !== targetDir && isPathWithinAllowedRoots(parent) ? parent : null;

  return { currentDir: targetDir, parentDir, entries: entries.slice(0, 300) };
}
