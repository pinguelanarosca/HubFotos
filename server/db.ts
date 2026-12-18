import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AccountRecord,
  AccountStatus,
  AdultAnalysisJobDTO,
  AdultAnalysisScope,
  AdultJobStatus,
  AdultStatus,
  DriveScopeMode,
  HomologationItemDTO,
  MediaItemDTO,
  MediaOrigin,
  MediaType,
  MetadataStatus,
  PublicAccountDTO,
  SelectedDriveFolder,
  TakeoutBatchDTO,
  TakeoutIssueItem,
} from './types.ts';

export const MAX_GOOGLE_ACCOUNTS = 9;

export interface UpsertMediaInput {
  id: string;
  accountSub: string;
  origin: MediaOrigin;
  originKey: string;
  driveFileId?: string | null;
  takeoutBatchId?: string | null;
  takeoutSourceType?: 'zip' | 'folder' | null;
  takeoutSourcePath?: string | null;
  takeoutEntryPath?: string | null;
  name: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes?: number | null;
  takenAt?: string | null;
  createdTime?: string | null;
  modifiedTime?: string | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  albumOrFolder?: string | null;
  parentFolderId?: string | null;
  canDownload?: boolean;
  hasSidecarMetadata?: boolean;
  metadataStatus?: MetadataStatus;
}

export interface MediaFilterQuery {
  accountSub?: string;
  origin?: MediaOrigin | '';
  mediaType?: MediaType | '';
  dateFrom?: string;
  dateTo?: string;
  albumOrFolder?: string;
  search?: string;
  tag?: string;
  person?: string;
  adultStatus?: AdultStatus | 'baixa_confianca' | '';
  limit?: number;
  offset?: number;
}

export class HubDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath?: string) {
    const resolvedPath =
      dbPath ||
      process.env['HUB_DB_PATH'] ||
      path.resolve(process.cwd(), 'data', 'hub-midia.sqlite');
    this.dbPath = resolvedPath;

    if (resolvedPath !== ':memory:') {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    }

    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        sub TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        display_name TEXT,
        status TEXT NOT NULL,
        status_detail TEXT,
        scope_mode TEXT NOT NULL DEFAULT 'none',
        granted_scopes TEXT NOT NULL DEFAULT '',
        access_token TEXT,
        refresh_token TEXT,
        token_expires_at INTEGER,
        selected_folders_json TEXT NOT NULL DEFAULT '[]',
        last_sync_at TEXT,
        last_sync_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS takeout_batches (
        id TEXT PRIMARY KEY,
        account_sub TEXT NOT NULL REFERENCES accounts(sub) ON DELETE CASCADE,
        source_type TEXT NOT NULL,
        source_path TEXT NOT NULL,
        status TEXT NOT NULL,
        total_entries INTEGER NOT NULL DEFAULT 0,
        imported_count INTEGER NOT NULL DEFAULT 0,
        updated_count INTEGER NOT NULL DEFAULT 0,
        ignored_count INTEGER NOT NULL DEFAULT 0,
        missing_metadata_count INTEGER NOT NULL DEFAULT 0,
        ignored_items_json TEXT NOT NULL DEFAULT '[]',
        missing_metadata_items_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS media_items (
        id TEXT PRIMARY KEY,
        account_sub TEXT NOT NULL REFERENCES accounts(sub) ON DELETE CASCADE,
        origin TEXT NOT NULL,
        origin_key TEXT NOT NULL,
        drive_file_id TEXT,
        takeout_batch_id TEXT REFERENCES takeout_batches(id) ON DELETE SET NULL,
        takeout_source_type TEXT,
        takeout_source_path TEXT,
        takeout_entry_path TEXT,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size_bytes INTEGER,
        taken_at TEXT,
        created_time TEXT,
        modified_time TEXT,
        width INTEGER,
        height INTEGER,
        duration_ms INTEGER,
        album_or_folder TEXT,
        parent_folder_id TEXT,
        can_download INTEGER NOT NULL DEFAULT 1,
        has_sidecar_metadata INTEGER NOT NULL DEFAULT 0,
        metadata_status TEXT NOT NULL DEFAULT 'ok',
        adult_status TEXT NOT NULL DEFAULT 'nao_analisado',
        adult_low_confidence INTEGER NOT NULL DEFAULT 0,
        adult_reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(account_sub, origin, origin_key)
      );

      CREATE INDEX IF NOT EXISTS idx_media_account ON media_items(account_sub);
      CREATE INDEX IF NOT EXISTS idx_media_origin ON media_items(origin);
      CREATE INDEX IF NOT EXISTS idx_media_type ON media_items(media_type);
      CREATE INDEX IF NOT EXISTS idx_media_taken_at ON media_items(taken_at);
      CREATE INDEX IF NOT EXISTS idx_media_album ON media_items(album_or_folder);
      CREATE INDEX IF NOT EXISTS idx_media_adult ON media_items(adult_status);

      CREATE TABLE IF NOT EXISTS media_tags (
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (media_id, tag)
      );

      CREATE TABLE IF NOT EXISTS media_people (
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        person_name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        created_at TEXT NOT NULL,
        PRIMARY KEY (media_id, person_name)
      );

      CREATE TABLE IF NOT EXISTS homologation_checklist (
        item_key TEXT PRIMARY KEY,
        checked INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS adult_analysis_jobs (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_label TEXT NOT NULL,
        account_sub TEXT,
        album_or_folder TEXT,
        only_new_or_changed INTEGER NOT NULL DEFAULT 0,
        dense_video INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        total_items INTEGER NOT NULL DEFAULT 0,
        processed_count INTEGER NOT NULL DEFAULT 0,
        flagged_count INTEGER NOT NULL DEFAULT 0,
        clean_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        skipped_manual_count INTEGER NOT NULL DEFAULT 0,
        current_item_id TEXT,
        current_item_name TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS adult_analysis_job_items (
        job_id TEXT NOT NULL REFERENCES adult_analysis_jobs(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        item_state TEXT NOT NULL DEFAULT 'pendente',
        last_error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, media_id)
      );

      CREATE INDEX IF NOT EXISTS idx_adult_job_items_state
        ON adult_analysis_job_items(job_id, item_state, position);
    `);

    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(media_items)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const alterStatements: Array<[string, string]> = [
      ['adult_score', 'ALTER TABLE media_items ADD COLUMN adult_score REAL'],
      ['adult_model_version', 'ALTER TABLE media_items ADD COLUMN adult_model_version TEXT'],
      ['adult_analyzed_at', 'ALTER TABLE media_items ADD COLUMN adult_analyzed_at TEXT'],
      [
        'adult_timestamps_json',
        "ALTER TABLE media_items ADD COLUMN adult_timestamps_json TEXT NOT NULL DEFAULT '[]'",
      ],
      ['adult_error', 'ALTER TABLE media_items ADD COLUMN adult_error TEXT'],
      [
        'adult_manual_override',
        'ALTER TABLE media_items ADD COLUMN adult_manual_override INTEGER NOT NULL DEFAULT 0',
      ],
      ['adult_source_fingerprint', 'ALTER TABLE media_items ADD COLUMN adult_source_fingerprint TEXT'],
      [
        'adult_dense_analyzed',
        'ALTER TABLE media_items ADD COLUMN adult_dense_analyzed INTEGER NOT NULL DEFAULT 0',
      ],
    ];
    let addedManualOverride = false;
    for (const [col, sql] of alterStatements) {
      if (!cols.has(col)) {
        this.db.exec(sql);
        if (col === 'adult_manual_override') {
          addedManualOverride = true;
        }
      }
    }
    if (addedManualOverride) {
      this.db.exec(
        "UPDATE media_items SET adult_manual_override = 1 WHERE adult_reviewed_at IS NOT NULL OR adult_status = 'revisado_manualmente'",
      );
    }
  }

  public close(): void {
    this.db.close();
  }

  public countAccounts(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM accounts').get() as { count: number };
    return Number(row.count);
  }

  public getAccountInternal(sub: string): AccountRecord | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE sub = ?').get(sub) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAccountRow(row) : null;
  }

  public getAccountByEmail(email: string): AccountRecord | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE LOWER(email) = LOWER(?) LIMIT 1')
      .get(email) as Record<string, unknown> | undefined;
    return row ? this.mapAccountRow(row) : null;
  }

  public listAccountsPublic(): PublicAccountDTO[] {
    const rows = this.db
      .prepare(
        `SELECT a.*,
          (SELECT COUNT(*) FROM media_items m WHERE m.account_sub = a.sub) AS media_count,
          (SELECT COUNT(*) FROM media_items m WHERE m.account_sub = a.sub AND m.origin = 'drive') AS drive_count,
          (SELECT COUNT(*) FROM media_items m WHERE m.account_sub = a.sub AND m.origin = 'takeout') AS takeout_count
         FROM accounts a
         ORDER BY a.created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const rec = this.mapAccountRow(row);
      return {
        sub: rec.sub,
        email: rec.email,
        displayName: rec.display_name,
        status: rec.status,
        statusDetail: rec.status_detail,
        scopeMode: rec.scope_mode,
        grantedScopes: rec.granted_scopes
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean),
        hasRefreshToken: Boolean(rec.refresh_token),
        tokenExpiresAt: rec.token_expires_at,
        selectedFolders: rec.selected_folders,
        lastSyncAt: rec.last_sync_at,
        lastSyncCount: rec.last_sync_count,
        mediaCount: Number(row['media_count'] ?? 0),
        driveCount: Number(row['drive_count'] ?? 0),
        takeoutCount: Number(row['takeout_count'] ?? 0),
        createdAt: rec.created_at,
        updatedAt: rec.updated_at,
      };
    });
  }

  public upsertOAuthAccount(input: {
    sub: string;
    email: string;
    displayName: string | null;
    status: AccountStatus;
    statusDetail: string | null;
    scopeMode: DriveScopeMode;
    grantedScopes: string;
    accessToken: string | null;
    refreshToken: string | null;
    tokenExpiresAt: number | null;
  }): AccountRecord {
    const now = new Date().toISOString();
    const existingBySub = this.getAccountInternal(input.sub);

    if (!existingBySub) {
      const existingLocal = this.db
        .prepare("SELECT sub FROM accounts WHERE LOWER(email) = LOWER(?) AND sub LIKE 'local:%' LIMIT 1")
        .get(input.email) as { sub: string } | undefined;

      if (existingLocal) {
        this.db.exec('BEGIN');
        try {
          this.db
            .prepare(
              `INSERT INTO accounts (
                sub, email, display_name, status, status_detail, scope_mode, granted_scopes,
                access_token, refresh_token, token_expires_at, selected_folders_json,
                last_sync_at, last_sync_count, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, 0, ?, ?)`,
            )
            .run(
              input.sub,
              input.email,
              input.displayName,
              input.status,
              input.statusDetail,
              input.scopeMode,
              input.grantedScopes,
              input.accessToken,
              input.refreshToken,
              input.tokenExpiresAt,
              now,
              now,
            );
          this.db
            .prepare('UPDATE takeout_batches SET account_sub = ? WHERE account_sub = ?')
            .run(input.sub, existingLocal.sub);
          this.db
            .prepare('UPDATE media_items SET account_sub = ? WHERE account_sub = ?')
            .run(input.sub, existingLocal.sub);
          this.db.prepare('DELETE FROM accounts WHERE sub = ?').run(existingLocal.sub);
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
        return this.getAccountInternal(input.sub)!;
      }

      if (this.countAccounts() >= MAX_GOOGLE_ACCOUNTS) {
        throw new Error(
          `Limite máximo de ${MAX_GOOGLE_ACCOUNTS} contas Google atingido. Desconecte ou remova uma conta antes de conectar outra.`,
        );
      }

      this.db
        .prepare(
          `INSERT INTO accounts (
            sub, email, display_name, status, status_detail, scope_mode, granted_scopes,
            access_token, refresh_token, token_expires_at, selected_folders_json,
            last_sync_at, last_sync_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, 0, ?, ?)`,
        )
        .run(
          input.sub,
          input.email,
          input.displayName,
          input.status,
          input.statusDetail,
          input.scopeMode,
          input.grantedScopes,
          input.accessToken,
          input.refreshToken,
          input.tokenExpiresAt,
          now,
          now,
        );
      return this.getAccountInternal(input.sub)!;
    }

    const effectiveRefreshToken = input.refreshToken || existingBySub.refresh_token;
    this.db
      .prepare(
        `UPDATE accounts
         SET email = ?, display_name = ?, status = ?, status_detail = ?,
             scope_mode = ?, granted_scopes = ?, access_token = ?,
             refresh_token = ?, token_expires_at = ?, updated_at = ?
         WHERE sub = ?`,
      )
      .run(
        input.email,
        input.displayName,
        input.status,
        input.statusDetail,
        input.scopeMode,
        input.grantedScopes,
        input.accessToken,
        effectiveRefreshToken,
        input.tokenExpiresAt,
        now,
        input.sub,
      );
    return this.getAccountInternal(input.sub)!;
  }

  public createLocalTakeoutAccountSlot(email: string, displayName: string | null): AccountRecord {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new Error('Informe um e-mail válido para identificar a conta.');
    }
    const existing = this.getAccountByEmail(cleanEmail);
    if (existing) {
      return existing;
    }
    if (this.countAccounts() >= MAX_GOOGLE_ACCOUNTS) {
      throw new Error(
        `Limite máximo de ${MAX_GOOGLE_ACCOUNTS} contas Google atingido. Remova uma conta antes de registrar outra.`,
      );
    }
    const now = new Date().toISOString();
    const sub = `local:${crypto.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO accounts (
          sub, email, display_name, status, status_detail, scope_mode, granted_scopes,
          access_token, refresh_token, token_expires_at, selected_folders_json,
          last_sync_at, last_sync_count, created_at, updated_at
        ) VALUES (?, ?, ?, 'somente_takeout', ?, 'none', '', NULL, NULL, NULL, '[]', NULL, 0, ?, ?)`,
      )
      .run(
        sub,
        cleanEmail,
        displayName?.trim() || null,
        'Conta registrada apenas para lotes locais do Google Takeout (OAuth do Drive ainda não conectado).',
        now,
        now,
      );
    return this.getAccountInternal(sub)!;
  }

  public updateAccountStatus(
    sub: string,
    status: AccountStatus,
    statusDetail: string | null,
  ): void {
    this.db
      .prepare('UPDATE accounts SET status = ?, status_detail = ?, updated_at = ? WHERE sub = ?')
      .run(status, statusDetail, new Date().toISOString(), sub);
  }

  public updateAccountTokens(
    sub: string,
    accessToken: string,
    tokenExpiresAt: number,
    refreshToken?: string | null,
  ): void {
    const now = new Date().toISOString();
    if (refreshToken) {
      this.db
        .prepare(
          'UPDATE accounts SET access_token = ?, refresh_token = ?, token_expires_at = ?, updated_at = ? WHERE sub = ?',
        )
        .run(accessToken, refreshToken, tokenExpiresAt, now, sub);
    } else {
      this.db
        .prepare(
          'UPDATE accounts SET access_token = ?, token_expires_at = ?, updated_at = ? WHERE sub = ?',
        )
        .run(accessToken, tokenExpiresAt, now, sub);
    }
  }

  public setSelectedDriveFolders(sub: string, folders: SelectedDriveFolder[]): void {
    this.db
      .prepare('UPDATE accounts SET selected_folders_json = ?, updated_at = ? WHERE sub = ?')
      .run(JSON.stringify(folders), new Date().toISOString(), sub);
  }

  public markAccountSynced(sub: string, count: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE accounts
         SET status = 'conectada',
             status_detail = NULL,
             last_sync_at = ?,
             last_sync_count = ?,
             updated_at = ?
         WHERE sub = ?`,
      )
      .run(now, count, now, sub);
  }

  public disconnectAccount(sub: string, removeIndexedData: boolean): void {
    if (removeIndexedData) {
      this.db.prepare('DELETE FROM accounts WHERE sub = ?').run(sub);
      return;
    }

    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE accounts
           SET access_token = NULL,
               refresh_token = NULL,
               token_expires_at = NULL,
               granted_scopes = '',
               scope_mode = 'none',
               status = 'token_expirado',
               status_detail = 'Conta desconectada pelo usuário; credenciais removidas mantendo índice local.',
               updated_at = ?
           WHERE sub = ?`,
        )
        .run(now, sub);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public createTakeoutBatch(input: {
    id: string;
    accountSub: string;
    sourceType: 'zip' | 'folder';
    sourcePath: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO takeout_batches (
          id, account_sub, source_type, source_path, status, created_at
        ) VALUES (?, ?, ?, ?, 'em_andamento', ?)`,
      )
      .run(input.id, input.accountSub, input.sourceType, input.sourcePath, new Date().toISOString());
  }

  public finishTakeoutBatch(input: {
    id: string;
    status: 'concluido' | 'erro';
    totalEntries: number;
    importedCount: number;
    updatedCount: number;
    ignoredCount: number;
    missingMetadataCount: number;
    ignoredItems: TakeoutIssueItem[];
    missingMetadataItems: TakeoutIssueItem[];
    errorMessage?: string | null;
  }): void {
    this.db
      .prepare(
        `UPDATE takeout_batches
         SET status = ?,
             total_entries = ?,
             imported_count = ?,
             updated_count = ?,
             ignored_count = ?,
             missing_metadata_count = ?,
             ignored_items_json = ?,
             missing_metadata_items_json = ?,
             error_message = ?,
             finished_at = ?
         WHERE id = ?`,
      )
      .run(
        input.status,
        input.totalEntries,
        input.importedCount,
        input.updatedCount,
        input.ignoredCount,
        input.missingMetadataCount,
        JSON.stringify(input.ignoredItems.slice(0, 500)),
        JSON.stringify(input.missingMetadataItems.slice(0, 500)),
        input.errorMessage ?? null,
        new Date().toISOString(),
        input.id,
      );
  }

  public listTakeoutBatches(): TakeoutBatchDTO[] {
    const rows = this.db
      .prepare(
        `SELECT b.*, a.email AS account_email
         FROM takeout_batches b
         JOIN accounts a ON a.sub = b.account_sub
         ORDER BY b.created_at DESC
         LIMIT 50`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row['id']),
      accountSub: String(row['account_sub']),
      accountEmail: String(row['account_email']),
      sourceType: row['source_type'] as 'zip' | 'folder',
      sourcePath: String(row['source_path']),
      status: row['status'] as 'em_andamento' | 'concluido' | 'erro',
      totalEntries: Number(row['total_entries']),
      importedCount: Number(row['imported_count']),
      updatedCount: Number(row['updated_count']),
      ignoredCount: Number(row['ignored_count']),
      missingMetadataCount: Number(row['missing_metadata_count']),
      ignoredItems: safeJsonParse<TakeoutIssueItem[]>(String(row['ignored_items_json']), []),
      missingMetadataItems: safeJsonParse<TakeoutIssueItem[]>(
        String(row['missing_metadata_items_json']),
        [],
      ),
      errorMessage: row['error_message'] ? String(row['error_message']) : null,
      createdAt: String(row['created_at']),
      finishedAt: row['finished_at'] ? String(row['finished_at']) : null,
    }));
  }

  public upsertMediaItem(input: UpsertMediaInput): { action: 'inserted' | 'updated'; id: string } {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        'SELECT id FROM media_items WHERE account_sub = ? AND origin = ? AND origin_key = ? LIMIT 1',
      )
      .get(input.accountSub, input.origin, input.originKey) as { id: string } | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO media_items (
            id, account_sub, origin, origin_key, drive_file_id, takeout_batch_id,
            takeout_source_type, takeout_source_path, takeout_entry_path,
            name, mime_type, media_type, size_bytes, taken_at, created_time, modified_time,
            width, height, duration_ms, album_or_folder, parent_folder_id,
            can_download, has_sidecar_metadata, metadata_status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.accountSub,
          input.origin,
          input.originKey,
          input.driveFileId ?? null,
          input.takeoutBatchId ?? null,
          input.takeoutSourceType ?? null,
          input.takeoutSourcePath ?? null,
          input.takeoutEntryPath ?? null,
          input.name,
          input.mimeType,
          input.mediaType,
          input.sizeBytes ?? null,
          input.takenAt ?? null,
          input.createdTime ?? null,
          input.modifiedTime ?? null,
          input.width ?? null,
          input.height ?? null,
          input.durationMs ?? null,
          input.albumOrFolder ?? null,
          input.parentFolderId ?? null,
          input.canDownload === false ? 0 : 1,
          input.hasSidecarMetadata ? 1 : 0,
          input.metadataStatus ?? 'ok',
          now,
          now,
        );
      return { action: 'inserted', id: input.id };
    }

    this.db
      .prepare(
        `UPDATE media_items
         SET drive_file_id = COALESCE(?, drive_file_id),
             takeout_batch_id = COALESCE(?, takeout_batch_id),
             takeout_source_type = COALESCE(?, takeout_source_type),
             takeout_source_path = COALESCE(?, takeout_source_path),
             takeout_entry_path = COALESCE(?, takeout_entry_path),
             name = ?,
             mime_type = ?,
             media_type = ?,
             size_bytes = ?,
             taken_at = COALESCE(?, taken_at),
             created_time = COALESCE(?, created_time),
             modified_time = COALESCE(?, modified_time),
             width = COALESCE(?, width),
             height = COALESCE(?, height),
             duration_ms = COALESCE(?, duration_ms),
             album_or_folder = COALESCE(?, album_or_folder),
             parent_folder_id = COALESCE(?, parent_folder_id),
             can_download = ?,
             has_sidecar_metadata = ?,
             metadata_status = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.driveFileId ?? null,
        input.takeoutBatchId ?? null,
        input.takeoutSourceType ?? null,
        input.takeoutSourcePath ?? null,
        input.takeoutEntryPath ?? null,
        input.name,
        input.mimeType,
        input.mediaType,
        input.sizeBytes ?? null,
        input.takenAt ?? null,
        input.createdTime ?? null,
        input.modifiedTime ?? null,
        input.width ?? null,
        input.height ?? null,
        input.durationMs ?? null,
        input.albumOrFolder ?? null,
        input.parentFolderId ?? null,
        input.canDownload === false ? 0 : 1,
        input.hasSidecarMetadata ? 1 : 0,
        input.metadataStatus ?? 'ok',
        now,
        existing.id,
      );
    return { action: 'updated', id: existing.id };
  }

  public getMediaById(id: string): MediaItemDTO | null {
    const row = this.db
      .prepare(
        `SELECT m.*, a.email AS account_email
         FROM media_items m
         JOIN accounts a ON a.sub = m.account_sub
         WHERE m.id = ?
         LIMIT 1`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const tagsMap = this.fetchTagsForMediaIds([id]);
    const peopleMap = this.fetchPeopleForMediaIds([id]);
    return this.mapMediaRow(row, tagsMap.get(id) ?? [], peopleMap.get(id) ?? []);
  }

  public queryMedia(filters: MediaFilterQuery): { items: MediaItemDTO[]; total: number } {
    const whereClauses: string[] = ['1=1'];
    const params: Array<string | number> = [];

    if (filters.accountSub) {
      whereClauses.push('m.account_sub = ?');
      params.push(filters.accountSub);
    }
    if (filters.origin) {
      whereClauses.push('m.origin = ?');
      params.push(filters.origin);
    }
    if (filters.mediaType) {
      whereClauses.push('m.media_type = ?');
      params.push(filters.mediaType);
    }
    if (filters.dateFrom) {
      whereClauses.push("COALESCE(m.taken_at, m.created_time, m.modified_time) >= ?");
      params.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      const endOfDay = filters.dateTo.length === 10 ? `${filters.dateTo}T23:59:59.999Z` : filters.dateTo;
      whereClauses.push("COALESCE(m.taken_at, m.created_time, m.modified_time) <= ?");
      params.push(endOfDay);
    }
    if (filters.albumOrFolder) {
      whereClauses.push('m.album_or_folder = ?');
      params.push(filters.albumOrFolder);
    }
    if (filters.search) {
      whereClauses.push('(LOWER(m.name) LIKE ? OR LOWER(COALESCE(m.album_or_folder, \'\')) LIKE ?)');
      const pattern = `%${filters.search.trim().toLowerCase()}%`;
      params.push(pattern, pattern);
    }
    if (filters.tag) {
      whereClauses.push(
        'EXISTS (SELECT 1 FROM media_tags t WHERE t.media_id = m.id AND LOWER(t.tag) = LOWER(?))',
      );
      params.push(filters.tag.trim());
    }
    if (filters.person) {
      whereClauses.push(
        'EXISTS (SELECT 1 FROM media_people p WHERE p.media_id = m.id AND LOWER(p.person_name) = LOWER(?))',
      );
      params.push(filters.person.trim());
    }
    if (filters.adultStatus === 'baixa_confianca') {
      whereClauses.push('m.adult_low_confidence = 1');
    } else if (filters.adultStatus) {
      whereClauses.push('m.adult_status = ?');
      params.push(filters.adultStatus);
    }

    const whereSql = whereClauses.join(' AND ');
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM media_items m WHERE ${whereSql}`)
      .get(...params) as { total: number };
    const total = Number(countRow.total);

    const limit = Math.min(Math.max(Number(filters.limit ?? 60), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);

    const rows = this.db
      .prepare(
        `SELECT m.*, a.email AS account_email
         FROM media_items m
         JOIN accounts a ON a.sub = m.account_sub
         WHERE ${whereSql}
         ORDER BY COALESCE(m.taken_at, m.created_time, m.modified_time, m.created_at) DESC, m.name ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    const ids = rows.map((r) => String(r['id']));
    const tagsMap = this.fetchTagsForMediaIds(ids);
    const peopleMap = this.fetchPeopleForMediaIds(ids);

    return {
      items: rows.map((row) => {
        const id = String(row['id']);
        return this.mapMediaRow(row, tagsMap.get(id) ?? [], peopleMap.get(id) ?? []);
      }),
      total,
    };
  }

  public getFilterOptions(): {
    albums: string[];
    tags: string[];
    people: string[];
    totalMedia: number;
  } {
    const albums = (
      this.db
        .prepare(
          "SELECT DISTINCT album_or_folder FROM media_items WHERE album_or_folder IS NOT NULL AND album_or_folder != '' ORDER BY album_or_folder ASC",
        )
        .all() as Array<{ album_or_folder: string }>
    ).map((r) => r.album_or_folder);

    const tags = (
      this.db.prepare('SELECT DISTINCT tag FROM media_tags ORDER BY tag ASC').all() as Array<{
        tag: string;
      }>
    ).map((r) => r.tag);

    const people = (
      this.db
        .prepare('SELECT DISTINCT person_name FROM media_people ORDER BY person_name ASC')
        .all() as Array<{ person_name: string }>
    ).map((r) => r.person_name);

    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM media_items').get() as {
      count: number;
    };

    return { albums, tags, people, totalMedia: Number(totalRow.count) };
  }

  public addTags(mediaIds: string[], tags: string[]): void {
    const cleanTags = Array.from(new Set(tags.map((t) => t.trim()).filter(Boolean)));
    if (mediaIds.length === 0 || cleanTags.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO media_tags (media_id, tag, created_at) VALUES (?, ?, ?)',
    );
    this.db.exec('BEGIN');
    try {
      for (const mediaId of mediaIds) {
        for (const tag of cleanTags) {
          stmt.run(mediaId, tag, now);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public removeTag(mediaId: string, tag: string): void {
    this.db.prepare('DELETE FROM media_tags WHERE media_id = ? AND tag = ?').run(mediaId, tag);
  }

  public addPeople(mediaIds: string[], people: string[]): void {
    const cleanPeople = Array.from(new Set(people.map((p) => p.trim()).filter(Boolean)));
    if (mediaIds.length === 0 || cleanPeople.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO media_people (media_id, person_name, source, created_at) VALUES (?, ?, 'manual', ?)",
    );
    this.db.exec('BEGIN');
    try {
      for (const mediaId of mediaIds) {
        for (const person of cleanPeople) {
          stmt.run(mediaId, person, now);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public removePerson(mediaId: string, personName: string): void {
    this.db
      .prepare('DELETE FROM media_people WHERE media_id = ? AND person_name = ?')
      .run(mediaId, personName);
  }

  public updateAdultStatus(
    mediaIds: string[],
    adultStatus: AdultStatus,
    lowConfidence: boolean,
  ): void {
    if (mediaIds.length === 0) return;
    const now = new Date().toISOString();
    const isReset = adultStatus === 'nao_analisado';
    const stmt = this.db.prepare(
      `UPDATE media_items
       SET adult_status = ?,
           adult_low_confidence = ?,
           adult_reviewed_at = ?,
           adult_manual_override = ?,
           adult_dense_analyzed = CASE WHEN ? = 1 THEN 0 ELSE adult_dense_analyzed END,
           adult_error = NULL,
           updated_at = ?
       WHERE id = ?`,
    );
    this.db.exec('BEGIN');
    try {
      for (const id of mediaIds) {
        stmt.run(
          adultStatus,
          lowConfidence ? 1 : 0,
          isReset ? null : now,
          isReset ? 0 : 1,
          isReset ? 1 : 0,
          now,
          id,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public markItemAnalyzing(mediaId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE media_items
         SET adult_status = 'analisando',
             adult_error = NULL,
             updated_at = ?
         WHERE id = ? AND adult_manual_override = 0`,
      )
      .run(now, mediaId);
    return Number(res.changes) > 0;
  }

  public revertAnalyzingToPending(mediaId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE media_items
         SET adult_status = 'nao_analisado',
             updated_at = ?
         WHERE id = ? AND adult_status = 'analisando' AND adult_manual_override = 0`,
      )
      .run(now, mediaId);
  }

  public revertJobAnalyzingItemsToPending(jobId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE media_items
         SET adult_status = 'nao_analisado',
             updated_at = ?
         WHERE adult_status = 'analisando'
           AND adult_manual_override = 0
           AND id IN (SELECT media_id FROM adult_analysis_job_items WHERE job_id = ?)`,
      )
      .run(now, jobId);
  }

  public saveAutomatedAdultResult(input: {
    mediaId: string;
    status: 'possivel_conteudo_adulto' | 'sem_sinal_detectado' | 'falha_na_analise';
    score: number | null;
    lowConfidence: boolean;
    modelVersion: string | null;
    timestampsSec: number[];
    error: string | null;
    sourceFingerprint: string;
    denseVideo?: boolean;
  }): 'saved' | 'skipped_manual' {
    const now = new Date().toISOString();
    const denseFlag = input.status === 'falha_na_analise' ? 0 : input.denseVideo ? 1 : 0;
    const res = this.db
      .prepare(
        `UPDATE media_items
         SET adult_status = ?,
             adult_low_confidence = ?,
             adult_score = ?,
             adult_model_version = ?,
             adult_analyzed_at = ?,
             adult_timestamps_json = ?,
             adult_error = ?,
             adult_source_fingerprint = ?,
             adult_dense_analyzed = ?,
             updated_at = ?
         WHERE id = ? AND adult_manual_override = 0`,
      )
      .run(
        input.status,
        input.lowConfidence ? 1 : 0,
        input.score,
        input.modelVersion,
        now,
        JSON.stringify(input.timestampsSec),
        input.error,
        input.sourceFingerprint,
        denseFlag,
        now,
        input.mediaId,
      );
    return Number(res.changes) > 0 ? 'saved' : 'skipped_manual';
  }

  public computeMediaFingerprint(item: Pick<
    MediaItemDTO,
    'origin' | 'originKey' | 'sizeBytes' | 'modifiedTime' | 'takeoutSourcePath' | 'takeoutEntryPath'
  >): string {
    return [
      item.origin,
      item.originKey,
      item.sizeBytes ?? '',
      item.modifiedTime ?? '',
      item.takeoutSourcePath ?? '',
      item.takeoutEntryPath ?? '',
    ].join('|');
  }

  public selectTargetMediaIdsForAdultAnalysis(params: {
    scopeType: AdultAnalysisScope;
    accountSub?: string | null;
    albumOrFolder?: string | null;
    mediaIds?: string[];
    onlyNewOrChanged?: boolean;
    denseVideo?: boolean;
  }): { mediaIds: string[]; skippedManualCount: number; skippedUnchangedCount: number } {
    const where: string[] = ['1=1'];
    const args: Array<string> = [];

    if (params.scopeType === 'selected') {
      const cleanIds = Array.from(new Set((params.mediaIds ?? []).filter(Boolean)));
      if (cleanIds.length === 0) {
        return { mediaIds: [], skippedManualCount: 0, skippedUnchangedCount: 0 };
      }
      where.push(`id IN (${cleanIds.map(() => '?').join(',')})`);
      args.push(...cleanIds);
    } else if (params.scopeType === 'account') {
      if (!params.accountSub) {
        return { mediaIds: [], skippedManualCount: 0, skippedUnchangedCount: 0 };
      }
      where.push('account_sub = ?');
      args.push(params.accountSub);
    } else if (params.scopeType === 'folder') {
      if (!params.albumOrFolder) {
        return { mediaIds: [], skippedManualCount: 0, skippedUnchangedCount: 0 };
      }
      where.push('album_or_folder = ?');
      args.push(params.albumOrFolder);
    }

    const rows = this.db
      .prepare(
        `SELECT id, origin, origin_key, media_type, size_bytes, modified_time,
                takeout_source_path, takeout_entry_path,
                adult_status, adult_analyzed_at, adult_manual_override,
                adult_source_fingerprint, adult_dense_analyzed
         FROM media_items
         WHERE ${where.join(' AND ')}
         ORDER BY COALESCE(taken_at, created_time, modified_time, created_at) DESC, name ASC`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    const eligible: string[] = [];
    let skippedManualCount = 0;
    let skippedUnchangedCount = 0;

    for (const r of rows) {
      if (Number(r['adult_manual_override'] ?? 0) === 1) {
        skippedManualCount += 1;
        continue;
      }
      if (params.onlyNewOrChanged) {
        const status = String(r['adult_status'] || 'nao_analisado');
        const analyzedAt = r['adult_analyzed_at'] ? String(r['adult_analyzed_at']) : null;
        const storedFp = r['adult_source_fingerprint']
          ? String(r['adult_source_fingerprint'])
          : null;
        const currentFp = this.computeMediaFingerprint({
          origin: r['origin'] as MediaOrigin,
          originKey: String(r['origin_key']),
          sizeBytes:
            r['size_bytes'] !== null && r['size_bytes'] !== undefined
              ? Number(r['size_bytes'])
              : null,
          modifiedTime: r['modified_time'] ? String(r['modified_time']) : null,
          takeoutSourcePath: r['takeout_source_path']
            ? String(r['takeout_source_path'])
            : null,
          takeoutEntryPath: r['takeout_entry_path'] ? String(r['takeout_entry_path']) : null,
        });
        const isTerminalAnalyzed =
          (status === 'possivel_conteudo_adulto' || status === 'sem_sinal_detectado') &&
          Boolean(analyzedAt);
        const needsDenseVideoUpgrade =
          Boolean(params.denseVideo) &&
          String(r['media_type']) === 'video' &&
          Number(r['adult_dense_analyzed'] ?? 0) !== 1;

        if (isTerminalAnalyzed && storedFp === currentFp && !needsDenseVideoUpgrade) {
          skippedUnchangedCount += 1;
          continue;
        }
      }
      eligible.push(String(r['id']));
    }
    return { mediaIds: eligible, skippedManualCount, skippedUnchangedCount };
  }

  public createAdultAnalysisJob(input: {
    id: string;
    scopeType: AdultAnalysisScope;
    scopeLabel: string;
    accountSub: string | null;
    albumOrFolder: string | null;
    onlyNewOrChanged: boolean;
    denseVideo: boolean;
    mediaIds: string[];
    skippedManualCount: number;
  }): AdultAnalysisJobDTO {
    const now = new Date().toISOString();
    const status: AdultJobStatus = input.mediaIds.length === 0 ? 'concluido' : 'em_andamento';
    const finishedAt = input.mediaIds.length === 0 ? now : null;

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO adult_analysis_jobs (
            id, scope_type, scope_label, account_sub, album_or_folder,
            only_new_or_changed, dense_video, status, total_items,
            processed_count, flagged_count, clean_count, failed_count, skipped_manual_count,
            current_item_id, current_item_name, error_message, created_at, updated_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.scopeType,
          input.scopeLabel,
          input.accountSub,
          input.albumOrFolder,
          input.onlyNewOrChanged ? 1 : 0,
          input.denseVideo ? 1 : 0,
          status,
          input.mediaIds.length,
          input.skippedManualCount,
          now,
          now,
          finishedAt,
        );

      const itemStmt = this.db.prepare(
        `INSERT INTO adult_analysis_job_items (job_id, media_id, position, item_state, last_error, updated_at)
         VALUES (?, ?, ?, 'pendente', NULL, ?)`,
      );
      input.mediaIds.forEach((mediaId, idx) => {
        itemStmt.run(input.id, mediaId, idx, now);
      });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getAdultAnalysisJob(input.id)!;
  }

  public getAdultAnalysisJob(jobId: string): AdultAnalysisJobDTO | null {
    const row = this.db
      .prepare('SELECT * FROM adult_analysis_jobs WHERE id = ? LIMIT 1')
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? this.mapAdultJobRow(row) : null;
  }

  public getLatestAdultAnalysisJob(): AdultAnalysisJobDTO | null {
    const row = this.db
      .prepare('SELECT * FROM adult_analysis_jobs ORDER BY created_at DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapAdultJobRow(row) : null;
  }

  public getActiveOrPausedAdultAnalysisJob(): AdultAnalysisJobDTO | null {
    const row = this.db
      .prepare(
        "SELECT * FROM adult_analysis_jobs WHERE status IN ('em_andamento', 'pausado', 'aguardando') ORDER BY created_at DESC LIMIT 1",
      )
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapAdultJobRow(row) : null;
  }

  public getNextPendingJobItem(jobId: string): { mediaId: string; position: number } | null {
    const row = this.db
      .prepare(
        "SELECT media_id, position FROM adult_analysis_job_items WHERE job_id = ? AND item_state = 'pendente' ORDER BY position ASC LIMIT 1",
      )
      .get(jobId) as { media_id: string; position: number } | undefined;
    return row ? { mediaId: row.media_id, position: row.position } : null;
  }

  public updateAdultJobState(
    jobId: string,
    patch: {
      status?: AdultJobStatus;
      currentItemId?: string | null;
      currentItemName?: string | null;
      errorMessage?: string | null;
      finishedAt?: string | null;
      incProcessed?: number;
      incFlagged?: number;
      incClean?: number;
      incFailed?: number;
      incSkippedManual?: number;
    },
  ): AdultAnalysisJobDTO | null {
    const existing = this.getAdultAnalysisJob(jobId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE adult_analysis_jobs
         SET status = ?,
             current_item_id = ?,
             current_item_name = ?,
             error_message = ?,
             finished_at = ?,
             processed_count = processed_count + ?,
             flagged_count = flagged_count + ?,
             clean_count = clean_count + ?,
             failed_count = failed_count + ?,
             skipped_manual_count = skipped_manual_count + ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.currentItemId !== undefined ? patch.currentItemId : existing.currentItemId,
        patch.currentItemName !== undefined ? patch.currentItemName : existing.currentItemName,
        patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
        patch.finishedAt !== undefined ? patch.finishedAt : existing.finishedAt,
        patch.incProcessed ?? 0,
        patch.incFlagged ?? 0,
        patch.incClean ?? 0,
        patch.incFailed ?? 0,
        patch.incSkippedManual ?? 0,
        now,
        jobId,
      );
    return this.getAdultAnalysisJob(jobId);
  }

  public markJobItemDone(
    jobId: string,
    mediaId: string,
    itemState: 'concluido' | 'erro' | 'ignorado',
    lastError: string | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE adult_analysis_job_items
         SET item_state = ?, last_error = ?, updated_at = ?
         WHERE job_id = ? AND media_id = ?`,
      )
      .run(itemState, lastError, new Date().toISOString(), jobId, mediaId);
  }

  public healInterruptedAdultAnalysisOnBoot(): AdultAnalysisJobDTO | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE media_items SET adult_status = 'nao_analisado', updated_at = ? WHERE adult_status = 'analisando' AND adult_manual_override = 0",
      )
      .run(now);
    return this.getActiveOrPausedAdultAnalysisJob();
  }

  public wipeDerivedLocalData(): { deletedPeopleCount: number; resetAdultCount: number } {
    this.db.exec('BEGIN');
    try {
      const peopleResult = this.db.prepare('DELETE FROM media_people').run();
      const adultResult = this.db
        .prepare(
          `UPDATE media_items
           SET adult_status = 'nao_analisado',
               adult_low_confidence = 0,
               adult_score = NULL,
               adult_model_version = NULL,
               adult_analyzed_at = NULL,
               adult_timestamps_json = '[]',
               adult_error = NULL,
               adult_manual_override = 0,
               adult_source_fingerprint = NULL,
               adult_dense_analyzed = 0,
               adult_reviewed_at = NULL,
               updated_at = ?
           WHERE adult_status != 'nao_analisado'
              OR adult_low_confidence != 0
              OR adult_analyzed_at IS NOT NULL
              OR adult_manual_override != 0`,
        )
        .run(new Date().toISOString());
      this.db.exec('COMMIT');
      return {
        deletedPeopleCount: Number(peopleResult.changes),
        resetAdultCount: Number(adultResult.changes),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public listHomologationChecklist(): HomologationItemDTO[] {
    const rows = this.db
      .prepare('SELECT * FROM homologation_checklist ORDER BY item_key ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      itemKey: String(row['item_key']),
      checked: Boolean(row['checked']),
      notes: String(row['notes'] ?? ''),
      updatedAt: row['updated_at'] ? String(row['updated_at']) : null,
    }));
  }

  public upsertHomologationItem(itemKey: string, checked: boolean, notes: string): HomologationItemDTO {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO homologation_checklist (item_key, checked, notes, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(item_key) DO UPDATE SET
           checked = excluded.checked,
           notes = excluded.notes,
           updated_at = excluded.updated_at`,
      )
      .run(itemKey, checked ? 1 : 0, notes, now);
    return { itemKey, checked, notes, updatedAt: now };
  }

  private fetchTagsForMediaIds(ids: string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT media_id, tag FROM media_tags WHERE media_id IN (${placeholders}) ORDER BY tag ASC`)
      .all(...ids) as Array<{ media_id: string; tag: string }>;
    for (const row of rows) {
      const list = map.get(row.media_id) ?? [];
      list.push(row.tag);
      map.set(row.media_id, list);
    }
    return map;
  }

  private fetchPeopleForMediaIds(ids: string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT media_id, person_name FROM media_people WHERE media_id IN (${placeholders}) ORDER BY person_name ASC`,
      )
      .all(...ids) as Array<{ media_id: string; person_name: string }>;
    for (const row of rows) {
      const list = map.get(row.media_id) ?? [];
      list.push(row.person_name);
      map.set(row.media_id, list);
    }
    return map;
  }

  private mapAccountRow(row: Record<string, unknown>): AccountRecord {
    return {
      sub: String(row['sub']),
      email: String(row['email']),
      display_name: row['display_name'] ? String(row['display_name']) : null,
      status: row['status'] as AccountStatus,
      status_detail: row['status_detail'] ? String(row['status_detail']) : null,
      scope_mode: (row['scope_mode'] as DriveScopeMode) || 'none',
      granted_scopes: String(row['granted_scopes'] ?? ''),
      access_token: row['access_token'] ? String(row['access_token']) : null,
      refresh_token: row['refresh_token'] ? String(row['refresh_token']) : null,
      token_expires_at:
        row['token_expires_at'] !== null && row['token_expires_at'] !== undefined
          ? Number(row['token_expires_at'])
          : null,
      selected_folders: safeJsonParse<SelectedDriveFolder[]>(
        String(row['selected_folders_json'] ?? '[]'),
        [],
      ),
      last_sync_at: row['last_sync_at'] ? String(row['last_sync_at']) : null,
      last_sync_count: Number(row['last_sync_count'] ?? 0),
      created_at: String(row['created_at']),
      updated_at: String(row['updated_at']),
    };
  }

  private mapMediaRow(
    row: Record<string, unknown>,
    tags: string[],
    people: string[],
  ): MediaItemDTO {
    return {
      id: String(row['id']),
      accountSub: String(row['account_sub']),
      accountEmail: String(row['account_email']),
      origin: row['origin'] as MediaOrigin,
      originKey: String(row['origin_key']),
      driveFileId: row['drive_file_id'] ? String(row['drive_file_id']) : null,
      takeoutBatchId: row['takeout_batch_id'] ? String(row['takeout_batch_id']) : null,
      takeoutSourceType: row['takeout_source_type']
        ? (String(row['takeout_source_type']) as 'zip' | 'folder')
        : null,
      takeoutSourcePath: row['takeout_source_path'] ? String(row['takeout_source_path']) : null,
      takeoutEntryPath: row['takeout_entry_path'] ? String(row['takeout_entry_path']) : null,
      name: String(row['name']),
      mimeType: String(row['mime_type']),
      mediaType: row['media_type'] as MediaType,
      sizeBytes:
        row['size_bytes'] !== null && row['size_bytes'] !== undefined
          ? Number(row['size_bytes'])
          : null,
      takenAt: row['taken_at'] ? String(row['taken_at']) : null,
      createdTime: row['created_time'] ? String(row['created_time']) : null,
      modifiedTime: row['modified_time'] ? String(row['modified_time']) : null,
      width:
        row['width'] !== null && row['width'] !== undefined ? Number(row['width']) : null,
      height:
        row['height'] !== null && row['height'] !== undefined ? Number(row['height']) : null,
      durationMs:
        row['duration_ms'] !== null && row['duration_ms'] !== undefined
          ? Number(row['duration_ms'])
          : null,
      albumOrFolder: row['album_or_folder'] ? String(row['album_or_folder']) : null,
      parentFolderId: row['parent_folder_id'] ? String(row['parent_folder_id']) : null,
      canDownload: Boolean(row['can_download']),
      hasSidecarMetadata: Boolean(row['has_sidecar_metadata']),
      metadataStatus: (row['metadata_status'] as MetadataStatus) || 'ok',
      adultStatus: (row['adult_status'] as AdultStatus) || 'nao_analisado',
      adultLowConfidence: Boolean(row['adult_low_confidence']),
      adultScore:
        row['adult_score'] !== null && row['adult_score'] !== undefined
          ? Number(row['adult_score'])
          : null,
      adultModelVersion: row['adult_model_version'] ? String(row['adult_model_version']) : null,
      adultAnalyzedAt: row['adult_analyzed_at'] ? String(row['adult_analyzed_at']) : null,
      adultTimestampsSec: safeJsonParse<number[]>(
        String(row['adult_timestamps_json'] ?? '[]'),
        [],
      ),
      adultError: row['adult_error'] ? String(row['adult_error']) : null,
      adultManualOverride: Boolean(row['adult_manual_override']),
      adultReviewedAt: row['adult_reviewed_at'] ? String(row['adult_reviewed_at']) : null,
      tags,
      people,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  private mapAdultJobRow(row: Record<string, unknown>): AdultAnalysisJobDTO {
    return {
      id: String(row['id']),
      scopeType: row['scope_type'] as AdultAnalysisScope,
      scopeLabel: String(row['scope_label']),
      accountSub: row['account_sub'] ? String(row['account_sub']) : null,
      albumOrFolder: row['album_or_folder'] ? String(row['album_or_folder']) : null,
      onlyNewOrChanged: Boolean(row['only_new_or_changed']),
      denseVideo: Boolean(row['dense_video']),
      status: row['status'] as AdultJobStatus,
      totalItems: Number(row['total_items'] ?? 0),
      processedCount: Number(row['processed_count'] ?? 0),
      flaggedCount: Number(row['flagged_count'] ?? 0),
      cleanCount: Number(row['clean_count'] ?? 0),
      failedCount: Number(row['failed_count'] ?? 0),
      skippedManualCount: Number(row['skipped_manual_count'] ?? 0),
      currentItemId: row['current_item_id'] ? String(row['current_item_id']) : null,
      currentItemName: row['current_item_name'] ? String(row['current_item_name']) : null,
      errorMessage: row['error_message'] ? String(row['error_message']) : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
      finishedAt: row['finished_at'] ? String(row['finished_at']) : null,
    };
  }
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
