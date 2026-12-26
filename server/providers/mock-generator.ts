import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ImageGenerationRequest } from './image-request.ts';
import type { MediaGenerationResult } from './store.ts';
import type { VideoGenerationRequest } from './video-request.ts';

const execFileAsync = promisify(execFile);

const FONT_CANDIDATES = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/PingFang.ttc',
  'C:\\Windows\\Fonts\\msyh.ttc',
];

const PALETTE = [
  '0x1e293b', // slate
  '0x1f2937', // gray
  '0x1e1b4b', // indigo
  '0x172554', // navy
  '0x134e4a', // teal
  '0x3b0764', // plum
  '0x3f1d2e', // burgundy
  '0x27272a', // zinc
];

export function isMockGeneratorEnabled(model?: string, providerId?: string): boolean {
  if (process.env.OPENTV_MOCK_GENERATOR === '1' || process.env.OPENTV_MOCK_GENERATOR === 'true') {
    return true;
  }
  const m = (model ?? '').trim().toLowerCase();
  const p = (providerId ?? '').trim().toLowerCase();
  return p === 'mock' || m.startsWith('mock/') || m.startsWith('mock:');
}

function findFontFile(): string | undefined {
  return FONT_CANDIDATES.find(candidate => existsSync(candidate));
}

function dimensionsForAspect(aspectRatio?: string): { width: number; height: number } {
  switch ((aspectRatio ?? '').trim()) {
    case '16:9':
      return { width: 960, height: 540 };
    case '1:1':
      return { width: 720, height: 720 };
    case '3:4':
      return { width: 600, height: 800 };
    case '4:3':
      return { width: 800, height: 600 };
    case '21:9':
      return { width: 1008, height: 432 };
    case '9:16':
    default:
      return { width: 540, height: 960 };
  }
}

function pickBackgroundColor(seedText: string): string {
  const hash = createHash('sha256').update(seedText || 'mock').digest();
  return PALETTE[hash[0] % PALETTE.length];
}

function wrapTextLines(input: string, maxUnitsPerLine: number, maxLines: number): string[] {
  const normalized = (input || '(empty prompt)').replace(/\r\n/g, '\n').trim();
  const lines: string[] = [];

  for (const rawLine of normalized.split('\n')) {
    let current = '';
    let units = 0;
    for (const ch of rawLine) {
      // Rough visual width: CJK characters take ~1.9 units, ASCII takes ~1 unit.
      const w = /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 1.9 : 1;
      if (units + w > maxUnitsPerLine && current.length > 0) {
        lines.push(current);
        current = ch;
        units = w;
        if (lines.length >= maxLines) break;
      } else {
        current += ch;
        units += w;
      }
    }
    if (lines.length >= maxLines) break;
    if (current.length > 0) lines.push(current);
  }

  if (lines.length > maxLines) {
    lines.length = maxLines;
  }
  return lines;
}

function escapeFilterValue(value: string): string {
  return value.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "\\'");
}

function formatMetaTimestamp(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export async function generateMockImage(req: ImageGenerationRequest): Promise<MediaGenerationResult> {
  req.signal?.throwIfAborted();
  const { width, height } = dimensionsForAspect(req.aspectRatio);
  const bg = pickBackgroundColor(req.prompt);
  const refCount = (req.referenceImages?.length ?? 0) + (req.consistencyImagePaths?.length ?? 0);
  const fontFile = findFontFile();

  const maxUnits = width >= 800 ? 44 : 24;
  const maxLines = height >= 800 ? 18 : 10;
  const headerLine = `[MOCK IMAGE] ${req.aspectRatio ?? '9:16'} | 参考图: ${refCount}`;
  const bodyText = wrapTextLines(req.prompt, maxUnits, maxLines).join('\n');
  const footerLine = `${req.model || 'mock/image'} · ${formatMetaTimestamp()}`;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-mock-img-'));
  try {
    const headerPath = path.join(tmpDir, 'header.txt');
    const bodyPath = path.join(tmpDir, 'body.txt');
    const footerPath = path.join(tmpDir, 'footer.txt');
    const outPath = path.join(tmpDir, 'output.png');

    await Promise.all([
      writeFile(headerPath, headerLine, 'utf8'),
      writeFile(bodyPath, bodyText, 'utf8'),
      writeFile(footerPath, footerLine, 'utf8'),
    ]);

    const fontOpt = fontFile ? `fontfile='${escapeFilterValue(fontFile)}':` : '';
    const borderMargin = 20;
    const filters = [
      `drawbox=x=${borderMargin}:y=${borderMargin}:w=${width - borderMargin * 2}:h=${height - borderMargin * 2}:color=0x38bdf8@0.55:t=2`,
      `drawbox=x=${borderMargin}:y=${borderMargin}:w=${width - borderMargin * 2}:h=64:color=0x0f172a@0.72:t=fill`,
      `drawtext=${fontOpt}textfile='${escapeFilterValue(headerPath)}':fontcolor=0x38bdf8:fontsize=22:x=40:y=42`,
      `drawtext=${fontOpt}textfile='${escapeFilterValue(bodyPath)}':fontcolor=0xf8fafc:fontsize=${width >= 800 ? 28 : 26}:line_spacing=12:x=40:y=120`,
      `drawbox=x=${borderMargin}:y=${height - 72}:w=${width - borderMargin * 2}:h=52:color=0x0f172a@0.72:t=fill`,
      `drawtext=${fontOpt}textfile='${escapeFilterValue(footerPath)}':fontcolor=0x94a3b8:fontsize=16:x=40:y=${height - 54}`,
    ];

    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=${bg}:s=${width}x${height}:d=1`,
      '-vf', filters.join(','),
      '-frames:v', '1',
      outPath,
    ]);

    const buffer = await readFile(outPath);
    return {
      modelId: req.model || 'mock/image',
      providerId: 'mock',
      predictionId: `mock-img-${randomUUID().slice(0, 8)}`,
      estimatedCostUsd: 0,
      outputs: [
        {
          buffer,
          mimeType: 'image/png',
          filename: `mock-image-${randomUUID().slice(0, 8)}.png`,
        },
      ],
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function generateMockVideo(req: VideoGenerationRequest): Promise<MediaGenerationResult> {
  req.signal?.throwIfAborted();
  const { width, height } = dimensionsForAspect(req.aspectRatio);
  const durationSec = Math.max(1, Math.min(15, Math.round((req.duration ?? 3) * 10) / 10));
  const bg = pickBackgroundColor(req.prompt);
  const refCount = req.referenceImages?.length ?? 0;
  const hasFirst = req.image ? '有' : '无';
  const hasLast = req.lastImage ? '有' : '无';
  const fontFile = findFontFile();

  const maxUnits = width >= 800 ? 44 : 24;
  const maxLines = height >= 800 ? 15 : 8;
  const headerLine = `[MOCK VIDEO] ${durationSec.toFixed(1)}s | 首帧:${hasFirst} 尾帧:${hasLast} | 参考图:${refCount}`;
  const bodyText = wrapTextLines(req.prompt, maxUnits, maxLines).join('\n');
  const footerLine = `${req.model || 'mock/video'} · ${req.aspectRatio ?? '9:16'}`;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-mock-vid-'));
  try {
    const headerPath = path.join(tmpDir, 'header.txt');
    const bodyPath = path.join(tmpDir, 'body.txt');
    const footerPath = path.join(tmpDir, 'footer.txt');
    const outPath = path.join(tmpDir, 'output.mp4');

    await Promise.all([
      writeFile(headerPath, headerLine, 'utf8'),
      writeFile(bodyPath, bodyText, 'utf8'),
      writeFile(footerPath, footerLine, 'utf8'),
    ]);

    const fontOpt = fontFile ? `fontfile='${escapeFilterValue(fontFile)}':` : '';
    const borderMargin = 20;
    const barWidth = width - borderMargin * 2 - 40;
    const filters = [
      `drawbox=x=${borderMargin}:y=${borderMargin}:w=${width - borderMargin * 2}:h=${height - borderMargin * 2}:color=0xa78bfa@0.65:t=2`,
      `drawbox=x=${borderMargin}:y=${borderMargin}:w=${width - borderMargin * 2}:h=64:color=0x0f172a@0.75:t=fill`,
      `drawtext=${fontOpt}textfile='${escapeFilterValue(headerPath)}':fontcolor=0xc4b5fd:fontsize=20:x=36:y=42`,
      `drawtext=${fontOpt}textfile='${escapeFilterValue(bodyPath)}':fontcolor=0xf8fafc:fontsize=${width >= 800 ? 28 : 25}:line_spacing=12:x=40:y=120`,
      // Animated progress track + live timestamp
      `drawbox=x=${borderMargin + 20}:y=${height - 104}:w=${barWidth}:h=12:color=0x334155@0.9:t=fill`,
      `drawbox=x=${borderMargin + 20}:y=${height - 104}:w='max(4\\,${barWidth}*t/${durationSec})':h=12:color=0xa78bfa@1:t=fill`,
      `drawbox=x=${borderMargin}:y=${height - 72}:w=${width - borderMargin * 2}:h=52:color=0x0f172a@0.75:t=fill`,
      `drawtext=${fontOpt}textfile='${escapeFilterValue(footerPath)}':fontcolor=0x94a3b8:fontsize=16:x=36:y=${height - 54}`,
      `drawtext=${fontOpt}text='%{pts\\:flt}s / ${durationSec.toFixed(1)}s':fontcolor=0xe2e8f0:fontsize=16:x=${width - 170}:y=${height - 54}`,
    ];

    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=${bg}:s=${width}x${height}:r=24:d=${durationSec}`,
      '-vf', filters.join(','),
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outPath,
    ]);

    const buffer = await readFile(outPath);
    return {
      modelId: req.model || 'mock/video',
      providerId: 'mock',
      predictionId: `mock-vid-${randomUUID().slice(0, 8)}`,
      estimatedCostUsd: 0,
      outputs: [
        {
          buffer,
          mimeType: 'video/mp4',
          filename: `mock-video-${randomUUID().slice(0, 8)}.mp4`,
        },
      ],
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}
