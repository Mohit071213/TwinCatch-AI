import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ExternalLink,
  Link2,
  RefreshCw,
  Send,
  Share2,
  ShieldCheck,
  UploadCloud,
  Workflow,
  Youtube,
} from 'lucide-react';
import type {
  ConnectorAuthType,
  ConnectorHttpMethod,
  WorkspaceMode,
  WorkspaceState,
  YouTubePublishSession,
  YouTubeVisibility,
} from '../types';
import {
  apiRequest,
  formatDateShort,
  getYouTubeUploadSession,
  retryYouTubeUpload,
  runVideoQualityCheck,
  safeExternalHref,
  startYouTubeUpload,
} from '../lib/api';
import {
  getCachedYouTubeAccessToken,
  hasYouTubeUploadScopeInMemory,
  requestYouTubeUploadPermissionPopup,
} from '../lib/youtubeAuth';
import { YouTubeConnectionCard } from './YouTubeConnectionCard';

interface PublishingViewProps {
  workspace: WorkspaceState;
  mode: WorkspaceMode;
  preselectedVideoId?: string;
  onUpdateWorkspace: (w: WorkspaceState) => void;
}

const YOUTUBE_CATEGORY_OPTIONS: Array<{ id: string; name: string }> = [
  { id: '22', name: 'People & Blogs' },
  { id: '28', name: 'Science & Technology' },
  { id: '27', name: 'Education' },
  { id: '24', name: 'Entertainment' },
  { id: '23', name: 'Comedy' },
  { id: '26', name: 'Howto & Style' },
  { id: '1', name: 'Film & Animation' },
  { id: '25', name: 'News & Politics' },
  { id: '10', name: 'Music' },
  { id: '20', name: 'Gaming' },
  { id: '17', name: 'Sports' },
];

function formatMb(bytes: number): string {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(2)} MB`;
}

export const PublishingView: React.FC<PublishingViewProps> = ({
  workspace,
  mode,
  preselectedVideoId,
  onUpdateWorkspace,
}) => {
  const [videoId, setVideoId] = useState(preselectedVideoId || workspace.videos[0]?.id || '');
  const [platform, setPlatform] = useState<'YouTube' | 'Instagram Reels' | 'TikTok' | 'Facebook Reels'>(
    'YouTube'
  );
  const [caption, setCaption] = useState('');
  const [hashtags, setHashtags] = useState('#DigitalTwin, #CreatorStudio, #REALM');
  const [scheduledFor, setScheduledFor] = useState(
    new Date(Date.now() + 86400000).toISOString().slice(0, 16)
  );
  const [dispatchBusyId, setDispatchBusyId] = useState<string | null>(null);
  const [openConnectorId, setOpenConnectorId] = useState<string | null>(null);
  const [channelNotice, setChannelNotice] = useState('');
  const [error, setError] = useState('');

  // Direct YouTube Publishing State
  const ytConnections = workspace.youtubeConnections || [];
  const ytSessions = workspace.youtubePublishSessions || [];
  const [ytChannelId, setYtChannelId] = useState<string>(ytConnections[0]?.channelId || '');
  const [ytTitle, setYtTitle] = useState('');
  const [ytDescription, setYtDescription] = useState('');
  const [ytTags, setYtTags] = useState('REALM, CreatorStudio, Video');
  const [ytCategoryId, setYtCategoryId] = useState('22');
  const [ytVisibility, setYtVisibility] = useState<YouTubeVisibility>('private');
  const [ytMadeForKids, setYtMadeForKids] = useState(false);
  const [ytPublishAt, setYtPublishAt] = useState('');
  const [ytThumbUrl, setYtThumbUrl] = useState('');
  const [ytReviewOpen, setYtReviewOpen] = useState(false);
  const [ytUploading, setYtUploading] = useState(false);
  const [ytRunningQc, setYtRunningQc] = useState(false);
  const [ytIdempotencyKey, setYtIdempotencyKey] = useState(
    () => `yt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  );
  const [activeSession, setActiveSession] = useState<YouTubePublishSession | null>(null);

  const selectedVideo = useMemo(
    () => workspace.videos.find((v) => v.id === videoId) || workspace.videos[0] || null,
    [workspace.videos, videoId]
  );

  const thumbnailAssets = useMemo(
    () => (workspace.assets || []).filter((a) => a.category === 'thumbnail' && a.url),
    [workspace.assets]
  );

  useEffect(() => {
    if (preselectedVideoId) setVideoId(preselectedVideoId);
  }, [preselectedVideoId]);

  useEffect(() => {
    if (selectedVideo) {
      setYtTitle((prev) => (prev ? prev : selectedVideo.title.slice(0, 100)));
      setYtThumbUrl(selectedVideo.thumbnailUrl || '');
      if (!ytDescription) {
        setYtDescription(
          `${selectedVideo.title}\n\nProduced in REALM Creator Studio (${selectedVideo.aspectRatio}, ${selectedVideo.durationSec}s).`
        );
      }
    }
  }, [selectedVideo?.id]);

  useEffect(() => {
    if (!ytChannelId && ytConnections.length > 0) {
      setYtChannelId(ytConnections[0].channelId);
    } else if (ytChannelId && !ytConnections.some((c) => c.channelId === ytChannelId)) {
      setYtChannelId(ytConnections[0]?.channelId || '');
    }
  }, [ytConnections, ytChannelId]);

  // Poll active YouTube upload session until terminal status
  useEffect(() => {
    if (
      !activeSession ||
      !['pending', 'uploading', 'reconciling'].includes(activeSession.status)
    ) {
      return;
    }
    let active = true;
    const timer = setInterval(async () => {
      try {
        const res = await getYouTubeUploadSession(mode, activeSession.id);
        if (!active) return;
        setActiveSession(res.session);
        if (res.session.status === 'published' || res.session.status === 'failed') {
          const fresh = await apiRequest<WorkspaceState>(`/api/workspace?mode=${mode}`, mode);
          if (active) onUpdateWorkspace(fresh);
          if (res.session.status === 'published' && res.session.youtubeWatchUrl) {
            setChannelNotice(
              `YouTube upload confirmed: "${res.session.title}" is now ${res.session.visibility} at ${res.session.youtubeWatchUrl}`
            );
          } else if (res.session.status === 'failed' && res.session.error) {
            setError(res.session.error);
          }
        }
      } catch {
        // transient poll hiccup ignored until next interval
      }
    }, 700);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [activeSession?.id, activeSession?.status, mode]);

  const igConnector = workspace.integrations.find((i) => i.id === 'instagram_direct');
  const fbConnector = workspace.integrations.find((i) => i.id === 'facebook_direct');
  const n8nConnector = workspace.integrations.find((i) => i.id === 'n8n_http_node');

  const [igAccountId, setIgAccountId] = useState(igConnector?.accountId || '');
  const [igToken, setIgToken] = useState('');
  const [igBaseUrl, setIgBaseUrl] = useState(igConnector?.publicMediaBaseUrl || '');

  const [fbPageId, setFbPageId] = useState(fbConnector?.accountId || '');
  const [fbToken, setFbToken] = useState('');
  const [fbBaseUrl, setFbBaseUrl] = useState(fbConnector?.publicMediaBaseUrl || '');

  const [n8nUrl, setN8nUrl] = useState(n8nConnector?.endpointUrl || '');
  const [n8nMethod, setN8nMethod] = useState<ConnectorHttpMethod>(n8nConnector?.httpMethod || 'POST');
  const [n8nAuthType, setN8nAuthType] = useState<ConnectorAuthType>(n8nConnector?.authType || 'bearer');
  const [n8nToken, setN8nToken] = useState('');
  const [nodeBusyId, setNodeBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (igConnector) {
      setIgAccountId(igConnector.accountId || '');
      setIgToken('');
      setIgBaseUrl(igConnector.publicMediaBaseUrl || '');
    }
    if (fbConnector) {
      setFbPageId(fbConnector.accountId || '');
      setFbToken('');
      setFbBaseUrl(fbConnector.publicMediaBaseUrl || '');
    }
    if (n8nConnector) {
      setN8nUrl(n8nConnector.endpointUrl || '');
      setN8nMethod(n8nConnector.httpMethod || 'POST');
      setN8nAuthType(n8nConnector.authType || 'bearer');
      setN8nToken('');
    }
  }, [igConnector, fbConnector, n8nConnector]);

  const handleRunVideoQc = async () => {
    if (!selectedVideo) return;
    setError('');
    setChannelNotice('');
    setYtRunningQc(true);
    try {
      const res = await runVideoQualityCheck(mode, selectedVideo.id);
      onUpdateWorkspace(res.workspace);
      if (res.qualityValidation?.passed) {
        setChannelNotice(`QC PASS verified for "${selectedVideo.title}": ${res.qualityValidation.notes}`);
      } else {
        setError(`QC check failed: ${res.qualityValidation?.notes || 'Video validation failed.'}`);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to run REALM quality check.');
    } finally {
      setYtRunningQc(false);
    }
  };

  const handleConfirmYouTubeUpload = async () => {
    if (!selectedVideo) {
      setError('Select a rendered QC PASS video first.');
      return;
    }
    if (!selectedVideo.qualityValidation?.passed) {
      setError('Only videos with verified QC PASS can be uploaded to YouTube.');
      return;
    }
    const chosenChannel =
      ytConnections.find((c) => c.channelId === ytChannelId) || ytConnections[0] || null;
    if (!chosenChannel) {
      setError('Connect a YouTube channel above before publishing.');
      return;
    }

    setError('');
    setChannelNotice('');
    setYtUploading(true);
    try {
      let token = getCachedYouTubeAccessToken();
      if (chosenChannel.authMode !== 'backend_oauth' && (!token || !hasYouTubeUploadScopeInMemory())) {
        const authRes = await requestYouTubeUploadPermissionPopup();
        token = authRes.accessToken;
      }

      const tagsList = ytTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      const res = await startYouTubeUpload(
        mode,
        {
          videoId: selectedVideo.id,
          channelId: chosenChannel.channelId,
          title: ytTitle.trim() || selectedVideo.title,
          description: ytDescription.trim(),
          tags: tagsList,
          categoryId: ytCategoryId,
          visibility: ytVisibility,
          madeForKids: ytMadeForKids,
          publishAt: ytVisibility === 'private' && ytPublishAt ? new Date(ytPublishAt).toISOString() : undefined,
          thumbnailUrl: ytThumbUrl || selectedVideo.thumbnailUrl,
          explicitUserConfirmation: true,
          idempotencyKey: ytIdempotencyKey,
        },
        token || undefined
      );

      onUpdateWorkspace(res.workspace);
      setActiveSession(res.session);
      setYtReviewOpen(false);
      setYtIdempotencyKey(`yt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
      if (res.duplicatePrevented) {
        setChannelNotice('Duplicate upload prevented: linked existing YouTube upload session.');
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to start YouTube upload.');
    } finally {
      setYtUploading(false);
    }
  };

  const handleRetryYouTube = async (session: YouTubePublishSession) => {
    setError('');
    setChannelNotice('');
    try {
      const conn = ytConnections.find((c) => c.channelId === session.channelId);
      let token = getCachedYouTubeAccessToken();
      if (conn?.authMode !== 'backend_oauth' && (!token || !hasYouTubeUploadScopeInMemory())) {
        const authRes = await requestYouTubeUploadPermissionPopup();
        token = authRes.accessToken;
      }
      const res = await retryYouTubeUpload(mode, session.id, token || undefined);
      onUpdateWorkspace(res.workspace);
      setActiveSession(res.session);
      if (res.duplicatePrevented && res.session.youtubeWatchUrl) {
        setChannelNotice(`Reconciled existing YouTube upload: ${res.session.youtubeWatchUrl}`);
      }
    } catch (err: any) {
      setError(err?.message || 'Retry failed.');
    }
  };

  const handleSaveAndTestConnector = async (connectorId: string) => {
    setError('');
    setChannelNotice('');
    setNodeBusyId(connectorId);
    try {
      const payload =
        connectorId === 'instagram_direct'
          ? { accountId: igAccountId, apiToken: igToken, publicMediaBaseUrl: igBaseUrl }
          : connectorId === 'facebook_direct'
            ? { accountId: fbPageId, apiToken: fbToken, publicMediaBaseUrl: fbBaseUrl }
            : { endpointUrl: n8nUrl, httpMethod: n8nMethod, authType: n8nAuthType, apiToken: n8nToken };

      await apiRequest<WorkspaceState>(`/api/integrations/${connectorId}`, mode, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const tested = await apiRequest<WorkspaceState>(`/api/integrations/${connectorId}/test`, mode, {
        method: 'POST',
      });
      onUpdateWorkspace(tested);
      const updatedConn = tested.integrations.find((c) => c.id === connectorId);
      setChannelNotice(updatedConn?.lastTestResult?.message || 'Connector updated.');
    } catch (err: any) {
      setError(err.message);
    } finally {
      setNodeBusyId(null);
    }
  };

  const handleCreateDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!videoId) {
      setError('Select a rendered video from Video Library first.');
      return;
    }
    setError('');
    try {
      const updated = await apiRequest<WorkspaceState>('/api/publishing/draft', mode, {
        method: 'POST',
        body: JSON.stringify({
          videoId,
          platform,
          caption,
          hashtags: hashtags
            .split(',')
            .map((h) => h.trim())
            .filter(Boolean),
          scheduledFor,
        }),
      });
      onUpdateWorkspace(updated);
      setCaption('');
    } catch (err: any) {
      setError(err.message);
    }
  };

  const handleApproveDraft = async (id: string) => {
    const updated = await apiRequest<WorkspaceState>(`/api/publishing/${id}`, mode, {
      method: 'PUT',
      body: JSON.stringify({ approvalStatus: 'approved', publishStatus: 'scheduled' }),
    });
    onUpdateWorkspace(updated);
  };

  const handleDispatch = async (id: string, targetConnectorId?: string) => {
    setError('');
    setChannelNotice('');
    setDispatchBusyId(`${id}:${targetConnectorId || 'auto'}`);
    try {
      const updated = await apiRequest<WorkspaceState>(`/api/publishing/${id}/dispatch`, mode, {
        method: 'POST',
        body: JSON.stringify({ targetConnectorId }),
      });
      onUpdateWorkspace(updated);
      const latest = updated.publishingDrafts.find((d) => d.id === id);
      if (latest?.statusNote) setChannelNotice(latest.statusNote);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setDispatchBusyId(null);
    }
  };

  const qcPassed = Boolean(selectedVideo?.qualityValidation?.passed);
  const selectedChannel =
    ytConnections.find((c) => c.channelId === ytChannelId) || ytConnections[0] || null;

  return (
    <div className="space-y-6">
      <div className="border-b border-[#E4DDD0] pb-6">
        <div className="text-[11px] font-mono uppercase tracking-[0.16em] text-[#B69A65] font-semibold">
          YouTube Official API · Direct Social Graph · n8n HTTP Node
        </div>
        <h1 className="font-editorial text-[34px] text-[#242421] mt-1">Publishing</h1>
        <p className="text-[14px] text-[#77766F] mt-1">
          Publish QC-approved REALM videos directly to YouTube via official Google OAuth 2.0 resumable uploads,
          or dispatch Reels &amp; webhook campaigns to Instagram, Facebook, and n8n.
        </p>
      </div>

      {error && (
        <div className="p-3.5 bg-[#9E3B33]/10 border border-[#9E3B33]/30 text-[#9E3B33] text-[13px] rounded-sm">
          {error}
        </div>
      )}
      {channelNotice && (
        <div className="p-3.5 bg-[#EFE8D8] border border-[#B69A65]/50 text-[#242421] text-[13px] rounded-sm">
          {channelNotice}
        </div>
      )}

      {/* YouTube Channel Connection Summary Card */}
      <YouTubeConnectionCard
        mode={mode}
        workspace={workspace}
        onUpdateWorkspace={onUpdateWorkspace}
        compact
      />

      {/* Direct Publish to YouTube Workspace */}
      <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E4DDD0] pb-3">
          <div>
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-[0.14em] text-[#B69A65] font-semibold">
              <Youtube className="w-3.5 h-3.5" />
              <span>Direct Video Publishing · Default Private + Mandatory QC Pass</span>
            </div>
            <h2 className="font-editorial text-[24px] text-[#242421] mt-0.5">Publish to YouTube</h2>
          </div>

          {selectedVideo && (
            <div className="flex items-center gap-2">
              {qcPassed ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#E9ECE4] border border-[#777D68]/40 text-[#242421] text-[11.5px] font-mono font-semibold rounded-sm">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#777D68]" />
                  <span>QC PASS · Ready to Publish</span>
                </span>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#9E3B33]/10 border border-[#9E3B33]/35 text-[#9E3B33] text-[11.5px] font-mono font-semibold rounded-sm">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>QC Required (Blocked)</span>
                  </span>
                  <button
                    type="button"
                    disabled={ytRunningQc}
                    onClick={() => void handleRunVideoQc()}
                    className="px-3 py-1 bg-[#242421] text-[#F6F3EC] text-[11.5px] font-semibold rounded-sm inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className={`w-3 h-3 ${ytRunningQc ? 'animate-spin' : ''}`} />
                    <span>{ytRunningQc ? 'Running QC...' : 'Run REALM QC'}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left Column: Video, Channel & Metadata */}
          <div className="lg:col-span-8 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  1. Select Studio Video
                </label>
                <select
                  value={selectedVideo?.id || ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setVideoId(nextId);
                    const found = workspace.videos.find((v) => v.id === nextId);
                    if (found) {
                      setYtTitle(found.title.slice(0, 100));
                      setYtThumbUrl(found.thumbnailUrl || '');
                    }
                    setYtReviewOpen(false);
                  }}
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FAF8F4] text-[13px] rounded-sm"
                >
                  {workspace.videos.length === 0 ? (
                    <option value="">No rendered videos yet</option>
                  ) : (
                    workspace.videos.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.qualityValidation?.passed ? '[QC PASS]' : '[Needs QC]'} [{v.aspectRatio}] {v.title}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  2. Target YouTube Channel
                </label>
                <select
                  value={ytChannelId}
                  onChange={(e) => setYtChannelId(e.target.value)}
                  disabled={ytConnections.length === 0}
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FAF8F4] text-[13px] rounded-sm disabled:opacity-60"
                >
                  {ytConnections.length === 0 ? (
                    <option value="">Connect YouTube channel above first</option>
                  ) : (
                    ytConnections.map((c) => (
                      <option key={c.id} value={c.channelId}>
                        {c.channelTitle} ({c.status})
                      </option>
                    ))
                  )}
                </select>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F]">
                  Video Title
                </label>
                <span className="text-[10.5px] font-mono text-[#77766F]">{ytTitle.length}/100</span>
              </div>
              <input
                type="text"
                maxLength={100}
                value={ytTitle}
                onChange={(e) => setYtTitle(e.target.value)}
                placeholder="Enter compelling YouTube video title..."
                className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13.5px] rounded-sm"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F]">
                  Description
                </label>
                <span className="text-[10.5px] font-mono text-[#77766F]">{ytDescription.length}/5000</span>
              </div>
              <textarea
                rows={4}
                maxLength={5000}
                value={ytDescription}
                onChange={(e) => setYtDescription(e.target.value)}
                placeholder="Video summary, timestamps, and credits..."
                className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] rounded-sm"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  Tags (comma separated)
                </label>
                <input
                  type="text"
                  value={ytTags}
                  onChange={(e) => setYtTags(e.target.value)}
                  placeholder="ai video, explainer, science"
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  Category
                </label>
                <select
                  value={ytCategoryId}
                  onChange={(e) => setYtCategoryId(e.target.value)}
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] rounded-sm"
                >
                  {YOUTUBE_CATEGORY_OPTIONS.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  Visibility (Default Private)
                </label>
                <select
                  value={ytVisibility}
                  onChange={(e) => setYtVisibility(e.target.value as YouTubeVisibility)}
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] font-semibold rounded-sm"
                >
                  <option value="private">Private (Recommended Safe Default)</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="public">Public</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  Audience Setting
                </label>
                <select
                  value={ytMadeForKids ? 'yes' : 'no'}
                  onChange={(e) => setYtMadeForKids(e.target.value === 'yes')}
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] rounded-sm"
                >
                  <option value="no">No, not made for kids</option>
                  <option value="yes">Yes, made for kids</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                  Optional Scheduled Publish
                </label>
                <input
                  type="datetime-local"
                  disabled={ytVisibility !== 'private'}
                  value={ytPublishAt}
                  onChange={(e) => setYtPublishAt(e.target.value)}
                  className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] rounded-sm disabled:opacity-50"
                  title="YouTube scheduled publish requires Visibility = Private"
                />
              </div>
            </div>
          </div>

          {/* Right Column: Thumbnail + Explicit Review & Upload Progress */}
          <div className="lg:col-span-4 space-y-4">
            <div className="bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm p-4 space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F]">
                Thumbnail Preview
              </div>
              <div className="aspect-video bg-[#1A1917] border border-[#E4DDD0] rounded-sm overflow-hidden flex items-center justify-center">
                {ytThumbUrl || selectedVideo?.thumbnailUrl ? (
                  <img
                    src={ytThumbUrl || selectedVideo?.thumbnailUrl}
                    alt={ytTitle || 'Thumbnail'}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <span className="text-[11.5px] font-mono text-[#77766F]">No poster frame</span>
                )}
              </div>
              {thumbnailAssets.length > 0 && (
                <select
                  value={ytThumbUrl}
                  onChange={(e) => setYtThumbUrl(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12px] rounded-sm"
                >
                  {selectedVideo?.thumbnailUrl && (
                    <option value={selectedVideo.thumbnailUrl}>Video Default Cover</option>
                  )}
                  {thumbnailAssets.map((a) => (
                    <option key={a.id} value={a.url}>
                      {a.title}
                    </option>
                  ))}
                </select>
              )}
              {selectedVideo?.qualityValidation && (
                <div className="text-[11px] font-mono text-[#77766F] leading-snug">
                  QC Note: {selectedVideo.qualityValidation.notes}
                </div>
              )}
            </div>

            {!ytReviewOpen ? (
              <button
                type="button"
                disabled={!selectedVideo || !qcPassed || !selectedChannel}
                onClick={() => setYtReviewOpen(true)}
                className="w-full py-2.5 px-4 bg-[#242421] hover:bg-[#3A3934] disabled:opacity-45 text-[#F6F3EC] text-[13px] font-semibold rounded-sm inline-flex items-center justify-center gap-2"
              >
                <UploadCloud className="w-4 h-4 text-[#B69A65]" />
                <span>Review Metadata &amp; Publish to YouTube</span>
              </button>
            ) : (
              <div className="p-4 bg-[#EFE8D8]/70 border border-[#B69A65] rounded-sm space-y-3 text-[12px]">
                <div className="font-semibold text-[#242421]">Confirm Explicit YouTube Publish</div>
                <ul className="space-y-1 text-[#242421] font-mono text-[11px]">
                  <li>Channel: {selectedChannel?.channelTitle}</li>
                  <li>Title: {(ytTitle || selectedVideo?.title || '').slice(0, 48)}</li>
                  <li>Visibility: {ytVisibility.toUpperCase()}</li>
                  <li>Audience: {ytMadeForKids ? 'Made for kids' : 'Not made for kids'}</li>
                  <li>QC Status: PASS Verified</li>
                </ul>
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    disabled={ytUploading}
                    onClick={() => void handleConfirmYouTubeUpload()}
                    className="flex-1 py-2 px-3 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm"
                  >
                    {ytUploading ? 'Starting Upload...' : 'Confirm & Upload MP4'}
                  </button>
                  <button
                    type="button"
                    disabled={ytUploading}
                    onClick={() => setYtReviewOpen(false)}
                    className="px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[#242421] text-[12px] rounded-sm"
                  >
                    Edit
                  </button>
                </div>
              </div>
            )}

            {/* Live Upload Progress Box */}
            {activeSession && (
              <div className="p-4 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm space-y-2 text-[12px]">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="font-semibold text-[#242421] uppercase">
                    Status: {activeSession.status}
                  </span>
                  <span className="tabular-nums text-[#77766F]">{activeSession.progressPct}%</span>
                </div>
                <div className="w-full h-2 bg-[#E4DDD0] rounded-sm overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      activeSession.status === 'failed'
                        ? 'bg-[#9E3B33]'
                        : activeSession.status === 'published'
                          ? 'bg-[#777D68]'
                          : 'bg-[#B69A65]'
                    }`}
                    style={{ width: `${activeSession.progressPct}%` }}
                  />
                </div>
                <div className="text-[11px] font-mono text-[#77766F] tabular-nums">
                  {formatMb(activeSession.bytesUploaded)} / {formatMb(activeSession.totalBytes)}
                </div>
                {activeSession.youtubeWatchUrl && safeExternalHref(activeSession.youtubeWatchUrl) && (
                  <a
                    href={safeExternalHref(activeSession.youtubeWatchUrl)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#242421] hover:text-[#B69A65] underline"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open on YouTube ({activeSession.youtubeVideoId})</span>
                  </a>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Persistent YouTube Publishing History */}
        <div className="pt-4 border-t border-[#E4DDD0] space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-editorial text-[20px] text-[#242421]">YouTube Publishing History</h3>
            <span className="text-[11.5px] font-mono text-[#77766F]">
              {ytSessions.length} upload session{ytSessions.length === 1 ? '' : 's'}
            </span>
          </div>

          {ytSessions.length === 0 ? (
            <div className="p-4 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm text-[12.5px] text-[#77766F]">
              No YouTube uploads executed yet. Only confirmed uploads appear here with real YouTube video URLs.
            </div>
          ) : (
            <div className="divide-y divide-[#E4DDD0] border border-[#E4DDD0] rounded-sm bg-[#FAF8F4]">
              {ytSessions.map((s) => {
                const href = safeExternalHref(s.youtubeWatchUrl);
                return (
                  <div
                    key={s.id}
                    className="p-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 text-[12.5px]"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase">
                        <span
                          className={`font-semibold ${
                            s.status === 'published'
                              ? 'text-[#777D68]'
                              : s.status === 'failed'
                                ? 'text-[#9E3B33]'
                                : 'text-[#A66E1E]'
                          }`}
                        >
                          {s.status}
                        </span>
                        <span>·</span>
                        <span>{s.visibility}</span>
                        <span>·</span>
                        <span>{s.channelTitle}</span>
                        <span>·</span>
                        <span>{formatDateShort(s.updatedAt)}</span>
                      </div>
                      <div className="font-semibold text-[#242421] truncate">{s.title}</div>
                      {s.error && <div className="text-[11.5px] text-[#9E3B33]">{s.error}</div>}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noreferrer"
                          className="px-3 py-1.5 bg-[#FFFFFF] border border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 hover:bg-[#EFE8D8]"
                        >
                          <ExternalLink className="w-3.5 h-3.5 text-[#B69A65]" />
                          <span>View ({s.youtubeVideoId})</span>
                        </a>
                      ) : s.status === 'failed' ? (
                        <button
                          type="button"
                          onClick={() => void handleRetryYouTube(s)}
                          className="px-3 py-1.5 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5 text-[#B69A65]" />
                          <span>Retry Safely (No Duplicate)</span>
                        </button>
                      ) : (
                        <span className="text-[11.5px] font-mono text-[#77766F] tabular-nums">
                          {s.progressPct}% ({formatMb(s.bytesUploaded)})
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Direct Instagram, Facebook & n8n HTTP Node Quick Connect Bar */}
      <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E4DDD0] pb-3">
          <div>
            <div className="text-[11px] font-mono uppercase tracking-[0.12em] text-[#B69A65] font-semibold">
              Connected Distribution Channels &amp; HTTP API Node
            </div>
            <p className="text-[12.5px] text-[#77766F]">
              Configure your Meta tokens or custom API HTTP node directly here before posting Reels.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {[
            {
              id: 'instagram_direct',
              title: 'Instagram Direct (Graph API)',
              conn: igConnector,
              icon: Share2,
              meta: igConnector?.accountId ? `IG ID ${igConnector.accountId}` : 'Requires IG Business ID + Token',
            },
            {
              id: 'facebook_direct',
              title: 'Facebook Page Reels (Graph API)',
              conn: fbConnector,
              icon: Link2,
              meta: fbConnector?.accountId ? `Page ID ${fbConnector.accountId}` : 'Requires Page ID + Token',
            },
            {
              id: 'n8n_http_node',
              title: 'n8n HTTP Request Node',
              conn: n8nConnector,
              icon: Workflow,
              meta: n8nConnector?.endpointUrl
                ? `${n8nConnector.httpMethod || 'POST'} · ${n8nConnector.authType || 'none'}`
                : 'Custom API / Webhook + Token',
            },
          ].map((item) => {
            const Icon = item.icon;
            const status = item.conn?.status || 'unconfigured';
            const expanded = openConnectorId === item.id;
            return (
              <div key={item.id} className="border border-[#E4DDD0] bg-[#FAF8F4] rounded-sm p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Icon className="w-4 h-4 text-[#B69A65] shrink-0" />
                    <div className="font-semibold text-[13.5px] text-[#242421] truncate">{item.title}</div>
                  </div>
                  <span
                    className={`text-[10.5px] font-mono uppercase font-semibold whitespace-nowrap shrink-0 ${
                      status === 'connected' || status === 'reachable'
                        ? 'text-[#777D68]'
                        : status === 'unreachable'
                          ? 'text-[#9E3B33]'
                          : 'text-[#A66E1E]'
                    }`}
                  >
                    {status}
                  </span>
                </div>
                <div className="text-[11.5px] font-mono text-[#77766F] truncate">{item.meta}</div>
                <button
                  type="button"
                  onClick={() => setOpenConnectorId(expanded ? null : item.id)}
                  className="w-full py-1.5 px-3 bg-[#FFFFFF] border border-[#E4DDD0] hover:border-[#242421] text-[12px] font-semibold text-[#242421] rounded-sm"
                >
                  {expanded ? 'Hide Credentials' : 'Connect / Edit API & Token'}
                </button>
              </div>
            );
          })}
        </div>

        {openConnectorId === 'instagram_direct' && (
          <div className="p-4 bg-[#F6F3EC] border border-[#E4DDD0] rounded-sm grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-3">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                IG Business Account ID
              </label>
              <input
                type="text"
                value={igAccountId}
                onChange={(e) => setIgAccountId(e.target.value)}
                placeholder="178414..."
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                Meta Graph Access Token
              </label>
              <input
                type="password"
                value={igToken}
                onChange={(e) => setIgToken(e.target.value)}
                placeholder={
                  igConnector?.hasApiToken
                    ? `Saved (${igConnector.maskedApiToken || '••••'}) — paste new to replace`
                    : 'EAAG...'
                }
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-3">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                Public Video URL Origin
              </label>
              <input
                type="url"
                value={igBaseUrl}
                onChange={(e) => setIgBaseUrl(e.target.value)}
                placeholder="https://studio.example.com"
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-2">
              <button
                type="button"
                disabled={nodeBusyId === 'instagram_direct'}
                onClick={() => void handleSaveAndTestConnector('instagram_direct')}
                className="w-full py-1.5 px-3 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center justify-center gap-1.5"
              >
                <RefreshCw className={`w-3 h-3 ${nodeBusyId === 'instagram_direct' ? 'animate-spin' : ''}`} />
                <span>Save &amp; Test</span>
              </button>
            </div>
          </div>
        )}

        {openConnectorId === 'facebook_direct' && (
          <div className="p-4 bg-[#F6F3EC] border border-[#E4DDD0] rounded-sm grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-3">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                Facebook Page ID
              </label>
              <input
                type="text"
                value={fbPageId}
                onChange={(e) => setFbPageId(e.target.value)}
                placeholder="102938..."
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                Page Access Token
              </label>
              <input
                type="password"
                value={fbToken}
                onChange={(e) => setFbToken(e.target.value)}
                placeholder={
                  fbConnector?.hasApiToken
                    ? `Saved (${fbConnector.maskedApiToken || '••••'}) — paste new to replace`
                    : 'EAAG...'
                }
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-3">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                Public Video URL Origin
              </label>
              <input
                type="url"
                value={fbBaseUrl}
                onChange={(e) => setFbBaseUrl(e.target.value)}
                placeholder="https://studio.example.com"
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-2">
              <button
                type="button"
                disabled={nodeBusyId === 'facebook_direct'}
                onClick={() => void handleSaveAndTestConnector('facebook_direct')}
                className="w-full py-1.5 px-3 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center justify-center gap-1.5"
              >
                <RefreshCw className={`w-3 h-3 ${nodeBusyId === 'facebook_direct' ? 'animate-spin' : ''}`} />
                <span>Save &amp; Test</span>
              </button>
            </div>
          </div>
        )}

        {openConnectorId === 'n8n_http_node' && (
          <div className="p-4 bg-[#F6F3EC] border border-[#E4DDD0] rounded-sm grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-2">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">Method</label>
              <select
                value={n8nMethod}
                onChange={(e) => setN8nMethod(e.target.value as ConnectorHttpMethod)}
                className="w-full px-2.5 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              >
                <option value="POST">POST</option>
                <option value="PUT">PUT</option>
                <option value="PATCH">PATCH</option>
                <option value="GET">GET</option>
              </select>
            </div>
            <div className="md:col-span-4">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                HTTP Request Endpoint URL
              </label>
              <input
                type="url"
                value={n8nUrl}
                onChange={(e) => setN8nUrl(e.target.value)}
                placeholder="https://n8n.example.com/webhook/post-reel"
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">Auth Type</label>
              <select
                value={n8nAuthType}
                onChange={(e) => setN8nAuthType(e.target.value as ConnectorAuthType)}
                className="w-full px-2.5 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] rounded-sm"
              >
                <option value="bearer">Bearer</option>
                <option value="header_key">Header Key</option>
                <option value="query_token">Query Token</option>
                <option value="basic">Basic Auth</option>
                <option value="none">None</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="block text-[10.5px] font-semibold uppercase text-[#77766F] mb-1">
                API Token / Key
              </label>
              <input
                type="password"
                value={n8nToken}
                onChange={(e) => setN8nToken(e.target.value)}
                placeholder={
                  n8nConnector?.hasApiToken
                    ? `Saved (${n8nConnector.maskedApiToken || '••••'})`
                    : 'Token...'
                }
                className="w-full px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
              />
            </div>
            <div className="md:col-span-2">
              <button
                type="button"
                disabled={nodeBusyId === 'n8n_http_node'}
                onClick={() => void handleSaveAndTestConnector('n8n_http_node')}
                className="w-full py-1.5 px-3 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center justify-center gap-1.5"
              >
                <RefreshCw className={`w-3 h-3 ${nodeBusyId === 'n8n_http_node' ? 'animate-spin' : ''}`} />
                <span>Save &amp; Test</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* New Publishing Draft Composer */}
      <form
        onSubmit={handleCreateDraft}
        className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-6 space-y-4"
      >
        <h2 className="font-editorial text-[22px] text-[#242421]">Prepare Campaign Package</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
              Rendered Video
            </label>
            <select
              value={videoId}
              onChange={(e) => setVideoId(e.target.value)}
              className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#F6F3EC] text-[13px] rounded-sm"
            >
              <option value="">Select video...</option>
              {workspace.videos.map((v) => (
                <option key={v.id} value={v.id}>
                  [{v.aspectRatio}] {v.title}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
              Target Platform
            </label>
            <select
              value={platform}
              onChange={(e) => setPlatform(e.target.value as any)}
              className="w-full px-3 py-2 border border-[#E4DDD0] text-[13px] rounded-sm"
            >
              <option value="YouTube">YouTube</option>
              <option value="Instagram Reels">Instagram Reels</option>
              <option value="Facebook Reels">Facebook Reels</option>
              <option value="TikTok">TikTok</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
              Schedule Slot
            </label>
            <input
              type="datetime-local"
              value={scheduledFor}
              onChange={(e) => setScheduledFor(e.target.value)}
              className="w-full px-3 py-2 border border-[#E4DDD0] text-[13px] rounded-sm"
            />
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="md:col-span-2">
            <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
              Platform Caption
            </label>
            <textarea
              rows={2}
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder="Write your caption and call to action..."
              className="w-full px-3 py-2 border border-[#E4DDD0] text-[13.5px] rounded-sm"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
              Hashtags (comma separated)
            </label>
            <textarea
              rows={2}
              value={hashtags}
              onChange={(e) => setHashtags(e.target.value)}
              className="w-full px-3 py-2 border border-[#E4DDD0] text-[13px] rounded-sm"
            />
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="submit"
            className="px-5 py-2.5 bg-[#242421] text-[#F6F3EC] text-[12.5px] font-semibold rounded-sm"
          >
            Create Publishing Draft
          </button>
        </div>
      </form>

      {/* Publishing Queue */}
      <section className="space-y-4">
        {workspace.publishingDrafts.length === 0 ? (
          <div className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-10 text-center text-[13.5px] text-[#77766F]">
            No publishing drafts created yet.
          </div>
        ) : (
          workspace.publishingDrafts.map((draft) => {
            const directTargetId =
              draft.platform === 'Facebook Reels' ? 'facebook_direct' : 'instagram_direct';
            const directLabel =
              draft.platform === 'Facebook Reels'
                ? 'Post Direct to Facebook'
                : 'Post Direct to Instagram';
            return (
              <article
                key={draft.id}
                className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-5 flex flex-col lg:flex-row gap-5 justify-between"
              >
                <div className="flex gap-4 min-w-0">
                  <div className="w-20 h-28 bg-[#1A1917] shrink-0 border border-[#E4DDD0] overflow-hidden rounded-sm">
                    {draft.thumbnailUrl && (
                      <img
                        src={draft.thumbnailUrl}
                        alt={draft.videoTitle}
                        className="w-full h-full object-cover"
                      />
                    )}
                  </div>
                  <div className="space-y-1.5 min-w-0">
                    <div className="text-[11px] font-mono uppercase text-[#B69A65]">
                      {draft.platform} · {draft.aspectRatio} · Status: {draft.publishStatus}
                      {draft.receiptId ? ` · Receipt ${draft.receiptId}` : ''}
                    </div>
                    <h3 className="font-editorial text-[20px] text-[#242421]">{draft.videoTitle}</h3>
                    <p className="text-[13px] text-[#242421]">{draft.caption}</p>
                    <div className="text-[12px] font-mono text-[#77766F]">{draft.hashtags.join(' ')}</div>
                    <div className="text-[11.5px] text-[#77766F] flex flex-wrap items-center gap-1.5 pt-1">
                      <Calendar className="w-3.5 h-3.5 shrink-0" />
                      <span>Scheduled {draft.scheduledFor.replace('T', ' ')}</span>
                      <span>·</span>
                      <span>{draft.statusNote}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col justify-end gap-2 shrink-0 min-w-[205px]">
                  <button
                    type="button"
                    onClick={() => void handleApproveDraft(draft.id)}
                    disabled={draft.approvalStatus === 'approved'}
                    className={`px-3.5 py-2 text-[12px] font-semibold rounded-sm inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                      draft.approvalStatus === 'approved'
                        ? 'bg-[#E9ECE4] text-[#777D68] border border-[#777D68]/40'
                        : 'bg-[#777D68] text-[#FFFFFF]'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>{draft.approvalStatus === 'approved' ? 'Human Approved' : 'Approve Draft'}</span>
                  </button>
                  {draft.platform !== 'TikTok' && draft.platform !== 'YouTube' && (
                    <button
                      type="button"
                      disabled={dispatchBusyId === `${draft.id}:${directTargetId}`}
                      onClick={() => void handleDispatch(draft.id, directTargetId)}
                      className="px-3.5 py-2 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center justify-center gap-1.5 hover:bg-[#3A3934] whitespace-nowrap"
                    >
                      <Share2 className="w-3.5 h-3.5 text-[#B69A65]" />
                      <span>
                        {dispatchBusyId === `${draft.id}:${directTargetId}` ? 'Posting...' : directLabel}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={dispatchBusyId === `${draft.id}:n8n_http_node`}
                    onClick={() => void handleDispatch(draft.id, 'n8n_http_node')}
                    className="px-3.5 py-2 bg-[#FFFFFF] border border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center justify-center gap-1.5 hover:bg-[#EFE8D8] whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5 text-[#B69A65]" />
                    <span>
                      {dispatchBusyId === `${draft.id}:n8n_http_node`
                        ? 'Sending...'
                        : 'Dispatch via n8n HTTP Node'}
                    </span>
                  </button>
                </div>
              </article>
            );
          })
        )}
      </section>
    </div>
  );
};
