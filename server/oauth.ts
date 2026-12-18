import crypto from 'node:crypto';
import type { HubDatabase } from './db.ts';
import type { AccountRecord, DriveScopeMode } from './types.ts';

export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
export const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const STATE_COOKIE_NAME = 'hub_oauth_state_nonce';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 500;

export interface PendingOAuthState {
  nonceHash: string;
  codeVerifier: string;
  requestedScopeMode: 'drive.readonly' | 'drive.file';
  expectedSub?: string;
  redirectUri: string;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __hubPendingOAuthStates?: Map<string, PendingOAuthState>;
};

const pendingStates = (globalStore.__hubPendingOAuthStates ??= new Map<string, PendingOAuthState>());

export const DEFAULT_LOCAL_APP_URL = 'http://localhost:42020';
export const OAUTH_CALLBACK_PATH = '/oauth/google/callback';

export function getAppUrl(): string {
  const raw = process.env['APP_URL'] || DEFAULT_LOCAL_APP_URL;
  return raw.replace(/\/+$/, '');
}

export function getRedirectUri(): string {
  const explicit = process.env['GOOGLE_REDIRECT_URI']?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  return `${getAppUrl()}${OAUTH_CALLBACK_PATH}`;
}

export function getGoogleOAuthConfig(): {
  configured: boolean;
  clientId: string;
  hasClientSecret: boolean;
  redirectUri: string;
} {
  const clientId = (process.env['GOOGLE_CLIENT_ID'] || '').trim();
  const clientSecret = (process.env['GOOGLE_CLIENT_SECRET'] || '').trim();
  return {
    configured: Boolean(clientId),
    clientId,
    hasClientSecret: Boolean(clientSecret),
    redirectUri: getRedirectUri(),
  };
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function createPendingOAuthState(params: {
  requestedScopeMode: 'drive.readonly' | 'drive.file';
  expectedSub?: string;
  redirectUri: string;
}): { state: string; nonce: string; codeChallenge: string } {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) {
      pendingStates.delete(key);
    }
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }

  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const { codeVerifier, codeChallenge } = generatePkcePair();

  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    requestedScopeMode: params.requestedScopeMode,
    expectedSub: params.expectedSub,
    redirectUri: params.redirectUri,
    expiresAt: now + STATE_TTL_MS,
  });

  return { state, nonce, codeChallenge };
}

export function consumePendingOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): PendingOAuthState | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) return null;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return null;
  if (!crypto.timingSafeEqual(expectedBuf, actualBuf)) return null;

  return entry;
}

export function classifyDriveScope(scopeString: string): DriveScopeMode {
  const scopes = new Set(
    scopeString
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (scopes.has(DRIVE_READONLY_SCOPE)) return 'drive.readonly';
  if (scopes.has(DRIVE_FILE_SCOPE)) return 'drive.file';
  return 'none';
}

export function buildGoogleAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopeMode: 'drive.readonly' | 'drive.file';
  loginHint?: string;
}): string {
  const driveScope = params.scopeMode === 'drive.file' ? DRIVE_FILE_SCOPE : DRIVE_READONLY_SCOPE;
  const search = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: `openid email profile ${driveScope}`,
    access_type: 'offline',
    include_granted_scopes: 'false',
    prompt: 'select_account consent',
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: 'S256',
  });
  if (params.loginHint) {
    search.set('login_hint', params.loginHint);
  }
  return `${GOOGLE_AUTH_ENDPOINT}?${search.toString()}`;
}

export async function exchangeCodeForTokens(params: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string;
}> {
  const clientId = (process.env['GOOGLE_CLIENT_ID'] || '').trim();
  const clientSecret = (process.env['GOOGLE_CLIENT_SECRET'] || '').trim();
  if (!clientId) {
    throw new Error('GOOGLE_CLIENT_ID não configurado no backend.');
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
  });
  if (clientSecret) {
    body.set('client_secret', clientSecret);
  }

  const fetcher = params.fetchImpl ?? fetch;
  const resp = await fetcher(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const data = (await resp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Falha na troca do código OAuth.');
  }

  const expiresInSec = Number(data.expires_in ?? 3600);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: Date.now() + expiresInSec * 1000,
    scope: data.scope ?? '',
  };
}

export async function validateIdentityAndDrive(params: {
  accessToken: string;
  grantedScopes: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  sub: string;
  email: string;
  displayName: string | null;
  scopeMode: DriveScopeMode;
  driveVerified: boolean;
  failureState?: 'escopo_insuficiente' | 'token_expirado' | 'erro_sincronizacao';
  failureDetail?: string;
}> {
  const fetcher = params.fetchImpl ?? fetch;

  const userResp = await fetcher(GOOGLE_USERINFO_ENDPOINT, {
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });
  if (userResp.status === 401) {
    throw new Error('Token inválido ao consultar identidade Google.');
  }
  const userInfo = (await userResp.json()) as {
    sub?: string;
    email?: string;
    name?: string;
  };
  if (!userResp.ok || !userInfo.sub || !userInfo.email) {
    throw new Error('Não foi possível obter sub e e-mail da conta Google.');
  }

  const scopeMode = classifyDriveScope(params.grantedScopes);
  if (scopeMode === 'none') {
    return {
      sub: userInfo.sub,
      email: userInfo.email,
      displayName: userInfo.name ?? null,
      scopeMode,
      driveVerified: false,
      failureState: 'escopo_insuficiente',
      failureDetail:
        'O usuário não concedeu escopo de leitura do Google Drive (drive.readonly ou drive.file).',
    };
  }

  const driveResp = await fetcher(
    'https://www.googleapis.com/drive/v3/files?pageSize=1&fields=files(id)&q=trashed%3Dfalse',
    {
      headers: { Authorization: `Bearer ${params.accessToken}` },
    },
  );

  if (driveResp.ok) {
    return {
      sub: userInfo.sub,
      email: userInfo.email,
      displayName: userInfo.name ?? null,
      scopeMode,
      driveVerified: true,
    };
  }

  if (driveResp.status === 401) {
    return {
      sub: userInfo.sub,
      email: userInfo.email,
      displayName: userInfo.name ?? null,
      scopeMode,
      driveVerified: false,
      failureState: 'token_expirado',
      failureDetail: 'Token rejeitado pela Drive API v3 (HTTP 401).',
    };
  }

  if (driveResp.status === 403) {
    return {
      sub: userInfo.sub,
      email: userInfo.email,
      displayName: userInfo.name ?? null,
      scopeMode,
      driveVerified: false,
      failureState: 'escopo_insuficiente',
      failureDetail: 'Drive API v3 recusou acesso com os escopos concedidos (HTTP 403).',
    };
  }

  return {
    sub: userInfo.sub,
    email: userInfo.email,
    displayName: userInfo.name ?? null,
    scopeMode,
    driveVerified: false,
    failureState: 'erro_sincronizacao',
    failureDetail: `Drive API v3 retornou HTTP ${driveResp.status} durante validação.`,
  };
}

export async function ensureFreshAccessToken(
  db: HubDatabase,
  account: AccountRecord,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (!account.access_token && !account.refresh_token) {
    db.updateAccountStatus(
      account.sub,
      'token_expirado',
      'Nenhum token ativo armazenado para esta conta. Reconecte a conta.',
    );
    throw new Error('Token ausente ou expirado. Reconecte a conta.');
  }

  const safetyWindowMs = 60 * 1000;
  if (
    account.access_token &&
    account.token_expires_at &&
    account.token_expires_at - safetyWindowMs > Date.now()
  ) {
    return account.access_token;
  }

  if (!account.refresh_token) {
    db.updateAccountStatus(
      account.sub,
      'token_expirado',
      'Token expirado e sem refresh_token disponível. Reconecte a conta.',
    );
    throw new Error('Token expirado. Reconecte a conta Google.');
  }

  const clientId = (process.env['GOOGLE_CLIENT_ID'] || '').trim();
  const clientSecret = (process.env['GOOGLE_CLIENT_SECRET'] || '').trim();
  if (!clientId) {
    db.updateAccountStatus(
      account.sub,
      'configuracao_ausente',
      'GOOGLE_CLIENT_ID ausente ao tentar renovar token.',
    );
    throw new Error('Configuração OAuth ausente no backend.');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: account.refresh_token,
  });
  if (clientSecret) {
    body.set('client_secret', clientSecret);
  }

  const resp = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = (await resp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    db.updateAccountStatus(
      account.sub,
      'token_expirado',
      `Falha ao renovar token (${data.error || `HTTP ${resp.status}`}). Reconecte esta conta.`,
    );
    throw new Error('Token expirado ou revogado pelo Google. Reconecte a conta.');
  }

  const newExpiresAt = Date.now() + Number(data.expires_in ?? 3600) * 1000;
  db.updateAccountTokens(account.sub, data.access_token, newExpiresAt, data.refresh_token ?? null);
  return data.access_token;
}

export async function revokeGoogleTokenBestEffort(token: string | null): Promise<void> {
  if (!token) return;
  try {
    await fetch(GOOGLE_REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    });
  } catch {
    // Melhor esforço
  }
}

export function renderOAuthCallbackHtml(success: boolean, message: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS', message }
    : { type: 'OAUTH_AUTH_ERROR', error: message };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const safeText = message.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] || c));

  return `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <title>Autenticação Google — Hub de Mídia</title>
    <style>
      body { font-family: system-ui, sans-serif; padding: 32px; color: #0f172a; background: #fafaf9; }
      .box { max-width: 480px; margin: 40px auto; padding: 24px; background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; }
    </style>
  </head>
  <body>
    <div class="box">
      <p>${safeText}</p>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          var target = msg.type === 'OAUTH_AUTH_SUCCESS'
            ? '/?oauth=ok'
            : '/?oauth=erro&motivo=' + encodeURIComponent(msg.error || 'Falha OAuth');
          window.location.href = target;
        }
      })();
    </script>
  </body>
</html>`;
}
