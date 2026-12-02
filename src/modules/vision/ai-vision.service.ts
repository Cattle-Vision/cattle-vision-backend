import { Injectable } from "@nestjs/common";
import { get } from "@vercel/blob";
import fs from "fs";
import os from "os";
import path from "path";
import type sharp from "sharp";

export interface NormalizedBox {
  cx: number;
  cy: number;
  w: number;
  h: number;
}

export interface RearDetectionResult {
  score: number;
  confidence: number;
  rawConfidence: number;
  lowQuality: boolean;
  source: "yolo-onnx" | "vision-analysis";
  rejectedReason?: "human-detected" | "non-bovine-detected";
  box?: NormalizedBox;
  feedback: string;
}

export interface AnalyzeRearOptions {
  /**
   * Quando `true` (preview em tempo real da câmera), evita o 2º recorte 68% para manter baixa
   * latência de resposta sem abrir mão da proteção anti-rosto/pessoa.
   */
  fastLive?: boolean;
}

interface NormalizedRgbImage {
  data: Buffer;
  width: number;
  height: number;
}

interface RectBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface GuardEvaluation {
  rejectedReason?: "human-detected" | "non-bovine-detected";
  feedback?: string;
  cappedScore?: number;
}

export interface IcsDetectionOutput {
  detected: boolean;
  score: number | null;
  classIndex: number | null;
  classLabel: string | null;
  confidence: number;
  box: NormalizedBox | null;
  contourPoints: Array<{ x: number; y: number }> | null;
  classProbabilities: Record<string, number> | null;
  modelVersion: string;
}

const ICS_INFERENCE_SIZE = 640;
const ICS_CLASS_LABELS = ["3.25", "3.5", "3.75", "4.0", "4.25"] as const;
const ICS_CLASS_SCORES = [3.25, 3.5, 3.75, 4.0, 4.25] as const;
const ICS_MODEL_VERSION = "yolo26m-ics-v1";
const DEFAULT_ICS_BLOB_URL =
  "https://zpzh2ryvhf5e0iyd.private.blob.vercel-storage.com/models/ics_yolo26m.onnx";

/**
 * Resolução nativa exportada no modelo `identifier.onnx` (imgsz=[512, 512]).
 * Usar 512x512 em vez de 640x640 elimina o distanciamento artificial de escala que
 * derrubava a confiança em bovinos reais e reduz ~36% dos pixels processados por frame.
 */
const TARGET_INFERENCE_SIZE = 512;
const COCO_INFERENCE_SIZE = 640;
const FACE_INPUT_WIDTH = 320;
const FACE_INPUT_HEIGHT = 240;
const MIN_BOX_DIM_PX = 20;

const COCO_NON_BOVINE_LABELS: Record<number, string> = {
  0: "pessoa",
  1: "bicicleta",
  2: "carro",
  3: "motocicleta",
  5: "ônibus",
  7: "caminhão",
  15: "gato",
  16: "cachorro",
  24: "mochila",
  26: "bolsa",
  28: "mala",
  39: "garrafa",
  41: "xícara",
  56: "cadeira",
  57: "sofá",
  58: "planta",
  59: "cama",
  60: "mesa",
  62: "tela/TV",
  63: "notebook",
  66: "teclado",
  67: "celular",
  73: "livro",
};

export class IcsModelUnavailableError extends Error {
  constructor(
    message = "A IA de avaliação de ICS ainda não está disponível neste ambiente (modelo ics_yolo26m.onnx ausente)."
  ) {
    super(message);
    this.name = "IcsModelUnavailableError";
  }
}

/**
 * Motor de Inferência IA ONNX para Enquadramento Anatômico da Garupa (`src/modules/vision/ai-vision.service.ts`).
 *
 * Responsabilidades:
 * - Executar `identifier.onnx` via `onnxruntime-node` na resolução nativa 512x512 com Letterbox.
 * - Materializar rotação EXIF antes de calcular dimensões/recortes para paridade 100% entre mobile e PC.
 * - Executar modelos auxiliares de guarda semântica (`version-RFB-320.onnx` para rostos humanos e
 *   `yolo11n.onnx` COCO para diferenciar pessoas/objetos de bovinos), bloqueando falsos positivos
 *   de rostos humanos (~90-96% no detector monoclasse `Back`) sem penalizar cenas de curral onde um
 *   tratador esteja próximo a um bovino real enquadrado na mira.
 * - Realizar segunda passada no recorte central (68%) quando o animal estiver distante fora do modo `fastLive`.
 */
@Injectable()
export class AiVisionService {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private session: any | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private faceSession: any | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private cocoSession: any | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private icsSession: any | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ortModule: any | null = null;
  private sessionLoadAttempted = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private modelInitPromise: Promise<{ session: any; ort: any } | null> | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private icsInitPromise: Promise<{ session: any; ort: any } | null> | null = null;
  private icsUnavailableUntil = 0;
  private sharpLoader: typeof sharp | null = null;
  /** Fila mutex para garantir inferência ONNX estritamente sequencial (1 imagem por vez). */
  private inferenceQueue: Promise<void> = Promise.resolve();

  private async getSharp(): Promise<typeof sharp> {
    if (!this.sharpLoader) {
      this.sharpLoader = (await import("sharp")).default;
    }
    return this.sharpLoader;
  }

  private enqueueInference<T>(task: () => Promise<T>): Promise<T> {
    const run = this.inferenceQueue.then(task, task);
    this.inferenceQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private resolveModelFile(filename: string): string | null {
    const candidates = [
      path.join(process.cwd(), filename),
      path.join(process.cwd(), "models", filename),
      path.join(process.cwd(), "public", filename),
      path.resolve(__dirname, filename),
      path.resolve(__dirname, "models", filename),
      path.resolve(__dirname, "../", filename),
      path.resolve(__dirname, "../models", filename),
      path.resolve(__dirname, "../../", filename),
      path.resolve(__dirname, "../../models", filename),
      path.resolve(__dirname, "../../../", filename),
      path.resolve(__dirname, "../../../models", filename),
      path.resolve(__dirname, "../../../../", filename),
      path.resolve(__dirname, "../../../../models", filename),
    ];

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      } catch {
        // ignora erro de acesso em caminhos inexistentes
      }
    }
    return null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async initModel(): Promise<{ session: any; ort: any } | null> {
    if (this.session && this.ortModule) {
      return { session: this.session, ort: this.ortModule };
    }
    if (this.sessionLoadAttempted && (!this.session || !this.ortModule)) {
      return null;
    }
    if (this.modelInitPromise) {
      return this.modelInitPromise;
    }

    this.modelInitPromise = (async () => {
      this.sessionLoadAttempted = true;

      const modelPath = this.resolveModelFile("identifier.onnx");
      if (!modelPath) {
        console.warn("[AI] Arquivo identifier.onnx não encontrado nos caminhos mapeados.");
        return null;
      }

      if (process.platform === "linux") {
        const candidateDirs = [
          path.resolve(process.cwd(), "node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
          path.resolve(__dirname, "../../../node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
          path.resolve(__dirname, "../../../../node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
        ];
        for (const dir of candidateDirs) {
          if (fs.existsSync(dir)) {
            const currentLd = process.env.LD_LIBRARY_PATH || "";
            if (!currentLd.includes(dir)) {
              process.env.LD_LIBRARY_PATH = currentLd ? `${dir}:${currentLd}` : dir;
            }
            break;
          }
        }
      }

      try {
        const ort = await import("onnxruntime-node");
        const sessionOptions = { logSeverityLevel: 3 as const };
        this.session = await ort.InferenceSession.create(modelPath, sessionOptions);
        this.ortModule = ort;

        // Carrega os guardas semânticos em paralelo sem bloquear o fallback se ausentes
        const facePath = this.resolveModelFile("version-RFB-320.onnx");
        const cocoPath = this.resolveModelFile("yolo11n.onnx");

        await Promise.all([
          facePath
            ? ort.InferenceSession.create(facePath, sessionOptions)
                .then((s) => {
                  this.faceSession = s;
                })
                .catch((err) => {
                  console.warn("[AI] Falha ao carregar UltraFace guard:", (err as Error).message);
                })
            : Promise.resolve(),
          cocoPath
            ? ort.InferenceSession.create(cocoPath, sessionOptions)
                .then((s) => {
                  this.cocoSession = s;
                })
                .catch((err) => {
                  console.warn("[AI] Falha ao carregar YOLO11n COCO guard:", (err as Error).message);
                })
            : Promise.resolve(),
        ]);

        console.log(
          `[AI] ONNX carregado (identifier=512px, faceGuard=${Boolean(this.faceSession)}, cocoGuard=${Boolean(this.cocoSession)}).`
        );
        return { session: this.session, ort };
      } catch (err) {
        console.warn(
          "[AI] Modelo ONNX nativo indisponível, ativando fallback óptico dinâmico:",
          (err as Error).message
        );
        return null;
      } finally {
        this.modelInitPromise = null;
      }
    })();

    return this.modelInitPromise;
  }

  private calibrateYoloScore(rawConf: number): number {
    if (!Number.isFinite(rawConf) || rawConf <= 0) return 0;
    if (rawConf >= 1.0) return 100;
    return Math.round(rawConf * 1000) / 10;
  }

  private buildFeedback(score: number, box?: NormalizedBox): string {
    if (box && score >= 15) {
      const leftEdge = box.cx - box.w / 2;
      const rightEdge = box.cx + box.w / 2;
      const topEdge = box.cy - box.h / 2;
      const bottomEdge = box.cy + box.h / 2;
      const touchesEdge =
        leftEdge < 0.015 || rightEdge > 0.985 || topEdge < 0.015 || bottomEdge > 0.985;

      if (score >= 70) {
        if (touchesEdge && (box.w > 0.85 || box.h > 0.85)) {
          return "Traseira detectada, mas próxima das bordas. Recue ligeiramente para preservar a anatomia.";
        }
        return "Enquadramento excelente! Traseira e garupa bovina identificadas com alta precisão pelo modelo.";
      }

      if (score >= 40) {
        if (box.cx < 0.3) return "Traseira reconhecida à esquerda — centralize o animal na mira.";
        if (box.cx > 0.7) return "Traseira reconhecida à direita — centralize o animal na mira.";
        if (touchesEdge && (box.w > 0.85 || box.h > 0.85)) {
          return "Traseira parcialmente nas bordas — recue meio passo para melhorar o foco.";
        }
        if (Math.max(box.w, box.h) < 0.24) {
          return "Traseira reconhecida ao fundo — aproxime para 1m a 1,5m.";
        }
        return "Enquadramento aceitável. Traseira bovina reconhecida pelo modelo.";
      }

      if (box.cx < 0.28 || box.cx > 0.72) {
        return "Animal fora do centro — alinhe a garupa no centro da mira.";
      }
      if (Math.max(box.w, box.h) < 0.22) {
        return "Traseira muito distante — aproxime (1m a 1,5m) para enquadrar a garupa.";
      }
    }

    if (score >= 70) {
      return "Enquadramento excelente! Traseira e garupa bovina identificadas com alta precisão pelo modelo.";
    }
    if (score >= 40) {
      return "Enquadramento aceitável. Traseira bovina reconhecida pelo modelo.";
    }
    return "Baixa confiança para traseira bovina. Aproxime (1m a 1,5m) e centralize a garupa.";
  }

  private async fallbackVisionScore(imageBuffer: Buffer): Promise<RearDetectionResult> {
    try {
      const sharpFn = await this.getSharp();
      const img = sharpFn(imageBuffer).rotate();
      const stats = await img.resize(320, 320, { fit: "cover" }).stats();

      const r = stats.channels[0];
      const g = stats.channels[1];
      const b = stats.channels[2];

      const meanLuma = 0.299 * r.mean + 0.587 * g.mean + 0.114 * b.mean;
      const avgStdDev = (r.stdev + g.stdev + b.stdev) / 3;

      let exposureFactor = 1.0;
      if (meanLuma < 40) exposureFactor = Math.max(0.2, meanLuma / 40);
      else if (meanLuma > 220) exposureFactor = Math.max(0.2, (255 - meanLuma) / 35);

      const contrastFactor = Math.min(1.0, Math.max(0.15, avgStdDev / 50));

      const { data: edgeData } = await img
        .resize(160, 160, { fit: "cover" })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

      let edgeSum = 0;
      for (let y = 1; y < 159; y++) {
        for (let x = 1; x < 159; x++) {
          const idx = y * 160 + x;
          const gx = Math.abs(edgeData[idx + 1] - edgeData[idx - 1]);
          const gy = Math.abs(edgeData[idx + 160] - edgeData[idx - 160]);
          edgeSum += gx + gy;
        }
      }
      const avgEdge = edgeSum / (158 * 158);
      const sharpnessFactor = Math.min(1.0, Math.max(0.1, avgEdge / 30));

      const combinedScore =
        (sharpnessFactor * 0.45 + contrastFactor * 0.35 + exposureFactor * 0.2) * 82;
      const score = Math.round(Math.max(12, Math.min(88, combinedScore)) * 10) / 10;

      return {
        score,
        confidence: score,
        rawConfidence: score / 100,
        lowQuality: score < 40,
        source: "vision-analysis",
        box: { cx: 0.5, cy: 0.52, w: 0.62, h: 0.72 },
        feedback: this.buildFeedback(score),
      };
    } catch {
      return {
        score: 0,
        confidence: 0,
        rawConfidence: 0,
        lowQuality: true,
        source: "vision-analysis",
        feedback: "Não foi possível analisar os pixels da imagem.",
      };
    }
  }

  private toRectBox(box: NormalizedBox): RectBox {
    return {
      x1: Math.max(0, box.cx - box.w / 2),
      y1: Math.max(0, box.cy - box.h / 2),
      x2: Math.min(1, box.cx + box.w / 2),
      y2: Math.min(1, box.cy + box.h / 2),
    };
  }

  /**
   * Calcula IoU e cobertura proporcional (`coverA` = fração da caixa `a` coberta por `b`).
   * Permite distinguir quando `identifier.onnx` detectou uma pessoa/rosto vs quando há apenas
   * um tratador em segundo plano atrás de uma vaca.
   */
  private computeOverlap(a: RectBox, b: RectBox): { iou: number; coverA: number } {
    const ix1 = Math.max(a.x1, b.x1);
    const iy1 = Math.max(a.y1, b.y1);
    const ix2 = Math.min(a.x2, b.x2);
    const iy2 = Math.min(a.y2, b.y2);
    const iw = Math.max(0, ix2 - ix1);
    const ih = Math.max(0, iy2 - iy1);
    const inter = iw * ih;
    if (inter <= 0) return { iou: 0, coverA: 0 };
    const areaA = Math.max(1e-6, (a.x2 - a.x1) * (a.y2 - a.y1));
    const areaB = Math.max(1e-6, (b.x2 - b.x1) * (b.y2 - b.y1));
    return {
      iou: inter / (areaA + areaB - inter),
      coverA: inter / areaA,
    };
  }

  private async prepareLetterboxTensor(
    rgb: NormalizedRgbImage,
    targetSize: number
  ): Promise<{
    float32Data: Float32Array;
    scaledW: number;
    scaledH: number;
    padX: number;
    padY: number;
  }> {
    const scale = Math.min(targetSize / rgb.width, targetSize / rgb.height);
    const scaledW = Math.round(rgb.width * scale);
    const scaledH = Math.round(rgb.height * scale);
    const padX = Math.floor((targetSize - scaledW) / 2);
    const padY = Math.floor((targetSize - scaledH) / 2);

    const sharpFn = await this.getSharp();
    const { data } = await sharpFn(rgb.data, {
      raw: { width: rgb.width, height: rgb.height, channels: 3 },
    })
      .resize(targetSize, targetSize, {
        fit: "contain",
        background: { r: 114, g: 114, b: 114 },
      })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const totalPixels = targetSize * targetSize;
    const float32Data = new Float32Array(totalPixels * 3);
    const inv255 = 1 / 255.0;
    const planeG = totalPixels;
    const planeB = totalPixels * 2;

    for (let i = 0; i < totalPixels; i++) {
      const base = i * 3;
      float32Data[i] = data[base] * inv255;
      float32Data[planeG + i] = data[base + 1] * inv255;
      float32Data[planeB + i] = data[base + 2] * inv255;
    }

    return { float32Data, scaledW, scaledH, padX, padY };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async runYoloOnNormalizedRgb(
    sess: any,
    ort: any,
    rgb: NormalizedRgbImage
  ): Promise<{
    score: number;
    rawConfidence: number;
    box: NormalizedBox;
  }> {
    const { float32Data, scaledW, scaledH, padX, padY } = await this.prepareLetterboxTensor(
      rgb,
      TARGET_INFERENCE_SIZE
    );

    const inputTensor = new ort.Tensor("float32", float32Data, [
      1,
      3,
      TARGET_INFERENCE_SIZE,
      TARGET_INFERENCE_SIZE,
    ]);
    const inputName = sess.inputNames?.[0] || "images";
    const results = await sess.run({ [inputName]: inputTensor });

    const outputName = sess.outputNames?.[0] || Object.keys(results)[0];
    const outputTensor = results[outputName];
    const outputData = outputTensor.data as Float32Array;
    const numAnchors = outputTensor.dims?.[2] || Math.floor(outputData.length / 5);

    let maxConf = 0;
    let bestIdx = -1;

    for (let i = 0; i < numAnchors; i++) {
      const score = outputData[4 * numAnchors + i];
      if (score <= maxConf) continue;

      const w = outputData[2 * numAnchors + i];
      const h = outputData[3 * numAnchors + i];
      if (!Number.isFinite(w) || !Number.isFinite(h)) continue;
      if (w < MIN_BOX_DIM_PX || h < MIN_BOX_DIM_PX) continue;

      maxConf = score;
      bestIdx = i;
    }

    if (bestIdx === -1) {
      return {
        score: 0,
        rawConfidence: 0,
        box: { cx: 0.5, cy: 0.5, w: 0, h: 0 },
      };
    }

    const calibratedScore = this.calibrateYoloScore(maxConf);
    const rawCx = outputData[0 * numAnchors + bestIdx] ?? TARGET_INFERENCE_SIZE / 2;
    const rawCy = outputData[1 * numAnchors + bestIdx] ?? TARGET_INFERENCE_SIZE / 2;
    const rawW = outputData[2 * numAnchors + bestIdx] ?? TARGET_INFERENCE_SIZE / 2;
    const rawH = outputData[3 * numAnchors + bestIdx] ?? TARGET_INFERENCE_SIZE / 2;

    const normCx = Math.max(0, Math.min(1, (rawCx - padX) / Math.max(1, scaledW)));
    const normCy = Math.max(0, Math.min(1, (rawCy - padY) / Math.max(1, scaledH)));
    const normW = Math.max(0, Math.min(1, rawW / Math.max(1, scaledW)));
    const normH = Math.max(0, Math.min(1, rawH / Math.max(1, scaledH)));

    return {
      score: calibratedScore,
      rawConfidence: maxConf,
      box: { cx: normCx, cy: normCy, w: normW, h: normH },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async runFaceGuard(ort: any, rgb: NormalizedRgbImage): Promise<{ score: number; box: RectBox | null }> {
    if (!this.faceSession) return { score: 0, box: null };

    try {
      const sharpFn = await this.getSharp();
    const { data } = await sharpFn(rgb.data, {
        raw: { width: rgb.width, height: rgb.height, channels: 3 },
      })
        .resize(FACE_INPUT_WIDTH, FACE_INPUT_HEIGHT, { fit: "fill" })
        .raw()
        .toBuffer({ resolveWithObject: true });

      const totalPixels = FACE_INPUT_WIDTH * FACE_INPUT_HEIGHT;
      const tensorData = new Float32Array(totalPixels * 3);
      const planeG = totalPixels;
      const planeB = totalPixels * 2;
      const inv128 = 1 / 128.0;

      for (let i = 0; i < totalPixels; i++) {
        const base = i * 3;
        tensorData[i] = (data[base] - 127.0) * inv128;
        tensorData[planeG + i] = (data[base + 1] - 127.0) * inv128;
        tensorData[planeB + i] = (data[base + 2] - 127.0) * inv128;
      }

      const inputName = this.faceSession.inputNames?.[0] || "input";
      const out = await this.faceSession.run({
        [inputName]: new ort.Tensor("float32", tensorData, [
          1,
          3,
          FACE_INPUT_HEIGHT,
          FACE_INPUT_WIDTH,
        ]),
      });

      const scoresTensor = out[this.faceSession.outputNames?.[0] || "scores"];
      const boxesTensor = out[this.faceSession.outputNames?.[1] || "boxes"];
      const numAnchors = scoresTensor.dims?.[1] || 0;
      const scoresData = scoresTensor.data as Float32Array;
      const boxesData = boxesTensor.data as Float32Array;

      let bestScore = 0;
      let bestBox: RectBox | null = null;
      for (let i = 0; i < numAnchors; i++) {
        const s = scoresData[i * 2 + 1];
        if (s > bestScore) {
          bestScore = s;
          bestBox = {
            x1: Math.max(0, boxesData[i * 4]),
            y1: Math.max(0, boxesData[i * 4 + 1]),
            x2: Math.min(1, boxesData[i * 4 + 2]),
            y2: Math.min(1, boxesData[i * 4 + 3]),
          };
        }
      }

      return { score: bestScore, box: bestBox };
    } catch (err) {
      console.warn("[AI] Erro no UltraFace guard:", (err as Error).message);
      return { score: 0, box: null };
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async runCocoGuard(
    ort: any,
    rgb: NormalizedRgbImage
  ): Promise<{
    personScore: number;
    personBox: RectBox | null;
    bovineScore: number;
    bovineBox: RectBox | null;
    otherScore: number;
    otherLabel: string | null;
  }> {
    if (!this.cocoSession) {
      return {
        personScore: 0,
        personBox: null,
        bovineScore: 0,
        bovineBox: null,
        otherScore: 0,
        otherLabel: null,
      };
    }

    try {
      const { float32Data, scaledW, scaledH, padX, padY } = await this.prepareLetterboxTensor(
        rgb,
        COCO_INFERENCE_SIZE
      );
      const inputName = this.cocoSession.inputNames?.[0] || "images";
      const out = await this.cocoSession.run({
        [inputName]: new ort.Tensor("float32", float32Data, [
          1,
          3,
          COCO_INFERENCE_SIZE,
          COCO_INFERENCE_SIZE,
        ]),
      });

      const outTensor = out[this.cocoSession.outputNames?.[0] || "output0"];
      const data = outTensor.data as Float32Array;
      const numAnchors = outTensor.dims?.[2] || 8400;
      const numClasses = (outTensor.dims?.[1] || 84) - 4;

      const decodeBox = (idx: number): RectBox => {
        const cx = (data[idx] - padX) / Math.max(1, scaledW);
        const cy = (data[numAnchors + idx] - padY) / Math.max(1, scaledH);
        const w = data[2 * numAnchors + idx] / Math.max(1, scaledW);
        const h = data[3 * numAnchors + idx] / Math.max(1, scaledH);
        return {
          x1: Math.max(0, cx - w / 2),
          y1: Math.max(0, cy - h / 2),
          x2: Math.min(1, cx + w / 2),
          y2: Math.min(1, cy + h / 2),
        };
      };

      let personScore = 0;
      let personBox: RectBox | null = null;
      let bovineScore = 0;
      let bovineBox: RectBox | null = null;
      let otherScore = 0;
      let otherCls = -1;

      for (let i = 0; i < numAnchors; i++) {
        const p = data[4 * numAnchors + i];
        if (p > personScore) {
          personScore = p;
          personBox = decodeBox(i);
        }

        // COCO: 19=cow; inclui 17=horse e 18=sheep porque enquadramento traseiro em close-up pode oscilar entre quadrúpedes grandes
        const q = Math.max(
          data[(4 + 19) * numAnchors + i],
          data[(4 + 17) * numAnchors + i],
          data[(4 + 18) * numAnchors + i]
        );
        if (q > bovineScore) {
          bovineScore = q;
          bovineBox = decodeBox(i);
        }

        for (const clsStr of Object.keys(COCO_NON_BOVINE_LABELS)) {
          const cls = Number(clsStr);
          if (cls === 0 || cls >= numClasses) continue;
          const sc = data[(4 + cls) * numAnchors + i];
          if (sc > otherScore) {
            otherScore = sc;
            otherCls = cls;
          }
        }
      }

      return {
        personScore,
        personBox,
        bovineScore,
        bovineBox,
        otherScore,
        otherLabel: otherCls >= 0 ? (COCO_NON_BOVINE_LABELS[otherCls] ?? null) : null,
      };
    } catch (err) {
      console.warn("[AI] Erro no YOLO11n COCO guard:", (err as Error).message);
      return {
        personScore: 0,
        personBox: null,
        bovineScore: 0,
        bovineBox: null,
        otherScore: 0,
        otherLabel: null,
      };
    }
  }

  private classifySemanticSignals(
    face: { score: number; box: RectBox | null },
    coco: {
      personScore: number;
      personBox: RectBox | null;
      bovineScore: number;
      bovineBox: RectBox | null;
      otherScore: number;
      otherLabel: string | null;
    },
    backScore: number,
    backBox: NormalizedBox
  ): GuardEvaluation {
    if (!this.faceSession && !this.cocoSession) {
      return {};
    }

    const hasStrongHuman = face.score >= 0.6 || coco.personScore >= 0.45;
    const hasBovineSignal = coco.bovineScore >= 0.25;

    if (hasStrongHuman && !hasBovineSignal) {
      return {
        rejectedReason: "human-detected",
        cappedScore: Math.min(backScore, 10),
        feedback: "Rosto ou pessoa detectada — enquadre apenas a traseira do bovino.",
      };
    }

    // Se houver pessoa + bovino na cena (tratador ao lado ou teste segurando imagem), valida se o alvo principal é o humano
    if (hasStrongHuman && hasBovineSignal && backBox.w > 0 && backBox.h > 0) {
      const backRect = this.toRectBox(backBox);
      const faceOverlap = face.box ? this.computeOverlap(backRect, face.box) : { iou: 0, coverA: 0 };
      const personOverlap = coco.personBox
        ? this.computeOverlap(backRect, coco.personBox)
        : { iou: 0, coverA: 0 };
      const bovineOverlap = coco.bovineBox
        ? this.computeOverlap(backRect, coco.bovineBox)
        : { iou: 0, coverA: 0 };

      const targetIsFace = face.score >= 0.6 && (faceOverlap.coverA >= 0.45 || faceOverlap.iou >= 0.25);
      const targetIsPersonNotCow =
        coco.personScore >= 0.45 && personOverlap.coverA >= 0.55 && bovineOverlap.coverA < 0.35;

      if (targetIsFace || targetIsPersonNotCow) {
        return {
          rejectedReason: "human-detected",
          cappedScore: Math.min(backScore, 12),
          feedback: "Rosto ou pessoa na mira — centralize apenas a traseira do bovino.",
        };
      }
    }

    if (!hasBovineSignal && coco.otherScore >= 0.52 && coco.otherLabel) {
      return {
        rejectedReason: "non-bovine-detected",
        cappedScore: Math.min(backScore, 14),
        feedback: `Objeto não bovino identificado (${coco.otherLabel}) — enquadre a traseira do animal.`,
      };
    }

    return {};
  }

  async analyzeRearImage(
    imageBuffer: Buffer,
    options?: AnalyzeRearOptions
  ): Promise<RearDetectionResult> {
    return this.enqueueInference(async () => {
      const loaded = await this.initModel();
      if (!loaded) {
        return this.fallbackVisionScore(imageBuffer);
      }

      const { session: sess, ort } = loaded;

      try {
        const sharpFn = await this.getSharp();
        const normalized = await sharpFn(imageBuffer)
          .rotate()
          .removeAlpha()
          .toColorspace("srgb")
          .raw()
          .toBuffer({ resolveWithObject: true });

        const origW = normalized.info.width;
        const origH = normalized.info.height;
        const baseRgb: NormalizedRgbImage = {
          data: normalized.data,
          width: origW,
          height: origH,
        };

        // Executa cada modelo ONNX sequencialmente para evitar contenção de threads nativas C++
        let best = await this.runYoloOnNormalizedRgb(sess, ort, baseRgb);
        const faceSignals = await this.runFaceGuard(ort, baseRgb);
        const cocoSignals = await this.runCocoGuard(ort, baseRgb);

      // Recorte central apenas quando fora do preview ao vivo e sem rejeição semântica óbvia
      const preliminaryGuard = this.classifySemanticSignals(
        faceSignals,
        cocoSignals,
        best.score,
        best.box
      );

      if (!preliminaryGuard.rejectedReason && !options?.fastLive && best.score < 45 && origW >= 400 && origH >= 400) {
        const cropW = Math.round(origW * 0.68);
        const cropH = Math.round(origH * 0.68);
        const cropLeft = Math.floor((origW - cropW) / 2);
        const cropTop = Math.floor((origH - cropH) / 2);

        const cropped = await sharpFn(normalized.data, {
          raw: { width: origW, height: origH, channels: 3 },
        })
          .extract({ left: cropLeft, top: cropTop, width: cropW, height: cropH })
          .raw()
          .toBuffer({ resolveWithObject: true });

        const cropBest = await this.runYoloOnNormalizedRgb(sess, ort, {
          data: cropped.data,
          width: cropped.info.width,
          height: cropped.info.height,
        });

        if (
          cropBest.rawConfidence > best.rawConfidence &&
          cropBest.box.w > 0 &&
          cropBest.box.h > 0
        ) {
          best = {
            score: cropBest.score,
            rawConfidence: cropBest.rawConfidence,
            box: {
              cx: Math.max(0, Math.min(1, (cropLeft + cropBest.box.cx * cropW) / origW)),
              cy: Math.max(0, Math.min(1, (cropTop + cropBest.box.cy * cropH) / origH)),
              w: Math.max(0, Math.min(1, (cropBest.box.w * cropW) / origW)),
              h: Math.max(0, Math.min(1, (cropBest.box.h * cropH) / origH)),
            },
          };
        }
      }

      const guard = this.classifySemanticSignals(faceSignals, cocoSignals, best.score, best.box);

      if (guard.rejectedReason) {
        const rejectedScore = Math.max(0, Math.round((guard.cappedScore ?? 10) * 10) / 10);
        return {
          score: rejectedScore,
          confidence: rejectedScore,
          rawConfidence: rejectedScore / 100,
          lowQuality: true,
          source: "yolo-onnx",
          rejectedReason: guard.rejectedReason,
          box: best.box,
          feedback: guard.feedback || "Imagem não corresponde à traseira de um bovino.",
        };
      }

      return {
        score: best.score,
        confidence: best.score,
        rawConfidence: best.rawConfidence,
        lowQuality: best.score < 40.0,
        source: "yolo-onnx",
        box: best.box,
        feedback: this.buildFeedback(best.score, best.box),
      };
      } catch (err) {
        console.error("[AI] Erro na inferência ONNX, usando fallback óptico dinâmico:", err);
        return this.fallbackVisionScore(imageBuffer);
      }
    });
  }

  hasLocalIcsModel(): boolean {
    if (this.icsSession) return true;
    const envPath = process.env.ICS_MODEL_PATH?.trim();
    const tmpPath = path.join(os.tmpdir(), "ics_yolo26m.onnx");
    const localCandidates = [
      ...(envPath ? [envPath] : []),
      this.resolveModelFile("ics_yolo26m.onnx"),
      tmpPath,
    ].filter((p): p is string => Boolean(p));

    for (const candidate of localCandidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).size > 1_000_000) {
          return true;
        }
      } catch {
        // segue para o próximo caminho
      }
    }
    return false;
  }

  isIcsConfiguredOrLoaded(): boolean {
    if (this.icsSession || this.hasLocalIcsModel()) return true;
    if (Date.now() < this.icsUnavailableUntil) return false;
    if (process.env.ICS_SERVICE_URL?.trim()) return true;
    if (process.env.ICS_MODEL_URL?.trim()) return true;
    if (process.env.BLOB_READ_WRITE_TOKEN?.trim()) return true;
    if (process.env.VERCEL_OIDC_TOKEN?.trim() && process.env.BLOB_STORE_ID?.trim()) return true;
    return false;
  }

  /**
   * Resolve ou baixa (para `/tmp/ics_yolo26m.onnx`) o modelo `YOLO26m` FP32 de ICS
   * armazenado no Vercel Private Blob, mantendo a função serverless enxuta (<250MB).
   */
  private async resolveOrDownloadIcsModelPath(): Promise<string | null> {
    const envPath = process.env.ICS_MODEL_PATH?.trim();
    const tmpPath = path.join(os.tmpdir(), "ics_yolo26m.onnx");
    const localCandidates = [
      ...(envPath ? [envPath] : []),
      this.resolveModelFile("ics_yolo26m.onnx"),
      tmpPath,
    ].filter((p): p is string => Boolean(p));

    for (const candidate of localCandidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).size > 1_000_000) {
          this.icsUnavailableUntil = 0;
          return candidate;
        }
      } catch {
        // segue para o próximo caminho
      }
    }

    const customModelUrl = process.env.ICS_MODEL_URL?.trim();
    const blobToken = process.env.BLOB_READ_WRITE_TOKEN?.trim();
    const hasOidcBlob =
      Boolean(process.env.VERCEL_OIDC_TOKEN?.trim()) &&
      Boolean(process.env.BLOB_STORE_ID?.trim());

    if (!customModelUrl && !blobToken && !hasOidcBlob) {
      this.icsUnavailableUntil = Date.now() + 60_000;
      return null;
    }

    const blobUrl = customModelUrl || DEFAULT_ICS_BLOB_URL;

    try {
      let modelBuffer: Buffer | null = null;

      if (blobToken || hasOidcBlob) {
        try {
          const blobRes = await get(blobUrl, {
            access: "private",
            ...(blobToken ? { token: blobToken } : {}),
          });
          if (blobRes && blobRes.statusCode === 200 && blobRes.stream) {
            const arr = await new Response(
              blobRes.stream as unknown as ReadableStream
            ).arrayBuffer();
            modelBuffer = Buffer.from(arr);
          }
        } catch (err) {
          console.warn("[ICS-AI] Falha ao ler Blob via SDK privado:", (err as Error).message);
        }
      }

      if (!modelBuffer && (customModelUrl || blobToken)) {
        const headers: Record<string, string> = {};
        if (blobToken) {
          headers.Authorization = `Bearer ${blobToken}`;
        }
        const res = await fetch(blobUrl, { headers });
        if (res.ok) {
          modelBuffer = Buffer.from(await res.arrayBuffer());
        }
      }

      if (modelBuffer && modelBuffer.byteLength > 1_000_000) {
        const tempWritePath = `${tmpPath}.${Date.now()}.tmp`;
        fs.writeFileSync(tempWritePath, modelBuffer);
        fs.renameSync(tempWritePath, tmpPath);
        this.icsUnavailableUntil = 0;
        console.log(
          `[ICS-AI] Modelo ics_yolo26m.onnx baixado e cacheado em ${tmpPath} (${Math.round(
            modelBuffer.byteLength / (1024 * 1024)
          )} MB).`
        );
        return tmpPath;
      }
    } catch (err) {
      console.error("[ICS-AI] Erro ao obter modelo ICS do Blob:", (err as Error).message);
    }

    this.icsUnavailableUntil = Date.now() + 60_000;
    return null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async initIcsModel(): Promise<{ session: any; ort: any } | null> {
    if (this.icsSession && this.ortModule) {
      return { session: this.icsSession, ort: this.ortModule };
    }
    if (this.icsInitPromise) {
      return this.icsInitPromise;
    }

    this.icsInitPromise = (async () => {
      if (process.platform === "linux") {
        const candidateDirs = [
          path.resolve(process.cwd(), "node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
          path.resolve(__dirname, "../../../node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
          path.resolve(__dirname, "../../../../node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
        ];
        for (const dir of candidateDirs) {
          if (fs.existsSync(dir)) {
            const currentLd = process.env.LD_LIBRARY_PATH || "";
            if (!currentLd.includes(dir)) {
              process.env.LD_LIBRARY_PATH = currentLd ? `${dir}:${currentLd}` : dir;
            }
            break;
          }
        }
      }

      const modelPath = await this.resolveOrDownloadIcsModelPath();
      if (!modelPath) {
        return null;
      }

      try {
        const ort = this.ortModule || (await import("onnxruntime-node"));
        this.ortModule = ort;
        this.icsSession = await ort.InferenceSession.create(modelPath, {
          logSeverityLevel: 3,
        });
        console.log("[ICS-AI] Sessão ONNX YOLO26m ICS inicializada com sucesso.");
        return { session: this.icsSession, ort };
      } catch (err) {
        console.error("[ICS-AI] Falha ao inicializar sessão ONNX ICS:", err);
        return null;
      } finally {
        this.icsInitPromise = null;
      }
    })();

    return this.icsInitPromise;
  }

  /**
   * Executa inferência do modelo `YOLO26m` (`[1, 3, 640, 640]` -> `[1, 9, 8400]`)
   * para classificar o ICS corporal (`3.25`, `3.5`, `3.75`, `4.0`, `4.25`) exclusivamente no backend.
   */
  async analyzeIcsImage(imageBuffer: Buffer): Promise<IcsDetectionOutput> {
    return this.enqueueInference(async () => {
      const loaded = await this.initIcsModel();
      if (!loaded) {
        throw new IcsModelUnavailableError();
      }

      const { session: sess, ort } = loaded;
      const sharpFn = await this.getSharp();
      const normalized = await sharpFn(imageBuffer)
        .rotate()
        .removeAlpha()
        .toColorspace("srgb")
        .raw()
        .toBuffer({ resolveWithObject: true });

      const baseRgb: NormalizedRgbImage = {
        data: normalized.data,
        width: normalized.info.width,
        height: normalized.info.height,
      };

      const { float32Data, scaledW, scaledH, padX, padY } =
        await this.prepareLetterboxTensor(baseRgb, ICS_INFERENCE_SIZE);

      const inputName = sess.inputNames?.[0] || "images";
      const results = await sess.run({
        [inputName]: new ort.Tensor("float32", float32Data, [
          1,
          3,
          ICS_INFERENCE_SIZE,
          ICS_INFERENCE_SIZE,
        ]),
      });

      const outputName = sess.outputNames?.[0] || Object.keys(results)[0];
      const outputTensor = results[outputName];
      const outputData = outputTensor.data as Float32Array;
      const numAnchors = outputTensor.dims?.[2] || Math.floor(outputData.length / 9);

      interface Candidate {
        idx: number;
        cls: number;
        conf: number;
        x1: number;
        y1: number;
        x2: number;
        y2: number;
        cx: number;
        cy: number;
        w: number;
        h: number;
      }

      const candidates: Candidate[] = [];
      for (let i = 0; i < numAnchors; i++) {
        let bestCls = 0;
        let bestConf = 0;
        for (let c = 0; c < ICS_CLASS_LABELS.length; c++) {
          const score = outputData[(4 + c) * numAnchors + i];
          if (score > bestConf) {
            bestConf = score;
            bestCls = c;
          }
        }
        if (bestConf < 0.15) continue;

        const cx = outputData[i];
        const cy = outputData[numAnchors + i];
        const w = outputData[2 * numAnchors + i];
        const h = outputData[3 * numAnchors + i];
        if (!Number.isFinite(w) || !Number.isFinite(h) || w < MIN_BOX_DIM_PX || h < MIN_BOX_DIM_PX) {
          continue;
        }

        candidates.push({
          idx: i,
          cls: bestCls,
          conf: bestConf,
          x1: cx - w / 2,
          y1: cy - h / 2,
          x2: cx + w / 2,
          y2: cy + h / 2,
          cx,
          cy,
          w,
          h,
        });
      }

      candidates.sort((a, b) => b.conf - a.conf);
      const kept: Candidate[] = [];
      for (const cand of candidates) {
        let suppressed = false;
        for (const k of kept) {
          const ix1 = Math.max(cand.x1, k.x1);
          const iy1 = Math.max(cand.y1, k.y1);
          const ix2 = Math.min(cand.x2, k.x2);
          const iy2 = Math.min(cand.y2, k.y2);
          const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
          const union =
            (cand.x2 - cand.x1) * (cand.y2 - cand.y1) +
            (k.x2 - k.x1) * (k.y2 - k.y1) -
            inter;
          if (union > 0 && inter / union > 0.45) {
            suppressed = true;
            break;
          }
        }
        if (!suppressed) {
          kept.push(cand);
          break; // Maior confiança pós-NMS representa o bovino principal enquadrado
        }
      }

      const winner = kept[0];
      if (!winner) {
        return {
          detected: false,
          score: null,
          classIndex: null,
          classLabel: null,
          confidence: 0,
          box: null,
          contourPoints: null,
          classProbabilities: null,
          modelVersion: ICS_MODEL_VERSION,
        };
      }

      const normCx = Math.max(0, Math.min(1, (winner.cx - padX) / Math.max(1, scaledW)));
      const normCy = Math.max(0, Math.min(1, (winner.cy - padY) / Math.max(1, scaledH)));
      const normW = Math.max(0, Math.min(1, winner.w / Math.max(1, scaledW)));
      const normH = Math.max(0, Math.min(1, winner.h / Math.max(1, scaledH)));

      const x1 = Math.max(0, Math.min(1, normCx - normW / 2));
      const y1 = Math.max(0, Math.min(1, normCy - normH / 2));
      const x2 = Math.max(0, Math.min(1, normCx + normW / 2));
      const y2 = Math.max(0, Math.min(1, normCy + normH / 2));

      const classProbabilities: Record<string, number> = {};
      for (let c = 0; c < ICS_CLASS_LABELS.length; c++) {
        classProbabilities[ICS_CLASS_LABELS[c]] =
          Math.round(outputData[(4 + c) * numAnchors + winner.idx] * 10000) / 10000;
      }

      return {
        detected: true,
        score: ICS_CLASS_SCORES[winner.cls],
        classIndex: winner.cls,
        classLabel: ICS_CLASS_LABELS[winner.cls],
        confidence: Math.round(winner.conf * 10000) / 10000,
        box: { cx: normCx, cy: normCy, w: normW, h: normH },
        contourPoints: [
          { x: x1, y: y1 },
          { x: x2, y: y1 },
          { x: x2, y: y2 },
          { x: x1, y: y2 },
        ],
        classProbabilities,
        modelVersion: ICS_MODEL_VERSION,
      };
    });
  }
}
