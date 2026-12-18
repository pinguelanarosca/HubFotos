import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HubDatabase } from '../db.ts';
import { UpdateManager } from '../updater.ts';
import type { UpdateStatusDTO } from '../types.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Teste HubFotos',
      GIT_AUTHOR_EMAIL: 'teste@example.com',
      GIT_COMMITTER_NAME: 'Teste HubFotos',
      GIT_COMMITTER_EMAIL: 'teste@example.com',
    },
  }).trim();
}

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function buildMiniServerCode(options?: { crashOnBoot?: boolean; buildFail?: boolean; versionLabel: string }): {
  packageJson: string;
  serverScript: string;
} {
  const buildScript = options?.buildFail
    ? 'node -e "console.error(\'Build falhou propositalmente\'); process.exit(1)"'
    : 'node -e "const fs=require(\'fs\');fs.mkdirSync(\'dist\',{recursive:true});fs.writeFileSync(\'dist/build-marker.txt\',\'' +
      options?.versionLabel +
      '\')"';

  const packageJson = JSON.stringify(
    {
      name: 'hubfotos-test-fixture',
      version: '1.0.0',
      type: 'module',
      scripts: { build: buildScript },
    },
    null,
    2,
  );

  const crashLine = options?.crashOnBoot
    ? `console.error('Erro fatal simulado ao iniciar ${options.versionLabel}'); process.exit(1);`
    : '';

  const serverScript = `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { UpdateManager } from './server/updater.ts';

${crashLine}

const port = Number(process.env.PORT || 42020);
const host = process.env.HOST || '127.0.0.1';
const appRoot = process.cwd();
const repoUrl = process.env.HUB_UPDATE_REPO_URL;
const branch = process.env.HUB_UPDATE_BRANCH || 'main';

const updater = new UpdateManager({
  appRoot,
  repoUrl,
  branch,
  port,
  host,
  entryScript: path.join(appRoot, 'mini-server.mjs'),
  execArgv: [],
  scriptArgs: [],
  skipInstall: true,
  verifyTimeoutMs: 12000,
});

const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      commit: updater.getInstalledCommit(),
      pid: process.pid,
      versionLabel: '${options?.versionLabel || 'v1'}',
    }));
    return;
  }
  if (req.url === '/api/update/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updater.getStatus()));
    return;
  }
  if (req.url === '/api/update/start' && req.method === 'POST') {
    try {
      const st = updater.startUpdate();
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(st));
    } catch (err) {
      res.writeHead(err.code === 'UPDATE_IN_PROGRESS' ? 409 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message, code: err.code }));
    }
    return;
  }
  res.writeHead(404).end();
});

server.listen(port, host, () => {});
`;

  return { packageJson, serverScript };
}

async function createRepoFixture(): Promise<{
  tmpRoot: string;
  bareRepo: string;
  authorRepo: string;
  appRoot: string;
  commit1: string;
}> {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-upd-test-'));
  const bareRepo = path.join(tmpRoot, 'origin.git');
  const authorRepo = path.join(tmpRoot, 'author');
  const appRoot = path.join(tmpRoot, 'app');

  fs.mkdirSync(bareRepo, { recursive: true });
  execFileSync('git', ['init', '--bare', bareRepo]);
  execFileSync('git', ['--git-dir', bareRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

  execFileSync('git', ['clone', bareRepo, authorRepo]);
  git(authorRepo, ['checkout', '-b', 'main']);

  fs.mkdirSync(path.join(authorRepo, 'server'), { recursive: true });
  fs.mkdirSync(path.join(authorRepo, 'scripts'), { recursive: true });

  const realRepoRoot = process.cwd();
  fs.copyFileSync(
    path.join(realRepoRoot, 'server', 'updater.ts'),
    path.join(authorRepo, 'server', 'updater.ts'),
  );
  fs.copyFileSync(
    path.join(realRepoRoot, 'server', 'types.ts'),
    path.join(authorRepo, 'server', 'types.ts'),
  );
  fs.copyFileSync(
    path.join(realRepoRoot, 'scripts', 'apply-update.mjs'),
    path.join(authorRepo, 'scripts', 'apply-update.mjs'),
  );

  const v1 = buildMiniServerCode({ versionLabel: 'v1' });
  fs.writeFileSync(path.join(authorRepo, 'package.json'), v1.packageJson);
  fs.writeFileSync(path.join(authorRepo, 'mini-server.mjs'), v1.serverScript);
  fs.writeFileSync(path.join(authorRepo, '.gitignore'), 'data/\n.hubfotos/\n.env\ndist/\nnode_modules/\n');

  git(authorRepo, ['add', '.']);
  git(authorRepo, ['commit', '-m', 'Versão 1']);
  git(authorRepo, ['push', '-u', 'origin', 'main']);
  const commit1 = git(authorRepo, ['rev-parse', 'HEAD']);

  execFileSync('git', ['clone', '-b', 'main', bareRepo, appRoot]);
  return { tmpRoot, bareRepo, authorRepo, appRoot, commit1 };
}

async function pollUntilDone(baseUrl: string, timeoutMs = 25000): Promise<UpdateStatusDTO> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: UpdateStatusDTO | null = null;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/api/update/status`);
      if (resp.ok) {
        const st = (await resp.json()) as UpdateStatusDTO;
        lastStatus = st;
        if (!st.inProgress && st.phase !== 'idle') {
          return st;
        }
      }
    } catch {
      // Serviço reiniciando — aguardar voltar
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timeout aguardando conclusão da atualização. Último status: ${JSON.stringify(lastStatus)}`);
}

test('returns up_to_date without restarting when installed commit matches remote main', async () => {
  const fx = await createRepoFixture();
  try {
    const updater = new UpdateManager({
      appRoot: fx.appRoot,
      repoUrl: fx.bareRepo,
      branch: 'main',
      port: 42020,
      host: '127.0.0.1',
      entryScript: path.join(fx.appRoot, 'mini-server.mjs'),
      skipInstall: true,
    });

    const initial = updater.startUpdate();
    assert.equal(initial.inProgress, true);

    // Concurrent second attempt must fail cleanly with UPDATE_IN_PROGRESS
    assert.throws(
      () => updater.startUpdate(),
      (err: Error & { code?: string }) => err.code === 'UPDATE_IN_PROGRESS',
    );

    const deadline = Date.now() + 8000;
    let finalSt = updater.getStatus();
    while (finalSt.inProgress && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      finalSt = updater.getStatus();
    }

    assert.equal(finalSt.phase, 'up_to_date');
    assert.equal(finalSt.inProgress, false);
    assert.equal(finalSt.message, 'Você já está na versão mais recente');
    assert.equal(finalSt.installedCommit, fx.commit1);
    assert.equal(finalSt.remoteCommit, fx.commit1);
  } finally {
    await fs.promises.rm(fx.tmpRoot, { recursive: true, force: true });
  }
});

test('stops and preserves local modifications when working tree has uncommitted changes', async () => {
  const fx = await createRepoFixture();
  try {
    // Push commit 2 so remote is ahead
    const v2 = buildMiniServerCode({ versionLabel: 'v2' });
    fs.writeFileSync(path.join(fx.authorRepo, 'mini-server.mjs'), v2.serverScript);
    git(fx.authorRepo, ['add', '.']);
    git(fx.authorRepo, ['commit', '-m', 'Versão 2']);
    git(fx.authorRepo, ['push', 'origin', 'main']);

    // Modify tracked file locally in appRoot
    const localEdit = '// alteracao local do usuario\n';
    fs.appendFileSync(path.join(fx.appRoot, 'mini-server.mjs'), localEdit);

    const updater = new UpdateManager({
      appRoot: fx.appRoot,
      repoUrl: fx.bareRepo,
      branch: 'main',
      port: 42020,
      host: '127.0.0.1',
      entryScript: path.join(fx.appRoot, 'mini-server.mjs'),
      skipInstall: true,
    });

    updater.startUpdate();
    const deadline = Date.now() + 8000;
    let st = updater.getStatus();
    while (st.inProgress && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      st = updater.getStatus();
    }

    assert.equal(st.phase, 'conflict');
    assert.ok(st.conflictFiles.includes('mini-server.mjs'));
    assert.ok(fs.readFileSync(path.join(fx.appRoot, 'mini-server.mjs'), 'utf8').includes('alteracao local do usuario'));
  } finally {
    await fs.promises.rm(fx.tmpRoot, { recursive: true, force: true });
  }
});

test('acceptance: staged build, detached restart to new commit, rollback on boot failure, and preservation of SQLite accounts/tokens/media/.env', async () => {
  const fx = await createRepoFixture();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Seed real SQLite data + .env inside appRoot
  const dataDir = path.join(fx.appRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'hub-midia.sqlite');
  const db = new HubDatabase(dbPath);
  db.upsertOAuthAccount({
    sub: 'google-sub-real-99',
    email: 'conta1@gmail.com',
    displayName: 'Conta 1',
    status: 'conectada',
    statusDetail: null,
    scopeMode: 'drive.readonly',
    grantedScopes: 'https://www.googleapis.com/auth/drive.readonly',
    accessToken: 'tok-preservado',
    refreshToken: 'ref-preservado',
    tokenExpiresAt: Date.now() + 3600_000,
  });
  db.upsertMediaItem({
    id: 'media-keep-1',
    accountSub: 'google-sub-real-99',
    origin: 'takeout',
    originKey: 'foto.jpg',
    takeoutSourceType: 'folder',
    takeoutSourcePath: '/home/user/Takeout',
    takeoutEntryPath: 'foto.jpg',
    name: 'foto.jpg',
    mimeType: 'image/jpeg',
    mediaType: 'photo',
    sizeBytes: 2048,
  });
  db.close();

  fs.writeFileSync(path.join(fx.appRoot, '.env'), 'GOOGLE_CLIENT_ID="preservado-123"\nPORT=' + port + '\n');

  // Start initial v1 server as a standalone child process
  const serverProc = spawn(process.execPath, [path.join(fx.appRoot, 'mini-server.mjs')], {
    cwd: fx.appRoot,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      HUB_UPDATE_REPO_URL: fx.bareRepo,
      HUB_UPDATE_BRANCH: 'main',
    },
  });
  serverProc.unref();

  try {
    // Wait for v1 health
    interface MiniHealth {
      ok: boolean;
      commit: string;
      pid: number;
      versionLabel: string;
    }
    let v1Health: MiniHealth | null = null;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/api/health`);
        if (r.ok) {
          v1Health = (await r.json()) as MiniHealth;
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!v1Health) throw new Error('v1 mini-server did not become healthy');
    assert.equal(v1Health.commit, fx.commit1);
    const pidV1 = v1Health.pid;

    // 1. Push v2 to bare remote
    const v2 = buildMiniServerCode({ versionLabel: 'v2' });
    fs.writeFileSync(path.join(fx.authorRepo, 'package.json'), v2.packageJson);
    fs.writeFileSync(path.join(fx.authorRepo, 'mini-server.mjs'), v2.serverScript);
    git(fx.authorRepo, ['add', '.']);
    git(fx.authorRepo, ['commit', '-m', 'Versão 2']);
    git(fx.authorRepo, ['push', 'origin', 'main']);
    const commit2 = git(fx.authorRepo, ['rev-parse', 'HEAD']);

    // Trigger update via HTTP POST /api/update/start (returns 202 and doesn't hang)
    const startResp = await fetch(`${baseUrl}/api/update/start`, { method: 'POST' });
    assert.equal(startResp.status, 202);

    // Concurrent HTTP trigger returns 409 or already completed
    const secondResp = await fetch(`${baseUrl}/api/update/start`, { method: 'POST' }).catch(() => null);
    if (secondResp) {
      assert.ok(secondResp.status === 409 || secondResp.status === 202);
    }

    const v2Status = await pollUntilDone(baseUrl, 25000);
    assert.equal(v2Status.phase, 'completed');
    assert.equal(v2Status.installedCommit, commit2);
    assert.equal(v2Status.previousCommit, fx.commit1);

    const v2HealthResp = await fetch(`${baseUrl}/api/health`);
    const v2Health = (await v2HealthResp.json()) as { ok: boolean; commit: string; pid: number; versionLabel: string };
    assert.equal(v2Health.ok, true);
    assert.equal(v2Health.commit, commit2);
    assert.equal(v2Health.versionLabel, 'v2');
    assert.notEqual(v2Health.pid, pidV1);
    assert.equal(fs.readFileSync(path.join(fx.appRoot, 'dist', 'build-marker.txt'), 'utf8'), 'v2');

    // 2. Push v3 that fails build in staging -> v2 keeps running untouched
    const v3BadBuild = buildMiniServerCode({ versionLabel: 'v3-bad-build', buildFail: true });
    fs.writeFileSync(path.join(fx.authorRepo, 'package.json'), v3BadBuild.packageJson);
    fs.writeFileSync(path.join(fx.authorRepo, 'mini-server.mjs'), v3BadBuild.serverScript);
    git(fx.authorRepo, ['add', '.']);
    git(fx.authorRepo, ['commit', '-m', 'Versão 3 build quebrado']);
    git(fx.authorRepo, ['push', 'origin', 'main']);

    const badBuildStart = await fetch(`${baseUrl}/api/update/start`, { method: 'POST' });
    assert.equal(badBuildStart.status, 202);
    const badBuildSt = await pollUntilDone(baseUrl, 20000);
    assert.equal(badBuildSt.phase, 'failed');
    assert.ok(badBuildSt.error?.includes('Build falhou') || badBuildSt.error);

    const stillV2 = (await (await fetch(`${baseUrl}/api/health`)).json()) as { pid: number; commit: string };
    assert.equal(stillV2.pid, v2Health.pid);
    assert.equal(stillV2.commit, commit2);

    // 3. Push v4 that passes build in staging but crashes on startup -> automatic rollback to v2!
    const v4Crash = buildMiniServerCode({ versionLabel: 'v4-crash', crashOnBoot: true });
    fs.writeFileSync(path.join(fx.authorRepo, 'package.json'), v4Crash.packageJson);
    fs.writeFileSync(path.join(fx.authorRepo, 'mini-server.mjs'), v4Crash.serverScript);
    git(fx.authorRepo, ['add', '.']);
    git(fx.authorRepo, ['commit', '-m', 'Versão 4 crash ao iniciar']);
    git(fx.authorRepo, ['push', 'origin', 'main']);

    const crashStart = await fetch(`${baseUrl}/api/update/start`, { method: 'POST' });
    assert.equal(crashStart.status, 202);
    const rollbackSt = await pollUntilDone(baseUrl, 30000);
    assert.equal(rollbackSt.phase, 'rolled_back');
    assert.equal(rollbackSt.installedCommit, commit2);
    assert.ok(rollbackSt.error && rollbackSt.error.includes('Erro fatal simulado ao iniciar v4-crash'));

    const restoredHealth = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
      ok: boolean;
      commit: string;
      pid: number;
      versionLabel: string;
    };
    assert.equal(restoredHealth.ok, true);
    assert.equal(restoredHealth.commit, commit2);
    assert.equal(restoredHealth.versionLabel, 'v2');

    // Verify .env & SQLite accounts, tokens, and media were preserved across upgrade + rollback!
    assert.ok(fs.readFileSync(path.join(fx.appRoot, '.env'), 'utf8').includes('GOOGLE_CLIENT_ID="preservado-123"'));
    const verifyDb = new HubDatabase(dbPath);
    try {
      const acc = verifyDb.getAccountInternal('google-sub-real-99');
      assert.ok(acc);
      assert.equal(acc.email, 'conta1@gmail.com');
      assert.equal(acc.access_token, 'tok-preservado');
      assert.equal(acc.refresh_token, 'ref-preservado');
      const media = verifyDb.getMediaById('media-keep-1');
      assert.ok(media);
      assert.equal(media.name, 'foto.jpg');
    } finally {
      verifyDb.close();
    }
  } finally {
    // Clean up any spawned child process listening on port
    try {
      const h = (await (await fetch(`${baseUrl}/api/health`)).json()) as { pid?: number };
      if (h.pid) process.kill(h.pid, 'SIGKILL');
    } catch {
      // ignore
    }
    await fs.promises.rm(fx.tmpRoot, { recursive: true, force: true });
  }
});
