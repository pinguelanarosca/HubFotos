import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  resolveServerBindConfig,
  startHubServer,
} from '../../server.ts';

test('defaults local server binding strictly to 127.0.0.1:42020', () => {
  const resolved = resolveServerBindConfig(['node', 'server.ts'], {});
  assert.equal(resolved.port, 42020);
  assert.equal(resolved.host, '127.0.0.1');
  assert.equal(DEFAULT_LOCAL_PORT, 42020);
  assert.equal(DEFAULT_LOCAL_HOST, '127.0.0.1');
});

test('refuses to silently pick another port when target port is already occupied (EADDRINUSE)', async () => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
  const address = blocker.address() as net.AddressInfo;
  const busyPort = address.port;

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-port-busy-'));
  try {
    await fs.promises.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
    await fs.promises.writeFile(path.join(tmpDir, 'dist', 'index.html'), '<html></html>');

    await assert.rejects(
      () =>
        startHubServer({
          port: busyPort,
          host: '127.0.0.1',
          dbPath: path.join(tmpDir, 'test.sqlite'),
          appRoot: tmpDir,
          enableVite: false,
        }),
      (err: Error) => err.message.includes('EADDRINUSE') && err.message.includes(String(busyPort)),
    );
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('binds requested local port and exposes /api/health', async () => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const freePort = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-port-ok-'));
  let handle: Awaited<ReturnType<typeof startHubServer>> | null = null;
  try {
    await fs.promises.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
    await fs.promises.writeFile(path.join(tmpDir, 'dist', 'index.html'), '<html></html>');

    handle = await startHubServer({
      port: freePort,
      host: '127.0.0.1',
      dbPath: path.join(tmpDir, 'test.sqlite'),
      appRoot: tmpDir,
      enableVite: false,
    });

    const resp = await fetch(`http://127.0.0.1:${freePort}/api/health`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as { ok: boolean; port: number; host: string };
    assert.equal(body.ok, true);
    assert.equal(body.port, freePort);
    assert.equal(body.host, '127.0.0.1');
  } finally {
    if (handle) {
      await new Promise<void>((resolve) => handle!.server.close(() => resolve()));
      handle.db.close();
    }
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
