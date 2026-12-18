import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { UpdatePhase, UpdateStatusDTO } from './types.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_REPO_URL = 'https://github.com/pinguelanarosca/HubFotos.git';
export const DEFAULT_UPDATE_BRANCH = 'main';

const IGNORED_GIT_STATUS_PREFIXES = [
  'data/',
  '.hubfotos/',
  '.env',
  'dist/',
  'node_modules/',
  '.playwright-cli/',
  'models/',
];

export interface UpdaterRuntimeConfig {
  appRoot: string;
  repoUrl: string;
  branch: string;
  port: number;
  host: string;
  entryScript: string;
  execArgv?: string[];
  scriptArgs?: string[];
  systemdService?: string;
  skipInstall?: boolean;
  verifyTimeoutMs?: number;
}

interface LockPayload {
  pid: number;
  runId: string;
  startedAt: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function getUpdateRepoConfig(): { repoUrl: string; branch: string } {
  const repoUrl = (process.env['HUB_UPDATE_REPO_URL'] || DEFAULT_UPDATE_REPO_URL).trim();
  const branch = (process.env['HUB_UPDATE_BRANCH'] || DEFAULT_UPDATE_BRANCH).trim() || 'main';
  return { repoUrl, branch };
}

export function parsePorcelainConflicts(stdout: string): string[] {
  const conflicts: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.length < 4) continue;
    const rawPath = line.slice(3).trim();
    const cleaned = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()!.trim() : rawPath;
    const normalized = cleaned.replace(/^"+|"+$/g, '');
    if (
      IGNORED_GIT_STATUS_PREFIXES.some(
        (prefix) => normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix),
      )
    ) {
      continue;
    }
    conflicts.push(normalized);
  }
  return conflicts;
}

export function parseLsRemoteCommit(stdout: string, branch: string): string | null {
  const targetRef = `refs/heads/${branch}`;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/);
    if (sha && ref === targetRef && /^[0-9a-f]{40}$/i.test(sha)) {
      return sha.toLowerCase();
    }
  }
  return null;
}

export class UpdateManager {
  private readonly appRoot: string;
  private readonly repoUrl: string;
  private readonly branch: string;
  private readonly port: number;
  private readonly host: string;
  private readonly entryScript: string;
  private readonly execArgv: string[];
  private readonly scriptArgs: string[];
  private readonly systemdService?: string;
  private readonly skipInstall: boolean;
  private readonly verifyTimeoutMs: number;
  private inMemoryRunning = false;

  constructor(config: UpdaterRuntimeConfig) {
    this.appRoot = path.resolve(config.appRoot);
    this.repoUrl = config.repoUrl;
    this.branch = config.branch;
    this.port = config.port;
    this.host = config.host;
    this.entryScript = config.entryScript;
    this.execArgv = config.execArgv ?? process.execArgv;
    this.scriptArgs = config.scriptArgs ?? [];
    this.systemdService = config.systemdService;
    this.skipInstall = Boolean(config.skipInstall);
    this.verifyTimeoutMs = config.verifyTimeoutMs ?? 25000;
  }

  private get metaDir(): string {
    return path.join(this.appRoot, '.hubfotos');
  }

  private get statusPath(): string {
    return path.join(this.metaDir, 'status.json');
  }

  private get lockPath(): string {
    return path.join(this.metaDir, 'update.lock');
  }

  private get versionPath(): string {
    return path.join(this.metaDir, 'version.json');
  }

  public hasGitRepo(): boolean {
    return fs.existsSync(path.join(this.appRoot, '.git'));
  }

  public canSelfUpdate(): { allowed: boolean; reason: string | null } {
    if (this.hasGitRepo()) {
      return { allowed: true, reason: null };
    }
    if (fs.existsSync(this.versionPath) || process.env['HUB_ALLOW_NON_GIT_UPDATE'] === '1') {
      return { allowed: true, reason: null };
    }
    return {
      allowed: false,
      reason:
        'Instalação sem repositório Git local (.git). No Ubuntu, clone https://github.com/pinguelanarosca/HubFotos para habilitar a atualização automática com rollback.',
    };
  }

  public getInstalledCommit(): string | null {
    if (this.hasGitRepo()) {
      try {
        const out = execFileSync('git', ['-C', this.appRoot, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
          timeout: 5000,
        }).trim();
        if (/^[0-9a-f]{40}$/i.test(out)) {
          return out.toLowerCase();
        }
      } catch {
        // Fallback below
      }
    }

    const versionDoc = readJsonSafe<{ installedCommit?: string | null }>(this.versionPath);
    if (versionDoc?.installedCommit && /^[0-9a-f]{40}$/i.test(versionDoc.installedCommit)) {
      return versionDoc.installedCommit.toLowerCase();
    }

    const envCommit = process.env['HUB_INSTALLED_COMMIT']?.trim();
    if (envCommit && /^[0-9a-f]{40}$/i.test(envCommit)) {
      return envCommit.toLowerCase();
    }

    return null;
  }

  public getStatus(): UpdateStatusDTO {
    const installedCommit = this.getInstalledCommit();
    const saved = readJsonSafe<UpdateStatusDTO>(this.statusPath);
    const lockActive = this.isLockActive();

    if (saved) {
      // If disk says inProgress but no lock/process is running anymore (stale crash), heal status honestly
      if (saved.inProgress && !lockActive && !this.inMemoryRunning) {
        return {
          ...saved,
          inProgress: false,
          phase: 'failed',
          error: saved.error || 'O processo de atualização foi interrompido inesperadamente.',
          installedCommit,
          updatedAt: new Date().toISOString(),
        };
      }
      return {
        ...saved,
        installedCommit: saved.inProgress ? saved.installedCommit : installedCommit ?? saved.installedCommit,
      };
    }

    return {
      runId: null,
      phase: 'idle',
      inProgress: false,
      message: 'Nenhuma atualização executada nesta instalação.',
      repoUrl: this.repoUrl,
      branch: this.branch,
      installedCommit,
      remoteCommit: null,
      previousCommit: null,
      conflictFiles: [],
      error: null,
      logs: [],
      startedAt: null,
      finishedAt: null,
      updatedAt: new Date().toISOString(),
    };
  }

  private isLockActive(): boolean {
    if (!fs.existsSync(this.lockPath)) return false;
    const lock = readJsonSafe<LockPayload>(this.lockPath);
    if (!lock) {
      fs.rmSync(this.lockPath, { force: true });
      return false;
    }
    const ageMs = Date.now() - Date.parse(lock.startedAt || '');
    if (Number.isFinite(ageMs) && ageMs > 15 * 60 * 1000) {
      fs.rmSync(this.lockPath, { force: true });
      return false;
    }
    if (!isPidAlive(lock.pid)) {
      // Note: detached runner shares same lock file with its own pid once spawned
      fs.rmSync(this.lockPath, { force: true });
      return false;
    }
    return true;
  }

  private acquireLock(runId: string): void {
    fs.mkdirSync(this.metaDir, { recursive: true });
    // Clear stale lock if any
    this.isLockActive();
    const payload: LockPayload = {
      pid: process.pid,
      runId,
      startedAt: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(this.lockPath, JSON.stringify(payload), { flag: 'wx', encoding: 'utf8' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        const lockErr = new Error('Já existe uma atualização em andamento.') as Error & { code?: string };
        lockErr.code = 'UPDATE_IN_PROGRESS';
        throw lockErr;
      }
      throw err;
    }
  }

  private releaseLock(): void {
    fs.rmSync(this.lockPath, { force: true });
  }

  private writeStatus(
    patch: Partial<UpdateStatusDTO> & { phase: UpdatePhase; message: string },
    logLine?: string,
  ): UpdateStatusDTO {
    const prev = readJsonSafe<UpdateStatusDTO>(this.statusPath);
    const logs = Array.isArray(prev?.logs) ? [...prev.logs] : [];
    if (logLine) {
      logs.push(`[${new Date().toISOString()}] ${logLine}`);
    }
    const next: UpdateStatusDTO = {
      runId: patch.runId ?? prev?.runId ?? null,
      phase: patch.phase,
      inProgress: patch.inProgress ?? false,
      message: patch.message,
      repoUrl: this.repoUrl,
      branch: this.branch,
      installedCommit:
        patch.installedCommit !== undefined ? patch.installedCommit : prev?.installedCommit ?? null,
      remoteCommit: patch.remoteCommit !== undefined ? patch.remoteCommit : prev?.remoteCommit ?? null,
      previousCommit:
        patch.previousCommit !== undefined ? patch.previousCommit : prev?.previousCommit ?? null,
      conflictFiles: patch.conflictFiles ?? prev?.conflictFiles ?? [],
      error: patch.error !== undefined ? patch.error : prev?.error ?? null,
      logs: logs.slice(-40),
      startedAt: patch.startedAt !== undefined ? patch.startedAt : prev?.startedAt ?? null,
      finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : prev?.finishedAt ?? null,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.statusPath, next);
    return next;
  }

  public startUpdate(): UpdateStatusDTO {
    if (this.inMemoryRunning || this.isLockActive()) {
      const err = new Error('Já existe uma atualização em andamento.') as Error & { code?: string };
      err.code = 'UPDATE_IN_PROGRESS';
      throw err;
    }

    const runId = crypto.randomUUID();
    this.acquireLock(runId);
    this.inMemoryRunning = true;

    const installedCommit = this.getInstalledCommit();
    const initial = this.writeStatus(
      {
        runId,
        phase: 'checking',
        inProgress: true,
        message: `Consultando último commit de ${this.branch} em ${this.repoUrl}...`,
        installedCommit,
        remoteCommit: null,
        previousCommit: installedCommit,
        conflictFiles: [],
        error: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
      `Iniciando verificação no repositório ${this.repoUrl} (branch ${this.branch}).`,
    );

    // Clear old logs array for this new run
    initial.logs = [`[${new Date().toISOString()}] Iniciando verificação em ${this.repoUrl} (${this.branch}).`];
    writeJsonAtomic(this.statusPath, initial);

    void this.runUpdatePipeline(runId, installedCommit).finally(() => {
      this.inMemoryRunning = false;
    });

    return initial;
  }

  private async fetchRemoteCommit(): Promise<string> {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-remote', this.repoUrl, `refs/heads/${this.branch}`],
      { timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
    const commit = parseLsRemoteCommit(stdout, this.branch);
    if (!commit) {
      throw new Error(
        `Não foi possível localizar a branch "${this.branch}" no repositório ${this.repoUrl}.`,
      );
    }
    return commit;
  }

  private async detectLocalWorkingTreeConflicts(): Promise<string[]> {
    if (!this.hasGitRepo()) return [];
    const { stdout } = await execFileAsync('git', ['-C', this.appRoot, 'status', '--porcelain'], {
      timeout: 10000,
    });
    return parsePorcelainConflicts(stdout);
  }

  private async verifyAncestrySafe(stagingDir: string, installedCommit: string, remoteCommit: string): Promise<boolean> {
    if (installedCommit === remoteCommit) return true;
    try {
      await execFileAsync('git', ['-C', stagingDir, 'cat-file', '-t', installedCommit], {
        timeout: 10000,
      });
    } catch {
      try {
        await execFileAsync('git', ['-C', stagingDir, 'fetch', '--unshallow', 'origin'], {
          timeout: 30000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        });
      } catch {
        // Already full or shallow fetch failed; re-check below
      }
    }

    try {
      await execFileAsync('git', ['-C', stagingDir, 'cat-file', '-t', installedCommit], {
        timeout: 5000,
      });
    } catch {
      return false;
    }

    try {
      await execFileAsync(
        'git',
        ['-C', stagingDir, 'merge-base', '--is-ancestor', installedCommit, remoteCommit],
        { timeout: 5000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  private async detectRestartStrategy(): Promise<
    | { restartStrategy: 'systemd-user'; systemdService: string }
    | { restartStrategy: 'spawn' }
  > {
    const candidateService = (
      this.systemdService ||
      process.env['HUB_SYSTEMD_SERVICE'] ||
      'hubfotos.service'
    ).trim();

    if (process.env['INVOCATION_ID'] || process.env['HUB_SYSTEMD_SERVICE']) {
      try {
        const { stdout } = await execFileAsync(
          'systemctl',
          ['--user', 'is-active', candidateService],
          { timeout: 5000 },
        );
        if (stdout.trim() === 'active') {
          return { restartStrategy: 'systemd-user', systemdService: candidateService };
        }
      } catch {
        // Not running under systemd --user
      }
    }

    return { restartStrategy: 'spawn' };
  }

  private async runUpdatePipeline(runId: string, installedCommit: string | null): Promise<void> {
    const stagingDir = path.join(this.metaDir, 'staging', runId);

    try {
      const remoteCommit = await this.fetchRemoteCommit();
      this.writeStatus(
        {
          runId,
          phase: 'checking',
          inProgress: true,
          remoteCommit,
          message: `Commit remoto em ${this.branch}: ${remoteCommit.slice(0, 7)}. Comparando com instalação...`,
        },
        `Último commit remoto em ${this.branch}: ${remoteCommit}.`,
      );

      if (installedCommit && installedCommit === remoteCommit) {
        this.releaseLock();
        this.writeStatus(
          {
            runId,
            phase: 'up_to_date',
            inProgress: false,
            installedCommit,
            remoteCommit,
            error: null,
            finishedAt: new Date().toISOString(),
            message: 'Você já está na versão mais recente',
          },
          `Versão instalada (${installedCommit.slice(0, 7)}) já corresponde ao commit mais recente de ${this.branch}. Nenhum reinício necessário.`,
        );
        return;
      }

      const selfCheck = this.canSelfUpdate();
      if (!selfCheck.allowed) {
        this.releaseLock();
        this.writeStatus(
          {
            runId,
            phase: 'failed',
            inProgress: false,
            installedCommit,
            remoteCommit,
            error: selfCheck.reason,
            finishedAt: new Date().toISOString(),
            message: selfCheck.reason || 'Atualização automática indisponível neste ambiente.',
          },
          selfCheck.reason || 'Atualização interrompida: instalação sem .git.',
        );
        return;
      }

      const dirtyFiles = await this.detectLocalWorkingTreeConflicts();
      if (dirtyFiles.length > 0) {
        this.releaseLock();
        this.writeStatus(
          {
            runId,
            phase: 'conflict',
            inProgress: false,
            installedCommit,
            remoteCommit,
            conflictFiles: dirtyFiles,
            error: `Alterações locais detectadas (${dirtyFiles.join(', ')}). Atualização cancelada para não sobrescrever alterações locais.`,
            finishedAt: new Date().toISOString(),
            message: 'Atualização interrompida: há alterações locais não confirmadas.',
          },
          `Conflito detectado nos arquivos locais: ${dirtyFiles.join(', ')}.`,
        );
        return;
      }

      this.writeStatus(
        {
          runId,
          phase: 'downloading',
          inProgress: true,
          remoteCommit,
          message: `Baixando commit ${remoteCommit.slice(0, 7)} em área separada...`,
        },
        `Clonando commit ${remoteCommit} em ${stagingDir}.`,
      );

      fs.mkdirSync(stagingDir, { recursive: true });
      await execFileAsync('git', ['init', stagingDir], { timeout: 10000 });
      await execFileAsync('git', ['-C', stagingDir, 'remote', 'add', 'origin', this.repoUrl], {
        timeout: 10000,
      });
      await execFileAsync(
        'git',
        ['-C', stagingDir, 'fetch', '--depth', '50', 'origin', `refs/heads/${this.branch}`],
        { timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      );
      await execFileAsync(
        'git',
        ['-C', stagingDir, 'checkout', '-B', this.branch, remoteCommit],
        { timeout: 20000 },
      );

      const { stdout: checkedOutSha } = await execFileAsync(
        'git',
        ['-C', stagingDir, 'rev-parse', 'HEAD'],
        { timeout: 5000 },
      );
      if (checkedOutSha.trim().toLowerCase() !== remoteCommit) {
        throw new Error(
          `Commit baixado (${checkedOutSha.trim()}) não confere com o commit esperado (${remoteCommit}).`,
        );
      }

      if (this.hasGitRepo() && installedCommit) {
        const cleanFastForward = await this.verifyAncestrySafe(
          stagingDir,
          installedCommit,
          remoteCommit,
        );
        if (!cleanFastForward) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
          this.releaseLock();
          this.writeStatus(
            {
              runId,
              phase: 'conflict',
              inProgress: false,
              installedCommit,
              remoteCommit,
              conflictFiles: ['HEAD (commits locais não enviados para main)'],
              error:
                'O repositório local possui commits que divergem de main. Atualização interrompida para não sobrescrever alterações locais.',
              finishedAt: new Date().toISOString(),
              message: 'Atualização interrompida: histórico local diverge de main.',
            },
            `Histórico local (${installedCommit}) não é ancestral de ${remoteCommit}.`,
          );
          return;
        }
      }

      if (!this.skipInstall) {
        this.writeStatus(
          {
            runId,
            phase: 'installing',
            inProgress: true,
            message: 'Instalando dependências na área separada...',
          },
          'Executando instalação de dependências no diretório de staging.',
        );
        const hasLockfile = fs.existsSync(path.join(stagingDir, 'package-lock.json'));
        const npmArgs = hasLockfile
          ? ['ci', '--no-audit', '--no-fund']
          : ['install', '--no-audit', '--no-fund', '--no-save'];
        await execFileAsync('npm', npmArgs, {
          cwd: stagingDir,
          timeout: 5 * 60 * 1000,
          maxBuffer: 10 * 1024 * 1024,
        });
      }

      this.writeStatus(
        {
          runId,
          phase: 'building',
          inProgress: true,
          message: 'Gerando build de produção na área separada...',
        },
        'Executando npm run build no diretório de staging.',
      );
      await execFileAsync('npm', ['run', 'build'], {
        cwd: stagingDir,
        timeout: 3 * 60 * 1000,
        maxBuffer: 10 * 1024 * 1024,
      });

      const runnerSource = path.join(this.appRoot, 'scripts', 'apply-update.mjs');
      if (!fs.existsSync(runnerSource)) {
        throw new Error(`Script aplicador não encontrado em ${runnerSource}.`);
      }

      const runnerDir = path.join(this.metaDir, 'runner');
      fs.mkdirSync(runnerDir, { recursive: true });
      const runnerCopy = path.join(runnerDir, 'apply-update.mjs');
      fs.copyFileSync(runnerSource, runnerCopy);

      const strategy = await this.detectRestartStrategy();
      const backupDir = path.join(this.metaDir, 'backups', runId);
      const manifestPath = path.join(this.metaDir, `handoff-${runId}.json`);
      const probeHost = this.host === '0.0.0.0' ? '127.0.0.1' : this.host;

      const manifest = {
        runId,
        appRoot: this.appRoot,
        stagingDir,
        backupDir,
        statusPath: this.statusPath,
        lockPath: this.lockPath,
        versionPath: this.versionPath,
        repoUrl: this.repoUrl,
        branch: this.branch,
        previousCommit: installedCommit,
        remoteCommit,
        oldPid: process.pid,
        port: this.port,
        host: this.host,
        healthUrl: `http://${probeHost}:${this.port}/api/health`,
        execPath: process.execPath,
        execArgv: this.execArgv,
        entryScript: this.entryScript,
        scriptArgs: this.scriptArgs,
        envOverrides: {
          PORT: String(this.port),
          HOST: this.host,
          NODE_ENV: process.env['NODE_ENV'] || 'production',
        },
        verifyTimeoutMs: this.verifyTimeoutMs,
        ...strategy,
      };
      writeJsonAtomic(manifestPath, manifest);

      const runnerLogPath = path.join(this.metaDir, 'logs', `updater-${runId}.log`);
      fs.mkdirSync(path.dirname(runnerLogPath), { recursive: true });
      const logFd = fs.openSync(runnerLogPath, 'a');

      const child = spawn(process.execPath, [runnerCopy, manifestPath], {
        cwd: runnerDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);

      // Hand off lock ownership to the detached updater process so it survives restart
      writeJsonAtomic(this.lockPath, {
        pid: child.pid ?? process.pid,
        runId,
        startedAt: new Date().toISOString(),
      });
      child.unref();

      this.writeStatus(
        {
          runId,
          phase: 'swapping',
          inProgress: true,
          message: 'Build concluído. Aplicando troca e reiniciando serviço...',
        },
        `Atualizador independente iniciado (PID ${child.pid ?? 'desconhecido'}).`,
      );
    } catch (err) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      this.releaseLock();
      const message = err instanceof Error ? err.message : String(err);
      this.writeStatus(
        {
          runId,
          phase: 'failed',
          inProgress: false,
          installedCommit,
          error: message,
          finishedAt: new Date().toISOString(),
          message: `Falha ao preparar atualização: ${message}`,
        },
        `Erro antes da troca de versão: ${message}`,
      );
    }
  }
}
