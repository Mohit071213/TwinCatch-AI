import React, { useEffect, useState } from 'react';
import { CheckCircle2, Film, KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import type { FootageCredentialsSummary, WorkspaceMode } from '../types';
import { apiRequest } from '../lib/api';

interface CachedClipEntry {
  clipId: string;
  provider: string;
  fileName: string;
  creatorName: string;
  sourcePageUrl: string;
  licenseLabel: string;
  width: number;
  height: number;
  durationSec: number;
  sizeBytes: number;
  cachedAt: string;
}

export const FootageCredentialsCard: React.FC<{
  mode: WorkspaceMode;
  compact?: boolean;
  onCredentialsChange?: (summary: FootageCredentialsSummary) => void;
}> = ({ mode, compact = false, onCredentialsChange }) => {
  const [summary, setSummary] = useState<FootageCredentialsSummary | null>(null);
  const [pexelsInput, setPexelsInput] = useState('');
  const [pixabayInput, setPixabayInput] = useState('');
  const [busyProvider, setBusyProvider] = useState<'pexels' | 'pixabay' | null>(null);
  const [testingProvider, setTestingProvider] = useState<'pexels' | 'pixabay' | null>(null);
  const [cachedClips, setCachedClips] = useState<CachedClipEntry[]>([]);
  const [showCache, setShowCache] = useState(false);
  const [feedback, setFeedback] = useState('');

  const loadSummary = async () => {
    try {
      const res = await apiRequest<FootageCredentialsSummary>('/api/footage/credentials', mode);
      setSummary(res);
      onCredentialsChange?.(res);
    } catch {
      // Ignore initial load error
    }
  };

  const loadCache = async () => {
    try {
      const res = await apiRequest<{ clips: CachedClipEntry[] }>('/api/footage/cache', mode);
      setCachedClips(res.clips || []);
    } catch {
      setCachedClips([]);
    }
  };

  useEffect(() => {
    void loadSummary();
  }, [mode]);

  const handleSaveKey = async (provider: 'pexels' | 'pixabay', rawKey: string) => {
    setBusyProvider(provider);
    setFeedback('');
    try {
      const res = await apiRequest<FootageCredentialsSummary>('/api/footage/credentials', mode, {
        method: 'PUT',
        body: JSON.stringify({ provider, apiKey: rawKey.trim() }),
      });
      setSummary(res);
      onCredentialsChange?.(res);
      if (provider === 'pexels') setPexelsInput('');
      else setPixabayInput('');
      setFeedback(
        rawKey.trim()
          ? `${provider.toUpperCase()} API key saved securely on server (masked preview shown).`
          : `Cleared session ${provider.toUpperCase()} API key.`
      );
    } catch (err: any) {
      setFeedback(err.message || 'Could not save API key.');
    } finally {
      setBusyProvider(null);
    }
  };

  const handleTest = async (provider: 'pexels' | 'pixabay') => {
    setTestingProvider(provider);
    setFeedback('');
    try {
      const pendingKey = provider === 'pexels' ? pexelsInput.trim() : pixabayInput.trim();
      const res = await apiRequest<{
        ok: boolean;
        message: string;
        credentials: FootageCredentialsSummary;
      }>('/api/footage/credentials/test', mode, {
        method: 'POST',
        body: JSON.stringify({
          provider,
          apiKey: pendingKey || undefined,
        }),
      });
      setSummary(res.credentials);
      onCredentialsChange?.(res.credentials);
      setFeedback(res.message);
    } catch (err: any) {
      setFeedback(err.message || 'Provider connection test failed.');
    } finally {
      setTestingProvider(null);
    }
  };

  const handleDeleteCachedClip = async (clipId: string) => {
    try {
      await apiRequest(`/api/footage/cache/${clipId}`, mode, { method: 'DELETE' });
      await loadCache();
    } catch {
      // Ignore
    }
  };

  const renderProviderBlock = (
    provider: 'pexels' | 'pixabay',
    title: string,
    roleNote: string,
    draftValue: string,
    setDraft: (v: string) => void,
    placeholder: string
  ) => {
    const status = summary?.[provider];
    const isSaving = busyProvider === provider;
    const isTesting = testingProvider === provider;

    return (
      <div className="bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm p-4 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-[10.5px] font-mono uppercase tracking-[0.12em] text-[#B69A65]">
              {roleNote}
            </div>
            <h3 className="font-editorial text-[19px] text-[#242421] mt-0.5">{title}</h3>
          </div>
          <span
            className={`text-[11px] font-mono uppercase font-semibold whitespace-nowrap ${
              status?.configured ? 'text-[#777D68]' : 'text-[#A66E1E]'
            }`}
          >
            {status?.configured
              ? `${status.source === 'env' ? 'Env' : 'Session'} (${status.maskedKey})`
              : 'Not Configured'}
          </span>
        </div>

        <div className={compact ? 'flex flex-col gap-2' : 'flex flex-col sm:flex-row gap-2'}>
          <input
            type="password"
            value={draftValue}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              status?.configured
                ? `Saved ${status.maskedKey} — paste new key to replace`
                : placeholder
            }
            autoComplete="off"
            className="w-full min-w-0 flex-1 px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
          />
          <div className="flex items-center flex-wrap gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isSaving || !draftValue.trim()}
              onClick={() => void handleSaveKey(provider, draftValue)}
              className="px-3 py-1.5 bg-[#242421] disabled:opacity-50 text-[#F6F3EC] text-[12px] font-semibold rounded-sm whitespace-nowrap"
            >
              {isSaving ? 'Saving...' : 'Save Key'}
            </button>
            <button
              type="button"
              disabled={isTesting}
              onClick={() => void handleTest(provider)}
              className="px-3 py-1.5 bg-[#FFFFFF] border border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1 hover:bg-[#EFE8D8] whitespace-nowrap"
            >
              <RefreshCw className={`w-3 h-3 ${isTesting ? 'animate-spin' : ''}`} />
              <span>Test</span>
            </button>
            {status?.source === 'session' && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleSaveKey(provider, '')}
                title="Clear saved session key"
                className="p-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[#77766F] hover:text-[#9E3B33] rounded-sm"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {status?.lastTestMessage && (
          <div
            className={`text-[11.5px] font-mono ${
              status.lastTestOk ? 'text-[#777D68]' : 'text-[#9E3B33]'
            }`}
          >
            {status.lastTestMessage}
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E4DDD0] pb-3">
        <div>
          <div className="text-[10.5px] font-mono uppercase tracking-[0.14em] text-[#B69A65] inline-flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5" />
            <span>Free Documentary Stock Footage APIs · Server-Only Secret Vault</span>
          </div>
          <h2 className="font-editorial text-[22px] text-[#242421] mt-0.5">
            Pexels &amp; Pixabay Video Providers
          </h2>
          {!compact && (
            <p className="text-[12.5px] text-[#77766F] mt-0.5">
              Supply your own free Pexels and Pixabay keys below (or configure PEXELS_API_KEY /
              PIXABAY_API_KEY on the server). Keys stay server-side only and are never returned to the
              browser.
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            const next = !showCache;
            setShowCache(next);
            if (next) void loadCache();
          }}
          className="px-3 py-1.5 bg-[#FAF8F4] border border-[#E4DDD0] hover:border-[#242421] text-[12px] font-semibold text-[#242421] rounded-sm inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
        >
          <Film className="w-3.5 h-3.5 text-[#B69A65]" />
          <span>{showCache ? 'Hide Footage Cache' : 'Manage Footage Cache'}</span>
        </button>
      </div>

      {feedback && (
        <div className="p-2.5 bg-[#E9ECE4] border border-[#777D68]/40 text-[#242421] text-[12px] rounded-sm inline-flex items-center gap-2 w-full">
          <CheckCircle2 className="w-4 h-4 text-[#777D68] shrink-0" />
          <span>{feedback}</span>
        </div>
      )}

      <div className={compact ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : 'grid grid-cols-1 lg:grid-cols-2 gap-4'}>
        {renderProviderBlock(
          'pexels',
          'Pexels Video API',
          'Primary Footage Source ($0.00 Free Tier)',
          pexelsInput,
          setPexelsInput,
          'Paste Pexels API Key (from pexels.com/api)'
        )}
        {renderProviderBlock(
          'pixabay',
          'Pixabay Video API',
          'Secondary Footage Source ($0.00 Free Tier)',
          pixabayInput,
          setPixabayInput,
          'Paste Pixabay API Key (from pixabay.com/api/docs)'
        )}
      </div>

      {showCache && (
        <div className="pt-3 border-t border-[#E4DDD0] space-y-2.5">
          <div className="flex items-center justify-between text-[12px] font-mono text-[#77766F] tabular-nums">
            <span>Cached Verified Stock MP4 Clips ({cachedClips.length})</span>
            <button
              type="button"
              onClick={() => void loadCache()}
              className="text-[#242421] hover:underline"
            >
              Refresh
            </button>
          </div>
          {cachedClips.length === 0 ? (
            <div className="text-[12px] text-[#77766F] p-3 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm">
              No documentary clips cached yet. Plan or render a documentary video to populate the local
              clip cache.
            </div>
          ) : (
            <div className="divide-y divide-[#E4DDD0] border border-[#E4DDD0] rounded-sm max-h-56 overflow-y-auto">
              {cachedClips.map((c) => (
                <div
                  key={c.clipId}
                  className="px-3 py-2 flex items-center justify-between gap-3 text-[12px] bg-[#FFFFFF]"
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-[#242421] truncate">
                      {c.provider.toUpperCase()} · {c.creatorName} · {c.width}x{c.height} ·{' '}
                      {c.durationSec}s
                    </div>
                    <div className="text-[11px] text-[#77766F] truncate">
                      {c.licenseLabel} · {(c.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteCachedClip(c.clipId)}
                    className="px-2 py-1 text-[11px] font-mono text-[#9E3B33] hover:bg-[#9E3B33]/10 rounded-sm shrink-0"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
