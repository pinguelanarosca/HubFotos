import 'dotenv/config';
import type http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import cookieParser from 'cookie-parser';
import express from 'express';
import { AdultAnalysisManager } from './server/adult-analyzer.ts';
import { HubDatabase } from './server/db.ts';
import { ZipDownloadManager } from './server/download.ts';
import { registerRoutes } from './server/routes.ts';
import { UpdateManager, getUpdateRepoConfig } from './server/updater.ts';

export const DEFAULT_LOCAL_PORT = 42020;
export const DEFAULT_LOCAL_HOST = '127.0.0.1';

function readCliFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx !== -1 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  const prefix = `${name}=`;
  const eq = argv.find((arg) => arg.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

export function resolveServerBindConfig(
  argv = process.argv,
  env = process.env,
): { port: number; host: string } {
  const rawPort = readCliFlag(argv, '--port') ?? env['PORT'];
  const port = rawPort ? Number(rawPort) : DEFAULT_LOCAL_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Porta inválida configurada para o HubFotos: "${rawPort}".`);
  }
  const host = (readCliFlag(argv, '--host') ?? env['HOST'] ?? DEFAULT_LOCAL_HOST).trim() || DEFAULT_LOCAL_HOST;
  return { port, host };
}

export async function startHubServer(options?: {
  port?: number;
  host?: string;
  dbPath?: string;
  appRoot?: string;
  enableVite?: boolean;
}): Promise<{
  app: express.Express;
  server: http.Server;
  db: HubDatabase;
  updateManager: UpdateManager;
  port: number;
  host: string;
}> {
  const resolved = resolveServerBindConfig();
  const port = options?.port ?? resolved.port;
  const host = options?.host ?? resolved.host;
  const appRoot = path.resolve(options?.appRoot ?? process.cwd());

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  const db = new HubDatabase(options?.dbPath);
  const adultManager = new AdultAnalysisManager(db);
  const repoCfg = getUpdateRepoConfig();
  const updateManager = new UpdateManager({
    appRoot,
    repoUrl: repoCfg.repoUrl,
    branch: repoCfg.branch,
    port,
    host,
    entryScript: process.argv[1] || path.join(appRoot, 'server.ts'),
    execArgv: process.execArgv,
    scriptArgs: process.argv.slice(2),
  });

  registerRoutes(app, db, new ZipDownloadManager(), updateManager, { port, host }, adultManager);

  const useVite = options?.enableVite ?? process.env['NODE_ENV'] !== 'production';
  if (useVite) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(appRoot, 'dist');
    app.use(express.static(distPath));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = await new Promise<http.Server>((resolve, reject) => {
    const srv = app.listen(port, host, () => {
      resolve(srv);
    });
    srv.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `A porta ${port} em ${host} já está ocupada (EADDRINUSE). O HubFotos não escolhe outra porta silenciosamente. Libere a porta ${port} antes de iniciar.`,
          ),
        );
        return;
      }
      reject(err);
    });
  });

  server.once('close', () => {
    adultManager.dispose();
  });

  return { app, server, db, updateManager, port, host };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  startHubServer()
    .then(({ port, host }) => {
      const displayHost = host === '127.0.0.1' ? 'localhost' : host;
      console.log(`Hub de Mídia ativo em http://${displayHost}:${port} (bind ${host}:${port})`);
    })
    .catch((err) => {
      console.error(
        'Falha ao iniciar servidor Hub de Mídia:',
        err instanceof Error ? err.message : err,
      );
      process.exit(1);
    });
}
