import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  ShieldCheck,
  Unplug,
  Youtube,
} from 'lucide-react';
import type { WorkspaceMode, WorkspaceState, YouTubeConnectionSummary } from '../types';
import {
  checkYouTubeConnection,
  connectYouTubeWithToken,
  disconnectYouTubeConnection,
  formatDateShort,
  getYouTubeIntegrationStatus,
  type YouTubeQuotaStatus,
  type YouTubeSetupGuide,
} from '../lib/api';
import {
  connectYouTubePopup,
  disconnectYouTubeClientAuth,
  getCachedYouTubeAccessToken,
} from '../lib/youtubeAuth';

function GoogleGLogo() {
  return (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

export const YouTubeConnectionCard: React.FC<{
  mode: WorkspaceMode;
  workspace: WorkspaceState;
  onUpdateWorkspace: (w: WorkspaceState) => void;
  compact?: boolean;
}> = ({ mode, workspace, onUpdateWorkspace, compact = false }) => {
  const [quota, setQuota] = useState<YouTubeQuotaStatus | null>(null);
  const [setupGuide, setSetupGuide] = useState<YouTubeSetupGuide | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const connections: YouTubeConnectionSummary[] = workspace.youtubeConnections || [];

  useEffect(() => {
    let active = true;
    void getYouTubeIntegrationStatus(mode)
      .then((res) => {
        if (!active) return;
        setQuota(res.quota);
        setSetupGuide(res.setupGuide);
      })
      .catch(() => {
        // fallback gracefully if offline
      });
    return () => {
      active = false;
    };
  }, [mode, workspace.youtubeConnections?.length, workspace.youtubeQuotaDailyUsed?.units]);

  const handleConnectYouTube = async () => {
    setBusyAction('connect');
    setNotice('');
    setError('');
    try {
      const popupRes = await connectYouTubePopup({ includeUploadScope: false });
      const res = await connectYouTubeWithToken(mode, {
        accessToken: popupRes.accessToken,
        scopes: popupRes.scopes,
        googleAccountEmail: popupRes.email,
      });
      onUpdateWorkspace(res.workspace);
      setQuota(res.quota);
      setNotice(
        `Connected YouTube channel "${res.connection.channelTitle}" (${res.connection.channelId}) with read-only scope.`
      );
    } catch (err: any) {
      setError(err?.message || 'Could not complete YouTube authorization.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckConnection = async (conn: YouTubeConnectionSummary) => {
    setBusyAction(`check:${conn.id}`);
    setNotice('');
    setError('');
    try {
      let token = getCachedYouTubeAccessToken();
      if (!token && conn.authMode !== 'backend_oauth') {
        const refreshed = await connectYouTubePopup({ includeUploadScope: conn.uploadScopeGranted });
        token = refreshed.accessToken;
      }
      const res = await checkYouTubeConnection(mode, conn.id, token || undefined);
      onUpdateWorkspace(res.workspace);
      if (res.quota) setQuota(res.quota);
      setNotice(res.message || `Verified active access to ${conn.channelTitle}.`);
    } catch (err: any) {
      if (err?.payload?.workspace) {
        onUpdateWorkspace(err.payload.workspace);
      }
      setError(err?.message || 'YouTube connection check failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnect = async (conn: YouTubeConnectionSummary) => {
    setBusyAction(`disconnect:${conn.id}`);
    setNotice('');
    setError('');
    try {
      const token = getCachedYouTubeAccessToken();
      const res = await disconnectYouTubeConnection(mode, conn.id, token || undefined);
      await disconnectYouTubeClientAuth();
      onUpdateWorkspace(res.workspace);
      setQuota(res.quota);
      setConfirmDisconnectId(null);
      setNotice(`Disconnected ${conn.channelTitle} and cleared stored credentials.`);
    } catch (err: any) {
      setError(err?.message || 'Failed to disconnect YouTube channel.');
    } finally {
      setBusyAction(null);
    }
  };

  const quotaPct = quota ? Math.min(100, Math.round((quota.units / Math.max(1, quota.limit)) * 100)) : 0;

  return (
    <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-6 space-y-5">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-[#E4DDD0] pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-[0.14em] text-[#B69A65] font-semibold">
            <Youtube className="w-3.5 h-3.5" />
            <span>Official YouTube Data API v3 · Google OAuth 2.0</span>
          </div>
          <h2 className="font-editorial text-[24px] text-[#242421]">
            YouTube Channel Connection
          </h2>
          <p className="text-[13px] text-[#77766F] max-w-2xl">
            Connect your YouTube channel with one-click Google Sign-In. Starts with minimal read-only permission
            and requests upload access only when you explicitly confirm publishing a QC PASS video.
          </p>
        </div>

        <button
          type="button"
          disabled={busyAction === 'connect'}
          onClick={() => void handleConnectYouTube()}
          className="px-4 py-2.5 bg-[#FFFFFF] border border-[#242421] hover:bg-[#FAF8F4] text-[#242421] text-[13px] font-semibold rounded-sm inline-flex items-center gap-2.5 shrink-0 shadow-[0_1px_0_rgba(36,36,33,0.08)]"
        >
          <GoogleGLogo />
          <span>
            {busyAction === 'connect'
              ? 'Authorizing Google...'
              : connections.length > 0
                ? 'Connect / Switch Channel'
                : 'Connect YouTube'}
          </span>
        </button>
      </div>

      {notice && (
        <div className="p-3 bg-[#E9ECE4] border border-[#777D68]/40 text-[#242421] text-[12.5px] rounded-sm flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 text-[#777D68] shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className="p-3 bg-[#9E3B33]/10 border border-[#9E3B33]/35 text-[#9E3B33] text-[12.5px] rounded-sm flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {connections.length === 0 ? (
        <div className="bg-[#FAF8F4] border border-dashed border-[#D5CCB9] rounded-sm p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-[13.5px] font-semibold text-[#242421]">No YouTube channel connected yet</div>
            <p className="text-[12.5px] text-[#77766F]">
              Click <strong>Connect YouTube</strong> above to sign in with Google, select your channel, and link
              it securely without manually pasting any tokens or API keys.
            </p>
          </div>
          <div className="inline-flex items-center gap-1.5 text-[11px] font-mono text-[#777D68] shrink-0">
            <ShieldCheck className="w-4 h-4" />
            <span>Zero Manual Token Pasting</span>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {connections.map((conn) => {
            const isHealthy = conn.status === 'connected';
            return (
              <div
                key={conn.id}
                className="border border-[#E4DDD0] bg-[#FAF8F4] rounded-sm p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  {conn.thumbnailUrl ? (
                    <img
                      src={conn.thumbnailUrl}
                      alt={conn.channelTitle}
                      referrerPolicy="no-referrer"
                      className="w-12 h-12 rounded-sm object-cover border border-[#E4DDD0] shrink-0 bg-[#1A1917]"
                    />
                  ) : (
                    <div className="w-12 h-12 rounded-sm border border-[#E4DDD0] bg-[#242421] text-[#F6F3EC] flex items-center justify-center font-editorial text-[20px] shrink-0">
                      {(conn.channelTitle || 'Y').slice(0, 1).toUpperCase()}
                    </div>
                  )}

                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-editorial text-[20px] text-[#242421] leading-tight">
                        {conn.channelTitle}
                      </span>
                      {conn.channelHandle && (
                        <span className="text-[12px] font-mono text-[#77766F]">{conn.channelHandle}</span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-5 gap-y-1 text-[11.5px] font-mono text-[#77766F]">
                      <span>Channel ID: {conn.channelId}</span>
                      <span className={isHealthy ? 'text-[#777D68] font-semibold' : 'text-[#9E3B33] font-semibold'}>
                        Status: {conn.status.toUpperCase()}
                      </span>
                      <span>
                        Permission:{' '}
                        <strong className="text-[#242421]">
                          {conn.uploadScopeGranted ? 'Read + Upload Granted' : 'Read-Only (Safe Default)'}
                        </strong>
                      </span>
                      <span>Last Check: {formatDateShort(conn.lastCheckedAt)}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busyAction === `check:${conn.id}`}
                    onClick={() => void handleCheckConnection(conn)}
                    className="px-3 py-1.5 bg-[#FFFFFF] border border-[#E4DDD0] hover:border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${busyAction === `check:${conn.id}` ? 'animate-spin' : ''}`}
                    />
                    <span>{busyAction === `check:${conn.id}` ? 'Checking...' : 'Check Connection'}</span>
                  </button>

                  {confirmDisconnectId !== conn.id ? (
                    <button
                      type="button"
                      onClick={() => setConfirmDisconnectId(conn.id)}
                      className="px-3 py-1.5 border border-[#9E3B33]/40 text-[#9E3B33] hover:bg-[#9E3B33]/10 text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5"
                    >
                      <Unplug className="w-3.5 h-3.5" />
                      <span>Disconnect</span>
                    </button>
                  ) : (
                    <div className="inline-flex items-center gap-1.5 p-1 bg-[#9E3B33]/10 border border-[#9E3B33]/40 rounded-sm">
                      <button
                        type="button"
                        disabled={busyAction === `disconnect:${conn.id}`}
                        onClick={() => void handleDisconnect(conn)}
                        className="px-2.5 py-1 bg-[#9E3B33] text-[#FFFFFF] text-[11.5px] font-semibold rounded-sm"
                      >
                        {busyAction === `disconnect:${conn.id}` ? 'Revoking...' : 'Confirm Disconnect'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDisconnectId(null)}
                        className="px-2 py-1 text-[11.5px] text-[#242421]"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Daily Free Quota Monitor & Beginner Setup Accordion */}
      {quota && (
        <div className="pt-2 border-t border-[#E4DDD0] space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[12px]">
            <div className="font-mono text-[#242421]">
              Free Daily YouTube Quota ({quota.dateUtc} UTC):{' '}
              <strong className="tabular-nums">
                {quota.units.toLocaleString()} / {quota.limit.toLocaleString()} units used
              </strong>{' '}
              <span className="text-[#77766F]">
                (~{quota.uploadsRemainingApprox} free video uploads remaining today · $0.00)
              </span>
            </div>
            {!compact && setupGuide && (
              <button
                type="button"
                onClick={() => setShowSetupGuide((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[12px] font-semibold text-[#8A5A1A] hover:underline self-start sm:self-auto"
              >
                <span>Google Cloud &amp; OAuth Guide</span>
                {showSetupGuide ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
            )}
          </div>

          <div className="w-full h-1.5 bg-[#EFE8D8] rounded-sm overflow-hidden">
            <div
              className="h-full bg-[#B69A65] transition-all duration-300"
              style={{ width: `${quotaPct}%` }}
            />
          </div>

          {!compact && showSetupGuide && setupGuide && (
            <div className="bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm p-4 space-y-2.5 text-[12.5px]">
              <div className="font-semibold text-[#242421]">
                One-Time Google Cloud &amp; YouTube API Checklist (100% Free Quota)
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {setupGuide.steps.map((step) => (
                  <div key={step.title} className="bg-[#FFFFFF] border border-[#E4DDD0] p-3 rounded-sm space-y-1">
                    <div className="font-semibold text-[#242421] text-[12px]">{step.title}</div>
                    <p className="text-[11.5px] text-[#77766F] leading-relaxed">{step.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
