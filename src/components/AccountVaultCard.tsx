import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Mail,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type {
  AccountVaultSummary,
  PublicUserAccount,
  WorkspaceMode,
  WorkspaceState,
} from '../types';
import {
  getAccountVault,
  savePersonalGeminiKey,
  testPersonalGeminiKey,
} from '../lib/api';

interface AccountVaultCardProps {
  mode: WorkspaceMode;
  authUser: PublicUserAccount | null;
  onOpenAuth: () => void;
  onUpdateWorkspace: (w: WorkspaceState) => void;
}

export const AccountVaultCard: React.FC<AccountVaultCardProps> = ({
  mode,
  authUser,
  onOpenAuth,
  onUpdateWorkspace,
}) => {
  const [vault, setVault] = useState<AccountVaultSummary | null>(null);
  const [geminiInput, setGeminiInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const loadVault = async () => {
    try {
      const data = await getAccountVault(mode);
      setVault(data);
    } catch {
      // Non-fatal
    }
  };

  useEffect(() => {
    void loadVault();
  }, [mode, authUser?.id]);

  const handleSaveGemini = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await savePersonalGeminiKey(mode, geminiInput.trim());
      setVault(res.vault);
      onUpdateWorkspace(res.workspace);
      setGeminiInput('');
      setFeedback({
        ok: true,
        text: res.vault.gemini.configured
          ? `Personal Gemini API key saved server-only (${res.vault.gemini.maskedKey}). Veo, Flash TTS, Scripts & Vision now bill strictly to your own Google key ($0.00 developer cost).`
          : 'Cleared Personal Gemini API key. Reverted to free preview protections.',
      });
    } catch (err: any) {
      setFeedback({ ok: false, text: err.message || 'Could not save Personal Gemini API key.' });
    } finally {
      setSaving(false);
    }
  };

  const handleClearGemini = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await savePersonalGeminiKey(mode, '');
      setVault(res.vault);
      onUpdateWorkspace(res.workspace);
      setGeminiInput('');
      setFeedback({ ok: true, text: 'Cleared Personal Gemini API key from your Account Vault.' });
    } catch (err: any) {
      setFeedback({ ok: false, text: err.message || 'Could not clear Gemini API key.' });
    } finally {
      setSaving(false);
    }
  };

  const handleTestGemini = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await testPersonalGeminiKey(mode, geminiInput.trim() || undefined);
      setVault((prev) => (prev ? { ...prev, gemini: res.gemini } : prev));
      setFeedback({ ok: res.ok, text: res.message });
    } catch (err: any) {
      setFeedback({ ok: false, text: err.message || 'Could not verify Gemini API key.' });
    } finally {
      setTesting(false);
    }
  };

  const signedInAccount = vault?.account || authUser;
  const geminiStatus = vault?.gemini;

  return (
    <section className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#E4DDD0] pb-3.5">
        <div>
          <div className="text-[10.5px] font-mono uppercase tracking-[0.14em] text-[#B69A65] inline-flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5" />
            <span>Personal API Key Vault · $0.00 Developer Billing</span>
          </div>
          <h2 className="font-editorial text-[22px] text-[#242421] mt-0.5">
            {signedInAccount
              ? `Account Vault: ${signedInAccount.email}`
              : 'Bring Your Own Gemini & Studio Keys'}
          </h2>
          <p className="text-[12.5px] text-[#77766F] mt-0.5">
            Connect your own Gemini API key to unlock Gemini Veo, Flash TTS, Script Writing, and Vision Directors billed
            strictly to your own Google account, or stay 100% free with auto-connected Pexels/Pixabay &amp; Neural Voices.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenAuth}
          className="px-3.5 py-2 bg-[#242421] hover:bg-[#3A3934] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
        >
          <Mail className="w-3.5 h-3.5 text-[#B69A65]" />
          <span>{signedInAccount ? 'Manage Email Account' : 'Sign In / Create Account'}</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`p-3 border rounded-sm text-[12.5px] flex items-start gap-2 ${
            feedback.ok
              ? 'bg-[#E9ECE4] border-[#777D68]/40 text-[#242421]'
              : 'bg-[#9E3B33]/10 border-[#9E3B33]/30 text-[#9E3B33]'
          }`}
        >
          <CheckCircle2
            className={`w-4 h-4 shrink-0 mt-0.5 ${feedback.ok ? 'text-[#777D68]' : 'text-[#9E3B33]'}`}
          />
          <span>{feedback.text}</span>
        </div>
      )}

      {!signedInAccount ? (
        <div className="p-4 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1 text-[12.5px] text-[#242421]">
            <div className="font-semibold inline-flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-[#777D68]" />
              <span>Sign in with an email account to store your personal Gemini API key</span>
            </div>
            <p className="text-[#77766F]">
              Guest mode stays browsable with $0.00 free engines. Creating a free server email account saves your
              private API Key Vault across sessions (server-only storage, masked previews).
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenAuth}
            className="px-3.5 py-2 border border-[#242421] bg-[#FFFFFF] hover:bg-[#EFE8D8] text-[#242421] text-[12px] font-semibold rounded-sm whitespace-nowrap shrink-0"
          >
            Open Sign In / Register
          </button>
        </div>
      ) : (
        <div className="bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm p-4 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="text-[10.5px] font-mono uppercase tracking-[0.12em] text-[#B69A65]">
                Personal Gemini API Key (Google AI Studio / Vertex)
              </div>
              <h3 className="font-editorial text-[19px] text-[#242421] mt-0.5">
                Gemini Scripts, Flash TTS, Vision &amp; Veo Video
              </h3>
            </div>
            <span
              className={`text-[11px] font-mono uppercase font-semibold whitespace-nowrap ${
                geminiStatus?.configured ? 'text-[#777D68]' : 'text-[#A66E1E]'
              }`}
            >
              {geminiStatus?.configured
                ? `Active (${geminiStatus.maskedKey} · $0 Dev Bill)`
                : 'Using Free Preview Shield'}
            </span>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="password"
              value={geminiInput}
              onChange={(e) => setGeminiInput(e.target.value)}
              placeholder={
                geminiStatus?.configured
                  ? `Saved ${geminiStatus.maskedKey} — paste a new key to replace`
                  : 'Paste your Gemini API key (AIza...)'
              }
              autoComplete="off"
              className="w-full min-w-0 flex-1 px-3 py-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[12.5px] font-mono rounded-sm"
            />
            <div className="flex items-center flex-wrap gap-1.5 shrink-0">
              <button
                type="button"
                disabled={saving || !geminiInput.trim()}
                onClick={() => void handleSaveGemini()}
                className="px-3 py-1.5 bg-[#242421] disabled:opacity-50 text-[#F6F3EC] text-[12px] font-semibold rounded-sm whitespace-nowrap"
              >
                {saving ? 'Saving...' : 'Save Gemini Key'}
              </button>
              <button
                type="button"
                disabled={testing}
                onClick={() => void handleTestGemini()}
                className="px-3 py-1.5 bg-[#FFFFFF] border border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1 hover:bg-[#EFE8D8] whitespace-nowrap"
              >
                <RefreshCw className={`w-3 h-3 ${testing ? 'animate-spin' : ''}`} />
                <span>Verify Key</span>
              </button>
              {geminiStatus?.configured && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleClearGemini()}
                  title="Clear saved personal Gemini key"
                  className="p-1.5 border border-[#E4DDD0] bg-[#FFFFFF] text-[#77766F] hover:text-[#9E3B33] rounded-sm"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {geminiStatus?.lastTestMessage && (
            <div
              className={`text-[11.5px] font-mono ${
                geminiStatus.lastTestOk ? 'text-[#777D68]' : 'text-[#9E3B33]'
              }`}
            >
              {geminiStatus.lastTestMessage}
            </div>
          )}

          <div className="pt-2 border-t border-[#E4DDD0] text-[11.5px] font-mono text-[#77766F] flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>Stock Footage: Pexels &amp; Pixabay (below)</span>
            <span>Voice &amp; Video: ElevenLabs · HeyGen · Fal · Replicate · Runway (cards below)</span>
          </div>
        </div>
      )}
    </section>
  );
};
