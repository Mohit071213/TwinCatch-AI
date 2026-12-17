import React, { useState } from 'react';
import {
  ArrowRight,
  Camera,
  CheckCircle2,
  Circle,
  Film,
  KeyRound,
  Mic,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Video,
} from 'lucide-react';
import type { NavSection, WorkspaceMode, WorkspaceState } from '../types';

interface UserGuideViewProps {
  workspace: WorkspaceState;
  mode: WorkspaceMode;
  onNavigate: (section: NavSection) => void;
  onChangeMode: (mode: WorkspaceMode) => void;
  onOpenAccountAuth: () => void;
}

type MethodTabId = 'free_presenter' | 'documentary_pip' | 'paid_lip_sync';

interface MethodSpec {
  id: MethodTabId;
  tabLabel: string;
  costLabel: string;
  headline: string;
  summary: string;
  honestBehavior: string;
  exactControls: Array<{ area: string; setting: string; value: string }>;
  ctaLabel: string;
  ctaSection: NavSection;
}

const METHODS: MethodSpec[] = [
  {
    id: 'free_presenter',
    tabLabel: '01 · Free Animated Photo',
    costLabel: '$0.00 Built-In · Instant',
    headline: 'Animate One Still Waist-Up Photo With Zero Camera Acting',
    summary:
      'Turns a single front-facing or waist-up photo into a complete voiced presenter video using dynamic camera push/pan, lighting depth, synced captions, and natural AI narration.',
    honestBehavior:
      'Uses your real still body/portrait with smooth cinematic camera motion and synced voiceover—no external key required and zero GPU wait.',
    exactControls: [
      { area: 'My Digital Twin', setting: 'Face & Likeness Slot', value: 'Front-Facing Portrait (upload chest/waist-up photo)' },
      { area: 'My Digital Twin', setting: 'Biometric Likeness Consent', value: 'Enter full name · Check Attest · Save Consent' },
      { area: 'Video Studio', setting: 'Presenter Visual / Cast', value: 'My Uploaded Twin Portrait' },
      { area: 'Video Studio', setting: 'My Twin Portrait', value: 'Select your uploaded photo' },
      { area: 'Video Studio', setting: 'Visual Engine', value: 'Free Live Motion Animator ($0.00 · Presenter)' },
      { area: 'Video Studio', setting: 'Framing', value: 'Presenter Bust or Medium Editorial (keeps upper body visible)' },
      { area: 'Video Studio', setting: 'Voice Provider', value: 'Free Natural Hindi Neural or Gemini 3.8 Flash TTS ($0.00)' },
    ],
    ctaLabel: 'Open Video Studio',
    ctaSection: 'studio',
  },
  {
    id: 'documentary_pip',
    tabLabel: '02 · B-Roll + Your Picture Host',
    costLabel: '$0.00 · Pexels / Pixabay + FFmpeg',
    headline: 'Appear as a Picture-in-Picture Host Over Moving Real Footage',
    summary:
      'Fills 85% of the screen with real Pexels or Pixabay stock B-roll matched to your script while your still portrait hosts the opening hook, key sections, and outro.',
    honestBehavior:
      'Ideal when you want high viewer retention with real moving scenes carrying the visuals while your photo acts as a recognizable studio anchor.',
    exactControls: [
      { area: 'My Digital Twin', setting: 'Consent Status', value: 'Required before Twin PiP options unlock' },
      { area: 'Video Studio', setting: 'Visual Engine', value: 'Documentary Real Footage Engine ($0.00 · Pexels/Pixabay)' },
      { area: 'Video Studio', setting: 'Footage Keys (if empty)', value: 'Enter free Pexels or Pixabay API key' },
      { area: 'Video Studio', setting: 'Digital Twin Avatar (Optional)', value: 'Twin Intro Picture-in-Picture or Twin on Key Sections' },
      { area: 'Video Studio', setting: 'Framing', value: 'Medium Editorial or Presenter Bust' },
      { area: 'Video Studio', setting: 'Caption Style', value: 'Karaoke Word Highlight / Editorial Clean' },
    ],
    ctaLabel: 'Set Up Documentary Studio',
    ctaSection: 'studio',
  },
  {
    id: 'paid_lip_sync',
    tabLabel: '03 · Real Lip-Sync & Body Motion',
    costLabel: 'Your Own API Token · BYO Key',
    headline: 'Generate True Head Turns, Lip-Sync & Upper-Body Gestures From One Photo',
    summary:
      'Connects your own LivePortrait, HeyGen, Fal.ai (Kling Image-to-Video), Replicate, or Runway token so one still portrait speaks and moves naturally without filming yourself.',
    honestBehavior:
      'Requires your own external provider token in Integrations and selecting 03 OWN PAID KEY MODE in Video Studio (prompts explicit spend confirmation before rendering).',
    exactControls: [
      { area: 'Integrations', setting: 'Image-to-Video / Avatar Worker', value: 'Fal.ai, Replicate, Runway, LivePortrait Worker, or HeyGen Webhook' },
      { area: 'My Digital Twin', setting: 'Photo Upload', value: 'Clear chest-up portrait + Attested Consent' },
      { area: 'Video Studio', setting: 'Quality Tier', value: '03 OWN PAID KEY MODE' },
      { area: 'Video Studio', setting: 'Visual Engine', value: 'LivePortrait Worker / HeyGen Webhook / Fal-Replicate-Runway' },
      { area: 'Video Studio', setting: 'Presenter Visual / Cast', value: 'My Uploaded Twin Portrait' },
      { area: 'Video Studio', setting: 'Framing', value: 'Medium Editorial or Presenter Bust' },
    ],
    ctaLabel: 'Configure Token in Integrations',
    ctaSection: 'integrations',
  },
];

const PHOTO_CHECKLIST: Array<{
  id: string;
  title: string;
  detail: string;
}> = [
  {
    id: 'framing',
    title: 'Frame waist-up or chest-up (not tight passport crop)',
    detail: 'Include your shoulders, torso posture, and hands/outfit so Medium Editorial and Presenter Bust framing look natural.',
  },
  {
    id: 'light',
    title: 'Stand facing soft daylight or a single ring/desk light',
    detail: 'Even front lighting keeps skin tone consistent and prevents harsh shadows during camera push-ins or AI lip-sync.',
  },
  {
    id: 'background',
    title: 'Use a clean, uncluttered wall or studio backdrop',
    detail: 'Plain neutral backgrounds look editorial behind captions and blend cleanly with Picture-in-Picture documentary overlays.',
  },
  {
    id: 'pose',
    title: 'Look gently toward the camera with relaxed posture',
    detail: 'No acting or exaggerated expressions required—a calm, confident neutral expression or subtle warm smile works best for all scripts.',
  },
  {
    id: 'ratio',
    title: 'Match photo orientation to your video aspect ratio',
    detail: 'Shoot vertical (9:16) for Instagram Reels and YouTube Shorts, or horizontal (16:9) for widescreen YouTube explainers (720px+ sharp).',
  },
  {
    id: 'idle_clip',
    title: 'Optional upgrade: upload one 5–15s relaxed idle video clip',
    detail: 'Simply sit or stand naturally breathing/blinking for 10 seconds and upload to the Short Reference Video slot—zero acting needed.',
  },
];

export const UserGuideView: React.FC<UserGuideViewProps> = ({
  workspace,
  mode,
  onNavigate,
  onChangeMode,
  onOpenAccountAuth,
}) => {
  const [activeMethod, setActiveMethod] = useState<MethodTabId>('free_presenter');
  const [checkedPrep, setCheckedPrep] = useState<Record<string, boolean>>({
    framing: false,
    light: false,
    background: false,
    pose: false,
    ratio: false,
    idle_clip: false,
  });

  const faceCount = workspace.twin.faceAssets.length;
  const consentReady = workspace.twin.consent.attested;
  const voiceReady =
    workspace.twin.voiceSamples.length > 0 ||
    Boolean(workspace.twin.personality.preferredVoiceId);

  const selectedMethod = METHODS.find((m) => m.id === activeMethod) || METHODS[0];
  const checkedCount = Object.values(checkedPrep).filter(Boolean).length;

  const togglePrep = (id: string) => {
    setCheckedPrep((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-[#E4DDD0] pb-6">
        <div>
          <div className="text-[11px] uppercase tracking-[0.16em] text-[#77766F] font-semibold">
            Creator Handbook · Zero-Acting Photo-to-Video Workflow
          </div>
          <h1 className="font-editorial text-[34px] leading-tight text-[#242421] mt-1">
            Make Videos From Your Picture &amp; Body Without Acting
          </h1>
          <p className="text-[14px] text-[#77766F] mt-2 max-w-2xl leading-relaxed">
            Upload a single chest-up or waist-up photo once, let AI speak your script in English,
            Hindi, or Hinglish, and render ready-to-publish videos—without recording yourself on
            camera.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {mode === 'demo' && (
            <button
              type="button"
              onClick={() => onChangeMode('live')}
              className="px-3.5 py-2 bg-[#777D68] hover:bg-[#646A56] text-[#FFFFFF] text-[12px] font-semibold rounded-sm whitespace-nowrap shrink-0 transition-colors"
            >
              Switch to Live Workspace
            </button>
          )}
          <button
            type="button"
            onClick={() => onNavigate('twin')}
            className="px-4 py-2 bg-[#FFFFFF] border border-[#E4DDD0] hover:border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <UserCheck className="w-3.5 h-3.5 text-[#B69A65]" />
            <span>Upload Photo in Digital Twin</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('studio')}
            className="px-4 py-2 bg-[#242421] hover:bg-[#3A3934] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <Film className="w-3.5 h-3.5 text-[#B69A65]" />
            <span>Open Video Studio</span>
          </button>
        </div>
      </div>

      {/* Live Readiness Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-4">
          <div className="text-[10.5px] uppercase tracking-[0.14em] text-[#77766F] font-semibold">
            Workspace Mode
          </div>
          <div className="mt-1.5 flex items-baseline justify-between gap-2">
            <span className="font-editorial text-[22px] text-[#242421]">
              {mode === 'live' ? 'Live Workspace' : 'Demo Showcase'}
            </span>
            <span className="font-mono text-[11px] text-[#77766F]">
              {mode === 'live' ? 'Personal' : 'Read-Only Sample'}
            </span>
          </div>
          {mode === 'demo' ? (
            <button
              type="button"
              onClick={() => onChangeMode('live')}
              className="mt-2 text-[11.5px] font-semibold text-[#8A5A1A] hover:underline"
            >
              Switch to Live to use your photo →
            </button>
          ) : (
            <p className="mt-2 text-[11.5px] text-[#77766F]">Ready for your personal photo uploads.</p>
          )}
        </div>

        <div className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-4">
          <div className="text-[10.5px] uppercase tracking-[0.14em] text-[#77766F] font-semibold">
            Photo / Body Assets
          </div>
          <div className="mt-1.5 flex items-baseline justify-between gap-2">
            <span className="font-editorial text-[22px] text-[#242421] tabular-nums">
              {faceCount} {faceCount === 1 ? 'Photo' : 'Photos'}
            </span>
            <span className="font-mono text-[11px] text-[#77766F]">
              {faceCount > 0 ? 'Uploaded' : 'Needed'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('twin')}
            className="mt-2 text-[11.5px] font-semibold text-[#8A5A1A] hover:underline"
          >
            {faceCount > 0 ? 'Manage portrait slots →' : 'Upload first photo →'}
          </button>
        </div>

        <div className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-4">
          <div className="text-[10.5px] uppercase tracking-[0.14em] text-[#77766F] font-semibold">
            Likeness Consent
          </div>
          <div className="mt-1.5 flex items-baseline justify-between gap-2">
            <span className="font-editorial text-[22px] text-[#242421]">
              {consentReady ? 'Attested' : 'Pending'}
            </span>
            <span className="font-mono text-[11px] text-[#77766F]">
              {consentReady ? 'Unlocked' : 'Required'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('twin')}
            className="mt-2 text-[11.5px] font-semibold text-[#8A5A1A] hover:underline"
          >
            {consentReady ? 'Verified for rendering →' : 'Attest consent in Twin →'}
          </button>
        </div>

        <div className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-4">
          <div className="text-[10.5px] uppercase tracking-[0.14em] text-[#77766F] font-semibold">
            AI Voice Identity
          </div>
          <div className="mt-1.5 flex items-baseline justify-between gap-2">
            <span className="font-editorial text-[22px] text-[#242421]">
              {voiceReady ? 'Configured' : 'Default Free'}
            </span>
            <span className="font-mono text-[11px] text-[#77766F]">$0.00 TTS Ready</span>
          </div>
          <p className="mt-2 text-[11.5px] text-[#77766F]">
            No mic recording needed—built-in Neural &amp; Gemini voices speak for you.
          </p>
        </div>
      </div>

      {/* 4-Step Pipeline Overview */}
      <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-[#E4DDD0]">
          <div>
            <h2 className="font-editorial text-[22px] text-[#242421]">
              4-Step Zero-Acting Workflow
            </h2>
            <p className="text-[13px] text-[#77766F]">
              Follow these four stages once to turn any portrait or upper-body photo into finished videos.
            </p>
          </div>
          <span className="font-mono text-[11.5px] text-[#77766F] tabular-nums">
            Total Setup · ~3 Minutes
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 pt-5">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[12px] font-semibold text-[#B69A65] tabular-nums">
                STEP 01
              </span>
              <Camera className="w-4 h-4 text-[#77766F]" />
            </div>
            <h3 className="text-[14.5px] font-semibold text-[#242421]">
              Switch to Live &amp; Upload Photo
            </h3>
            <p className="text-[12.5px] text-[#77766F] leading-relaxed">
              Click <span className="font-semibold text-[#242421]">Live Workspace</span> in the top bar,
              open <span className="font-semibold text-[#242421]">My Digital Twin</span>, and upload a
              chest-up or waist-up picture into{' '}
              <span className="font-semibold text-[#242421]">Front-Facing Portrait</span>.
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[12px] font-semibold text-[#B69A65] tabular-nums">
                STEP 02
              </span>
              <ShieldCheck className="w-4 h-4 text-[#77766F]" />
            </div>
            <h3 className="text-[14.5px] font-semibold text-[#242421]">
              Attest Likeness Consent
            </h3>
            <p className="text-[12.5px] text-[#77766F] leading-relaxed">
              Scroll to <span className="font-semibold text-[#242421]">Biometric Likeness Consent</span>,
              enter your full name, tick{' '}
              <span className="font-semibold text-[#242421]">Attest Biometric Consent</span>, and save.
              This unlocks personal photo rendering and Twin PiP overlays.
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[12px] font-semibold text-[#B69A65] tabular-nums">
                STEP 03
              </span>
              <Mic className="w-4 h-4 text-[#77766F]" />
            </div>
            <h3 className="text-[14.5px] font-semibold text-[#242421]">
              Write Script &amp; Audition Voice
            </h3>
            <p className="text-[12.5px] text-[#77766F] leading-relaxed">
              Generate a script in{' '}
              <span className="font-semibold text-[#242421]">Content Intelligence</span> or paste your
              own lines in <span className="font-semibold text-[#242421]">Video Studio</span>. Pick a
              free Neural or Gemini voice and click{' '}
              <span className="font-semibold text-[#242421]">Audition Voice</span>.
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[12px] font-semibold text-[#B69A65] tabular-nums">
                STEP 04
              </span>
              <Video className="w-4 h-4 text-[#77766F]" />
            </div>
            <h3 className="text-[14.5px] font-semibold text-[#242421]">
              Pick Framing, Render &amp; Publish
            </h3>
            <p className="text-[12.5px] text-[#77766F] leading-relaxed">
              Set <span className="font-semibold text-[#242421]">Framing</span> to{' '}
              <span className="font-semibold text-[#242421]">Presenter Bust</span> or{' '}
              <span className="font-semibold text-[#242421]">Medium Editorial</span> so your upper
              body stays visible, click <span className="font-semibold text-[#242421]">Render</span>,
              and publish QC-passed MP4s in{' '}
              <span className="font-semibold text-[#242421]">Publishing</span>.
            </p>
          </div>
        </div>
      </section>

      {/* Interactive 3-Method Explorer */}
      <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm overflow-hidden">
        <div className="p-6 border-b border-[#E4DDD0] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="text-[11px] uppercase tracking-[0.14em] text-[#77766F] font-semibold">
              Choose Your Output Style
            </div>
            <h2 className="font-editorial text-[24px] text-[#242421] mt-0.5">
              Three Real Ways to Use Your Picture in Video Studio
            </h2>
          </div>

          <div
            className="inline-flex flex-wrap border border-[#E4DDD0] bg-[#F6F3EC] rounded-sm p-1 gap-1"
            role="tablist"
            aria-label="Photo to Video Methods"
          >
            {METHODS.map((m) => {
              const active = m.id === activeMethod;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveMethod(m.id)}
                  className={`px-3 py-1.5 text-[12px] rounded-sm transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#242421] text-[#F6F3EC] font-semibold'
                      : 'text-[#77766F] hover:text-[#242421]'
                  }`}
                >
                  {m.tabLabel}
                </button>
              );
            })}
          </div>
        </div>

        <div className="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-5 space-y-4">
            <div className="text-[11.5px] font-mono text-[#8A5A1A] font-semibold">
              {selectedMethod.costLabel}
            </div>
            <h3 className="font-editorial text-[26px] leading-snug text-[#242421]">
              {selectedMethod.headline}
            </h3>
            <p className="text-[13.5px] text-[#77766F] leading-relaxed">
              {selectedMethod.summary}
            </p>

            <div className="p-4 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm space-y-1.5">
              <div className="text-[11px] uppercase tracking-[0.12em] font-semibold text-[#242421]">
                What Actually Happens on Render
              </div>
              <p className="text-[12.5px] text-[#77766F] leading-relaxed">
                {selectedMethod.honestBehavior}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => onNavigate(selectedMethod.ctaSection)}
                className="px-4 py-2 bg-[#242421] hover:bg-[#3A3934] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
              >
                <span>{selectedMethod.ctaLabel}</span>
                <ArrowRight className="w-3.5 h-3.5 text-[#B69A65]" />
              </button>
              {activeMethod === 'paid_lip_sync' && (
                <button
                  type="button"
                  onClick={onOpenAccountAuth}
                  className="px-3.5 py-2 bg-[#FFFFFF] border border-[#E4DDD0] hover:border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
                >
                  <KeyRound className="w-3.5 h-3.5 text-[#B69A65]" />
                  <span>Sign In for Personal Key Vault</span>
                </button>
              )}
            </div>
          </div>

          <div className="lg:col-span-7">
            <div className="text-[11px] uppercase tracking-[0.14em] text-[#77766F] font-semibold mb-3">
              Exact Controls to Select
            </div>
            <div className="border border-[#E4DDD0] rounded-sm overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#FAF8F4] border-b border-[#E4DDD0] text-[11px] uppercase tracking-[0.08em] text-[#77766F]">
                    <th className="py-2.5 px-3.5 font-semibold">Screen</th>
                    <th className="py-2.5 px-3.5 font-semibold">Control</th>
                    <th className="py-2.5 px-3.5 font-semibold">Recommended Setting</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4DDD0] text-[12.5px]">
                  {selectedMethod.exactControls.map((row, idx) => (
                    <tr key={`${row.setting}-${idx}`} className="bg-[#FFFFFF]">
                      <td className="py-2.5 px-3.5 font-mono text-[11.5px] text-[#77766F] whitespace-nowrap">
                        {row.area}
                      </td>
                      <td className="py-2.5 px-3.5 font-semibold text-[#242421] whitespace-nowrap">
                        {row.setting}
                      </td>
                      <td className="py-2.5 px-3.5 text-[#242421]">{row.value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* Interactive Photo & Body Prep Checklist + Quick Troubleshooting */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Photo & Body Framing Checklist */}
        <section className="lg:col-span-7 bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-6 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-[#E4DDD0] pb-4">
            <div>
              <h2 className="font-editorial text-[22px] text-[#242421]">
                Photo &amp; Body Framing Checklist
              </h2>
              <p className="text-[12.5px] text-[#77766F]">
                Take one clean photo using these tips so your body posture looks natural without acting.
              </p>
            </div>
            <span className="font-mono text-[12px] font-semibold text-[#242421] tabular-nums shrink-0">
              {checkedCount} / {PHOTO_CHECKLIST.length} Ready
            </span>
          </div>

          <div className="divide-y divide-[#E4DDD0]">
            {PHOTO_CHECKLIST.map((item) => {
              const done = Boolean(checkedPrep[item.id]);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => togglePrep(item.id)}
                  className="w-full py-3.5 flex items-start gap-3 text-left hover:bg-[#FAF8F4] px-2 -mx-2 rounded-sm transition-colors"
                >
                  {done ? (
                    <CheckCircle2 className="w-4 h-4 text-[#777D68] shrink-0 mt-0.5" />
                  ) : (
                    <Circle className="w-4 h-4 text-[#B69A65] shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div
                      className={`text-[13.5px] font-semibold ${
                        done ? 'text-[#77766F] line-through' : 'text-[#242421]'
                      }`}
                    >
                      {item.title}
                    </div>
                    <p className="text-[12px] text-[#77766F] mt-0.5 leading-relaxed">
                      {item.detail}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Common Questions */}
        <section className="lg:col-span-5 bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-6 space-y-5">
          <div className="border-b border-[#E4DDD0] pb-4">
            <h2 className="font-editorial text-[22px] text-[#242421]">
              Quick Answers Before You Render
            </h2>
            <p className="text-[12.5px] text-[#77766F]">
              Avoid the three most common pitfalls when turning a still photo into a talking video.
            </p>
          </div>

          <div className="space-y-4 text-[13px]">
            <div>
              <h3 className="font-semibold text-[#242421]">
                Why is my video cropping out my shoulders and body?
              </h3>
              <p className="text-[#77766F] mt-1 leading-relaxed">
                In <span className="font-semibold text-[#242421]">Video Studio</span>, switch{' '}
                <span className="font-semibold text-[#242421]">Framing</span> from{' '}
                <span className="font-mono text-[12px]">Close-Up Studio</span> to{' '}
                <span className="font-mono text-[12px]">Medium Editorial</span> or{' '}
                <span className="font-mono text-[12px]">Presenter Bust</span>, and upload a
                waist-up photo rather than a tight selfie.
              </p>
            </div>

            <div className="pt-3 border-t border-[#E4DDD0]">
              <h3 className="font-semibold text-[#242421]">
                Do I need to record my own voice or act out lines?
              </h3>
              <p className="text-[#77766F] mt-1 leading-relaxed">
                No. Pick <span className="font-semibold text-[#242421]">Free Natural Hindi Neural</span>{' '}
                or <span className="font-semibold text-[#242421]">Gemini 3.8 Flash TTS</span> inside
                Video Studio—just type or generate a script in{' '}
                <span className="font-semibold text-[#242421]">Content Intelligence</span> and click{' '}
                <span className="font-semibold text-[#242421]">Audition Voice</span>.
              </p>
            </div>

            <div className="pt-3 border-t border-[#E4DDD0]">
              <h3 className="font-semibold text-[#242421]">
                How do I make my arms, head, and lips move on a still picture?
              </h3>
              <p className="text-[#77766F] mt-1 leading-relaxed">
                The built-in <span className="font-mono text-[12px]">$0.00</span> animators use
                smooth camera motion and B-roll overlays. For true AI lip-sync and upper-body
                movement from one photo, add your own{' '}
                <span className="font-semibold text-[#242421]">
                  LivePortrait, HeyGen, Fal.ai, or Runway
                </span>{' '}
                token in <span className="font-semibold text-[#242421]">Integrations</span> and
                switch Quality Tier to <span className="font-mono text-[12px]">03 OWN PAID KEY MODE</span>.
              </p>
            </div>

            <div className="pt-3 border-t border-[#E4DDD0] flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => onNavigate('intelligence')}
                className="px-3.5 py-2 bg-[#FAF8F4] border border-[#E4DDD0] hover:border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#B69A65]" />
                <span>Write Script Automatically</span>
              </button>
              <button
                type="button"
                onClick={() => onNavigate('publishing')}
                className="px-3.5 py-2 bg-[#FAF8F4] border border-[#E4DDD0] hover:border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Video className="w-3.5 h-3.5 text-[#777D68]" />
                <span>Go to Publishing</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
