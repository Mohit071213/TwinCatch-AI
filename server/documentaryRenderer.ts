import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AmbientMusicMood,
  ColorGradePreset,
  DocumentaryCaptionStyle,
  DocumentaryScenePlan,
} from '../src/types.ts';
import { validateVideoFileWithFfprobe } from './footageProviders.ts';

const execFileAsync = promisify(execFile);

export interface DocumentaryQualityReport {
  passed: boolean;
  hasVideoStream: boolean;
  hasAudioStream: boolean;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  nonBlackChecked: boolean;
  notes: string;
}

export function getTargetDimensions(aspectRatio: '9:16' | '16:9' | '1:1'): {
  width: number;
  height: number;
} {
  if (aspectRatio === '16:9') return { width: 1920, height: 1080 };
  if (aspectRatio === '1:1') return { width: 1080, height: 1080 };
  return { width: 1080, height: 1920 };
}

function colorGradeFilterForPreset(preset: ColorGradePreset = 'teal_amber_cinema'): string {
  switch (preset) {
    case 'warm_editorial':
      return 'eq=contrast=1.06:saturation=1.08:brightness=0.01,colorbalance=rs=0.03:gs=0.01:bs=-0.03';
    case 'kodak_soft':
      return 'eq=contrast=1.04:saturation=1.05:brightness=0.02,colorbalance=rs=0.02:gs=0.02:bs=-0.02';
    case 'noir_contrast':
      return 'eq=contrast=1.18:saturation=0.55:brightness=-0.02';
    case 'vibrant_creator':
      return 'eq=contrast=1.08:saturation=1.22:brightness=0.01';
    case 'teal_amber_cinema':
    default:
      return 'eq=contrast=1.07:saturation=1.09:brightness=0.0,colorbalance=rs=0.02:gs=-0.01:bs=-0.02:rm=0.02:bm=0.03';
  }
}

function escapeAssFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function formatAssTimestamp(secRaw: number): string {
  const sec = Math.max(0, secRaw);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.min(99, Math.round((sec - Math.floor(sec)) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export function buildDocumentaryAssSubtitles(params: {
  scenes: Array<Pick<DocumentaryScenePlan, 'narrationText' | 'startSec' | 'endSec'>>;
  aspectRatio: '9:16' | '16:9' | '1:1';
  captionStyle?: DocumentaryCaptionStyle;
}): string {
  const { width, height } = getTargetDimensions(params.aspectRatio);
  const hasDevanagari = params.scenes.some((s) => /[\u0900-\u097F]/.test(s.narrationText));
  const fontName = hasDevanagari ? 'Noto Sans Devanagari' : 'Noto Sans';

  const style = params.captionStyle || 'ass_word_highlight';
  const fontSize =
    params.aspectRatio === '9:16'
      ? style === 'clean_minimal'
        ? 54
        : 60
      : params.aspectRatio === '16:9'
        ? 52
        : 54;
  const marginV =
    params.aspectRatio === '9:16' ? 320 : params.aspectRatio === '16:9' ? 88 : 115;
  const marginSide = params.aspectRatio === '16:9' ? 140 : 72;

  // ASS BGR color format: &HAABBGGRR
  // Highlighted gold-amber: #FFD166 -> &H0066D1FF
  // Crisp ivory white: #F6F3EC -> &H00ECF3F6
  const primaryCol = style === 'clean_minimal' ? '&H00ECF3F6' : '&H0066D1FF';
  const secondaryCol = '&H00ECF3F6';
  const outlineCol = '&H00141412';
  const backCol = style === 'editorial_lower_third' ? '&HCC17191A' : '&H90141412';
  const borderStyle = style === 'editorial_lower_third' ? 3 : 1;

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: DocCap,${fontName},${fontSize},${primaryCol},${secondaryCol},${outlineCol},${backCol},-1,0,0,0,100,100,0,0,${borderStyle},3.2,1.6,2,${marginSide},${marginSide},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events: string[] = [];
  const wordsPerWindow = params.aspectRatio === '9:16' ? 5 : 7;

  for (const scene of params.scenes) {
    const words = escapeAssText(scene.narrationText).split(/\s+/).filter(Boolean);
    if (!words.length) continue;

    const totalDur = Math.max(0.6, scene.endSec - scene.startSec);
    const groups: string[][] = [];
    for (let i = 0; i < words.length; i += wordsPerWindow) {
      groups.push(words.slice(i, i + wordsPerWindow));
    }

    const totalWords = words.length;
    let cursorSec = scene.startSec;
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const grp = groups[gIdx];
      const isLastGroup = gIdx === groups.length - 1;
      const grpDur = isLastGroup
        ? Math.max(0.35, scene.endSec - cursorSec)
        : Math.max(0.35, (grp.length / totalWords) * totalDur);
      const grpEnd = isLastGroup ? scene.endSec : Math.min(scene.endSec, cursorSec + grpDur);

      if (style === 'ass_word_highlight') {
        const totalCs = Math.max(12, Math.round((grpEnd - cursorSec) * 100));
        const charWeights = grp.map((w) => Math.max(2, w.length));
        const sumChars = charWeights.reduce((a, b) => a + b, 0);
        let usedCs = 0;
        const kParts = grp.map((w, wIdx) => {
          const isLastWord = wIdx === grp.length - 1;
          const cs = isLastWord
            ? Math.max(8, totalCs - usedCs)
            : Math.max(8, Math.round((charWeights[wIdx] / sumChars) * totalCs));
          usedCs += cs;
          return `{\\kf${cs}}${w}`;
        });
        events.push(
          `Dialogue: 0,${formatAssTimestamp(cursorSec)},${formatAssTimestamp(grpEnd)},DocCap,,0,0,0,,${kParts.join(' ')}`
        );
      } else {
        events.push(
          `Dialogue: 0,${formatAssTimestamp(cursorSec)},${formatAssTimestamp(grpEnd)},DocCap,,0,0,0,,${grp.join(' ')}`
        );
      }

      cursorSec = grpEnd;
    }
  }

  return header + events.join('\n') + '\n';
}

export async function synthesizeLocalAmbientBedWav(params: {
  mood: Exclude<AmbientMusicMood, 'off'>;
  durationSec: number;
  outputWavPath: string;
}): Promise<void> {
  await fs.mkdir(path.dirname(params.outputWavPath), { recursive: true });
  const dur = Math.max(5, Math.min(180, Math.ceil(params.durationSec || 32)));

  let expr = '';
  if (params.mood === 'tech_pulse') {
    expr =
      '0.045*sin(2*PI*110*t)*(0.55+0.45*sin(2*PI*2*t))+0.03*sin(2*PI*165*t)*(0.5+0.5*sin(2*PI*4*t))+0.02*sin(2*PI*220*t)*(0.5+0.5*sin(2*PI*t/2))';
  } else if (params.mood === 'minimal_acoustic') {
    expr =
      '0.045*sin(2*PI*146.83*t)*(0.6+0.4*sin(2*PI*t/3.2))+0.035*sin(2*PI*220*t)*(0.55+0.45*sin(2*PI*t/2.4))+0.02*sin(2*PI*293.66*t)*(0.5+0.5*sin(2*PI*t/4.1))';
  } else {
    // warm_investigative
    expr =
      '0.05*sin(2*PI*98*t)*(0.6+0.4*sin(2*PI*t/3.5))+0.035*sin(2*PI*146.83*t)*(0.55+0.45*sin(2*PI*t/2.8))+0.022*sin(2*PI*196*t)*(0.5+0.5*sin(2*PI*t/4.5))';
  }

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `aevalsrc=${expr}:s=48000:c=stereo:d=${dur}`,
      '-af',
      `lowpass=f=1400,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(1, dur - 1.5)}:d=1.5`,
      '-c:a',
      'pcm_s16le',
      params.outputWavPath,
    ],
    { timeout: 20000 }
  );
}

async function prepareNormalizedSceneSegment(params: {
  scene: DocumentaryScenePlan;
  clipDiskPath?: string;
  clipDurationSec?: number;
  portraitDiskPath?: string;
  presenterIsVideo?: boolean;
  aspectRatio: '9:16' | '16:9' | '1:1';
  colorGrade: ColorGradePreset;
  targetSegDurationSec: number;
  outputSegmentPath: string;
}): Promise<{ usedFallback: boolean }> {
  const { width, height } = getTargetDimensions(params.aspectRatio);
  const segDur = Math.max(1.2, Number(params.targetSegDurationSec.toFixed(2)));
  const grade = colorGradeFilterForPreset(params.colorGrade);

  const hasValidVideo = Boolean(params.clipDiskPath);
  const hasAvatarPip = Boolean(params.scene.includeAvatar && params.portraitDiskPath);

  const args: string[] = ['-y', '-threads', '1'];

  if (hasValidVideo && params.clipDiskPath) {
    const clipDur = params.clipDurationSec || 5;
    if (clipDur < segDur + 0.15) {
      args.push('-stream_loop', '-1');
    } else {
      const maxOffset = Math.max(0, clipDur - segDur - 0.2);
      const offset = Number(Math.min(maxOffset, ((params.scene.sceneIndex || 0) % 3) * 0.6).toFixed(2));
      if (offset > 0.1) args.push('-ss', String(offset));
      args.push('-t', String((segDur + 0.25).toFixed(2)));
    }
    args.push('-i', params.clipDiskPath);
  } else {
    // Controlled moving documentary fallback texture (never a dead static image)
    const palettes = [
      ['0x101824', '0x1e2f3d'],
      ['0x1b1a17', '0x2d2821'],
      ['0x12211d', '0x233830'],
      ['0x1f1826', '0x33273d'],
    ];
    const pal = palettes[(params.scene.sceneIndex || 0) % palettes.length];
    const gW = Math.max(180, Math.round(width / 4 / 2) * 2);
    const gH = Math.max(180, Math.round(height / 4 / 2) * 2);
    args.push(
      '-f',
      'lavfi',
      '-t',
      String(segDur),
      '-i',
      `gradients=s=${gW}x${gH}:r=30:c0=${pal[0]}:c1=${pal[1]}:speed=0.04`
    );
  }

  if (hasAvatarPip && params.portraitDiskPath) {
    if (params.presenterIsVideo) {
      args.push('-stream_loop', '-1', '-i', params.portraitDiskPath);
    } else {
      args.push('-loop', '1', '-i', params.portraitDiskPath);
    }
  }

  const tr = params.scene.transitionType || 'cut';
  const fadeSuffix =
    tr === 'fade'
      ? `,fade=t=in:st=0:d=0.16`
      : tr === 'dissolve'
        ? `,fade=t=in:st=0:d=0.10`
        : '';

  // Run colorbalance/grade & fade BEFORE upscaling to Full-HD 1080p so RGB conversion runs on <=540p/270p frames (6-9x faster)
  const gradeW = Math.max(360, Math.round((width * 0.5) / 2) * 2);
  const gradeH = Math.max(360, Math.round((height * 0.5) / 2) * 2);
  const baseChain = hasValidVideo
    ? `[0:v]scale=${gradeW}:${gradeH}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${gradeW}:${gradeH},fps=30,${grade}${fadeSuffix},scale=${width}:${height}:flags=fast_bilinear,setsar=1`
    : `[0:v]fps=30,${grade}${fadeSuffix},scale=${width}:${height}:flags=fast_bilinear,setsar=1`;

  let filterComplex = '';
  if (hasAvatarPip) {
    const pipW = params.aspectRatio === '16:9' ? 280 : 240;
    const pipH = params.aspectRatio === '16:9' ? 280 : 280;
    const marginX = params.aspectRatio === '16:9' ? 48 : 36;
    const marginY = params.aspectRatio === '9:16' ? 440 : 120;
    filterComplex =
      `${baseChain}[bg];` +
      `[1:v]scale=${pipW}:${pipH}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${pipW}:${pipH},setsar=1,format=rgba,pad=${pipW + 8}:${pipH + 8}:4:4:color=#D8B36A@0.9[pip];` +
      `[bg][pip]overlay=W-w-${marginX}:H-h-${marginY}:shortest=1,format=yuv420p[vout]`;
  } else {
    filterComplex = `${baseChain},format=yuv420p[vout]`;
  }

  args.push(
    '-t',
    String(segDur),
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '21',
    '-r',
    '30',
    '-video_track_timescale',
    '15360',
    params.outputSegmentPath
  );

  await execFileAsync('ffmpeg', args, { timeout: 60000 });
  return { usedFallback: !hasValidVideo };
}

async function concatSegmentsWithSmoothTransitions(params: {
  segmentPaths: string[];
  segmentDurations: number[];
  transitions: Array<'cut' | 'dissolve' | 'fade'>;
  workDir: string;
  outputVideoPath: string;
}): Promise<void> {
  if (params.segmentPaths.length === 1) {
    await fs.copyFile(params.segmentPaths[0], params.outputVideoPath);
    return;
  }

  // Uniformly normalized H.264/yuv420p/30fps segments join instantaneously via stream-copy concat
  // (avoids opening 8-22 parallel Full-HD decoders in a single heavy xfade filter graph).
  const concatListPath = path.join(params.workDir, 'concat.txt');
  const lines = params.segmentPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
  await fs.writeFile(concatListPath, lines);
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatListPath,
      '-c',
      'copy',
      '-avoid_negative_ts',
      'make_zero',
      params.outputVideoPath,
    ],
    { timeout: 30000 }
  );
}

export async function validateRenderedDocumentaryMp4(params: {
  videoPath: string;
  expectAudio: boolean;
  expectedAspectRatio: '9:16' | '16:9' | '1:1';
  minDurationSec?: number;
}): Promise<DocumentaryQualityReport> {
  const target = getTargetDimensions(params.expectedAspectRatio);
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height,r_frame_rate:format=duration',
        '-of',
        'json',
        params.videoPath,
      ],
      { timeout: 10000 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{ codec_type?: string; width?: number; height?: number; r_frame_rate?: string }>;
      format?: { duration?: string };
    };
    const vStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const aStream = parsed.streams?.find((s) => s.codec_type === 'audio');
    const hasVideoStream = Boolean(vStream?.width && vStream?.height);
    const hasAudioStream = Boolean(aStream);
    const width = vStream?.width || 0;
    const height = vStream?.height || 0;
    const durationSec = Number.parseFloat(parsed.format?.duration || '0') || 0;

    let fps = 0;
    if (vStream?.r_frame_rate && vStream.r_frame_rate.includes('/')) {
      const [n, d] = vStream.r_frame_rate.split('/').map(Number);
      if (d > 0) fps = Number((n / d).toFixed(2));
    }

    // Fast 2fps downscaled black-frame verification across full duration
    let nonBlackChecked = false;
    let blackWarning = '';
    try {
      const { stderr } = await execFileAsync(
        'ffmpeg',
        [
          '-threads',
          '2',
          '-i',
          params.videoPath,
          '-vf',
          'fps=2,scale=320:-2,blackdetect=d=2.0:pix_th=0.08',
          '-an',
          '-f',
          'null',
          '-',
        ],
        { timeout: 12000 }
      );
      nonBlackChecked = true;
      const matches = stderr.match(/black_duration:([0-9.]+)/g) || [];
      const maxBlack = matches.reduce((mx, m) => Math.max(mx, Number(m.split(':')[1]) || 0), 0);
      if (maxBlack > Math.max(3, durationSec * 0.45)) {
        blackWarning = `Detected extended black interval (${maxBlack.toFixed(1)}s).`;
      }
    } catch {
      nonBlackChecked = false;
    }

    const minDur = params.minDurationSec ?? 4;
    const passed =
      hasVideoStream &&
      (!params.expectAudio || hasAudioStream) &&
      width === target.width &&
      height === target.height &&
      durationSec >= minDur &&
      fps >= 24 &&
      !blackWarning;

    const notes = passed
      ? `Verified ${width}x${height} @ ${fps}fps, ${durationSec.toFixed(1)}s${hasAudioStream ? ' with audio' : ''}.`
      : blackWarning ||
        `Validation mismatch (video=${hasVideoStream}, audio=${hasAudioStream}, ${width}x${height}, ${durationSec.toFixed(1)}s).`;

    return {
      passed,
      hasVideoStream,
      hasAudioStream,
      width,
      height,
      durationSec: Number(durationSec.toFixed(2)),
      fps,
      nonBlackChecked,
      notes,
    };
  } catch (err: any) {
    return {
      passed: false,
      hasVideoStream: false,
      hasAudioStream: false,
      width: 0,
      height: 0,
      durationSec: 0,
      fps: 0,
      nonBlackChecked: false,
      notes: err?.message || 'Quality verification failed.',
    };
  }
}

export async function renderDocumentaryVideoFFmpeg(params: {
  scenes: DocumentaryScenePlan[];
  clipDiskPaths: Array<string | undefined>;
  clipDurationsSec?: Array<number | undefined>;
  portraitDiskPath?: string;
  presenterIsVideo?: boolean;
  audioPath?: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  colorGrade?: ColorGradePreset;
  subtitlesEnabled: boolean;
  captionStyle?: DocumentaryCaptionStyle;
  musicMood?: AmbientMusicMood;
  aiDisclosureWatermark: boolean;
  watermarkText?: string;
  outputVideoPath: string;
  outputThumbPath: string;
  onStage?: (
    stage: 'assembling_video' | 'generating_captions' | 'mixing_audio' | 'encoding_mp4' | 'validating_output',
    detail: string,
    pctOverride?: number
  ) => void;
}): Promise<{
  durationSec: number;
  fallbackSceneCount: number;
  realFootageSceneCount: number;
  quality: DocumentaryQualityReport;
}> {
  const workDir = path.join(
    path.dirname(params.outputVideoPath),
    `doc_work_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  );
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(path.dirname(params.outputVideoPath), { recursive: true });
  await fs.mkdir(path.dirname(params.outputThumbPath), { recursive: true });

  try {
    params.onStage?.('assembling_video', `Preparing ${params.scenes.length} documentary scenes`, 57);

    const count = params.scenes.length;
    const segmentPaths = new Array<string>(count);
    const segmentDurations = new Array<number>(count);
    const transitions = new Array<'cut' | 'dissolve' | 'fade'>(count);
    let fallbackSceneCount = 0;
    let completedCount = 0;

    let nextIdx = 0;
    const workerCount = Math.min(2, Math.max(1, count));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= count) break;

          const scene = params.scenes[i];
          const tr = scene.transitionType || 'cut';
          const targetSegDur = Math.max(1.4, scene.estimatedDurationSec);

          const clipPath = params.clipDiskPaths[i];
          let validClipPath: string | undefined;
          let clipDur = params.clipDurationsSec?.[i];
          if (clipPath) {
            if (clipDur && clipDur > 0.8) {
              validClipPath = clipPath;
            } else {
              const probe = await validateVideoFileWithFfprobe(clipPath);
              if (probe.valid) {
                validClipPath = clipPath;
                clipDur = probe.durationSec;
              }
            }
          }

          const segOut = path.join(workDir, `seg_${String(i).padStart(2, '0')}.mp4`);
          const prep = await prepareNormalizedSceneSegment({
            scene,
            clipDiskPath: validClipPath,
            clipDurationSec: clipDur,
            portraitDiskPath: params.portraitDiskPath,
            presenterIsVideo: params.presenterIsVideo,
            aspectRatio: params.aspectRatio,
            colorGrade: params.colorGrade || 'teal_amber_cinema',
            targetSegDurationSec: targetSegDur,
            outputSegmentPath: segOut,
          });

          if (prep.usedFallback) fallbackSceneCount++;
          segmentPaths[i] = segOut;
          segmentDurations[i] = targetSegDur;
          transitions[i] = tr;
          completedCount++;
          const segPct = Math.min(72, 57 + Math.round((completedCount / count) * 15));
          params.onStage?.(
            'assembling_video',
            `Normalized ${completedCount} of ${count} documentary scenes`,
            segPct
          );
        }
      })
    );

    params.onStage?.('assembling_video', 'Concatenating documentary timeline', 73);

    const assembledVideoPath = path.join(workDir, 'assembled_silent.mp4');
    await concatSegmentsWithSmoothTransitions({
      segmentPaths,
      segmentDurations,
      transitions,
      workDir,
      outputVideoPath: assembledVideoPath,
    });

    const totalTimelineSec = params.scenes.reduce((sum, s) => sum + s.estimatedDurationSec, 0);

    // Captions (.ass)
    let assPath: string | null = null;
    if (params.subtitlesEnabled) {
      params.onStage?.('generating_captions', 'Synchronizing dynamic animated captions', 76);
      const assContent = buildDocumentaryAssSubtitles({
        scenes: params.scenes,
        aspectRatio: params.aspectRatio,
        captionStyle: params.captionStyle || 'ass_word_highlight',
      });
      assPath = path.join(workDir, 'captions.ass');
      await fs.writeFile(assPath, assContent, 'utf-8');
    }

    // Fast 4-second loopable local ambient documentary bed (10x faster than generating full 60s aevalsrc)
    const musicMood: AmbientMusicMood = params.musicMood || 'warm_investigative';
    let musicBedPath: string | null = null;
    if (musicMood !== 'off') {
      params.onStage?.('mixing_audio', 'Mastering narration and ducked documentary music bed', 82);
      musicBedPath = path.join(workDir, 'ambient_bed.wav');
      await synthesizeLocalAmbientBedWav({
        mood: musicMood,
        durationSec: 4,
        outputWavPath: musicBedPath,
      });
    } else if (params.audioPath) {
      params.onStage?.('mixing_audio', 'Mastering narration audio track', 82);
    }

    // Final master pass: burn ASS captions + optional disclosure watermark + audio/music ducking
    params.onStage?.('encoding_mp4', 'Encoding final H.264 documentary MP4', 88);
    const masterArgs: string[] = ['-y', '-threads', '2', '-i', assembledVideoPath];
    let audioInputIdx = -1;
    let musicInputIdx = -1;

    if (params.audioPath) {
      audioInputIdx = 1;
      masterArgs.push('-i', params.audioPath);
      if (musicBedPath) {
        musicInputIdx = 2;
        masterArgs.push('-stream_loop', '-1', '-t', totalTimelineSec.toFixed(2), '-i', musicBedPath);
      }
    } else if (musicBedPath) {
      musicInputIdx = 1;
      masterArgs.push('-stream_loop', '-1', '-t', totalTimelineSec.toFixed(2), '-i', musicBedPath);
    }

    const vFilters: string[] = [];
    if (assPath) {
      vFilters.push(`ass='${escapeAssFilterPath(assPath)}'`);
    }
    if (params.aiDisclosureWatermark) {
      const wm = (params.watermarkText || 'TwinCatch Documentary').replace(/[:'\\]/g, '').slice(0, 42);
      vFilters.push(
        `drawtext=text='${wm}':fontsize=20:fontcolor=white@0.65:x=w-tw-28:y=26:box=1:boxcolor=black@0.35:boxborderw=6`
      );
    }

    const filterComplexParts: string[] = [];
    if (vFilters.length > 0) {
      filterComplexParts.push(`[0:v]${vFilters.join(',')}[vfinal]`);
    }

    let audioMapArg = '';
    if (audioInputIdx !== -1 && musicInputIdx !== -1) {
      filterComplexParts.push(
        `[${audioInputIdx}:a]aresample=48000:async=1,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asplit=2[voice_main][voice_sc];` +
          `[${musicInputIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=0.22[bed_raw];` +
          `[bed_raw][voice_sc]sidechaincompress=threshold=0.025:ratio=4:attack=35:release=350,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[bed_ducked];` +
          `[voice_main][bed_ducked]amix=inputs=2:duration=first:dropout_transition=2[afinal]`
      );
      audioMapArg = '[afinal]';
    } else if (audioInputIdx !== -1) {
      filterComplexParts.push(
        `[${audioInputIdx}:a]aresample=48000:async=1,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[afinal]`
      );
      audioMapArg = '[afinal]';
    } else if (musicInputIdx !== -1) {
      filterComplexParts.push(
        `[${musicInputIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=0.35[afinal]`
      );
      audioMapArg = '[afinal]';
    }

    if (filterComplexParts.length > 0) {
      masterArgs.push('-filter_complex', filterComplexParts.join(';'));
      masterArgs.push('-map', vFilters.length > 0 ? '[vfinal]' : '0:v');
    } else {
      masterArgs.push('-map', '0:v');
    }

    if (audioMapArg) {
      masterArgs.push('-map', audioMapArg, '-c:a', 'aac', '-b:a', '192k', '-shortest');
    } else {
      masterArgs.push('-an');
    }

    masterArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-profile:v',
      'high',
      '-level',
      '4.1',
      '-crf',
      '24',
      '-maxrate',
      '2600k',
      '-bufsize',
      '5200k',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      params.outputVideoPath
    );

    await execFileAsync('ffmpeg', masterArgs, { timeout: 120000 });

    // Generate poster thumbnail
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(Math.min(1.8, Math.max(0.2, totalTimelineSec * 0.1))),
        '-i',
        params.outputVideoPath,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        params.outputThumbPath,
      ],
      { timeout: 15000 }
    );

    params.onStage?.('validating_output', 'Verifying rendered MP4 streams and playability');
    const quality = await validateRenderedDocumentaryMp4({
      videoPath: params.outputVideoPath,
      expectAudio: Boolean(params.audioPath || musicBedPath),
      expectedAspectRatio: params.aspectRatio,
      minDurationSec: Math.max(3, totalTimelineSec - 3.5),
    });

    return {
      durationSec: quality.durationSec || Number(totalTimelineSec.toFixed(2)),
      fallbackSceneCount,
      realFootageSceneCount: Math.max(0, params.scenes.length - fallbackSceneCount),
      quality,
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
