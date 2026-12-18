#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';

const WHEEL_URL =
  'https://files.pythonhosted.org/packages/1c/ee/1aa02d44ba958cc77e16ff1e41a0aac5e721037db7bf62b9c9d124917f87/nudenet-3.4.2-py3-none-any.whl';
const EXPECTED_WHEEL_SHA256 =
  '5937dbd84e5d8e5de038f08ffea5a1bb50a08475776bf2b4795914ce0eaf0331';
const EXPECTED_ONNX_SHA256 =
  'c15d8273adad2d0a92f014cc69ab2d6c311a06777a55545f2c4eb46f51911f0f';
const TARGET_PATH = path.resolve(
  process.env['HUB_NUDENET_MODEL_PATH'] || path.join(process.cwd(), 'models', 'nudenet-320n.onnx'),
);

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function extractOnnxFromWheel(wheelPath, destPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(wheelPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err || new Error('Falha ao abrir arquivo wheel do NudeNet.'));
        return;
      }
      let found = false;
      zipfile.on('error', reject);
      zipfile.on('entry', (entry) => {
        if (entry.fileName !== 'nudenet/320n.onnx') {
          zipfile.readEntry();
          return;
        }
        found = true;
        zipfile.openReadStream(entry, (sErr, readStream) => {
          if (sErr || !readStream) {
            zipfile.close();
            reject(sErr || new Error('Falha ao extrair nudenet/320n.onnx.'));
            return;
          }
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const tmpDest = `${destPath}.${process.pid}.tmp`;
          const out = fs.createWriteStream(tmpDest);
          readStream.pipe(out);
          out.on('finish', () => {
            fs.renameSync(tmpDest, destPath);
            zipfile.close();
            resolve();
          });
          out.on('error', (wErr) => {
            fs.rmSync(tmpDest, { force: true });
            zipfile.close();
            reject(wErr);
          });
        });
      });
      zipfile.on('end', () => {
        if (!found) {
          zipfile.close();
          reject(new Error('Arquivo nudenet/320n.onnx não encontrado dentro do pacote.'));
        }
      });
      zipfile.readEntry();
    });
  });
}

async function main() {
  if (fs.existsSync(TARGET_PATH)) {
    const existingSha = await sha256File(TARGET_PATH);
    if (existingSha === EXPECTED_ONNX_SHA256) {
      console.log(`Modelo NudeNet 320n.onnx já verificado em ${TARGET_PATH}`);
      return;
    }
  }

  console.log('Baixando pacote oficial nudenet 3.4.2 (licença MIT)...');
  const resp = await fetch(WHEEL_URL);
  if (!resp.ok) {
    throw new Error(`Falha ao baixar pacote NudeNet: HTTP ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const actualWheelSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (actualWheelSha !== EXPECTED_WHEEL_SHA256) {
    throw new Error(`SHA-256 do pacote não confere: ${actualWheelSha}`);
  }

  const tmpWheel = path.join(os.tmpdir(), `nudenet-3.4.2-${process.pid}.whl`);
  try {
    fs.writeFileSync(tmpWheel, buf);
    await extractOnnxFromWheel(tmpWheel, TARGET_PATH);
    const onnxSha = await sha256File(TARGET_PATH);
    if (onnxSha !== EXPECTED_ONNX_SHA256) {
      fs.rmSync(TARGET_PATH, { force: true });
      throw new Error(`SHA-256 do modelo extraído não confere: ${onnxSha}`);
    }
    console.log(`Modelo NudeNet 320n.onnx salvo e verificado em ${TARGET_PATH}`);
  } finally {
    fs.rmSync(tmpWheel, { force: true });
  }
}

main().catch((err) => {
  console.error('Erro ao instalar modelo NudeNet:', err instanceof Error ? err.message : err);
  process.exit(1);
});
