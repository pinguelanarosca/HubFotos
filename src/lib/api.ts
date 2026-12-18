import type {
  AccountDTO,
  AdultStatus,
  EnvironmentInfo,
  HomologationItemDTO,
  MediaFiltersState,
  MediaItemDTO,
  SelectedDriveFolder,
  TakeoutBatchDTO,
  ZipSessionDTO,
} from '../types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await resp.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!resp.ok) {
    const err = new Error(data.error || `Erro HTTP ${resp.status}`) as Error & { code?: string };
    err.code = data.code;
    throw err;
  }
  return data;
}

export function fetchEnvironment(): Promise<EnvironmentInfo> {
  return requestJson<EnvironmentInfo>('/api/environment');
}

export function fetchAccounts(): Promise<{ accounts: AccountDTO[]; maxAccounts: number }> {
  return requestJson('/api/accounts');
}

export function createLocalAccountSlot(email: string, displayName?: string): Promise<{ sub: string; email: string }> {
  return requestJson('/api/accounts/local-slot', {
    method: 'POST',
    body: JSON.stringify({ email, displayName }),
  });
}

export function fetchOAuthUrl(params: {
  scopeMode: 'drive.readonly' | 'drive.file';
  reconnectSub?: string;
}): Promise<{ url: string; redirectUri: string }> {
  const qs = new URLSearchParams({ scopeMode: params.scopeMode });
  if (params.reconnectSub) qs.set('reconnectSub', params.reconnectSub);
  return requestJson(`/api/accounts/oauth/url?${qs.toString()}`);
}

export function disconnectAccount(sub: string, removeData: boolean): Promise<{ ok: boolean }> {
  return requestJson(`/api/accounts/${encodeURIComponent(sub)}/disconnect`, {
    method: 'POST',
    body: JSON.stringify({ removeData }),
  });
}

export function fetchDriveFolders(
  sub: string,
  parentId?: string,
): Promise<{ folders: SelectedDriveFolder[] }> {
  const qs = parentId ? `?parentId=${encodeURIComponent(parentId)}` : '';
  return requestJson(`/api/accounts/${encodeURIComponent(sub)}/drive/folders${qs}`);
}

export function saveSelectedDriveFolders(
  sub: string,
  folders: SelectedDriveFolder[],
): Promise<{ ok: boolean; selectedFolders: SelectedDriveFolder[] }> {
  return requestJson(`/api/accounts/${encodeURIComponent(sub)}/drive/folders`, {
    method: 'PUT',
    body: JSON.stringify({ folders }),
  });
}

export function syncAccountDrive(sub: string): Promise<{
  ok: boolean;
  totalSynced: number;
  inserted: number;
  updated: number;
  pages: number;
}> {
  return requestJson(`/api/accounts/${encodeURIComponent(sub)}/drive/sync`, {
    method: 'POST',
  });
}

export function browseLocalTakeoutDir(dir?: string): Promise<{
  currentDir: string;
  parentDir: string | null;
  entries: Array<{ name: string; path: string; kind: 'dir' | 'zip'; sizeBytes: number | null }>;
}> {
  const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  return requestJson(`/api/takeout/browse${qs}`);
}

export function fetchTakeoutBatches(): Promise<{ batches: TakeoutBatchDTO[] }> {
  return requestJson('/api/takeout/batches');
}

export function importTakeoutBatch(accountSub: string, sourcePath: string): Promise<TakeoutBatchDTO & { batchId: string }> {
  return requestJson('/api/takeout/import', {
    method: 'POST',
    body: JSON.stringify({ accountSub, sourcePath }),
  });
}

export function fetchMedia(
  filters: MediaFiltersState,
  limit = 60,
  offset = 0,
): Promise<{
  items: MediaItemDTO[];
  total: number;
  filterOptions: { albums: string[]; tags: string[]; people: string[]; totalMedia: number };
}> {
  const qs = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  if (filters.accountSub) qs.set('accountSub', filters.accountSub);
  if (filters.origin) qs.set('origin', filters.origin);
  if (filters.mediaType) qs.set('mediaType', filters.mediaType);
  if (filters.dateFrom) qs.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) qs.set('dateTo', filters.dateTo);
  if (filters.albumOrFolder) qs.set('albumOrFolder', filters.albumOrFolder);
  if (filters.search) qs.set('search', filters.search);
  if (filters.tag) qs.set('tag', filters.tag);
  if (filters.person) qs.set('person', filters.person);
  if (filters.adultStatus) qs.set('adultStatus', filters.adultStatus);
  return requestJson(`/api/media?${qs.toString()}`);
}

export function addMediaTags(mediaIds: string[], tags: string[]): Promise<{ ok: boolean }> {
  return requestJson('/api/media/tags', {
    method: 'POST',
    body: JSON.stringify({ mediaIds, tags }),
  });
}

export function removeMediaTag(mediaId: string, tag: string): Promise<{ ok: boolean }> {
  return requestJson(`/api/media/${encodeURIComponent(mediaId)}/tags?tag=${encodeURIComponent(tag)}`, {
    method: 'DELETE',
  });
}

export function addMediaPeople(mediaIds: string[], people: string[]): Promise<{ ok: boolean }> {
  return requestJson('/api/media/people', {
    method: 'POST',
    body: JSON.stringify({ mediaIds, people }),
  });
}

export function removeMediaPerson(mediaId: string, person: string): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/media/${encodeURIComponent(mediaId)}/people?person=${encodeURIComponent(person)}`,
    { method: 'DELETE' },
  );
}

export function updateMediaAdultStatus(
  mediaIds: string[],
  adultStatus: AdultStatus,
  lowConfidence: boolean,
): Promise<{ ok: boolean }> {
  return requestJson('/api/media/adult-status', {
    method: 'POST',
    body: JSON.stringify({ mediaIds, adultStatus, lowConfidence }),
  });
}

export function wipeDerivedLocalData(): Promise<{
  ok: boolean;
  deletedPeopleCount: number;
  resetAdultCount: number;
}> {
  return requestJson('/api/local-analysis/wipe', { method: 'POST' });
}

export function createZipSession(mediaIds: string[]): Promise<ZipSessionDTO> {
  return requestJson('/api/downloads/zip-sessions', {
    method: 'POST',
    body: JSON.stringify({ mediaIds }),
  });
}

export function cancelZipSession(sessionId: string): Promise<{ ok: boolean }> {
  return requestJson(`/api/downloads/zip-sessions/${encodeURIComponent(sessionId)}/cancel`, {
    method: 'POST',
  });
}

export function fetchHomologationChecklist(): Promise<{ items: HomologationItemDTO[] }> {
  return requestJson('/api/homologation');
}

export function saveHomologationItem(
  itemKey: string,
  checked: boolean,
  notes: string,
): Promise<HomologationItemDTO> {
  return requestJson(`/api/homologation/${encodeURIComponent(itemKey)}`, {
    method: 'PUT',
    body: JSON.stringify({ checked, notes }),
  });
}

export function fetchUpdateStatus(): Promise<import('../types').UpdateStatusDTO> {
  return requestJson('/api/update/status');
}

export function startAppUpdate(): Promise<import('../types').UpdateStatusDTO> {
  return requestJson('/api/update/start', { method: 'POST' });
}

export function fetchAdultAnalysisStatus(): Promise<{
  env: {
    available: boolean;
    reason: string;
    modelPath: string;
    modelPresent: boolean;
    ffmpegAvailable: boolean;
    ffprobeAvailable: boolean;
  };
  job: import('../types').AdultAnalysisJobDTO | null;
}> {
  return requestJson('/api/adult-analysis/status');
}

export function startAdultAnalysisJob(input: {
  scopeType: import('../types').AdultAnalysisScope;
  accountSub?: string | null;
  albumOrFolder?: string | null;
  mediaIds?: string[];
  onlyNewOrChanged?: boolean;
  denseVideo?: boolean;
}): Promise<{ job: import('../types').AdultAnalysisJobDTO }> {
  return requestJson('/api/adult-analysis/jobs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function pauseAdultAnalysisJob(
  jobId: string,
): Promise<{ job: import('../types').AdultAnalysisJobDTO }> {
  return requestJson(`/api/adult-analysis/jobs/${encodeURIComponent(jobId)}/pause`, {
    method: 'POST',
  });
}

export function resumeAdultAnalysisJob(
  jobId: string,
): Promise<{ job: import('../types').AdultAnalysisJobDTO }> {
  return requestJson(`/api/adult-analysis/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: 'POST',
  });
}

export function cancelAdultAnalysisJob(
  jobId: string,
): Promise<{ job: import('../types').AdultAnalysisJobDTO }> {
  return requestJson(`/api/adult-analysis/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
}

