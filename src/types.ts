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

export interface AccountDTO {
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

export interface EnvironmentInfo {
  oauthConfigured: boolean;
  hasClientSecret: boolean;
  redirectUri: string;
  appUrl: string;
  port: number;
  host: string;
  installedCommit: string | null;
  updateRepoUrl: string;
  updateBranch: string;
  canSelfUpdate: boolean;
  selfUpdateDisabledReason: string | null;
  dbPath: string;
  maxAccounts: number;
  localAnalysis: {
    adultClassifierAvailable: boolean;
    adultClassifierReason: string;
    adultModelMetadata?: {
      name: string;
      version: string;
      origin: string;
      license: string;
      runtime: string;
      limitations: string;
    };
    faceGroupingAvailable: boolean;
    faceGroupingReason: string;
  };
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

export interface MediaFiltersState {
  accountSub: string;
  origin: '' | MediaOrigin;
  mediaType: '' | MediaType;
  dateFrom: string;
  dateTo: string;
  albumOrFolder: string;
  search: string;
  tag: string;
  person: string;
  adultStatus: '' | AdultStatus | 'baixa_confianca';
}

export interface ZipFailureItem {
  id: string;
  name: string;
  origin: string;
  accountEmail: string;
  reason: string;
}

export interface ZipSessionDTO {
  id: string;
  status: 'aguardando' | 'baixando' | 'concluido' | 'cancelado' | 'erro';
  totalItems: number;
  completedCount: number;
  currentItemName: string | null;
  bytesStreamed: number;
  failedItems: ZipFailureItem[];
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

export type AppView = 'galeria' | 'contas' | 'takeout' | 'configuracao';
