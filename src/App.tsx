/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useRef } from 'react';
import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  onAuthStateChanged,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';

export const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.metadata',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
];

const REQUIRED_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const IFRAME_SRC = '/photostudio.html?v=20261217-2';

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            hint?: string;
            callback: (resp: GisTokenResponse) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => GisTokenClient;
        };
      };
    };
  }
}

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);

function createGoogleProvider(prompt: string) {
  const provider = new GoogleAuthProvider();
  SCOPES.forEach(s => provider.addScope(s));
  provider.setCustomParameters({ prompt });
  return provider;
}

let cachedAccessToken: string | null = null;
let currentUser: User | null = null;
let checkingAuth = true;
let isSigningIn = false;
let missingFullDriveScope = false;
let gisLoadPromise: Promise<boolean> | null = null;

function hasFullDriveScope(scopeStr: string | undefined): boolean {
  if (!scopeStr) return false;
  return scopeStr.split(/\s+/).includes(REQUIRED_DRIVE_SCOPE);
}

async function verifyTokenDriveScope(token: string): Promise<boolean> {
  try {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 4500) : 0;
    try {
      const rawUrl = `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(token)}`;
      const targetUrl =
        window.location.protocol !== 'file:'
          ? `/api/drive-proxy?url=${encodeURIComponent(rawUrl)}`
          : rawUrl;
      const res = await fetch(targetUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl?.signal,
      });
      if (!res.ok) return true; // If tokeninfo temporarily unavailable, let actual Drive API verify
      const data = (await res.json()) as { scope?: string };
      return hasFullDriveScope(data.scope);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return true;
  }
}

function loadGisScript(): Promise<boolean> {
  if (window.google?.accounts?.oauth2) return Promise.resolve(true);
  if (gisLoadPromise) return gisLoadPromise;
  gisLoadPromise = new Promise(resolve => {
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(Boolean(window.google?.accounts?.oauth2)), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      setTimeout(() => resolve(Boolean(window.google?.accounts?.oauth2)), 3500);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(Boolean(window.google?.accounts?.oauth2));
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
  return gisLoadPromise;
}

async function requestGisAccessToken(
  hint: string | undefined,
  prompt: '' | 'consent' | 'select_account',
  timeoutMs: number,
): Promise<{ token: string | null; incompleteScope: boolean }> {
  const clientId = (firebaseConfig as { oAuthClientId?: string }).oAuthClientId;
  if (!clientId) return { token: null, incompleteScope: false };
  const loaded = await loadGisScript();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!loaded || !oauth2) return { token: null, incompleteScope: false };

  return new Promise(resolve => {
    let settled = false;
    const finish = (res: { token: string | null; incompleteScope: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish({ token: null, incompleteScope: false }), timeoutMs);
    try {
      const client = oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPES.join(' '),
        ...(hint ? { hint } : {}),
        callback: resp => {
          if (resp.error || !resp.access_token) {
            finish({ token: null, incompleteScope: false });
            return;
          }
          if (resp.scope && !hasFullDriveScope(resp.scope)) {
            finish({ token: resp.access_token, incompleteScope: true });
            return;
          }
          finish({ token: resp.access_token, incompleteScope: false });
        },
        error_callback: () => finish({ token: null, incompleteScope: false }),
      });
      client.requestAccessToken({ prompt, ...(hint ? { hint } : {}) });
    } catch {
      finish({ token: null, incompleteScope: false });
    }
  });
}

export default function App() {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const postState = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const authed = Boolean(currentUser && cachedAccessToken);
    win.postMessage(
      {
        type: 'ps-gd-state',
        checking: checkingAuth,
        needsAuth: !authed,
        hasSession: Boolean(currentUser),
        incompleteScope: missingFullDriveScope,
        user: currentUser
          ? { email: currentUser.email || '', displayName: currentUser.displayName || '' }
          : null,
        token: cachedAccessToken,
      },
      window.location.origin,
    );
  };

  useEffect(() => {
    let authCheckSeq = 0;
    void loadGisScript();

    const unsub = onAuthStateChanged(auth, async user => {
      const seq = ++authCheckSeq;
      currentUser = user;
      if (!user) {
        cachedAccessToken = null;
        missingFullDriveScope = false;
        checkingAuth = false;
        postState();
        return;
      }
      if (cachedAccessToken) {
        checkingAuth = false;
        postState();
        return;
      }
      if (isSigningIn) {
        return;
      }

      checkingAuth = true;
      postState();
      const { token, incompleteScope } = await requestGisAccessToken(user.email || undefined, '', 3800);
      if (seq !== authCheckSeq || isSigningIn) return;
      if (token && !incompleteScope) {
        const hasFull = await verifyTokenDriveScope(token);
        if (seq !== authCheckSeq || isSigningIn) return;
        cachedAccessToken = token;
        missingFullDriveScope = !hasFull;
      } else {
        cachedAccessToken = token;
        missingFullDriveScope = incompleteScope;
      }
      checkingAuth = false;
      postState();
    });

    const onMessage = async (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      if (e.source !== iframeRef.current?.contentWindow) return;
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ps-gd-ready') {
        postState();
      } else if (msg.type === 'ps-gd-signin') {
        if (isSigningIn) return;
        isSigningIn = true;
        const forceConsent = Boolean(msg.forceConsent);
        const mode = msg.mode === 'refresh' ? 'refresh' : 'popup';
        try {
          if (mode === 'refresh' && currentUser && window.google?.accounts?.oauth2) {
            const { token: refreshed, incompleteScope } = await requestGisAccessToken(
              currentUser.email || undefined,
              '',
              15000,
            );
            if (refreshed) {
              const hasFull = incompleteScope ? false : await verifyTokenDriveScope(refreshed);
              cachedAccessToken = refreshed;
              missingFullDriveScope = !hasFull;
              checkingAuth = false;
              postState();
              iframeRef.current?.contentWindow?.postMessage(
                { type: 'ps-gd-signin-ok', incompleteScope: missingFullDriveScope },
                window.location.origin,
              );
              return;
            }
            throw Object.assign(new Error('Refresh requires Google sign-in popup'), { code: 'REFRESH_NEEDS_POPUP' });
          }

          const provider = createGoogleProvider(forceConsent ? 'consent select_account' : 'select_account');
          const result = await signInWithPopup(auth, provider);
          const cred = GoogleAuthProvider.credentialFromResult(result);
          const tokenResp = (result as unknown as { _tokenResponse?: { oauthAccessToken?: string; scope?: string } })
            ?._tokenResponse;
          const token = cred?.accessToken || tokenResp?.oauthAccessToken || null;
          if (!token) {
            throw Object.assign(new Error('No OAuth access token returned'), { code: 'NO_TOKEN' });
          }
          const hasFull = tokenResp?.scope
            ? hasFullDriveScope(tokenResp.scope)
            : await verifyTokenDriveScope(token);
          currentUser = result.user;
          cachedAccessToken = token;
          missingFullDriveScope = !hasFull;
          checkingAuth = false;
          postState();
          iframeRef.current?.contentWindow?.postMessage(
            { type: 'ps-gd-signin-ok', incompleteScope: missingFullDriveScope },
            window.location.origin,
          );
        } catch (err: unknown) {
          const eObj = err as { code?: string; message?: string };
          iframeRef.current?.contentWindow?.postMessage(
            {
              type: 'ps-gd-signin-err',
              code: eObj?.code || '',
              message: eObj?.message || '',
            },
            window.location.origin,
          );
          postState();
        } finally {
          isSigningIn = false;
        }
      } else if (msg.type === 'ps-gd-signout') {
        try {
          await auth.signOut();
        } finally {
          currentUser = null;
          cachedAccessToken = null;
          missingFullDriveScope = false;
          checkingAuth = false;
          postState();
        }
      } else if (msg.type === 'ps-gd-invalidate') {
        cachedAccessToken = null;
        missingFullDriveScope = false;
        postState();
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      unsub();
      window.removeEventListener('message', onMessage);
    };
  }, []);

  return (
    <iframe
      ref={iframeRef}
      src={IFRAME_SRC}
      title="Моя фотостудия"
      className="block h-dvh w-full border-0"
      onLoad={postState}
    />
  );
}
