import crypto from 'node:crypto';
import type { HubDatabase } from './db.ts';
import { ensureFreshAccessToken } from './oauth.ts';
import type { SelectedDriveFolder } from './types.ts';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

export interface DriveApiFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  parents?: string[];
  thumbnailLink?: string;
  capabilities?: {
    canDownload?: boolean;
  };
  imageMediaMetadata?: {
    time?: string;
    width?: number;
    height?: number;
  };
  videoMediaMetadata?: {
    width?: number;
    height?: number;
    durationMillis?: string;
  };
}

export function sanitizeDriveId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new Error(`ID de pasta do Drive inválido: ${id}`);
  }
  return id;
}

export function buildDriveMediaQuery(folderIds: string[]): string {
  const base = "trashed = false and (mimeType contains 'image/' or mimeType contains 'video/')";
  if (!folderIds || folderIds.length === 0) {
    return base;
  }
  const parentClauses = folderIds.map((id) => `'${sanitizeDriveId(id)}' in parents`).join(' or ');
  return `${base} and (${parentClauses})`;
}

export function parseExifOrIsoTimestamp(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const exifMatch = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (exifMatch) {
    const [, y, m, d, hh, mm, ss] = exifMatch;
    const dt = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}Z`);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export async function listDriveFolders(
  db: HubDatabase,
  accountSub: string,
  parentId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SelectedDriveFolder[]> {
  const account = db.getAccountInternal(accountSub);
  if (!account) throw new Error('Conta não encontrada.');
  if (account.scope_mode === 'none') {
    throw new Error('Esta conta não possui escopo do Google Drive autorizado.');
  }

  const accessToken = await ensureFreshAccessToken(db, account, fetchImpl);
  let q = "mimeType = 'application/vnd.google-apps.folder' and trashed = false";
  if (parentId) {
    q += ` and '${sanitizeDriveId(parentId)}' in parents`;
  }

  const params = new URLSearchParams({
    q,
    pageSize: '100',
    orderBy: 'name',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    fields: 'files(id,name)',
  });

  const resp = await fetchImpl(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (resp.status === 401) {
    db.updateAccountStatus(accountSub, 'token_expirado', 'Token rejeitado ao listar pastas (401).');
    throw new Error('Token expirado ao listar pastas do Drive.');
  }
  if (resp.status === 403) {
    db.updateAccountStatus(accountSub, 'escopo_insuficiente', 'Permissão insuficiente ao listar pastas (403).');
    throw new Error('Escopo insuficiente para listar pastas do Drive.');
  }
  if (!resp.ok) {
    throw new Error(`Erro ao listar pastas do Drive (HTTP ${resp.status}).`);
  }

  const data = (await resp.json()) as { files?: Array<{ id: string; name: string }> };
  return (data.files ?? []).map((f) => ({ id: f.id, name: f.name }));
}

async function resolveFolderName(
  folderId: string,
  cache: Map<string, string>,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  if (cache.has(folderId)) return cache.get(folderId) ?? null;
  try {
    const resp = await fetchImpl(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(folderId)}?fields=id,name&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { name?: string };
    if (data.name) {
      cache.set(folderId, data.name);
      return data.name;
    }
  } catch {
    // Melhor esforço
  }
  return null;
}

export async function syncDriveAccount(
  db: HubDatabase,
  accountSub: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ totalSynced: number; inserted: number; updated: number; pages: number }> {
  const account = db.getAccountInternal(accountSub);
  if (!account) {
    throw new Error('Conta não encontrada.');
  }
  if (account.status === 'somente_takeout' || account.scope_mode === 'none') {
    db.updateAccountStatus(
      accountSub,
      account.status === 'somente_takeout' ? 'somente_takeout' : 'escopo_insuficiente',
      'Conta sem autorização válida do Google Drive.',
    );
    throw new Error('Conecte o Google Drive nesta conta antes de sincronizar.');
  }

  const accessToken = await ensureFreshAccessToken(db, account, fetchImpl);
  const selectedFolderIds = account.selected_folders.map((f) => f.id);
  const folderNameCache = new Map<string, string>(
    account.selected_folders.map((f) => [f.id, f.name]),
  );

  const q = buildDriveMediaQuery(selectedFolderIds);
  let nextPageToken: string | undefined;
  let totalSynced = 0;
  let inserted = 0;
  let updated = 0;
  let pages = 0;

  try {
    do {
      pages += 1;
      const params = new URLSearchParams({
        q,
        pageSize: '200',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        orderBy: 'modifiedTime desc',
        fields:
          'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,parents,capabilities(canDownload),imageMediaMetadata(time,width,height),videoMediaMetadata(width,height,durationMillis))',
      });
      if (nextPageToken) {
        params.set('pageToken', nextPageToken);
      }

      const resp = await fetchImpl(`${DRIVE_API_BASE}/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (resp.status === 401) {
        db.updateAccountStatus(
          accountSub,
          'token_expirado',
          'Token expirado ou revogado durante a sincronização (HTTP 401).',
        );
        throw new Error('Token expirado durante sincronização.');
      }
      if (resp.status === 403) {
        db.updateAccountStatus(
          accountSub,
          'escopo_insuficiente',
          'Escopo insuficiente ou permissão negada pela Drive API v3 (HTTP 403).',
        );
        throw new Error('Escopo insuficiente na Drive API v3.');
      }
      if (!resp.ok) {
        const bodyText = await resp.text().catch(() => '');
        throw new Error(`Drive API retornou HTTP ${resp.status}: ${bodyText.slice(0, 180)}`);
      }

      const payload = (await resp.json()) as {
        nextPageToken?: string;
        files?: DriveApiFile[];
      };

      const files = payload.files ?? [];
      for (const file of files) {
        if (!file.id || !file.mimeType) continue;
        const isVideo = file.mimeType.startsWith('video/');
        const isImage = file.mimeType.startsWith('image/');
        if (!isVideo && !isImage) continue;

        const parentId = file.parents?.[0] ?? null;
        let folderName: string | null = null;
        if (parentId) {
          folderName = await resolveFolderName(parentId, folderNameCache, accessToken, fetchImpl);
        }

        const takenAt =
          parseExifOrIsoTimestamp(file.imageMediaMetadata?.time) ??
          parseExifOrIsoTimestamp(file.createdTime) ??
          parseExifOrIsoTimestamp(file.modifiedTime);

        const width = isVideo
          ? file.videoMediaMetadata?.width ?? null
          : file.imageMediaMetadata?.width ?? null;
        const height = isVideo
          ? file.videoMediaMetadata?.height ?? null
          : file.imageMediaMetadata?.height ?? null;
        const durationMs =
          isVideo && file.videoMediaMetadata?.durationMillis
            ? Number(file.videoMediaMetadata.durationMillis)
            : null;

        const res = db.upsertMediaItem({
          id: crypto.randomUUID(),
          accountSub,
          origin: 'drive',
          originKey: file.id,
          driveFileId: file.id,
          name: file.name,
          mimeType: file.mimeType,
          mediaType: isVideo ? 'video' : 'photo',
          sizeBytes: file.size ? Number(file.size) : null,
          takenAt,
          createdTime: parseExifOrIsoTimestamp(file.createdTime),
          modifiedTime: parseExifOrIsoTimestamp(file.modifiedTime),
          width,
          height,
          durationMs,
          albumOrFolder: folderName,
          parentFolderId: parentId,
          canDownload: file.capabilities?.canDownload !== false,
          hasSidecarMetadata: false,
          metadataStatus: 'ok',
        });

        totalSynced += 1;
        if (res.action === 'inserted') inserted += 1;
        else updated += 1;
      }

      nextPageToken = payload.nextPageToken;
    } while (nextPageToken && pages < 500);

    db.markAccountSynced(accountSub, totalSynced);
    return { totalSynced, inserted, updated, pages };
  } catch (err) {
    const current = db.getAccountInternal(accountSub);
    if (
      current &&
      current.status !== 'token_expirado' &&
      current.status !== 'escopo_insuficiente'
    ) {
      db.updateAccountStatus(
        accountSub,
        'erro_sincronizacao',
        err instanceof Error ? err.message : 'Erro desconhecido ao sincronizar Google Drive.',
      );
    }
    throw err;
  }
}

export async function fetchDriveMediaResponse(params: {
  db: HubDatabase;
  accountSub: string;
  driveFileId: string;
  mode: 'thumbnail' | 'media';
  rangeHeader?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const fetcher = params.fetchImpl ?? fetch;
  const account = params.db.getAccountInternal(params.accountSub);
  if (!account) {
    throw new Error('Conta associada não encontrada.');
  }
  const accessToken = await ensureFreshAccessToken(params.db, account, fetcher);

  if (params.mode === 'thumbnail') {
    const metaResp = await fetcher(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(params.driveFileId)}?fields=thumbnailLink,hasThumbnail&supportsAllDrives=true`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: params.signal,
      },
    );
    if (metaResp.ok) {
      const meta = (await metaResp.json()) as { thumbnailLink?: string; hasThumbnail?: boolean };
      if (meta.thumbnailLink) {
        const thumbResp = await fetcher(meta.thumbnailLink, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: params.signal,
        });
        if (thumbResp.ok) {
          return thumbResp;
        }
      }
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };
  if (params.rangeHeader) {
    headers['Range'] = params.rangeHeader;
  }

  const mediaResp = await fetcher(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(params.driveFileId)}?alt=media&supportsAllDrives=true`,
    {
      headers,
      signal: params.signal,
    },
  );
  return mediaResp;
}
