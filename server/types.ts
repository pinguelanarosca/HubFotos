export type AccountStatus =
  | 'conectada'
  | 'configuracao_ausente'
  | 'consentimento_negado'
  | 'token_expirado'
  | 'escopo_insuficiente'
  | 'erro_sincronizacao'
  | 'somente_takeout';

export type DriveScopeMode = 'drive.readonly' | 'drive.file' | 'none';
export type MediaOrigin = 'drive' | 'takeout';
export type MediaType = 'photo' | 'video';
export type MetadataStatus = 'ok' | 'sem_metadados' | 'ambiguo';
export type AdultStatus =
  | 'nao_analisado'
  | 'analisando'
  | 'possivel_conteudo_adulto'
  | 'sem_sinal_detectado'
  | 'falha_na_analise'
  | 'nao_sinalizado'
  | 'revisado_manualmente';

export type AdultAnalysisScope = 'selected' | 'folder' | 'account' | 'all';
export type AdultJobStatus =
  | 'aguardando'
  | 'em_andamento'
  | 'pausado'
  | 'concluido'
  | 'cancelado'
  | 'erro';

export interface AdultAnalysisJobDTO {
  id: string;
  scopeType: AdultAnalysisScope;
  scopeLabel: string;
  accountSub: string | null;
  albumOrFolder: string | null;
  onlyNewOrChanged: boolean;
  denseVideo: boolean;
  status: AdultJobStatus;
  totalItems: number;
  processedCount: number;
  flaggedCount: number;
  cleanCount: number;
  failedCount: number;
  skippedManualCount: number;
  currentItemId: string | null;
  currentItemName: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface SelectedDriveFolder {
  id: string;
  name: string;
}

export interface AccountRecord {
  sub: string;
  email: string;
  display_name: string | null;
  status: AccountStatus;
  status_detail: string | null;
  scope_mode: DriveScopeMode;
  granted_scopes: string;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: number | null;
  selected_folders: SelectedDriveFolder[];
  last_sync_at: string | null;
  last_sync_count: number;
  created_at: string;
  updated_at: string;
}

export interface PublicAccountDTO {
  sub: string;
  email: string;
  displayName: string | null;
  status: AccountStatus;
  statusDetail: string | null;
  scopeMode: DriveScopeMode;
  grantedScopes: string[];
  hasRefreshToken: boolean;
  tokenExpiresAt: number | null;
  selectedFolders: SelectedDriveFolder[];
  lastSyncAt: string | null;
  lastSyncCount: number;
  mediaCount: number;
  driveCount: number;
  takeoutCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TakeoutIssueItem {
  path: string;
  reason: string;
}

export interface TakeoutBatchDTO {
  id: string;
  accountSub: string;
  accountEmail: string;
  sourceType: 'zip' | 'folder';
  sourcePath: string;
  status: 'em_andamento' | 'concluido' | 'erro';
  totalEntries: number;
  importedCount: number;
  updatedCount: number;
  ignoredCount: number;
  missingMetadataCount: number;
  ignoredItems: TakeoutIssueItem[];
  missingMetadataItems: TakeoutIssueItem[];
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface MediaItemDTO {
  id: string;
  accountSub: string;
  accountEmail: string;
  origin: MediaOrigin;
  originKey: string;
  driveFileId: string | null;
  takeoutBatchId: string | null;
  takeoutSourceType: 'zip' | 'folder' | null;
  takeoutSourcePath: string | null;
  takeoutEntryPath: string | null;
  name: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes: number | null;
  takenAt: string | null;
  createdTime: string | null;
  modifiedTime: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  albumOrFolder: string | null;
  parentFolderId: string | null;
  canDownload: boolean;
  hasSidecarMetadata: boolean;
  metadataStatus: MetadataStatus;
  adultStatus: AdultStatus;
  adultLowConfidence: boolean;
  adultScore: number | null;
  adultModelVersion: string | null;
  adultAnalyzedAt: string | null;
  adultTimestampsSec: number[];
  adultError: string | null;
  adultManualOverride: boolean;
  adultReviewedAt: string | null;
  tags: string[];
  people: string[];
  createdAt: string;
  updatedAt: string;
}

export interface HomologationItemDTO {
  itemKey: string;
  checked: boolean;
  notes: string;
  updatedAt: string | null;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'conflict'
  | 'downloading'
  | 'installing'
  | 'building'
  | 'swapping'
  | 'restarting'
  | 'verifying'
  | 'completed'
  | 'rolling_back'
  | 'rolled_back'
  | 'failed';

export interface UpdateStatusDTO {
  runId: string | null;
  phase: UpdatePhase;
  inProgress: boolean;
  message: string;
  repoUrl: string;
  branch: string;
  installedCommit: string | null;
  remoteCommit: string | null;
  previousCommit: string | null;
  conflictFiles: string[];
  error: string | null;
  logs: string[];
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

