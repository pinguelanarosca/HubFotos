import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRIVE_FILE_SCOPE,
  DRIVE_READONLY_SCOPE,
  buildGoogleAuthorizeUrl,
  classifyDriveScope,
  consumePendingOAuthState,
  createPendingOAuthState,
  getAppUrl,
  getRedirectUri,
  validateIdentityAndDrive,
} from '../oauth.ts';

test('defaults local URL to http://localhost:42020 and callback to /oauth/google/callback', () => {
  const prevAppUrl = process.env['APP_URL'];
  const prevRedirect = process.env['GOOGLE_REDIRECT_URI'];
  try {
    delete process.env['APP_URL'];
    delete process.env['GOOGLE_REDIRECT_URI'];
    assert.equal(getAppUrl(), 'http://localhost:42020');
    assert.equal(getRedirectUri(), 'http://localhost:42020/oauth/google/callback');
  } finally {
    if (prevAppUrl !== undefined) process.env['APP_URL'] = prevAppUrl;
    if (prevRedirect !== undefined) process.env['GOOGLE_REDIRECT_URI'] = prevRedirect;
  }
});

test('creates and consumes single-use OAuth PKCE state bound to nonce cookie', () => {
  const { state, nonce, codeChallenge } = createPendingOAuthState({
    requestedScopeMode: 'drive.readonly',
    redirectUri: 'http://localhost:42020/oauth/google/callback',
  });

  assert.ok(codeChallenge.length >= 43);

  assert.equal(consumePendingOAuthState(state, 'nonce-errado'), null);
  assert.equal(consumePendingOAuthState(state, nonce), null);

  const valid = createPendingOAuthState({
    requestedScopeMode: 'drive.file',
    expectedSub: 'sub-abc',
    redirectUri: 'http://localhost:42020/oauth/google/callback',
  });
  const consumed = consumePendingOAuthState(valid.state, valid.nonce);
  assert.ok(consumed);
  assert.equal(consumed.requestedScopeMode, 'drive.file');
  assert.equal(consumed.expectedSub, 'sub-abc');

  const authUrl = buildGoogleAuthorizeUrl({
    clientId: 'client-123',
    redirectUri: 'http://localhost:42020/oauth/google/callback',
    state: 'st',
    codeChallenge: 'cc',
    scopeMode: 'drive.file',
    loginHint: 'user@gmail.com',
  });
  const parsed = new URL(authUrl);
  assert.equal(parsed.searchParams.get('prompt'), 'select_account consent');
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('login_hint'), 'user@gmail.com');
  assert.equal(
    parsed.searchParams.get('redirect_uri'),
    'http://localhost:42020/oauth/google/callback',
  );
  assert.ok(parsed.searchParams.get('scope')?.includes(DRIVE_FILE_SCOPE));
  assert.ok(!parsed.searchParams.get('scope')?.includes('photoslibrary'));
});

test('classifies scopes and marks connected only after Drive API v3 validation succeeds', async () => {
  assert.equal(classifyDriveScope(`openid email ${DRIVE_READONLY_SCOPE}`), 'drive.readonly');
  assert.equal(classifyDriveScope(`openid email ${DRIVE_FILE_SCOPE}`), 'drive.file');
  assert.equal(classifyDriveScope('openid email'), 'none');

  const forbiddenFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('userinfo')) {
      return new Response(JSON.stringify({ sub: 'sub-1', email: 'a@gmail.com', name: 'A' }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ error: { code: 403 } }), { status: 403 });
  };

  const failed = await validateIdentityAndDrive({
    accessToken: 'tok',
    grantedScopes: `openid email ${DRIVE_READONLY_SCOPE}`,
    fetchImpl: forbiddenFetch,
  });
  assert.equal(failed.driveVerified, false);
  assert.equal(failed.failureState, 'escopo_insuficiente');

  const okFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('userinfo')) {
      return new Response(JSON.stringify({ sub: 'sub-1', email: 'a@gmail.com', name: 'A' }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ files: [] }), { status: 200 });
  };

  const passed = await validateIdentityAndDrive({
    accessToken: 'tok',
    grantedScopes: `openid email ${DRIVE_FILE_SCOPE}`,
    fetchImpl: okFetch,
  });
  assert.equal(passed.driveVerified, true);
  assert.equal(passed.scopeMode, 'drive.file');
  assert.equal(passed.sub, 'sub-1');
});
