import 'dotenv/config';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import { HubDatabase } from './server/db.ts';
import { registerRoutes } from './server/routes.ts';

async function main() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  const db = new HubDatabase();
  registerRoutes(app, db);

  const port = Number(process.env['PORT'] || 3000);
  const host = process.env['HOST'] || '0.0.0.0';

  if (process.env['NODE_ENV'] !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(port, host, () => {
    console.log(`Hub de Mídia ativo em http://${host}:${port}`);
  });
}

main().catch((err) => {
  console.error('Falha ao iniciar servidor Hub de Mídia:', err);
  process.exit(1);
});
