import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  AvatarPlacementMode,
  DocumentaryPlanResponse,
  DocumentaryScenePlan,
  FootageClipCandidate,
  ScriptGenre,
  TwinLanguage,
  WritingStyleMode,
} from '../src/types.ts';
import {
  type FetchLike,
  prefetchFootageQueries,
  searchFootageWithProviderOrder,
} from './footageProviders.ts';

function getGeminiClient(overrideApiKey?: string | null): GoogleGenAI | null {
  const cleaned = typeof overrideApiKey === 'string' ? overrideApiKey.trim() : '';
  const key = cleaned || process.env.GEMINI_API_KEY;
  if (!key || !key.trim() || /^MY_/i.test(key.trim())) return null;
  return new GoogleGenAI({
    apiKey: key.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label = 'Timeout'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function computeDocumentaryTargetSceneCount(totalDurationSec: number): number {
  const sec = Math.max(15, Math.min(120, Math.round(totalDurationSec || 32)));
  if (sec <= 24) return Math.max(5, Math.min(8, Math.round(sec / 3.2)));
  if (sec <= 36) return Math.max(8, Math.min(12, Math.round(sec / 3.1)));
  if (sec <= 52) return Math.max(12, Math.min(16, Math.round(sec / 3.25)));
  return Math.max(15, Math.min(22, Math.round(sec / 3.4)));
}

export interface SegmentedNarrationBeat {
  narrationText: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export function segmentNarrationIntoDocumentaryScenes(
  title: string,
  scriptText: string,
  totalDurationSec: number
): SegmentedNarrationBeat[] {
  const cleaned = (scriptText || title || 'Documentary visual narrative')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();

  const targetCount = computeDocumentaryTargetSceneCount(totalDurationSec);

  // First split at strong sentence boundaries (including Hindi danda ।)
  let chunks = cleaned
    .split(/(?<=[।?!]|(?<!\d)\.(?!\d)|[—–;])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Split long chunks on commas or midpoint until we reach targetCount
  let guard = 0;
  while (chunks.length < targetCount && guard < 24) {
    guard++;
    const longestIdx = chunks.reduce(
      (best, cur, idx, arr) => (cur.split(/\s+/).length > arr[best].split(/\s+/).length ? idx : best),
      0
    );
    const longest = chunks[longestIdx];
    const words = longest.split(/\s+/).filter(Boolean);
    if (words.length < 4) break;

    if (longest.includes(',')) {
      const commaParts = longest
        .split(/(?<=,)\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (commaParts.length >= 2) {
        const midComma = Math.ceil(commaParts.length / 2);
        const left = commaParts.slice(0, midComma).join(' ');
        const right = commaParts.slice(midComma).join(' ');
        if (left && right) {
          chunks.splice(longestIdx, 1, left, right);
          continue;
        }
      }
    }

    const midWord = Math.ceil(words.length / 2);
    const left = words.slice(0, midWord).join(' ');
    const right = words.slice(midWord).join(' ');
    chunks.splice(longestIdx, 1, left, right);
  }

  // Merge smallest adjacent chunks if exceeding targetCount
  while (chunks.length > targetCount && chunks.length > 2) {
    let minPairIdx = 0;
    let minLen = Number.POSITIVE_INFINITY;
    for (let i = 0; i < chunks.length - 1; i++) {
      const combinedLen = chunks[i].length + chunks[i + 1].length;
      if (combinedLen < minLen) {
        minLen = combinedLen;
        minPairIdx = i;
      }
    }
    chunks.splice(minPairIdx, 2, `${chunks[minPairIdx]} ${chunks[minPairIdx + 1]}`.trim());
  }

  // If script had very few words for the target video duration, insert complementary B-roll cutaways
  // aligned to the narrative beats so documentary pacing hits the target shot cadence cleanly.
  if (chunks.length < targetCount) {
    const baseChunks = [...chunks];
    let insertPtr = 0;
    while (chunks.length < targetCount) {
      const donor = baseChunks[insertPtr % baseChunks.length];
      chunks.splice(Math.min(chunks.length, insertPtr * 2 + 1), 0, donor);
      insertPtr++;
    }
  }

  const totalDur = Math.max(12, Number(totalDurationSec) || 32);
  const weights = chunks.map((c) => Math.max(3, c.split(/\s+/).filter(Boolean).length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  let cursor = 0;
  return chunks.map((text, idx) => {
    const isLast = idx === chunks.length - 1;
    const rawDur = (weights[idx] / totalWeight) * totalDur;
    const dur = isLast
      ? Number(Math.max(1.8, totalDur - cursor).toFixed(2))
      : Number(Math.max(2.0, Math.min(6.0, rawDur)).toFixed(2));
    const startSec = Number(cursor.toFixed(2));
    const endSec = isLast ? Number(totalDur.toFixed(2)) : Number((cursor + dur).toFixed(2));
    cursor = endSec;
    return {
      narrationText: text,
      startSec,
      endSec,
      durationSec: Number(Math.max(1.8, endSec - startSec).toFixed(2)),
    };
  });
}

const DOMAIN_KEYWORD_RULES: Array<{
  pattern: RegExp;
  subject: string;
  keywords: string[];
  altKeywords: string[];
  category: string;
}> = [
  {
    pattern: /\b(upi|lending|fintech|bank|banking|loan|credit|payment|rupee|wallet|transaction|economy|market|stock|invest|finance|money)\b|पैसा|बैंक|लोन|पेमेंट|निवेश|बाज़ार/i,
    subject: 'Digital finance and mobile commerce',
    keywords: ['smartphone mobile payment', 'modern banking finance', 'city retail payment'],
    altKeywords: ['financial data screen', 'counting money business'],
    category: 'Finance & Economy',
  },
  {
    pattern: /\b(india|indian|mumbai|delhi|bengaluru|bangalore|street|bazaar|metro|train|startup)\b|भारत|इंडिया|मुंबई|दिल्ली|बाज़ार/i,
    subject: 'Everyday urban life and commerce in India',
    keywords: ['indian street market people', 'modern city traffic timelapse', 'entrepreneur working shop'],
    altKeywords: ['urban commuters train', 'city skyline dusk'],
    category: 'World & Society',
  },
  {
    pattern: /\b(space|astronaut|planet|earth|moon|mars|rocket|gravity|orbit|star|universe|cosmos|galaxy|nasa|isro)\b|अंतरिक्ष|चांद|पृथ्वी|रॉकेट|तारे/i,
    subject: 'Space exploration and orbital physics',
    keywords: ['astronaut space station earth', 'rocket launch flame', 'planet earth orbit'],
    altKeywords: ['night sky milky way', 'observatory telescope stars'],
    category: 'Space & Astronomy',
  },
  {
    pattern: /\b(airport|luggage|baggage|mirror|flight|passenger|travel|wait|psychology|mind|brain|memory|focus|habit|emotion)\b|एयरपोर्ट|दिमाग|मनोविज्ञान|आदत|सोच/i,
    subject: 'Human behavior and everyday psychology',
    keywords: ['airport terminal passengers walking', 'person thinking window light', 'human eye closeup focus'],
    altKeywords: ['busy city crosswalk', 'person looking mirror'],
    category: 'Psychology & Behavior',
  },
  {
    pattern: /\b(ai|robot|algorithm|code|software|developer|chip|server|data|cyber|machine|neural|science|lab|microscope|experiment)\b|विज्ञान|रिसर्च|लैब|मशीन|डेटा/i,
    subject: 'Applied research and technology engineering',
    keywords: ['scientist laboratory microscope', 'engineer working server room', 'software developer typing'],
    altKeywords: ['microchip circuit macro', 'research team discussion'],
    category: 'Science & Technology',
  },
  {
    pattern: /\b(office|meeting|manager|boss|sync|laptop|coffee|work|team|comedy|funny|traffic|monday)\b|ऑफिस|मीटिंग|बॉस|काम|ट्रैफिक/i,
    subject: 'Modern workplace moments and daily routines',
    keywords: ['office team meeting discussion', 'tired worker desk coffee', 'busy morning traffic'],
    altKeywords: ['person checking watch', 'coworking laptop typing'],
    category: 'Workplace & Culture',
  },
  {
    pattern: /\b(climate|forest|river|ocean|mountain|nature|farm|farmer|agriculture|solar|wind|energy|water|rain)\b|प्रकृति|जंगल|नदी|पहाड़|सौर|किसान/i,
    subject: 'Environment, climate, and natural systems',
    keywords: ['aerial green forest mist', 'solar panels wind turbine', 'ocean waves aerial'],
    altKeywords: ['farmer field sunrise', 'flowing river valley'],
    category: 'Nature & Climate',
  },
  {
    pattern: /\b(history|ancient|empire|war|museum|heritage|monument|architecture|archive|century)\b|इतिहास|प्राचीन|विरासत|इमारत/i,
    subject: 'Historical architecture and archival heritage',
    keywords: ['ancient stone monument architecture', 'museum gallery exhibition', 'old library books archive'],
    altKeywords: ['historic city skyline', 'carved temple architecture'],
    category: 'History & Heritage',
  },
];

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'your', 'into', 'over',
  'last', 'years', 'year', 'about', 'just', 'like', 'more', 'most', 'very', 'when',
  'what', 'why', 'how', 'some', 'many', 'they', 'their', 'there', 'been', 'will',
  'would', 'could', 'should', 'every', 'always', 'never', 'really', 'only', 'also',
  'rapidly', 'grown', 'quickly', 'today', 'people', 'things', 'first', 'second',
]);

export function inferDocumentarySceneHeuristic(
  narrationText: string,
  title: string,
  sceneIndex: number
): {
  mainSubject: string;
  searchKeywords: string[];
  alternativeKeywords: string[];
  preferredCategory: string;
  visualRequirement: string;
  transitionType: 'cut' | 'dissolve' | 'fade';
} {
  const combined = `${narrationText} ${title}`.trim();
  const matchedRules = DOMAIN_KEYWORD_RULES.filter((r) => r.pattern.test(narrationText));
  const primaryRule =
    matchedRules[sceneIndex % Math.max(1, matchedRules.length)] ||
    DOMAIN_KEYWORD_RULES.find((r) => r.pattern.test(combined));

  const englishTokens = narrationText
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));

  if (primaryRule) {
    const kw0 = primaryRule.keywords[sceneIndex % primaryRule.keywords.length];
    const kw1 = primaryRule.keywords[(sceneIndex + 1) % primaryRule.keywords.length];
    const concreteQuery = englishTokens.length >= 2
      ? `${englishTokens.slice(0, 2).join(' ')} ${kw0.split(' ')[0]}`.trim()
      : kw0;
    return {
      mainSubject: primaryRule.subject,
      searchKeywords: Array.from(new Set([kw0, concreteQuery, kw1])).slice(0, 3),
      alternativeKeywords: primaryRule.altKeywords,
      preferredCategory: primaryRule.category,
      visualRequirement: `Real-world documentary footage illustrating ${primaryRule.subject.toLowerCase()}`,
      transitionType: sceneIndex === 0 ? 'fade' : sceneIndex % 4 === 0 ? 'dissolve' : 'cut',
    };
  }

  const fallbackSubject = englishTokens.slice(0, 3).join(' ') || 'urban human documentary';
  const genericBrollAngles = [
    `${fallbackSubject} people action`,
    'city street morning people walking',
    'hands working workshop studio',
    'aerial urban skyline golden hour',
    'documentary interview portrait window light',
  ];
  return {
    mainSubject: fallbackSubject,
    searchKeywords: [
      genericBrollAngles[sceneIndex % genericBrollAngles.length],
      genericBrollAngles[(sceneIndex + 2) % genericBrollAngles.length],
    ],
    alternativeKeywords: ['person walking city street', 'aerial landscape daylight'],
    preferredCategory: 'Editorial Documentary',
    visualRequirement: `Authentic moving B-roll matching "${narrationText.slice(0, 60)}"`,
    transitionType: sceneIndex === 0 ? 'fade' : sceneIndex % 3 === 0 ? 'dissolve' : 'cut',
  };
}

interface GeminiPlannedScene {
  sceneIndex: number;
  mainSubject: string;
  searchKeywords: string[];
  alternativeKeywords: string[];
  preferredCategory: string;
  visualRequirement: string;
  transitionType: 'cut' | 'dissolve' | 'fade';
}

async function generateScenePlanViaGemini(params: {
  title: string;
  chunks: SegmentedNarrationBeat[];
  language: TwinLanguage;
  aspectRatio: '9:16' | '16:9' | '1:1';
  genre?: ScriptGenre | string;
  writingStyle?: WritingStyleMode | string;
  geminiApiKey?: string | null;
}): Promise<GeminiPlannedScene[] | null> {
  const ai = getGeminiClient(params.geminiApiKey);
  if (!ai) return null;

  try {
    const prompt = `You are an Emmy-caliber Documentary Visual Director & Film Editor.
Analyze the full script context and each numbered narration beat below, then design visual stock-footage search plans for Pexels & Pixabay video search.

PRODUCTION CONTEXT:
- Title: "${params.title}"
- Spoken Language: ${params.language}
- Target Format: ${params.aspectRatio === '9:16' ? '9:16 vertical short documentary' : params.aspectRatio === '16:9' ? '16:9 widescreen YouTube documentary' : '1:1 square documentary'}
- Genre: ${params.genre || 'Documentary'}
- Writing Style: ${params.writingStyle || 'Documentary Storytelling'}

STRICT VISUAL DIRECTION RULES:
1. Search for the MEANING of the narration, never literal disconnected words.
2. Prefer real-world human actions, locations, machines, cities, workplaces, faces, hands, nature, or environments — NEVER use generic glowing AI/matrix/hologram imagery for every scene.
3. Every beat MUST have distinct visual search keywords so adjacent scenes show varied, fresh footage rather than repeating clips.
4. All "searchKeywords" and "alternativeKeywords" MUST be concise 2-4 word ENGLISH queries optimized for Pexels/Pixabay video search (even if narration is Hindi or Hinglish).
5. Return exactly ${params.chunks.length} scene plans matching indices 0..${params.chunks.length - 1}.

NARRATION SCENES:
${params.chunks.map((c, i) => `Scene ${i} (${c.startSec}s–${c.endSec}s): "${c.narrationText}"`).join('\n')}`;

    const resp = await withTimeout(
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                sceneIndex: { type: Type.INTEGER },
                mainSubject: { type: Type.STRING },
                searchKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                alternativeKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                preferredCategory: { type: Type.STRING },
                visualRequirement: { type: Type.STRING },
                transitionType: { type: Type.STRING },
              },
              required: [
                'sceneIndex',
                'mainSubject',
                'searchKeywords',
                'alternativeKeywords',
                'preferredCategory',
                'visualRequirement',
                'transitionType',
              ],
            },
          },
        },
      }),
      7000,
      'Documentary visual director Gemini timeout'
    );

    const parsed = JSON.parse((resp.text ?? '[]').trim());
    if (!Array.isArray(parsed) || parsed.length < params.chunks.length) {
      return null;
    }

    return params.chunks.map((_, idx) => {
      const item = parsed.find((x: any) => Number(x?.sceneIndex) === idx) || parsed[idx];
      const transitionRaw = String(item?.transitionType || 'cut').toLowerCase();
      const transitionType: 'cut' | 'dissolve' | 'fade' =
        transitionRaw === 'dissolve' ? 'dissolve' : transitionRaw === 'fade' ? 'fade' : 'cut';
      const searchKeywords = Array.isArray(item?.searchKeywords)
        ? item.searchKeywords.map((s: any) => String(s).trim()).filter(Boolean).slice(0, 3)
        : [];
      const alternativeKeywords = Array.isArray(item?.alternativeKeywords)
        ? item.alternativeKeywords.map((s: any) => String(s).trim()).filter(Boolean).slice(0, 3)
        : [];
      return {
        sceneIndex: idx,
        mainSubject: String(item?.mainSubject || 'Documentary scene').slice(0, 80),
        searchKeywords: searchKeywords.length ? searchKeywords : ['city street people walking'],
        alternativeKeywords: alternativeKeywords.length ? alternativeKeywords : ['editorial documentary scene'],
        preferredCategory: String(item?.preferredCategory || 'Documentary').slice(0, 48),
        visualRequirement: String(item?.visualRequirement || 'Real-world documentary B-roll').slice(0, 120),
        transitionType,
      };
    });
  } catch {
    return null;
  }
}

export function resolveAvatarInclusionForScene(
  sceneIndex: number,
  totalScenes: number,
  placement: AvatarPlacementMode
): { includeAvatar: boolean; avatarRole: DocumentaryScenePlan['avatarRole'] } {
  if (placement === 'no_avatar') {
    return { includeAvatar: false, avatarRole: 'none' };
  }
  if (placement === 'intro') {
    return sceneIndex === 0
      ? { includeAvatar: true, avatarRole: 'intro' }
      : { includeAvatar: false, avatarRole: 'none' };
  }
  if (placement === 'outro') {
    return sceneIndex === totalScenes - 1
      ? { includeAvatar: true, avatarRole: 'outro' }
      : { includeAvatar: false, avatarRole: 'none' };
  }
  if (placement === 'selected_scenes') {
    if (sceneIndex === 0) return { includeAvatar: true, avatarRole: 'intro' };
    if (sceneIndex === totalScenes - 1) return { includeAvatar: true, avatarRole: 'outro' };
    if (sceneIndex === Math.floor(totalScenes / 2)) {
      return { includeAvatar: true, avatarRole: 'presenter_callout' };
    }
    return { includeAvatar: false, avatarRole: 'none' };
  }
  // multiple_sections
  if (sceneIndex === 0) return { includeAvatar: true, avatarRole: 'intro' };
  if (sceneIndex === totalScenes - 1) return { includeAvatar: true, avatarRole: 'outro' };
  if (sceneIndex % 3 === 0) return { includeAvatar: true, avatarRole: 'presenter_callout' };
  return { includeAvatar: false, avatarRole: 'none' };
}

export async function planDocumentaryProduction(params: {
  title: string;
  scriptText: string;
  language: TwinLanguage;
  totalDurationSec: number;
  aspectRatio: '9:16' | '16:9' | '1:1';
  avatarPlacement?: AvatarPlacementMode;
  genre?: ScriptGenre | string;
  writingStyle?: WritingStyleMode | string;
  pexelsApiKey?: string | null;
  pixabayApiKey?: string | null;
  geminiApiKey?: string | null;
  cacheRoot?: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<DocumentaryPlanResponse> {
  const chunks = segmentNarrationIntoDocumentaryScenes(
    params.title,
    params.scriptText,
    params.totalDurationSec
  );

  const geminiScenes = await generateScenePlanViaGemini({
    title: params.title,
    chunks,
    language: params.language,
    aspectRatio: params.aspectRatio,
    genre: params.genre,
    writingStyle: params.writingStyle,
    geminiApiKey: params.geminiApiKey,
  });

  const plannerMode: DocumentaryPlanResponse['plannerMode'] = geminiScenes
    ? 'gemini_director'
    : 'heuristic_director';

  const avatarMode: AvatarPlacementMode = params.avatarPlacement || 'no_avatar';
  const usedClipIds = new Set<string>();
  const usedCreators = new Set<string>();
  const warningSet = new Set<string>();
  const scenes: DocumentaryScenePlan[] = [];

  const scenePlanConfigs = chunks.map((chunk, idx) => {
    const heuristic = inferDocumentarySceneHeuristic(chunk.narrationText, params.title, idx);
    const aiScene = geminiScenes?.[idx];

    const searchKeywords = aiScene?.searchKeywords?.length
      ? aiScene.searchKeywords
      : heuristic.searchKeywords;
    const alternativeKeywords = aiScene?.alternativeKeywords?.length
      ? aiScene.alternativeKeywords
      : heuristic.alternativeKeywords;

    return {
      chunk,
      idx,
      heuristic,
      aiScene,
      searchKeywords,
      alternativeKeywords,
      allQueries: Array.from(new Set([...searchKeywords, ...alternativeKeywords])),
    };
  });

  // Warm primary queries concurrently (4 workers) before deterministic per-scene deduplication
  await prefetchFootageQueries({
    queries: scenePlanConfigs.map((s) => s.searchKeywords[0]).filter(Boolean),
    aspectRatio: params.aspectRatio,
    targetDurationSec: chunks[0]?.durationSec || 4,
    pexelsApiKey: params.pexelsApiKey,
    pixabayApiKey: params.pixabayApiKey,
    cacheRoot: params.cacheRoot,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck,
  });

  for (const cfg of scenePlanConfigs) {
    const { chunk, idx, heuristic, aiScene, searchKeywords, alternativeKeywords, allQueries } = cfg;
    const searchRes = await searchFootageWithProviderOrder({
      queries: allQueries,
      aspectRatio: params.aspectRatio,
      targetDurationSec: chunk.durationSec,
      pexelsApiKey: params.pexelsApiKey,
      pixabayApiKey: params.pixabayApiKey,
      usedClipIds,
      usedCreators,
      cacheRoot: params.cacheRoot,
      fetchFn: params.fetchFn,
      skipDnsCheck: params.skipDnsCheck,
    });

    for (const w of searchRes.warnings) warningSet.add(w);

    const avatarInfo = resolveAvatarInclusionForScene(idx, chunks.length, avatarMode);
    const usedFallback = !searchRes.selected;
    const fallbackReason = usedFallback
      ? !params.pexelsApiKey && !params.pixabayApiKey
        ? 'No Pexels or Pixabay API key configured; controlled local motion clip fallback will be used.'
        : 'Providers returned no matching usable video clips for these keywords.'
      : undefined;

    scenes.push({
      sceneId: `scene_${idx + 1}`,
      sceneIndex: idx,
      narrationText: chunk.narrationText,
      startSec: chunk.startSec,
      endSec: chunk.endSec,
      estimatedDurationSec: chunk.durationSec,
      mainSubject: aiScene?.mainSubject || heuristic.mainSubject,
      searchKeywords,
      alternativeKeywords,
      preferredCategory: aiScene?.preferredCategory || heuristic.preferredCategory,
      visualRequirement: aiScene?.visualRequirement || heuristic.visualRequirement,
      recommendedClipDurationSec: chunk.durationSec,
      transitionType: aiScene?.transitionType || heuristic.transitionType,
      includeAvatar: avatarInfo.includeAvatar,
      avatarRole: avatarInfo.avatarRole,
      selectedClip: searchRes.selected,
      alternativeCandidates: searchRes.alternatives,
      usedFallback,
      fallbackReason,
    });
  }

  return {
    title: params.title,
    aspectRatio: params.aspectRatio,
    estimatedTotalSec: Number(
      chunks.reduce((acc, c) => acc + c.durationSec, 0).toFixed(2)
    ),
    sceneCount: scenes.length,
    scenes,
    missingFootageCount: scenes.filter((s) => !s.selectedClip).length,
    providerWarnings: Array.from(warningSet),
    plannerMode,
    credentialsConfigured: {
      pexels: Boolean(params.pexelsApiKey),
      pixabay: Boolean(params.pixabayApiKey),
    },
  };
}

export async function swapDocumentarySceneClip(params: {
  query: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  targetDurationSec: number;
  excludeClipIds?: string[];
  pexelsApiKey?: string | null;
  pixabayApiKey?: string | null;
  cacheRoot?: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<{
  selected: FootageClipCandidate | null;
  alternatives: FootageClipCandidate[];
  warnings: string[];
}> {
  const usedClipIds = new Set<string>(params.excludeClipIds || []);
  return searchFootageWithProviderOrder({
    queries: [params.query.trim()],
    aspectRatio: params.aspectRatio,
    targetDurationSec: params.targetDurationSec,
    pexelsApiKey: params.pexelsApiKey,
    pixabayApiKey: params.pixabayApiKey,
    usedClipIds,
    cacheRoot: params.cacheRoot,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck,
  });
}
