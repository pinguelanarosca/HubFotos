import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { MAX_GOOGLE_ACCOUNTS, type HubDatabase, type MediaFilterQuery } from './db.ts';
import { fetchDriveMediaResponse, listDriveFolders, syncDriveAccount } from './drive.ts';
import {
  OAUTH_CALLBACK_PATH,
  STATE_COOKIE_NAME,
  buildGoogleAuthorizeUrl,
  consumePendingOAuthState,
  createPendingOAuthState,
  exchangeCodeForTokens,
  getAppUrl,
  getGoogleOAuthConfig,
  getRedirectUri,
  renderOAuthCallbackHtml,
  revokeGoogleTokenBestEffort,
  validateIdentityAndDrive,
} from './oauth.ts';
import {
  ZipDownloadManager,
  openMediaReadableForDownload,
} from './download.ts';
import {
  browseLocalDirectory,
  importTakeoutFromPath,
  isSafeArchiveEntryPath,
  openZipEntryStream,
} from './takeout.ts';
import { AdultAnalysisManager } from './adult-analyzer.ts';
import { getAdultDetectorEnvironment } from './nudenet.ts';
import { UpdateManager, getUpdateRepoConfig } from './updater.ts';
import type { AdultAnalysisScope, AdultStatus, MediaOrigin, MediaType } from './types.ts';

export const ADULT_STATUS_VALUES = new Set<AdultStatus>([
  'nao_analisado',
  'analisando',
  'possivel_conteudo_adulto',
  'sem_sinal_detectado',
  'falha_na_analise',
  'nao_sinalizado',
  'revisado_manualmente',
]);

export const MANUAL_ADULT_STATUS_VALUES = new Set<AdultStatus>([
  'nao_analisado',
  'possivel_conteudo_adulto',
  'sem_sinal_detectado',
  'nao_sinalizado',
  'revisado_manualmente',
]);

export function registerRoutes(
  app: import('express').Express,
  db: HubDatabase,
  zipManager = new ZipDownloadManager(),
  updateManager?: UpdateManager,
  bindInfo: { port: number; host: string } = { port: 42020, host: '127.0.0.1' },
  adultManager?: AdultAnalysisManager,
): void {
  const activeAdultManager = adultManager ?? new AdultAnalysisManager(db);
  const repoConfig = getUpdateRepoConfig();
  const activeUpdater =
    updateManager ??
    new UpdateManager({
      appRoot: process.cwd(),
      repoUrl: repoConfig.repoUrl,
      branch: repoConfig.branch,
      port: bindInfo.port,
      host: bindInfo.host,
      entryScript: process.argv[1] || path.join(process.cwd(), 'server.ts'),
      execArgv: process.execArgv,
      scriptArgs: process.argv.slice(2),
    });

  const isHttpsCookie = (req: Request): boolean => {
    const proto = req.headers['x-forwarded-proto'];
    if (typeof proto === 'string' && proto.includes('https')) return true;
    if (req.secure) return true;
    return getAppUrl().startsWith('https://');
  };

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      commit: activeUpdater.getInstalledCommit(),
      port: bindInfo.port,
      host: bindInfo.host,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  app.get('/api/environment', (_req, res) => {
    const oauthConfig = getGoogleOAuthConfig();
    const selfUpdateCheck = activeUpdater.canSelfUpdate();
    const adultEnv = getAdultDetectorEnvironment();
    res.json({
      oauthConfigured: oauthConfig.configured,
      hasClientSecret: oauthConfig.hasClientSecret,
      redirectUri: oauthConfig.redirectUri,
      appUrl: getAppUrl(),
      port: bindInfo.port,
      host: bindInfo.host,
      installedCommit: activeUpdater.getInstalledCommit(),
      updateRepoUrl: repoConfig.repoUrl,
      updateBranch: repoConfig.branch,
      canSelfUpdate: selfUpdateCheck.allowed,
      selfUpdateDisabledReason: selfUpdateCheck.reason,
      dbPath: db.dbPath,
      maxAccounts: MAX_GOOGLE_ACCOUNTS,
      localAnalysis: {
        adultClassifierAvailable: adultEnv.available,
        adultClassifierReason: adultEnv.reason,
        adultModelMetadata: adultEnv.metadata,
        faceGroupingAvailable: false,
        faceGroupingReason:
          'Nenhum modelo biométrico local está instalado neste ambiente. Utilize rótulos manuais de pessoas; nenhuma biometria é enviada pela internet.',
      },
    });
  });

  app.get('/api/update/status', (_req, res) => {
    res.json(activeUpdater.getStatus());
  });

  app.post('/api/update/start', (_req, res) => {
    try {
      const status = activeUpdater.startUpdate();
      res.status(202).json(status);
    } catch (err) {
      const code = (err as { code?: string }).code;
      res.status(code === 'UPDATE_IN_PROGRESS' ? 409 : 500).json({
        code: code || 'UPDATE_ERROR',
        error: err instanceof Error ? err.message : 'Erro ao iniciar atualização.',
        status: activeUpdater.getStatus(),
      });
    }
  });

  app.get('/api/accounts', (_req, res) => {
    res.json({
      accounts: db.listAccountsPublic(),
      maxAccounts: MAX_GOOGLE_ACCOUNTS,
    });
  });

  app.post('/api/accounts/local-slot', (req, res) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      const displayName =
        typeof req.body?.displayName === 'string' ? req.body.displayName : null;
      const account = db.createLocalTakeoutAccountSlot(email, displayName);
      res.status(201).json({ sub: account.sub, email: account.email });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao criar conta local.' });
    }
  });

  app.get('/api/accounts/oauth/url', (req, res) => {
    const oauthConfig = getGoogleOAuthConfig();
    if (!oauthConfig.configured) {
      res.status(400).json({
        code: 'configuracao_ausente',
        error:
          'GOOGLE_CLIENT_ID não está configurado no backend (.env ou Settings > Secrets). Configure as credenciais OAuth antes de conectar.',
      });
      return;
    }

    const expectedSub =
      typeof req.query['reconnectSub'] === 'string' ? req.query['reconnectSub'] : undefined;
    if (!expectedSub && db.countAccounts() >= MAX_GOOGLE_ACCOUNTS) {
      res.status(400).json({
        error: `Limite máximo de ${MAX_GOOGLE_ACCOUNTS} contas atingido. Desconecte ou remova uma conta antes de adicionar outra.`,
      });
      return;
    }

    const scopeParam = req.query['scopeMode'] === 'drive.file' ? 'drive.file' : 'drive.readonly';
    const existingAccount = expectedSub ? db.getAccountInternal(expectedSub) : null;
    const redirectUri = getRedirectUri();

    const { state, nonce, codeChallenge } = createPendingOAuthState({
      requestedScopeMode: scopeParam,
      expectedSub,
      redirectUri,
    });

    const https = isHttpsCookie(req);
    res.cookie(STATE_COOKIE_NAME, nonce, {
      httpOnly: true,
      secure: https,
      sameSite: https ? 'none' : 'lax',
      path: OAUTH_CALLBACK_PATH,
      maxAge: 10 * 60 * 1000,
    });

    const url = buildGoogleAuthorizeUrl({
      clientId: oauthConfig.clientId,
      redirectUri,
      state,
      codeChallenge,
      scopeMode: scopeParam,
      loginHint: existingAccount?.email,
    });

    res.json({ url, redirectUri });
  });

  app.get([OAUTH_CALLBACK_PATH, `${OAUTH_CALLBACK_PATH}/`], async (req, res) => {
    const oauthError = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const cookieNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

    const https = isHttpsCookie(req);
    res.clearCookie(STATE_COOKIE_NAME, {
      httpOnly: true,
      secure: https,
      sameSite: https ? 'none' : 'lax',
      path: OAUTH_CALLBACK_PATH,
    });

    const pending = consumePendingOAuthState(state, cookieNonce);
    if (!pending) {
      res
        .status(400)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            'Estado OAuth inválido ou expirado. Inicie a conexão novamente.',
          ),
        );
      return;
    }

    if (oauthError) {
      const denied = oauthError === 'access_denied';
      if (pending.expectedSub) {
        db.updateAccountStatus(
          pending.expectedSub,
          denied ? 'consentimento_negado' : 'erro_sincronizacao',
          denied
            ? 'Consentimento negado pelo usuário na tela do Google.'
            : `Erro retornado pelo Google OAuth: ${oauthError}`,
        );
      }
      res
        .status(400)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            denied
              ? 'Consentimento negado na autorização do Google.'
              : `Autorização recusada (${oauthError}).`,
          ),
        );
      return;
    }

    if (!code) {
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'Código de autorização ausente no callback.'));
      return;
    }

    try {
      const tokens = await exchangeCodeForTokens({
        code,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
      });

      const verified = await validateIdentityAndDrive({
        accessToken: tokens.accessToken,
        grantedScopes: tokens.scope,
      });

      if (pending.expectedSub && pending.expectedSub !== verified.sub && !pending.expectedSub.startsWith('local:')) {
        res
          .status(400)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              false,
              `Você selecionou outra conta Google (${verified.email}) durante a reconexão. Selecione a conta original.`,
            ),
          );
        return;
      }

      if (!verified.driveVerified) {
        db.upsertOAuthAccount({
          sub: verified.sub,
          email: verified.email,
          displayName: verified.displayName,
          status: verified.failureState || 'erro_sincronizacao',
          statusDetail: verified.failureDetail || 'Falha ao validar Drive API v3.',
          scopeMode: verified.scopeMode,
          grantedScopes: tokens.scope,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenExpiresAt: tokens.expiresAt,
        });
        res
          .status(403)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              false,
              verified.failureDetail || 'Não foi possível validar acesso ao Google Drive.',
            ),
          );
        return;
      }

      db.upsertOAuthAccount({
        sub: verified.sub,
        email: verified.email,
        displayName: verified.displayName,
        status: 'conectada',
        statusDetail: null,
        scopeMode: verified.scopeMode,
        grantedScopes: tokens.scope,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiresAt: tokens.expiresAt,
      });

      res
        .type('html')
        .send(renderOAuthCallbackHtml(true, `Conta ${verified.email} conectada e validada.`));
    } catch (err) {
      console.error('Erro no callback Google OAuth:', err instanceof Error ? err.message : err);
      res
        .status(500)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            err instanceof Error ? err.message : 'Erro interno ao concluir OAuth.',
          ),
        );
    }
  });

  app.post('/api/accounts/:sub/disconnect', async (req, res) => {
    const sub = req.params.sub;
    const account = db.getAccountInternal(sub);
    if (!account) {
      res.status(404).json({ error: 'Conta não encontrada.' });
      return;
    }
    const removeData = Boolean(req.body?.removeData);
    await revokeGoogleTokenBestEffort(account.refresh_token || account.access_token);
    db.disconnectAccount(sub, removeData);
    res.json({ ok: true, sub, removedAllData: removeData });
  });

  app.get('/api/accounts/:sub/drive/folders', async (req, res) => {
    try {
      const parentId =
        typeof req.query['parentId'] === 'string' && req.query['parentId']
          ? req.query['parentId']
          : undefined;
      const folders = await listDriveFolders(db, req.params.sub, parentId);
      res.json({ folders });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao listar pastas.' });
    }
  });

  app.put('/api/accounts/:sub/drive/folders', (req, res) => {
    const folders = Array.isArray(req.body?.folders) ? req.body.folders : [];
    const clean = folders
      .filter((f: unknown): f is { id: string; name: string } => {
        return (
          typeof f === 'object' &&
          f !== null &&
          typeof (f as { id?: unknown }).id === 'string' &&
          typeof (f as { name?: unknown }).name === 'string'
        );
      })
      .map((f: { id: string; name: string }) => ({ id: f.id, name: f.name }));
    db.setSelectedDriveFolders(req.params.sub, clean);
    res.json({ ok: true, selectedFolders: clean });
  });

  app.post('/api/accounts/:sub/drive/sync', async (req, res) => {
    try {
      const result = await syncDriveAccount(db, req.params.sub);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao sincronizar conta Google Drive.',
      });
    }
  });

  app.get('/api/takeout/browse', async (req, res) => {
    try {
      const dir = typeof req.query['dir'] === 'string' ? req.query['dir'] : undefined;
      const listing = await browseLocalDirectory(dir);
      res.json(listing);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Não foi possível listar o diretório local.',
      });
    }
  });

  app.get('/api/takeout/batches', (_req, res) => {
    res.json({ batches: db.listTakeoutBatches() });
  });

  app.post('/api/takeout/import', async (req, res) => {
    const accountSub = typeof req.body?.accountSub === 'string' ? req.body.accountSub.trim() : '';
    const sourcePath = typeof req.body?.sourcePath === 'string' ? req.body.sourcePath.trim() : '';
    if (!accountSub || !sourcePath) {
      res.status(400).json({ error: 'Informe a conta vinculada e o caminho da pasta ou ZIP do Takeout.' });
      return;
    }

    try {
      const summary = await importTakeoutFromPath({ db, accountSub, sourcePath });
      res.status(201).json(summary);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Falha ao importar lote do Google Takeout.',
      });
    }
  });

  app.get('/api/media', (req, res) => {
    const query: MediaFilterQuery = {
      accountSub: typeof req.query['accountSub'] === 'string' ? req.query['accountSub'] : undefined,
      origin:
        req.query['origin'] === 'drive' || req.query['origin'] === 'takeout'
          ? (req.query['origin'] as MediaOrigin)
          : '',
      mediaType:
        req.query['mediaType'] === 'photo' || req.query['mediaType'] === 'video'
          ? (req.query['mediaType'] as MediaType)
          : '',
      dateFrom: typeof req.query['dateFrom'] === 'string' ? req.query['dateFrom'] : undefined,
      dateTo: typeof req.query['dateTo'] === 'string' ? req.query['dateTo'] : undefined,
      albumOrFolder:
        typeof req.query['albumOrFolder'] === 'string' ? req.query['albumOrFolder'] : undefined,
      search: typeof req.query['search'] === 'string' ? req.query['search'] : undefined,
      tag: typeof req.query['tag'] === 'string' ? req.query['tag'] : undefined,
      person: typeof req.query['person'] === 'string' ? req.query['person'] : undefined,
      adultStatus:
        typeof req.query['adultStatus'] === 'string'
          ? (req.query['adultStatus'] as MediaFilterQuery['adultStatus'])
          : '',
      limit: typeof req.query['limit'] === 'string' ? Number(req.query['limit']) : 60,
      offset: typeof req.query['offset'] === 'string' ? Number(req.query['offset']) : 0,
    };

    const result = db.queryMedia(query);
    const filterOptions = db.getFilterOptions();
    res.json({
      items: result.items,
      total: result.total,
      filterOptions,
    });
  });

  app.post('/api/media/tags', (req, res) => {
    const mediaIds = Array.isArray(req.body?.mediaIds)
      ? req.body.mediaIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const tags = Array.isArray(req.body?.tags)
      ? req.body.tags.filter((t: unknown): t is string => typeof t === 'string')
      : [];
    db.addTags(mediaIds, tags);
    res.json({ ok: true });
  });

  app.delete('/api/media/:id/tags', (req, res) => {
    const tag = typeof req.query['tag'] === 'string' ? req.query['tag'] : '';
    if (!tag) {
      res.status(400).json({ error: 'Etiqueta não informada.' });
      return;
    }
    db.removeTag(req.params.id, tag);
    res.json({ ok: true });
  });

  app.post('/api/media/people', (req, res) => {
    const mediaIds = Array.isArray(req.body?.mediaIds)
      ? req.body.mediaIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const people = Array.isArray(req.body?.people)
      ? req.body.people.filter((p: unknown): p is string => typeof p === 'string')
      : [];
    db.addPeople(mediaIds, people);
    res.json({ ok: true });
  });

  app.delete('/api/media/:id/people', (req, res) => {
    const person = typeof req.query['person'] === 'string' ? req.query['person'] : '';
    if (!person) {
      res.status(400).json({ error: 'Nome de pessoa não informado.' });
      return;
    }
    db.removePerson(req.params.id, person);
    res.json({ ok: true });
  });

  app.post('/api/media/adult-status', (req, res) => {
    const mediaIds = Array.isArray(req.body?.mediaIds)
      ? req.body.mediaIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const adultStatus = req.body?.adultStatus as AdultStatus;
    const lowConfidence = Boolean(req.body?.lowConfidence);
    if (!MANUAL_ADULT_STATUS_VALUES.has(adultStatus)) {
      res.status(400).json({ error: 'Estado de classificação manual inválido.' });
      return;
    }
    db.updateAdultStatus(mediaIds, adultStatus, lowConfidence);
    res.json({ ok: true });
  });

  app.get('/api/adult-analysis/status', (_req, res) => {
    res.json({
      env: getAdultDetectorEnvironment(),
      job: activeAdultManager.getCurrentOrLatestJob(),
    });
  });

  app.post('/api/adult-analysis/jobs', (req, res) => {
    const scopeType = req.body?.scopeType as AdultAnalysisScope;
    if (!['selected', 'folder', 'account', 'all'].includes(scopeType)) {
      res.status(400).json({ error: 'Escopo de análise inválido.' });
      return;
    }
    const accountSub = typeof req.body?.accountSub === 'string' ? req.body.accountSub : null;
    const albumOrFolder =
      typeof req.body?.albumOrFolder === 'string' ? req.body.albumOrFolder : null;
    const mediaIds = Array.isArray(req.body?.mediaIds)
      ? req.body.mediaIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const onlyNewOrChanged = Boolean(req.body?.onlyNewOrChanged);
    const denseVideo = Boolean(req.body?.denseVideo);

    if (scopeType === 'selected' && mediaIds.length === 0) {
      res.status(400).json({ error: 'Selecione ao menos uma mídia para analisar.' });
      return;
    }
    if (scopeType === 'account' && !accountSub) {
      res.status(400).json({ error: 'Escolha a conta Google para analisar.' });
      return;
    }
    if (scopeType === 'folder' && !albumOrFolder) {
      res.status(400).json({ error: 'Escolha a pasta ou álbum para analisar.' });
      return;
    }

    try {
      const job = activeAdultManager.startJob({
        scopeType,
        accountSub,
        albumOrFolder,
        mediaIds,
        onlyNewOrChanged,
        denseVideo,
      });
      res.status(202).json({ job });
    } catch (err) {
      const statusCode = (err as { statusCode?: number }).statusCode || 400;
      res.status(statusCode).json({
        error: err instanceof Error ? err.message : 'Erro ao iniciar análise automática.',
      });
    }
  });

  app.post('/api/adult-analysis/jobs/:id/pause', (req, res) => {
    try {
      const job = activeAdultManager.pauseJob(req.params.id);
      res.json({ job });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao pausar análise.',
      });
    }
  });

  app.post('/api/adult-analysis/jobs/:id/resume', (req, res) => {
    try {
      const job = activeAdultManager.resumeJob(req.params.id);
      res.json({ job });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao retomar análise.',
      });
    }
  });

  app.post('/api/adult-analysis/jobs/:id/cancel', (req, res) => {
    try {
      const job = activeAdultManager.cancelJob(req.params.id);
      res.json({ job });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao cancelar análise.',
      });
    }
  });

  app.post('/api/local-analysis/wipe', (_req, res) => {
    const result = db.wipeDerivedLocalData();
    res.json({ ok: true, ...result });
  });

  app.get('/api/media/:id/preview', async (req, res) => {
    const item = db.getMediaById(req.params.id);
    if (!item) {
      res.status(404).end();
      return;
    }

    const mode = req.query['full'] === '1' ? 'media' : 'thumbnail';

    try {
      if (item.origin === 'drive') {
        if (!item.driveFileId) {
          res.status(404).end();
          return;
        }
        const upstream = await fetchDriveMediaResponse({
          db,
          accountSub: item.accountSub,
          driveFileId: item.driveFileId,
          mode,
          rangeHeader: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        });
        if (!upstream.ok || !upstream.body) {
          res.status(upstream.status || 502).end();
          return;
        }
        res.status(upstream.status);
        const contentType = upstream.headers.get('content-type') || item.mimeType;
        const contentLength = upstream.headers.get('content-length');
        const contentRange = upstream.headers.get('content-range');
        res.setHeader('Content-Type', contentType);
        if (contentLength) res.setHeader('Content-Length', contentLength);
        if (contentRange) res.setHeader('Content-Range', contentRange);
        res.setHeader('Accept-Ranges', 'bytes');
        const { Readable } = await import('node:stream');
        Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream).pipe(res);
        return;
      }

      if (!item.takeoutSourcePath || !item.takeoutEntryPath) {
        res.status(404).end();
        return;
      }

      if (item.takeoutSourceType === 'folder') {
        if (!isSafeArchiveEntryPath(item.takeoutEntryPath)) {
          res.status(400).end();
          return;
        }
        const root = path.resolve(item.takeoutSourcePath);
        const fullPath = path.resolve(root, item.takeoutEntryPath);
        if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
          res.status(403).end();
          return;
        }
        if (!fs.existsSync(fullPath)) {
          res.status(404).json({ error: 'Arquivo local do Takeout não encontrado.' });
          return;
        }
        res.setHeader('Content-Type', item.mimeType);
        res.sendFile(fullPath);
        return;
      }

      const { stream, cleanup } = await openZipEntryStream(
        item.takeoutSourcePath,
        item.takeoutEntryPath,
      );
      res.setHeader('Content-Type', item.mimeType);
      res.on('close', cleanup);
      stream.on('error', () => {
        cleanup();
        if (!res.headersSent) res.status(500).end();
      });
      stream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  app.get('/api/media/:id/download', async (req, res) => {
    const item = db.getMediaById(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Mídia não encontrada.' });
      return;
    }

    try {
      const { stream, cleanup } = await openMediaReadableForDownload({ db, item });
      const encodedName = encodeURIComponent(item.name);
      res.setHeader('Content-Type', item.mimeType || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodedName}`,
      );
      if (item.sizeBytes) {
        res.setHeader('Content-Length', String(item.sizeBytes));
      }
      res.on('close', () => cleanup?.());
      stream.on('error', (err) => {
        cleanup?.();
        if (!res.headersSent) {
          res.status(500).json({ error: err.message });
        }
      });
      stream.pipe(res);
    } catch (err) {
      res.status(403).json({
        error: err instanceof Error ? err.message : 'Original indisponível para download.',
      });
    }
  });

  app.post('/api/downloads/zip-sessions', (req, res) => {
    try {
      const mediaIds = Array.isArray(req.body?.mediaIds)
        ? req.body.mediaIds.filter((id: unknown): id is string => typeof id === 'string')
        : [];
      const session = zipManager.createSession(mediaIds);
      res.status(201).json(zipManager.toPublicDTO(session));
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao iniciar sessão de download ZIP.',
      });
    }
  });

  app.get('/api/downloads/zip-sessions/:id/events', (req, res) => {
    const session = zipManager.getSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Sessão não encontrada.' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendSnapshot = (data: unknown) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    sendSnapshot(zipManager.toPublicDTO(session));
    const unsubscribe = zipManager.subscribe(session.id, sendSnapshot);
    req.on('close', () => {
      unsubscribe();
    });
  });

  app.get('/api/downloads/zip-sessions/:id/stream', async (req, res) => {
    await zipManager.streamSessionZip(db, req.params.id, res);
  });

  app.post('/api/downloads/zip-sessions/:id/cancel', (req, res) => {
    const ok = zipManager.cancelSession(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Sessão não encontrada.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/homologation', (_req, res) => {
    res.json({ items: db.listHomologationChecklist() });
  });

  app.put('/api/homologation/:itemKey', (req, res) => {
    const checked = Boolean(req.body?.checked);
    const notes = typeof req.body?.notes === 'string' ? req.body.notes : '';
    const updated = db.upsertHomologationItem(req.params.itemKey, checked, notes);
    res.json(updated);
  });
}
