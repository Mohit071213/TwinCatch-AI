import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type Auth,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const YOUTUBE_READONLY_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
export const YOUTUBE_UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';

// Strictly held in JavaScript module memory (never written to localStorage/sessionStorage)
let inMemoryYouTubeAccessToken = '';
let inMemoryGrantedScopes = new Set<string>();
let inMemoryGoogleEmail = '';
let authListenerAttached = false;

function getFirebaseClientAuth(): Auth {
  const app: FirebaseApp = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
  const auth = getAuth(app);
  if (!authListenerAttached) {
    authListenerAttached = true;
    onAuthStateChanged(auth, (user) => {
      if (!user) {
        inMemoryYouTubeAccessToken = '';
        inMemoryGrantedScopes = new Set();
        inMemoryGoogleEmail = '';
      } else if (user.email) {
        inMemoryGoogleEmail = user.email;
      }
    });
  }
  return auth;
}

export function getCachedYouTubeAccessToken(): string {
  return inMemoryYouTubeAccessToken;
}

export function hasYouTubeUploadScopeInMemory(): boolean {
  return Boolean(inMemoryYouTubeAccessToken && inMemoryGrantedScopes.has(YOUTUBE_UPLOAD_SCOPE));
}

export function getCachedYouTubeScopes(): string[] {
  return Array.from(inMemoryGrantedScopes);
}

export function clearCachedYouTubeToken(): void {
  inMemoryYouTubeAccessToken = '';
  inMemoryGrantedScopes = new Set();
  inMemoryGoogleEmail = '';
}

export async function connectYouTubePopup(options?: {
  includeUploadScope?: boolean;
}): Promise<{
  accessToken: string;
  email?: string;
  scopes: string[];
}> {
  const auth = getFirebaseClientAuth();
  const provider = new GoogleAuthProvider();
  provider.addScope(YOUTUBE_READONLY_SCOPE);
  if (options?.includeUploadScope) {
    provider.addScope(YOUTUBE_UPLOAD_SCOPE);
  }
  provider.setCustomParameters({
    prompt: 'consent select_account',
    include_granted_scopes: 'true',
  });

  const result = await signInWithPopup(auth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken?.trim() || '';
  if (!accessToken) {
    throw new Error('Google sign-in completed without returning a YouTube OAuth access token.');
  }

  inMemoryYouTubeAccessToken = accessToken;
  inMemoryGrantedScopes.add(YOUTUBE_READONLY_SCOPE);
  if (options?.includeUploadScope) {
    inMemoryGrantedScopes.add(YOUTUBE_UPLOAD_SCOPE);
  }
  inMemoryGoogleEmail = result.user?.email || inMemoryGoogleEmail;

  return {
    accessToken,
    email: inMemoryGoogleEmail || undefined,
    scopes: Array.from(inMemoryGrantedScopes),
  };
}

export async function requestYouTubeUploadPermissionPopup(): Promise<{
  accessToken: string;
  email?: string;
  scopes: string[];
}> {
  if (hasYouTubeUploadScopeInMemory()) {
    return {
      accessToken: inMemoryYouTubeAccessToken,
      email: inMemoryGoogleEmail || undefined,
      scopes: Array.from(inMemoryGrantedScopes),
    };
  }
  return connectYouTubePopup({ includeUploadScope: true });
}

export async function disconnectYouTubeClientAuth(): Promise<void> {
  clearCachedYouTubeToken();
  try {
    const auth = getFirebaseClientAuth();
    if (auth.currentUser) {
      await signOut(auth);
    }
  } catch {
    // Ignore client signOut cleanup error
  }
}
