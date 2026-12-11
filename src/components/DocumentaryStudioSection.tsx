import React, { useState } from 'react';
import {
  AlertTriangle,
  Film,
  KeyRound,
  RefreshCw,
  Search,
  UserCheck,
  Video,
} from 'lucide-react';
import type {
  AmbientMusicMood,
  AvatarPlacementMode,
  DocumentaryCaptionStyle,
  DocumentaryPlanResponse,
  DocumentaryRenderProgress,
  DocumentaryScenePlan,
  FootageCredentialsSummary,
  WorkspaceMode,
} from '../types';
import { apiRequest } from '../lib/api';
import { FootageCredentialsCard } from './FootageCredentialsCard';

interface DocumentaryStudioSectionProps {
  mode: WorkspaceMode;
  aspectRatio: '9:16' | '16:9' | '1:1';
  avatarPlacement: AvatarPlacementMode;
  onChangeAvatarPlacement: (m: AvatarPlacementMode) => void;
  captionStyle: DocumentaryCaptionStyle;
  onChangeCaptionStyle: (s: DocumentaryCaptionStyle) => void;
  musicMood: AmbientMusicMood;
  onChangeMusicMood: (m: AmbientMusicMood) => void;
  plan: DocumentaryPlanResponse | null;
  onChangePlan: (plan: DocumentaryPlanResponse | null) => void;
  planningBusy: boolean;
  onPlanDocumentary: () => void;
  renderProgress: DocumentaryRenderProgress | null;
  credentialsSummary: FootageCredentialsSummary | null;
  onCredentialsUpdated: (s: FootageCredentialsSummary) => void;
  consentAttested: boolean;
}

export const DocumentaryStudioSection: React.FC<DocumentaryStudioSectionProps> = ({
  mode,
  aspectRatio,
  avatarPlacement,
  onChangeAvatarPlacement,
  captionStyle,
  onChangeCaptionStyle,
  musicMood,
  onChangeMusicMood,
  plan,
  onChangePlan,
  planningBusy,
  onPlanDocumentary,
  renderProgress,
  credentialsSummary,
  onCredentialsUpdated,
  consentAttested,
}) => {
  const [showKeySetup, setShowKeySetup] = useState(false);
  const [customQueries, setCustomQueries] = useState<Record<number, string>>({});
  const [swappingIdx, setSwappingIdx] = useState<number | null>(null);
  const [swapError, setSwapError] = useState('');

  const bothKeysMissing =
    credentialsSummary &&
    !credentialsSummary.pexels.configured &&
    !credentialsSummary.pixabay.configured;

  const handleSwapScene = async (scene: DocumentaryScenePlan, queryOverride?: string) => {
    if (!plan) return;
    const q = (queryOverride ?? customQueries[scene.sceneIndex] ?? scene.alternativeKeywords[0] ?? scene.searchKeywords[0] ?? '').trim();
    if (!q) return;

    setSwapError('');
    setSwappingIdx(scene.sceneIndex);
    try {
      const excludeClipIds = plan.scenes
        .map((s) => s.selectedClip?.id)
        .filter((x): x is string => Boolean(x));

      const res = await apiRequest<{
        selected: DocumentaryScenePlan['selectedClip'];
        alternatives: DocumentaryScenePlan['alternativeCandidates'];
        warnings: string[];
      }>('/api/studio/swap-scene-clip', mode, {
        method: 'POST',
        body: JSON.stringify({
          query: q,
          aspectRatio,
          targetDurationSec: scene.estimatedDurationSec,
          excludeClipIds,
        }),
      });

      const nextScenes = plan.scenes.map((sc) =>
        sc.sceneIndex === scene.sceneIndex
          ? {
              ...sc,
              searchKeywords: Array.from(new Set([q, ...sc.searchKeywords])).slice(0, 3),
              selectedClip: res.selected,
              alternativeCandidates: res.alternatives,
              usedFallback: !res.selected,
              fallbackReason: res.selected
                ? undefined
                : res.warnings[0] || 'No matching clips found for that search.',
            }
          : sc
      );

      onChangePlan({
        ...plan,
        scenes: nextScenes,
        missingFootageCount: nextScenes.filter((s) => !s.selectedClip).length,
      });
    } catch (err: any) {
      setSwapError(err.message || 'Could not swap scene clip.');
    } finally {
      setSwappingIdx(null);
    }
  };

  const handleSelectAlternative = (sceneIndex: number, altIdx: number) => {
    if (!plan) return;
    const nextScenes = plan.scenes.map((sc) => {
      if (sc.sceneIndex !== sceneIndex) return sc;
      const chosen = sc.alternativeCandidates[altIdx];
      if (!chosen) return sc;
      const rest = sc.alternativeCandidates.filter((_, i) => i !== altIdx);
      if (sc.selectedClip) rest.unshift(sc.selectedClip);
      return {
        ...sc,
        selectedClip: chosen,
        alternativeCandidates: rest.slice(0, 4),
        usedFallback: false,
        fallbackReason: undefined,
      };
    });
    onChangePlan({
      ...plan,
      scenes: nextScenes,
      missingFootageCount: nextScenes.filter((s) => !s.selectedClip).length,
    });
  };

  return (
    <div className="p-4 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#242421] inline-flex items-center gap-1.5">
            <Video className="w-3.5 h-3.5 text-[#B69A65]" />
            <span>Documentary Real Footage Pipeline (Pexels + Pixabay + FFmpeg)</span>
          </div>
          <p className="text-[12px] text-[#77766F] mt-0.5">
            Splits narration dynamically across 8–22 real MP4 B-roll scenes matching script meaning,
            synchronizes word-highlighted captions, and mixes optional ducked ambient music.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <button
            type="button"
            onClick={() => setShowKeySetup((v) => !v)}
            className="px-3 py-1.5 bg-[#FFFFFF] border border-[#E4DDD0] hover:border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <KeyRound className="w-3.5 h-3.5 text-[#B69A65]" />
            <span>
              {showKeySetup
                ? 'Hide Footage Keys'
                : bothKeysMissing
                  ? 'Add Pexels / Pixabay Keys'
                  : 'Footage Keys'}
            </span>
          </button>

          <button
            type="button"
            disabled={planningBusy}
            onClick={onPlanDocumentary}
            className="px-3.5 py-1.5 bg-[#242421] hover:bg-[#3A3934] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#B69A65] ${planningBusy ? 'animate-spin' : ''}`} />
            <span>
              {planningBusy
                ? 'Planning Documentary Scenes...'
                : plan
                  ? `Refresh Documentary Plan (${plan.sceneCount} Scenes)`
                  : 'Plan Documentary Scenes'}
            </span>
          </button>
        </div>
      </div>

      {/* Inline Credentials Drawer */}
      {showKeySetup && (
        <FootageCredentialsCard
          mode={mode}
          compact
          onCredentialsChange={onCredentialsUpdated}
        />
      )}

      {bothKeysMissing && !showKeySetup && (
        <div className="p-3 bg-[#EFE8D8] border border-[#B69A65]/60 rounded-sm flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[12px] text-[#242421]">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-[#A66E1E] shrink-0 mt-0.5" />
            <span>
              Add your own free <span className="font-semibold">Pexels</span> or{' '}
              <span className="font-semibold">Pixabay</span> API key to fetch real moving documentary
              MP4 footage. Without keys, renders use a controlled procedural motion fallback.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowKeySetup(true)}
            className="px-3 py-1 bg-[#242421] text-[#F6F3EC] text-[11.5px] font-semibold rounded-sm shrink-0 whitespace-nowrap"
          >
            Enter Free API Key
          </button>
        </div>
      )}

      {/* Documentary Controls: Optional Avatar Placement, ASS Caption Style, Local Ambient Bed */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
            Digital Twin Avatar (Optional)
          </label>
          <select
            value={avatarPlacement}
            onChange={(e) => onChangeAvatarPlacement(e.target.value as AvatarPlacementMode)}
            className="w-full px-2.5 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12px] rounded-sm"
          >
            <option value="no_avatar">No Avatar (Faceless Documentary · Default)</option>
            <option value="intro" disabled={!consentAttested}>
              Twin Intro Picture-in-Picture
            </option>
            <option value="outro" disabled={!consentAttested}>
              Twin Outro Picture-in-Picture
            </option>
            <option value="selected_scenes" disabled={!consentAttested}>
              Twin on Key Sections (Intro + Pivot + Outro)
            </option>
            <option value="multiple_sections" disabled={!consentAttested}>
              Twin Multi-Section Presenter Callouts
            </option>
          </select>
        </div>

        <div>
          <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
            Synchronized Caption Style
          </label>
          <select
            value={captionStyle}
            onChange={(e) => onChangeCaptionStyle(e.target.value as DocumentaryCaptionStyle)}
            className="w-full px-2.5 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12px] rounded-sm"
          >
            <option value="ass_word_highlight">Word-by-Word ASS Highlight (Recommended)</option>
            <option value="editorial_lower_third">Editorial Lower-Third Bar</option>
            <option value="clean_minimal">Minimal Clean Subtitles</option>
          </select>
        </div>

        <div>
          <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
            Background Music Bed ($0 Local)
          </label>
          <select
            value={musicMood}
            onChange={(e) => onChangeMusicMood(e.target.value as AmbientMusicMood)}
            className="w-full px-2.5 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12px] rounded-sm"
          >
            <option value="warm_investigative">Warm Investigative Bed (Ducked)</option>
            <option value="tech_pulse">Tech Pulse Ambient (Ducked)</option>
            <option value="minimal_acoustic">Minimal Acoustic Pad (Ducked)</option>
            <option value="off">Off (Narration Audio Only)</option>
          </select>
        </div>
      </div>

      {/* Live 9-Stage Progress Tracker */}
      {renderProgress && renderProgress.stage !== 'completed' && renderProgress.stage !== 'failed' && (
        <div className="p-3.5 bg-[#1A1917] text-[#F6F3EC] border border-[#2E2C28] rounded-sm space-y-2">
          <div className="flex items-center justify-between text-[12px] font-mono tabular-nums">
            <span className="text-[#D8B36A] font-semibold">
              Step {renderProgress.stepIndex} of {renderProgress.totalSteps} · {renderProgress.stageLabel}
            </span>
            <span>{renderProgress.pct}%</span>
          </div>
          <div className="w-full h-1.5 bg-[#2E2C28] rounded-sm overflow-hidden">
            <div
              className="h-full bg-[#B69A65] transition-all duration-300"
              style={{ width: `${renderProgress.pct}%` }}
            />
          </div>
          <div className="text-[11.5px] text-[#BDB7AA]">{renderProgress.detail}</div>
        </div>
      )}

      {swapError && (
        <div className="p-2.5 bg-[#9E3B33]/10 border border-[#9E3B33]/30 text-[#9E3B33] text-[12px] rounded-sm">
          {swapError}
        </div>
      )}

      {/* Planned Documentary Scenes Grid */}
      {plan && (
        <div className="space-y-3 pt-2 border-t border-[#E4DDD0]">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-mono text-[#77766F] tabular-nums">
            <span>
              {plan.sceneCount} Documentary Scenes · {plan.estimatedTotalSec}s Total ·{' '}
              {plan.sceneCount - plan.missingFootageCount} Real Clips Matched
              {plan.missingFootageCount > 0 ? ` · ${plan.missingFootageCount} Fallback` : ''}
            </span>
            <span>
              Planner: {plan.plannerMode === 'gemini_director' ? 'Gemini Visual Director' : 'Semantic Director'}
            </span>
          </div>

          {plan.providerWarnings.length > 0 && (
            <div className="text-[11.5px] text-[#8A5A1A] bg-[#EFE8D8] border border-[#B69A65]/40 px-3 py-2 rounded-sm">
              {plan.providerWarnings.join(' · ')}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-[540px] overflow-y-auto pr-1">
            {plan.scenes.map((scene) => {
              const clip = scene.selectedClip;
              const isSwapping = swappingIdx === scene.sceneIndex;
              return (
                <div
                  key={scene.sceneId}
                  className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm overflow-hidden flex flex-col justify-between"
                >
                  <div>
                    <div className="h-32 bg-[#141412] relative overflow-hidden">
                      {clip ? (
                        <video
                          src={clip.localStreamUrl || clip.previewUrl}
                          poster={clip.thumbnailUrl || undefined}
                          muted
                          loop
                          playsInline
                          preload="metadata"
                          onMouseEnter={(e) => void e.currentTarget.play().catch(() => {})}
                          onMouseLeave={(e) => {
                            e.currentTarget.pause();
                            e.currentTarget.currentTime = 0;
                          }}
                          controls
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center text-center px-3 text-[11px] font-mono text-[#BDB7AA] gap-1">
                          <Film className="w-4 h-4 text-[#B69A65]" />
                          <span>Fallback Motion Texture</span>
                        </div>
                      )}

                      <div className="px-2 py-1 bg-[#141412]/80 text-[#F6F3EC] text-[10px] font-mono flex items-center justify-between tabular-nums absolute top-0 inset-x-0 pointer-events-none">
                        <span>
                          Scene {scene.sceneIndex + 1} · {scene.startSec}s–{scene.endSec}s (
                          {scene.estimatedDurationSec}s)
                        </span>
                        <span className="text-[#D8B36A]">
                          {clip ? `${clip.provider.toUpperCase()} ${Math.round(clip.combinedScore * 100)}%` : scene.transitionType}
                        </span>
                      </div>
                    </div>

                    <div className="p-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono uppercase text-[#77766F]">
                        <span className="truncate">{scene.mainSubject}</span>
                        {scene.includeAvatar && (
                          <span className="inline-flex items-center gap-0.5 text-[#8A5A1A] shrink-0">
                            <UserCheck className="w-3 h-3" />
                            <span>Twin {scene.avatarRole}</span>
                          </span>
                        )}
                      </div>

                      <p className="text-[11.5px] text-[#242421] leading-snug line-clamp-2">
                        &ldquo;{scene.narrationText}&rdquo;
                      </p>

                      {clip ? (
                        <div className="text-[10.5px] text-[#77766F] font-mono truncate">
                          {clip.creatorName} · {clip.width}x{clip.height} · {clip.durationSec}s
                        </div>
                      ) : (
                        <div className="text-[10.5px] text-[#A66E1E] line-clamp-2">
                          {scene.fallbackReason || 'No matching clip found.'}
                        </div>
                      )}

                      {scene.alternativeCandidates.length > 0 && (
                        <div className="flex items-center gap-1 pt-0.5 flex-wrap">
                          <span className="text-[10px] font-mono text-[#77766F]">Alts:</span>
                          {scene.alternativeCandidates.slice(0, 3).map((alt, altIdx) => (
                            <button
                              key={alt.id}
                              type="button"
                              onClick={() => handleSelectAlternative(scene.sceneIndex, altIdx)}
                              className="text-[10px] font-mono text-[#242421] border border-[#E4DDD0] hover:border-[#242421] px-1.5 py-0.5 rounded-sm bg-[#FAF8F4]"
                            >
                              {alt.provider} #{altIdx + 1}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="p-2 border-t border-[#E4DDD0] bg-[#FAF8F4] flex items-center gap-1.5">
                    <input
                      type="text"
                      value={customQueries[scene.sceneIndex] ?? ''}
                      onChange={(e) =>
                        setCustomQueries((prev) => ({
                          ...prev,
                          [scene.sceneIndex]: e.target.value,
                        }))
                      }
                      placeholder={scene.searchKeywords[0] || 'Custom clip search...'}
                      className="flex-1 min-w-0 px-2 py-1 border border-[#E4DDD0] bg-[#FFFFFF] text-[11px] rounded-sm"
                    />
                    <button
                      type="button"
                      disabled={isSwapping}
                      onClick={() => void handleSwapScene(scene)}
                      className="px-2 py-1 bg-[#FFFFFF] border border-[#242421] text-[#242421] text-[10.5px] font-semibold rounded-sm inline-flex items-center gap-1 hover:bg-[#EFE8D8] shrink-0"
                    >
                      <Search className="w-3 h-3 text-[#B69A65]" />
                      <span>{isSwapping ? '...' : 'Swap'}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
