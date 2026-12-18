#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PRESERVED_ROOT_ENTRIES = new Set([
  'data',
  '.env',
  '.env.local',
  '.hubfotos',
  '.playwright-cli',
  'models',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopPidGracefully(pid, timeoutMs = 8000) {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(150);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    await sleep(250);
  }
}

function isPortListening(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (listening) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(300);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForPortFree(host, port, timeoutMs = 8000) {
  const probeHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = await isPortListening(probeHost, port);
    if (!busy) return;
    await sleep(150);
  }
}

function moveCodeToBackup(appRoot, backupDir) {
  fs.mkdirSync(backupDir, { recursive: true });
  const entries = fs.readdirSync(appRoot);
  for (const entry of entries) {
    if (PRESERVED_ROOT_ENTRIES.has(entry)) continue;
    fs.renameSync(path.join(appRoot, entry), path.join(backupDir, entry));
  }
}

function moveStagingToAppRoot(stagingDir, appRoot) {
  const entries = fs.readdirSync(stagingDir);
  for (const entry of entries) {
    if (PRESERVED_ROOT_ENTRIES.has(entry)) continue;
    fs.renameSync(path.join(stagingDir, entry), path.join(appRoot, entry));
  }
}

function restoreFromBackup(appRoot, backupDir) {
  const currentEntries = fs.readdirSync(appRoot);
  for (const entry of currentEntries) {
    if (PRESERVED_ROOT_ENTRIES.has(entry)) continue;
    fs.rmSync(path.join(appRoot, entry), { recursive: true, force: true });
  }
  const backupEntries = fs.readdirSync(backupDir);
  for (const entry of backupEntries) {
    if (PRESERVED_ROOT_ENTRIES.has(entry)) continue;
    fs.renameSync(path.join(backupDir, entry), path.join(appRoot, entry));
  }
}

function readTail(filePath, maxBytes = 2000) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.length > maxBytes ? raw.slice(-maxBytes).trim() : raw.trim();
  } catch {
    return '';
  }
}

function spawnDetachedService(manifest, logFilePath) {
  if (manifest.restartStrategy === 'systemd-user') {
    execFileSync('systemctl', ['--user', 'restart', manifest.systemdService], {
      stdio: 'pipe',
      timeout: 15000,
    });
    return {
      mode: 'systemd-user',
      getEarlyExit: () => null,
      terminate: () => {},
    };
  }

  fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
  const logFd = fs.openSync(logFilePath, 'a');
  const child = spawn(
    manifest.execPath,
    [...(manifest.execArgv || []), manifest.entryScript, ...(manifest.scriptArgs || [])],
    {
      cwd: manifest.appRoot,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        ...(manifest.envOverrides || {}),
      },
    },
  );
  fs.closeSync(logFd);

  let earlyExit = null;
  child.on('exit', (code, signal) => {
    earlyExit = { code, signal };
  });
  child.on('error', (err) => {
    earlyExit = { code: -1, signal: null, message: err.message };
  });
  child.unref();

  return {
    mode: 'spawn',
    pid: child.pid,
    getEarlyExit: () => earlyExit,
    terminate: async () => {
      if (child.pid) {
        await stopPidGracefully(child.pid, 5000);
      }
    },
  };
}

async function waitForHealthyCommit(healthUrl, expectedCommit, handle, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'Tempo esgotado aguardando resposta de saúde do servidor.';

  while (Date.now() < deadline) {
    const early = handle.getEarlyExit();
    if (early) {
      throw new Error(
        `O processo do servidor encerrou prematuramente (código=${early.code ?? 'null'}, sinal=${early.signal ?? 'null'})${early.message ? `: ${early.message}` : ''}.`,
      );
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const resp = await fetch(healthUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (resp.ok) {
        const body = await resp.json();
        if (body && body.ok === true) {
          if (!expectedCommit || body.commit === expectedCommit) {
            return body;
          }
          lastError = `Commit em execução (${body.commit || 'desconhecido'}) difere do esperado (${expectedCommit}).`;
        } else {
          lastError = `Endpoint de saúde retornou ok=${String(body?.ok)}.`;
        }
      } else {
        lastError = `Endpoint de saúde respondeu HTTP ${resp.status}.`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    await sleep(300);
  }

  throw new Error(lastError);
}

async function main() {
  const manifestPath = process.argv[2];
  if (!manifestPath) {
    console.error('Uso: apply-update.mjs <manifest.json>');
    process.exit(1);
  }

  const manifest = readJsonSafe(manifestPath);
  if (!manifest) {
    console.error(`Manifesto inválido ou ausente: ${manifestPath}`);
    process.exit(1);
  }

  const updateStatus = (patch) => {
    const current = readJsonSafe(manifest.statusPath) || {};
    const logs = Array.isArray(current.logs) ? [...current.logs] : [];
    if (patch.logLine) {
      logs.push(`[${new Date().toISOString()}] ${patch.logLine}`);
    }
    const { logLine: _ignored, ...rest } = patch;
    writeJsonAtomic(manifest.statusPath, {
      ...current,
      ...rest,
      logs: logs.slice(-40),
      updatedAt: new Date().toISOString(),
    });
  };

  let swapped = false;
  let newServerHandle = null;

  try {
    updateStatus({
      phase: 'swapping',
      inProgress: true,
      message: 'Trocando versão ativa (preservando contas, tokens, SQLite, .env e mídia)...',
      logLine: `Iniciando troca atômica para commit ${manifest.remoteCommit}.`,
    });

    if (manifest.restartStrategy === 'spawn' && manifest.oldPid) {
      await stopPidGracefully(manifest.oldPid, 8000);
      await waitForPortFree(manifest.host || '127.0.0.1', manifest.port, 8000);
    }

    moveCodeToBackup(manifest.appRoot, manifest.backupDir);
    moveStagingToAppRoot(manifest.stagingDir, manifest.appRoot);
    swapped = true;

    writeJsonAtomic(manifest.versionPath, {
      installedCommit: manifest.remoteCommit,
      previousCommit: manifest.previousCommit ?? null,
      repoUrl: manifest.repoUrl,
      branch: manifest.branch,
      updatedAt: new Date().toISOString(),
    });

    updateStatus({
      phase: 'restarting',
      inProgress: true,
      message: 'Reiniciando serviço automaticamente na nova versão...',
      logLine: `Arquivos trocados; iniciando serviço (${manifest.restartStrategy}).`,
    });

    const srvLogPath = path.join(path.dirname(manifest.statusPath), 'logs', `server-${manifest.runId}.log`);
    newServerHandle = spawnDetachedService(manifest, srvLogPath);

    updateStatus({
      phase: 'verifying',
      inProgress: true,
      message: `Verificando saúde do serviço e commit ${manifest.remoteCommit.slice(0, 7)}...`,
      logLine: `Aguardando ${manifest.healthUrl} confirmar commit ${manifest.remoteCommit}.`,
    });

    await waitForHealthyCommit(
      manifest.healthUrl,
      manifest.remoteCommit,
      newServerHandle,
      manifest.verifyTimeoutMs || 25000,
    );

    fs.rmSync(manifest.stagingDir, { recursive: true, force: true });
    fs.rmSync(manifest.backupDir, { recursive: true, force: true });
    fs.rmSync(manifestPath, { force: true });

    updateStatus({
      phase: 'completed',
      inProgress: false,
      installedCommit: manifest.remoteCommit,
      remoteCommit: manifest.remoteCommit,
      previousCommit: manifest.previousCommit ?? null,
      error: null,
      finishedAt: new Date().toISOString(),
      message: `Atualização concluída com sucesso (${manifest.remoteCommit.slice(0, 7)}). Serviço saudável.`,
      logLine: `Verificação aprovada: serviço saudável rodando commit ${manifest.remoteCommit}.`,
    });
  } catch (err) {
    const srvLogPath = path.join(path.dirname(manifest.statusPath), 'logs', `server-${manifest.runId}.log`);
    const tail = readTail(srvLogPath);
    const baseErr = err instanceof Error ? err.message : String(err);
    const realError = tail ? `${baseErr} — Saída do serviço: ${tail}` : baseErr;

    if (swapped) {
      try {
        updateStatus({
          phase: 'rolling_back',
          inProgress: true,
          message: 'Falha na nova versão. Restaurando versão anterior e reiniciando...',
          logLine: `Falha detectada (${baseErr}). Iniciando rollback para ${manifest.previousCommit || 'versão anterior'}.`,
        });

        if (newServerHandle) {
          await newServerHandle.terminate();
          await waitForPortFree(manifest.host || '127.0.0.1', manifest.port, 8000);
        }

        restoreFromBackup(manifest.appRoot, manifest.backupDir);

        if (manifest.previousCommit) {
          writeJsonAtomic(manifest.versionPath, {
            installedCommit: manifest.previousCommit,
            previousCommit: null,
            repoUrl: manifest.repoUrl,
            branch: manifest.branch,
            updatedAt: new Date().toISOString(),
          });
        } else {
          fs.rmSync(manifest.versionPath, { force: true });
        }

        const rollbackLogPath = path.join(
          path.dirname(manifest.statusPath),
          'logs',
          `rollback-${manifest.runId}.log`,
        );
        const restoredHandle = spawnDetachedService(manifest, rollbackLogPath);
        await waitForHealthyCommit(
          manifest.healthUrl,
          manifest.previousCommit || null,
          restoredHandle,
          manifest.verifyTimeoutMs || 25000,
        );

        fs.rmSync(manifest.stagingDir, { recursive: true, force: true });
        fs.rmSync(manifest.backupDir, { recursive: true, force: true });
        fs.rmSync(manifestPath, { force: true });

        updateStatus({
          phase: 'rolled_back',
          inProgress: false,
          installedCommit: manifest.previousCommit ?? null,
          error: realError,
          finishedAt: new Date().toISOString(),
          message: 'Falha ao iniciar a nova versão; versão anterior restaurada com segurança.',
          logLine: `Rollback concluído. Serviço restaurado para ${manifest.previousCommit || 'versão anterior'}.`,
        });
      } catch (rollbackErr) {
        const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        updateStatus({
          phase: 'failed',
          inProgress: false,
          error: `Erro na atualização (${realError}) e erro no rollback (${rbMsg}). Backup preservado em ${manifest.backupDir}.`,
          finishedAt: new Date().toISOString(),
          message: 'Falha crítica ao restaurar versão anterior.',
          logLine: `Erro crítico no rollback: ${rbMsg}`,
        });
      }
    } else {
      updateStatus({
        phase: 'failed',
        inProgress: false,
        error: realError,
        finishedAt: new Date().toISOString(),
        message: 'Falha antes de trocar a versão ativa.',
        logLine: `Falha pré-troca: ${realError}`,
      });
    }
  } finally {
    fs.rmSync(manifest.lockPath, { force: true });
  }
}

main().catch((err) => {
  console.error('Erro inesperado no aplicador de atualização:', err);
  process.exit(1);
});
