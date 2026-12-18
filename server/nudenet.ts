import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as ort from 'onnxruntime-node';

const execFileAsync = promisify(execFile);

export const NUDENET_INPUT_SIZE = 320;
export const NUDENET_RGB_BYTES = NUDENET_INPUT_SIZE * NUDENET_INPUT_SIZE * 3;
export const DEFAULT_ADULT_THRESHOLD = 0.4;
export const DEFAULT_LOW_CONFIDENCE_CUTOFF = 0.55;

export const NUDENET_MODEL_METADATA = {
  name: 'NudeNet 320n',
  version: 'nudenet-3.4.2 / 320n.onnx',
  origin: 'https://pypi.org/project/nudenet/3.4.2/ (notAI-tech/NudeNet)',
  license: 'MIT',
  runtime: 'onnxruntime-node (CPU)',
  expectedSha256: 'c15d8273adad2d0a92f014cc69ab2d6c311a06777a55545f2c4eb46f51911f0f',
  limitations:
    'Detector local de nudez não cobre todo tipo de conteúdo adulto (ex.: violência, texto, nudez estilizada ou ângulos extremos). Em vídeos, a amostragem de quadros pode deixar passar cenas muito curtas.',
} as const;

export const NUDENET_LABELS = [
  'FEMALE_GENITALIA_COVERED',
  'FACE_FEMALE',
  'BUTTOCKS_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_BREAST_EXPOSED',
  'ANUS_EXPOSED',
  'FEET_EXPOSED',
  'BELLY_COVERED',
  'FEET_COVERED',
  'ARMPITS_COVERED',
  'ARMPITS_EXPOSED',
  'FACE_MALE',
  'BELLY_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'ANUS_COVERED',
  'FEMALE_BREAST_COVERED',
  'BUTTOCKS_COVERED',
] as const;

export const EXPLICIT_ADULT_CLASSES = new Set<string>([
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
  'BUTTOCKS_EXPOSED',
  'ANUS_EXPOSED',
]);

export interface NudenetDetection {
  label: string;
  score: number;
  box: [number, number, number, number];
  isExplicitAdult: boolean;
}

export interface LocalMediaAnalysisResult {
  status: 'possivel_conteudo_adulto' | 'sem_sinal_detectado';
  score: number;
  lowConfidence: boolean;
  timestampsSec: number[];
  framesAnalyzed: number;
  modelVersion: string;
  detectedLabels: string[];
}

export interface AdultDetectorEnvStatus {
  available: boolean;
  reason: string;
  modelPath: string;
  modelPresent: boolean;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  metadata: typeof NUDENET_MODEL_METADATA;
}

export function resolveNudenetModelPath(): string {
  const configured = process.env['HUB_NUDENET_MODEL_PATH']?.trim();
  return path.resolve(configured || path.join(process.cwd(), 'models', 'nudenet-320n.onnx'));
}

export function getAdultScoreThreshold(): number {
  const raw = Number(process.env['HUB_ADULT_THRESHOLD']);
  if (Number.isFinite(raw) && raw >= 0.1 && raw <= 0.95) {
    return raw;
  }
  return DEFAULT_ADULT_THRESHOLD;
}

function checkBinaryAvailable(bin: string): boolean {
  try {
    execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function getAdultDetectorEnvironment(): AdultDetectorEnvStatus {
  const modelPath = resolveNudenetModelPath();
  const modelPresent = fs.existsSync(modelPath);
  const ffmpegAvailable = checkBinaryAvailable('ffmpeg');
  const ffprobeAvailable = checkBinaryAvailable('ffprobe');

  if (!modelPresent) {
    return {
      available: false,
      reason: `Modelo ONNX local não encontrado em ${modelPath}. Execute "npm run download-model" para baixar ${NUDENET_MODEL_METADATA.version} (${NUDENET_MODEL_METADATA.license}).`,
      modelPath,
      modelPresent,
      ffmpegAvailable,
      ffprobeAvailable,
      metadata: NUDENET_MODEL_METADATA,
    };
  }

  if (!ffmpegAvailable || !ffprobeAvailable) {
    const missing = [!ffmpegAvailable && 'ffmpeg', !ffprobeAvailable && 'ffprobe']
      .filter(Boolean)
      .join(' e ');
    return {
      available: false,
      reason: `Utilitário(s) ${missing} ausente(s) no sistema para decodificar imagens e extrair quadros de vídeo.`,
      modelPath,
      modelPresent,
      ffmpegAvailable,
      ffprobeAvailable,
      metadata: NUDENET_MODEL_METADATA,
    };
  }

  return {
    available: true,
    reason: `Detector local CPU ativo: ${NUDENET_MODEL_METADATA.version} (${NUDENET_MODEL_METADATA.origin}, licença ${NUDENET_MODEL_METADATA.license}). ${NUDENET_MODEL_METADATA.limitations}`,
    modelPath,
    modelPresent,
    ffmpegAvailable,
    ffprobeAvailable,
    metadata: NUDENET_MODEL_METADATA,
  };
}

export function rgb24ToNudenetTensor(rgb: Buffer, size = NUDENET_INPUT_SIZE): Float32Array {
  const pixelCount = size * size;
  const expectedBytes = pixelCount * 3;
  if (rgb.length !== expectedBytes) {
    throw new Error(
      `Buffer RGB24 inválido para pré-processamento NudeNet: esperado ${expectedBytes} bytes, recebido ${rgb.length}.`,
    );
  }

  const tensor = new Float32Array(3 * pixelCount);
  const inv255 = 1 / 255;
  for (let i = 0; i < pixelCount; i += 1) {
    const src = i * 3;
    tensor[i] = rgb[src]! * inv255;
    tensor[pixelCount + i] = rgb[src + 1]! * inv255;
    tensor[pixelCount * 2 + i] = rgb[src + 2]! * inv255;
  }
  return tensor;
}

function computeIoU(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ax2 = a[0] + a[2];
  const ay2 = a[1] + a[3];
  const bx2 = b[0] + b[2];
  const by2 = b[1] + b[3];

  const interX1 = Math.max(a[0], b[0]);
  const interY1 = Math.max(a[1], b[1]);
  const interX2 = Math.min(ax2, bx2);
  const interY2 = Math.min(ay2, by2);

  const interW = Math.max(0, interX2 - interX1);
  const interH = Math.max(0, interY2 - interY1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const unionArea = a[2] * a[3] + b[2] * b[3] - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

export function decodeNudenetOutput(
  outputData: Float32Array,
  dims: readonly number[],
  minScore = 0.25,
  iouThreshold = 0.45,
): NudenetDetection[] {
  if (dims.length !== 3 || dims[0] !== 1 || dims[1] !== 4 + NUDENET_LABELS.length) {
    throw new Error(`Formato de tensor de saída inesperado no NudeNet: [${dims.join(', ')}]`);
  }
  const numAnchors = dims[2]!;
  const candidates: NudenetDetection[] = [];

  for (let i = 0; i < numAnchors; i += 1) {
    let bestClass = -1;
    let bestScore = 0;
    for (let c = 0; c < NUDENET_LABELS.length; c += 1) {
      const score = outputData[(4 + c) * numAnchors + i]!;
      if (score > bestScore) {
        bestScore = score;
        bestClass = c;
      }
    }
    if (bestClass < 0 || bestScore < minScore) continue;

    const cx = outputData[i]!;
    const cy = outputData[numAnchors + i]!;
    const w = Math.max(0, outputData[2 * numAnchors + i]!);
    const h = Math.max(0, outputData[3 * numAnchors + i]!);
    const x = Math.max(0, cx - w / 2);
    const y = Math.max(0, cy - h / 2);
    const label = NUDENET_LABELS[bestClass]!;

    candidates.push({
      label,
      score: Number(bestScore.toFixed(4)),
      box: [Math.round(x), Math.round(y), Math.round(w), Math.round(h)],
      isExplicitAdult: EXPLICIT_ADULT_CLASSES.has(label),
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const kept: NudenetDetection[] = [];
  for (const cand of candidates) {
    let suppressed = false;
    for (const existing of kept) {
      if (computeIoU(cand.box, existing.box) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(cand);
    }
  }
  return kept;
}

export function evaluateExplicitDetections(
  detections: NudenetDetection[],
  adultThreshold = getAdultScoreThreshold(),
  lowConfidenceCutoff = DEFAULT_LOW_CONFIDENCE_CUTOFF,
): {
  detected: boolean;
  maxExplicitScore: number;
  lowConfidence: boolean;
  explicitLabels: string[];
} {
  const explicit = detections.filter((d) => d.isExplicitAdult);
  let maxExplicitScore = 0;
  const labels = new Set<string>();
  for (const det of explicit) {
    if (det.score > maxExplicitScore) maxExplicitScore = det.score;
    if (det.score >= adultThreshold) {
      labels.add(det.label);
    }
  }
  const detected = maxExplicitScore >= adultThreshold;
  return {
    detected,
    maxExplicitScore: Number(maxExplicitScore.toFixed(4)),
    lowConfidence: detected && maxExplicitScore < lowConfidenceCutoff,
    explicitLabels: Array.from(labels),
  };
}

export function computeVideoSampleTimestamps(
  durationSec: number | null,
  dense: boolean,
): number[] {
  if (durationSec === null || !Number.isFinite(durationSec) || durationSec <= 0) {
    return [0];
  }

  if (durationSec <= 1.2) {
    return [0, Number((durationSec * 0.5).toFixed(2))];
  }

  const maxFrames = dense ? 45 : 10;
  const targetStepSec = dense ? 1.5 : 6;
  const desiredCount = Math.min(
    maxFrames,
    Math.max(dense ? 4 : 3, Math.ceil(durationSec / targetStepSec)),
  );

  const start = Math.min(0.2, durationSec * 0.03);
  const end = Math.max(start, durationSec * 0.96);
  const span = Math.max(0, end - start);

  const stamps: number[] = [];
  for (let i = 0; i < desiredCount; i += 1) {
    const ratio = desiredCount === 1 ? 0.5 : i / (desiredCount - 1);
    const t = Number((start + span * ratio).toFixed(2));
    if (stamps.length === 0 || Math.abs(t - stamps[stamps.length - 1]!) >= 0.2) {
      stamps.push(t);
    }
  }
  return stamps;
}

function runFfmpegRgbFrame(args: string[], timeoutMs = 20000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalStdout = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error('Tempo limite excedido ao decodificar quadro com ffmpeg.'));
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      totalStdout += chunk.length;
      if (totalStdout > NUDENET_RGB_BYTES * 2) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGKILL');
          reject(new Error('Saída de quadro excedeu o limite esperado em memória.'));
        }
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrChunks.reduce((s, b) => s + b.length, 0) < 4096) {
        stderrChunks.push(chunk);
      }
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(
          new Error(
            errText
              ? `ffmpeg falhou (código ${code}): ${errText.slice(0, 220)}`
              : `ffmpeg falhou com código ${code}.`,
          ),
        );
        return;
      }
      const frame = Buffer.concat(stdoutChunks);
      if (frame.length !== NUDENET_RGB_BYTES) {
        reject(
          new Error(
            frame.length === 0
              ? errText || 'Nenhum quadro RGB decodificado pelo ffmpeg.'
              : `Quadro decodificado incompleto (${frame.length} bytes).`,
          ),
        );
        return;
      }
      resolve(frame);
    });
  });
}

export async function extractPhotoRgbFrame(filePath: string): Promise<Buffer> {
  return runFfmpegRgbFrame([
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    filePath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${NUDENET_INPUT_SIZE}:${NUDENET_INPUT_SIZE}:force_original_aspect_ratio=decrease,pad=${NUDENET_INPUT_SIZE}:${NUDENET_INPUT_SIZE}:0:0:black`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ]);
}

export async function probeVideoDurationSec(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15000 },
    );
    const val = Number.parseFloat(stdout.trim());
    if (Number.isFinite(val) && val > 0) {
      return val;
    }
  } catch {
    // Fallback below
  }
  return null;
}

export async function extractVideoFrameAt(filePath: string, timestampSec: number): Promise<Buffer> {
  return runFfmpegRgbFrame([
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    String(Math.max(0, timestampSec)),
    '-i',
    filePath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${NUDENET_INPUT_SIZE}:${NUDENET_INPUT_SIZE}:force_original_aspect_ratio=decrease,pad=${NUDENET_INPUT_SIZE}:${NUDENET_INPUT_SIZE}:0:0:black`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ]);
}

class LocalNudenetSession {
  private sessionPromise: Promise<ort.InferenceSession> | null = null;
  private loadedPath: string | null = null;
  private inferenceQueue: Promise<unknown> = Promise.resolve();

  private async getSession(): Promise<ort.InferenceSession> {
    const env = getAdultDetectorEnvironment();
    if (!env.available) {
      throw new Error(env.reason);
    }
    if (!this.sessionPromise || this.loadedPath !== env.modelPath) {
      this.loadedPath = env.modelPath;
      this.sessionPromise = ort.InferenceSession.create(env.modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
      }).catch((err) => {
        this.sessionPromise = null;
        throw err;
      });
    }
    return this.sessionPromise;
  }

  public async detectRgbFrame(rgbFrame: Buffer): Promise<NudenetDetection[]> {
    const runTask = async (): Promise<NudenetDetection[]> => {
      const session = await this.getSession();
      const inputName = session.inputNames[0] || 'images';
      const outputName = session.outputNames[0] || 'output0';
      const floatInput = rgb24ToNudenetTensor(rgbFrame, NUDENET_INPUT_SIZE);
      const tensor = new ort.Tensor('float32', floatInput, [
        1,
        3,
        NUDENET_INPUT_SIZE,
        NUDENET_INPUT_SIZE,
      ]);
      try {
        const outputs = await session.run({ [inputName]: tensor });
        const outTensor = outputs[outputName];
        if (!outTensor) {
          throw new Error(`Tensor de saída "${outputName}" ausente na resposta do modelo ONNX.`);
        }
        return decodeNudenetOutput(outTensor.data as Float32Array, outTensor.dims);
      } finally {
        tensor.dispose();
      }
    };

    const next = this.inferenceQueue.then(runTask, runTask);
    this.inferenceQueue = next.catch(() => {});
    return next;
  }
}

const singletonSession = new LocalNudenetSession();

export async function analyzeLocalMediaFile(params: {
  filePath: string;
  mediaType: 'photo' | 'video';
  denseVideo?: boolean;
  threshold?: number;
  signal?: AbortSignal;
}): Promise<LocalMediaAnalysisResult> {
  if (params.signal?.aborted) {
    throw new Error('Análise cancelada ou pausada pelo usuário.');
  }

  const env = getAdultDetectorEnvironment();
  if (!env.available) {
    throw new Error(env.reason);
  }

  if (!fs.existsSync(params.filePath)) {
    throw new Error(`Arquivo de origem inacessível: ${params.filePath}`);
  }

  const threshold = params.threshold ?? getAdultScoreThreshold();

  if (params.mediaType === 'photo') {
    const rgbFrame = await extractPhotoRgbFrame(params.filePath);
    const detections = await singletonSession.detectRgbFrame(rgbFrame);
    const evaluated = evaluateExplicitDetections(detections, threshold);
    return {
      status: evaluated.detected ? 'possivel_conteudo_adulto' : 'sem_sinal_detectado',
      score: evaluated.maxExplicitScore,
      lowConfidence: evaluated.lowConfidence,
      timestampsSec: [],
      framesAnalyzed: 1,
      modelVersion: NUDENET_MODEL_METADATA.version,
      detectedLabels: evaluated.explicitLabels,
    };
  }

  const durationSec = await probeVideoDurationSec(params.filePath);
  const sampleTimestamps = computeVideoSampleTimestamps(durationSec, Boolean(params.denseVideo));

  let framesAnalyzed = 0;
  let maxScore = 0;
  let anyLowConfidence = false;
  let anyDetected = false;
  const hitTimestamps = new Set<number>();
  const detectedLabels = new Set<string>();
  let lastFrameError: string | null = null;

  for (const ts of sampleTimestamps) {
    if (params.signal?.aborted) {
      throw new Error('Análise cancelada ou pausada pelo usuário.');
    }
    let rgbFrame: Buffer;
    try {
      rgbFrame = await extractVideoFrameAt(params.filePath, ts);
    } catch (err) {
      lastFrameError = err instanceof Error ? err.message : String(err);
      continue;
    }

    framesAnalyzed += 1;
    const detections = await singletonSession.detectRgbFrame(rgbFrame);
    const evaluated = evaluateExplicitDetections(detections, threshold);
    if (evaluated.maxExplicitScore > maxScore) {
      maxScore = evaluated.maxExplicitScore;
    }
    if (evaluated.detected) {
      anyDetected = true;
      hitTimestamps.add(Math.round(ts));
      if (evaluated.lowConfidence) {
        anyLowConfidence = true;
      }
      for (const lbl of evaluated.explicitLabels) {
        detectedLabels.add(lbl);
      }
    }
  }

  if (framesAnalyzed === 0) {
    throw new Error(
      `Vídeo sem quadros analisáveis (formato sem suporte, arquivo corrompido ou sem faixa de vídeo).${lastFrameError ? ` Detalhe: ${lastFrameError}` : ''}`,
    );
  }

  return {
    status: anyDetected ? 'possivel_conteudo_adulto' : 'sem_sinal_detectado',
    score: Number(maxScore.toFixed(4)),
    lowConfidence: anyDetected && (anyLowConfidence || maxScore < DEFAULT_LOW_CONFIDENCE_CUTOFF),
    timestampsSec: Array.from(hitTimestamps).sort((a, b) => a - b),
    framesAnalyzed,
    modelVersion: NUDENET_MODEL_METADATA.version,
    detectedLabels: Array.from(detectedLabels),
  };
}
