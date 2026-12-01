// Auth module — API key entry, validation, encrypted server-side storage.
// Plaintext key NEVER stored in localStorage. After login, the browser
// holds only { player_id, session_token }; the raw API key lives in
// Supabase encrypted with AES-256-GCM and is only decrypted server-side.

import { supabaseUrl, supabaseAnonKey } from './supabase.js';
import { callTornApi } from './torn-api.js';
import { showToast } from './ui.js';
import { safeGetItem, safeSetItem, safeRemoveItem } from './storage.js';

// Session bundle (player_id + session_token) — both fields required for
// auto-login. Legacy key kept only so we can actively clear it and force
// re-login for users who last logged in before tokens existed.
const SESSION_STORAGE_KEY = 'valigia_session';
const LEGACY_PLAYER_ID_KEY = 'valigia_player_id';
const SET_KEY_URL = `${supabaseUrl}/functions/v1/set-api-key`;
const AUTO_LOGIN_URL = `${supabaseUrl}/functions/v1/auto-login`;

/** Read stored session bundle, or null. */
export function getSession() {
  const raw = safeGetItem(SESSION_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed?.player_id || !parsed?.session_token) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Store or clear the session bundle. */
function setSession(session) {
  if (session && session.player_id && session.session_token) {
    const ok = safeSetItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        player_id: String(session.player_id),
        session_token: session.session_token,
      })
    );
    // Under iPad private-browsing setItem silently refuses. We can still
    // carry the session in-memory for this page, but auto-login on the
    // next visit won't work — warn once so the user knows why.
    if (!ok) {
      showToast('Session not saved (private browsing?) — you may need to log in again after refresh.', 'warning');
    }
  } else {
    safeRemoveItem(SESSION_STORAGE_KEY);
  }
}

/** Public: expose player ID for the rest of the app (market calls, etc.). */
export function getPlayerId() {
  const session = getSession();
  return session ? session.player_id : null;
}

// Transient failures (edge-fn cold start, Torn rate limit, inactive-owner
// error 13) self-heal within a few seconds. A single silent retry turns
// most of those into a successful auto-login with no user-visible blip.
const AUTO_LOGIN_RETRY_DELAYS_MS = [1000, 2000];

// Per-attempt timeout for the auto-login fetch. Without this, a stalled
// edge-function request (cold start that never finishes, half-open TCP
// connection on cellular, CDN hiccup) leaves the fetch pending forever,
// which blocks boot() from ever replacing the "Loading…" placeholder.
// 6 s is enough to cover a real cold start but short enough that a
// genuine stall converts into a transient retry well before boot()'s
// own wall-clock fallback fires.
const AUTO_LOGIN_TIMEOUT_MS = 6_000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Single auto-login attempt. Does NOT retry or toast — callers compose
 * retry behavior around it.
 */
async function attemptAutoLogin(session) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AUTO_LOGIN_TIMEOUT_MS);
  try {
    const res = await fetch(AUTO_LOGIN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supabaseAnonKey}`,
      },
      body: JSON.stringify({
        player_id: Number(session.player_id),
        session_token: session.session_token,
      }),
      signal: controller.signal,
    });

    // Any 5xx = transient server-side problem (edge-fn cold start, DB blip,
    // upstream Torn outage at 503). The stored session is still valid — DO
    // NOT clear it. Previously this branch only covered 503, so a DB read
    // hiccup that bubbled up as 500 would silently log the user out.
    if (res.status >= 500) {
      let body = {};
      try { body = await res.json(); } catch {}
      const error = body?.error === 'torn_unavailable' ? 'torn_unavailable' : 'server_error';
      return { success: false, error, transient: true, ...body };
    }

    // Any 4xx (401 for bad/missing token, 400 for malformed request) →
    // session is genuinely invalid. Clear it and send the user back to the
    // login screen.
    if (!res.ok) {
      setSession(null);
      return { success: false, error: 'unauthorized' };
    }

    const data = await res.json();

    if (!data.success) {
      // Server explicitly told us this is transient — keep the session.
      if (data.error === 'torn_unavailable') {
        return { ...data, transient: true };
      }
      setSession(null);
      if (data.error === 'key_invalid') {
        showToast('Your API key expired or was revoked. Please log in again.');
      }
      return data;
    }

    return data;
  } catch (err) {
    // AbortError = our own timeout fired. Network blip / DNS / TLS errors
    // also land here. Either way the stored session is still valid — treat
    // as transient so the retry loop kicks in, and so an exhausted retry
    // bubbles up to the reconnect screen instead of the API-key form.
    const isTimeout = err?.name === 'AbortError';
    return {
      success: false,
      error: isTimeout ? 'auto_login_timeout' : (err?.message || 'network_error'),
      transient: true,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Attempt auto-login using stored player ID + session token. Retries once
 * or twice on transient failures (cold start, rate limit, network blip)
 * before returning. Returns { success, player_id, name, level } on success,
 * or { success: false, error, transient? } on failure. `transient: true`
 * means the stored session is still good — caller should offer a retry
 * instead of dumping the user to a fresh API-key entry form.
 */
export async function tryAutoLogin() {
  // Hard cutover for users who logged in before the session-token patch:
  // their localStorage only has `valigia_player_id`, no token. Clear it
  // and force them through the login screen once. Safer than carrying a
  // dual-mode code path.
  const legacyOnly =
    safeGetItem(LEGACY_PLAYER_ID_KEY) &&
    !safeGetItem(SESSION_STORAGE_KEY);
  if (legacyOnly) {
    safeRemoveItem(LEGACY_PLAYER_ID_KEY);
    return { success: false, error: 'session_upgrade_required' };
  }

  const session = getSession();
  if (!session) return { success: false, error: 'no_stored_session' };

  let last = await attemptAutoLogin(session);
  for (const waitMs of AUTO_LOGIN_RETRY_DELAYS_MS) {
    if (last.success || !last.transient) break;
    // Session may have been cleared by a non-transient failure on a prior
    // attempt — guard against looping against a stale snapshot.
    if (!getSession()) break;
    await delay(waitMs);
    last = await attemptAutoLogin(session);
  }
  return last;
}

/**
 * Full login flow:
 * 1. Validate key via torn-proxy (using raw key)
 * 2. Encrypt & store via set-api-key Edge Function; receive session_token
 * 3. Save { player_id, session_token } to localStorage
 * Returns { success, player_id, name, level } or null on failure.
 */
export async function handleLogin(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    showToast('Please enter your API key');
    return null;
  }

  const key = apiKey.trim();

  // Step 1: validate against Torn API
  const userData = await callTornApi({
    section: 'user',
    selections: 'basic',
    key,
  });

  if (!userData) return null; // callTornApi already showed toast

  const playerId = userData.player_id;

  // Step 2: encrypt and store key server-side; server returns a session token.
  // 15 s timeout — if set-api-key hangs past this, the login button stays
  // disabled forever and the user has no path to recover. AbortController +
  // a visible toast keeps the UI honest.
  let sessionToken = null;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(SET_KEY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supabaseAnonKey}`,
      },
      body: JSON.stringify({
        player_id: playerId,
        api_key: key,
      }),
      signal: controller.signal,
    });

    const result = await res.json();
    if (!result.success || !result.session_token) {
      showToast('Failed to securely store your key. Try again.');
      return null;
    }
    sessionToken = result.session_token;
  } catch (err) {
    if (err?.name === 'AbortError') {
      showToast('Login timed out — please try again.', 'warning');
    } else {
      showToast(`Key storage error: ${err.message}`);
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
  }

  // Step 3: save session bundle locally. Also sweep the legacy key so a
  // future deploy doesn't find stale ambiguous state.
  setSession({ player_id: playerId, session_token: sessionToken });
  safeRemoveItem(LEGACY_PLAYER_ID_KEY);

  return {
    success: true,
    player_id: playerId,
    name: userData.name,
    level: userData.level,
  };
}

/** Clear session — remove stored session bundle. */
export function logout() {
  setSession(null);
  safeRemoveItem(LEGACY_PLAYER_ID_KEY);
}

/**
 * Render the login screen into a container element.
 * @param {HTMLElement} container
 * @param {function} onSuccess - Called with { player_id, name, level } after login
 */
export function renderLoginScreen(container, onSuccess) {
  container.innerHTML = `
    <div class="login-card">
      <h2 class="login-title">Welcome to Valigia</h2>
      <p class="gv-intro">Enter your GiroVagabondo Suite Key once — we'll remember you so you can jump straight in next time.</p>
      <form id="login-form" class="gv-key-form" autocomplete="off" onsubmit="return false">
        <input type="text" id="api-key-input" class="gv-key-input" placeholder="Your Torn API key" autocomplete="off" autocapitalize="off" spellcheck="false" />
        <button type="button" id="login-btn" class="gv-look-up">Look Up</button>
      </form>
      <a href="https://www.torn.com/preferences.php#tab=api" target="_blank" rel="noopener" class="gv-find-key">Already have your Suite Key? Find it on Torn &rarr;</a>
      <p class="gv-key-note">Need a key? <a href="https://girovagabondo.com/#suite-key" target="_blank" rel="noopener">Create your GiroVagabondo Suite Key</a> — one key for every GiroVagabondo app. Your key is sent to our server once, encrypted with AES-256-GCM, and stored so you can auto-login. Your browser only holds an opaque session token — not the key itself. Sign Out wipes the server-side copy. See our <a href="#api-tos">API Terms of Service</a> below.</p>
      <div class="gv-tos" id="api-tos">
        <p class="gv-tos-title">API Terms of Service</p>
        <div class="gv-tos-scroll">
          <table class="gv-tos-table">
            <thead><tr><th>Data Storage</th><th>Data Sharing</th><th>Purpose of Use</th><th>Key Storage &amp; Sharing</th><th>Key Access Level</th></tr></thead>
            <tbody><tr><td data-label="Data Storage">Persistent — your player ID and name; prices you scan are pooled for everyone without your name attached</td><td data-label="Data Sharing">Not shared. Price observations are pooled anonymously for all Valigia users</td><td data-label="Purpose of Use">Public community tool (travel and bazaar arbitrage)</td><td data-label="Key Storage &amp; Sharing">Encrypted at rest (AES-256-GCM) server-side so returning visitors can auto-login / Not shared. Browser holds only an opaque session token; the raw key is never stored client-side. Sign Out deletes the server-side copy.</td><td data-label="Key Access Level">GiroVagabondo Suite Key (Custom). Valigia reads only: user → basic, perks, bazaar; torn → items; market → bazaar, itemmarket</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  const input = container.querySelector('#api-key-input');
  const btn = container.querySelector('#login-btn');

  async function doLogin() {
    btn.disabled = true;
    btn.textContent = 'Checking\u2026';
    const result = await handleLogin(input.value);
    if (result) {
      onSuccess(result);
    } else {
      btn.disabled = false;
      btn.textContent = 'Look Up';
    }
  }

  btn.addEventListener('click', doLogin);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doLogin();
  });

  // Auto-focus after render
  requestAnimationFrame(() => input.focus());
}
