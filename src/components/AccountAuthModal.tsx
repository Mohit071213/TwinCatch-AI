import React, { useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  LogOut,
  Mail,
  ShieldCheck,
  UserPlus,
  X,
} from 'lucide-react';
import type { PublicUserAccount, WorkspaceMode, WorkspaceState } from '../types';
import {
  apiRequest,
  getTesterSessionId,
  loginAccount,
  logoutAccount,
  registerAccount,
} from '../lib/api';

interface AccountAuthModalProps {
  workspace: WorkspaceState;
  mode: WorkspaceMode;
  authUser: PublicUserAccount | null;
  onUpdateWorkspace: (w: WorkspaceState) => void;
  onOpenVault?: () => void;
  onClose: () => void;
}

export const AccountAuthModal: React.FC<AccountAuthModalProps> = ({
  workspace,
  mode,
  authUser,
  onUpdateWorkspace,
  onOpenVault,
  onClose,
}) => {
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [lockEnabled, setLockEnabled] = useState(workspace.settings.sessionLockEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const billingProt = workspace.capabilities.billingProtection;

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const cleanEmail = email.trim();
      if (!cleanEmail) {
        throw new Error('Enter your email address.');
      }
      if (tab === 'register') {
        if (password.length < 8) {
          throw new Error('Password must be at least 8 characters long.');
        }
        const res = await registerAccount(mode, {
          email: cleanEmail,
          password,
          displayName: displayName.trim() || undefined,
        });
        onUpdateWorkspace(res.workspace);
      } else {
        const res = await loginAccount(mode, {
          email: cleanEmail,
          password,
        });
        onUpdateWorkspace(res.workspace);
      }
      setPassword('');
      onClose();
    } catch (err: any) {
      setError(err.message || 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setError('');
    setBusy(true);
    try {
      const res = await logoutAccount(mode);
      onUpdateWorkspace(res.workspace);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Could not sign out cleanly.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveExportLock = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const updated = await apiRequest<WorkspaceState>('/api/settings', mode, {
        method: 'PUT',
        body: JSON.stringify({
          sessionLockEnabled: lockEnabled,
        }),
      });
      onUpdateWorkspace(updated);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Could not update session lock setting.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#242421]/60 flex items-center justify-center p-4">
      <div className="bg-[#FFFFFF] border border-[#E4DDD0] rounded-sm w-full max-w-md overflow-hidden">
        <div className="px-6 py-4 bg-[#F6F3EC] border-b border-[#E4DDD0] flex items-center justify-between gap-3">
          <div className="inline-flex items-center gap-2 min-w-0">
            <Mail className="w-4 h-4 text-[#B69A65] shrink-0" />
            <h2 className="font-editorial text-[22px] text-[#242421] truncate">
              {authUser ? 'Creator Account & Vault' : 'Email Account Access'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close account modal"
            className="text-[#77766F] hover:text-[#242421] shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          {error && (
            <div className="p-3 bg-[#9E3B33]/10 border border-[#9E3B33]/30 text-[#9E3B33] text-[12.5px] rounded-sm">
              {error}
            </div>
          )}

          {authUser ? (
            <div className="space-y-4">
              <div className="p-4 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm space-y-2 text-[12.5px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-[#77766F]">
                    Signed-In Creator
                  </span>
                  <span className="font-mono text-[11px] font-semibold text-[#777D68]">
                    FREE SERVER ACCOUNT ($0.00)
                  </span>
                </div>
                <div className="text-[15px] font-semibold text-[#242421]">{authUser.displayName}</div>
                <div className="font-mono text-[12px] text-[#77766F]">{authUser.email}</div>
                <div className="pt-2 border-t border-[#E4DDD0] flex items-center justify-between text-[11.5px] font-mono">
                  <span className="text-[#77766F]">Personal Gemini Vault</span>
                  <span className={billingProt?.hasPersonalGeminiKey ? 'text-[#777D68] font-semibold' : 'text-[#A66E1E]'}>
                    {billingProt?.hasPersonalGeminiKey
                      ? `Connected (${billingProt.personalGeminiMaskedKey})`
                      : 'Not Saved Yet'}
                  </span>
                </div>
              </div>

              <form onSubmit={handleSaveExportLock} className="space-y-3">
                <label className="flex items-start gap-2.5 text-[12.5px] text-[#242421] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={lockEnabled}
                    onChange={(e) => setLockEnabled(e.target.checked)}
                    className="mt-0.5 accent-[#242421]"
                  />
                  <span>Require creator session confirmation before exporting twin identity archive.</span>
                </label>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E4DDD0]">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSignOut()}
                    className="px-3.5 py-2 border border-[#9E3B33]/40 text-[#9E3B33] hover:bg-[#9E3B33]/10 text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Sign Out</span>
                  </button>

                  <div className="flex items-center gap-2">
                    {onOpenVault && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenVault();
                          onClose();
                        }}
                        className="px-3.5 py-2 border border-[#242421] text-[#242421] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 hover:bg-[#EFE8D8] whitespace-nowrap"
                      >
                        <KeyRound className="w-3.5 h-3.5 text-[#B69A65]" />
                        <span>Manage API Keys</span>
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-4 py-2 bg-[#242421] text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#B69A65]" />
                      <span>Save</span>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-3.5 bg-[#FAF8F4] border border-[#E4DDD0] rounded-sm text-[12px] text-[#77766F] space-y-1">
                <div className="flex items-center gap-1.5 text-[#242421] font-semibold">
                  <ShieldCheck className="w-4 h-4 text-[#777D68] shrink-0" />
                  <span>Optional Account · $0.00 Free Database · Zero Developer Bills</span>
                </div>
                <p>
                  Demo &amp; Live Guest Mode stay open at all times. Sign in or create a free email account to isolate
                  your workspace and attach your own Gemini, ElevenLabs, HeyGen, Pexels, Pixabay, and Meta keys.
                </p>
              </div>

              <div className="grid grid-cols-2 border border-[#E4DDD0] bg-[#FAF8F4] rounded-sm p-0.5 text-[12.5px]">
                <button
                  type="button"
                  onClick={() => {
                    setTab('login');
                    setError('');
                  }}
                  className={`py-1.5 rounded-sm font-semibold transition-colors ${
                    tab === 'login' ? 'bg-[#242421] text-[#F6F3EC]' : 'text-[#77766F]'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTab('register');
                    setError('');
                  }}
                  className={`py-1.5 rounded-sm font-semibold transition-colors ${
                    tab === 'register' ? 'bg-[#242421] text-[#F6F3EC]' : 'text-[#77766F]'
                  }`}
                >
                  Create Account
                </button>
              </div>

              <form onSubmit={handleAuthSubmit} className="space-y-3.5">
                {tab === 'register' && (
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                      Creator Name (Optional)
                    </label>
                    <input
                      type="text"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="Aarav Mehta"
                      autoComplete="name"
                      className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] rounded-sm"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                    Email Address
                  </label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="creator@example.com"
                    autoComplete="email"
                    className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] rounded-sm"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-[#77766F] mb-1">
                    Password {tab === 'register' ? '(Min 8 Characters)' : ''}
                  </label>
                  <input
                    type="password"
                    required
                    minLength={tab === 'register' ? 8 : 1}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    autoComplete={tab === 'register' ? 'new-password' : 'current-password'}
                    className="w-full px-3 py-2 border border-[#E4DDD0] bg-[#FFFFFF] text-[13px] rounded-sm"
                  />
                </div>

                <div className="pt-1 flex items-center justify-between gap-2 text-[11px] font-mono text-[#77766F]">
                  <span className="truncate">Guest Session: {getTesterSessionId()}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={onClose}
                      className="px-3 py-2 border border-[#E4DDD0] text-[#242421] text-[12px] rounded-sm"
                    >
                      Stay in Guest
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-4 py-2 bg-[#242421] hover:bg-[#3A3934] disabled:opacity-50 text-[#F6F3EC] text-[12px] font-semibold rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      {tab === 'register' ? (
                        <UserPlus className="w-3.5 h-3.5 text-[#B69A65]" />
                      ) : (
                        <Mail className="w-3.5 h-3.5 text-[#B69A65]" />
                      )}
                      <span>
                        {busy
                          ? 'Working...'
                          : tab === 'register'
                            ? 'Create Account'
                            : 'Sign In'}
                      </span>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
