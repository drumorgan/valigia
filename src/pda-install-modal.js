// Small header button + modal that shows iPad users how to install the
// in-game PDA overlay userscript.
//
// We deliberately DO NOT auto-open this on page load - that's spammy.
// The button sits discreetly next to Logout in the player badge and
// the user taps it when they want the walkthrough. No "dismiss forever"
// localStorage flag either: the button is quiet enough on its own.

import { safeSetItem } from './storage.js';
import { getPlayerId } from './auth.js';
import { getShowIndicators, setShowIndicators } from './pda-prefs.js';

// Since Dec 2026 Valigia's PDA features ship inside the GiroVagabondo Suite
// userscript (repo drumorgan/girovagabondo-pda), which carries every Suite
// app behind one gold "GV" button. The standalone script at
// valigia.girovagabondo.com/valigia-ingest.user.js still works and keeps
// auto-updating for people who already have it; new installs get the Suite.
const SCRIPT_URL = 'https://girovagabondo.com/pda/suite.user.js';
const OLD_SCRIPT_NAME = 'Valigia';

// Two helper links we drop into the API-key step of the install walkthrough.
// CREATE_KEY_URL points at the GiroVagabondo Suite Key (one key for every
// Suite app; its permission union covers everything this script reads), so
// players keep a single key in Torn Settings. FIND_KEY_URL drops the user on
// their existing API key list. Both open in a new tab so PDA's script editor
// keeps its progress.
const CREATE_KEY_URL = 'https://girovagabondo.com/#suite-key';
const FIND_KEY_URL = 'https://www.torn.com/preferences.php#tab=api';

// Once a user has opened (or dismissed) the install modal, flip this flag
// so the button stops pulsing forever on subsequent visits. One-time nudge
// only — not a nag.
const SEEN_STORAGE_KEY = 'valigia-pda-button-seen';

/**
 * Mount the install button into the given container (typically the
 * #player-badge). Safe to call multiple times - we remove any previous
 * button first so re-renders of the badge don't duplicate.
 */
export function mountPdaInstallButton(container) {
  if (!container) return;
  const existing = container.querySelector('.pda-install-btn');
  if (existing) existing.remove();

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pda-install-btn';
  btn.title = 'Install in-game overlay (Torn PDA)';
  btn.setAttribute('aria-label', 'Install in-game overlay');
  btn.innerHTML = '<span class="pda-install-icon" aria-hidden="true">📱</span><span class="pda-install-text">PDA overlay</span>';

  // First-time nudge: pulse the button until the user either opens the
  // modal or closes it. Once flagged, never pulse again across future
  // visits — the localStorage key persists per browser profile.
  if (!hasSeenButton()) {
    btn.classList.add('pulsing');
  }

  btn.addEventListener('click', () => {
    markButtonSeen();
    btn.classList.remove('pulsing');
    openModal();
  });

  // Place it before the logout button if one exists, so the destructive
  // action stays rightmost. Otherwise append.
  const logout = container.querySelector('.logout-btn');
  if (logout) container.insertBefore(btn, logout);
  else container.appendChild(btn);
}

// ── First-time-seen flag ───────────────────────────────────────

function hasSeenButton() {
  // This file genuinely needs to distinguish "storage threw" (pulse
  // would otherwise repeat forever) from "value was null" (first-time
  // user, we DO want to pulse). safeGetItem collapses both to the same
  // fallback, so we keep an inline try/catch here.
  try {
    return localStorage.getItem(SEEN_STORAGE_KEY) === '1';
  } catch {
    return true;
  }
}

function markButtonSeen() {
  safeSetItem(SEEN_STORAGE_KEY, '1');
}

// ── Modal ──────────────────────────────────────────────────────

let currentBackdrop = null;

// Exposed for callers that want their own "install PDA overlay" entry
// point — e.g. the Sell tab, where the whole inventory matcher hinges
// on the PDA script being installed. Reuses the same walkthrough the
// header button opens.
export function openPdaInstallModal() {
  markButtonSeen();
  openModal();
}

function openModal() {
  if (currentBackdrop) return; // already open
  const backdrop = document.createElement('div');
  backdrop.className = 'pda-modal-backdrop';
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });

  backdrop.innerHTML = `
    <div class="pda-modal" role="dialog" aria-labelledby="pda-modal-title" aria-modal="true">
      <div class="pda-modal-header">
        <h2 class="pda-modal-title" id="pda-modal-title">Install in-game overlay</h2>
        <button class="pda-modal-close" type="button" aria-label="Close">×</button>
      </div>
      <div class="pda-modal-body">
        <p class="pda-modal-intro">
          Run Valigia's profit data <em>inside</em> Torn's travel shop page — no
          tab switching, no mental math. It comes in the
          <strong>GiroVagabondo Suite</strong> script: one install carries every
          GiroVagabondo Torn app, and a gold <strong>GV</strong> button on every
          Torn page lets you switch each one on or off.
        </p>

        <div class="pda-key-hint pda-old-script-note">
          <div class="pda-key-hint-intro">
            <strong>Already have the old ${OLD_SCRIPT_NAME} script?</strong>
            Add the Suite below, then delete the old one in Manage Scripts.
            Until you do, the old one keeps working and the Suite stays out of
            its way, so nothing shows twice.
          </div>
        </div>

        <div class="pda-pref-block" id="pda-pref-block" hidden>
          <h3 class="pda-section-title">Overlay display</h3>
          <p class="pda-pref-desc">
            Already installed? Choose what the overlay does on your PDA. It's
            the same setting as <strong>Show price overlays</strong> in the GV
            panel (or the old script's V button).
            Hiding the indicators keeps every scrape feeding the shared
            price pool — you just won't see the bars, badges, or toasts.
          </p>
          <div class="pda-pref-options" role="radiogroup" aria-label="PDA overlay display">
            <button class="pda-pref-option" type="button" data-pref="show" role="radio" aria-checked="false">
              <span class="pda-pref-option-title">Show indicators</span>
              <span class="pda-pref-option-hint">Overlay bars, badges &amp; toasts on every page</span>
            </button>
            <button class="pda-pref-option" type="button" data-pref="hide" role="radio" aria-checked="false">
              <span class="pda-pref-option-title">Hide indicators</span>
              <span class="pda-pref-option-hint">Silent mode — still gathers prices for the pool</span>
            </button>
          </div>
          <p class="pda-pref-status" id="pda-pref-status" aria-live="polite"></p>
        </div>

        <h3 class="pda-section-title">What you get</h3>
        <ul class="pda-benefits">
          <li><strong>Market Price + margin on every row</strong> right on Torn's shop page</li>
          <li><strong>BEST badge</strong> on the highest-profit-per-item row so you know what to max</li>
          <li>Your shop scrapes feed the shared price pool — every install makes everyone's prices fresher</li>
        </ul>

        <p class="pda-requirement">Only works inside the <strong>Torn PDA</strong> mobile app (iOS / Android). Not Safari or Chrome.</p>

        <h3 class="pda-section-title">Install steps</h3>
        <ol class="pda-steps">
          <li>Open <strong>Torn PDA</strong> → tap the <strong>hamburger menu</strong> (top-left) → <strong>Settings</strong></li>
          <li>Tap <strong>Advanced Browser Settings</strong> <span class="pda-icon-hint">(wireframe globe icon 🌐)</span></li>
          <li>Tap <strong>Manage Scripts</strong> <span class="pda-icon-hint">(scroll icon 📜)</span></li>
          <li>Tap the <strong>+</strong> button to add a new script</li>
          <li>Tap <strong>Configure</strong>, then paste the URL below:</li>
        </ol>

        <div class="pda-url-block">
          <code class="pda-url" id="pda-url-text">${SCRIPT_URL}</code>
          <button class="pda-copy-btn" type="button" data-url="${SCRIPT_URL}">Copy URL</button>
        </div>

        <ol class="pda-steps" start="6">
          <li>Tap <strong>Fetch</strong></li>
          <li>
            <strong>Insert your API key</strong> where the script asks for it.
            <div class="pda-key-hint">
              <div class="pda-key-hint-intro">
                Both links open in a new tab, so you won't lose your place in PDA:
              </div>
              <div class="pda-key-links">
                <a class="pda-key-link" href="${CREATE_KEY_URL}" target="_blank" rel="noopener">
                  <span class="pda-key-link-hint">No key yet?</span>
                  <span class="pda-key-link-action">Create your GiroVagabondo Suite Key →</span>
                </a>
                <a class="pda-key-link" href="${FIND_KEY_URL}" target="_blank" rel="noopener">
                  <span class="pda-key-link-hint">Already have your Suite Key?</span>
                  <span class="pda-key-link-action">Find it on Torn →</span>
                </a>
              </div>
            </div>
          </li>
          <li>Tap <strong>Load</strong></li>
          <li>Fly to any destination — the overlay appears automatically on the shop page</li>
          <li>Tap the gold <strong>GV</strong> button on any Torn page to switch overlays or other GiroVagabondo apps on or off</li>
        </ol>
      </div>
      <div class="pda-modal-footer">
        <button class="pda-modal-done" type="button">Got it</button>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);
  currentBackdrop = backdrop;

  backdrop.querySelector('.pda-modal-close').addEventListener('click', closeModal);
  backdrop.querySelector('.pda-modal-done').addEventListener('click', closeModal);
  backdrop.querySelector('.pda-copy-btn').addEventListener('click', onCopyClick);
  document.addEventListener('keydown', onKeydown);

  initPrefBlock(backdrop);
}

// ── Overlay display preference ─────────────────────────────────
// Two-option radio: Show indicators (default) / Hide indicators. The
// value lives in Supabase (`pda_prefs`) because the userscript runs on
// torn.com and can't read this site's localStorage — it polls the row
// with an anon SELECT, cached for 60 s, so a change here reaches the
// PDA within about a minute.

function initPrefBlock(backdrop) {
  const block = backdrop.querySelector('#pda-pref-block');
  if (!block || !getPlayerId()) return; // logged out — keep the block hidden
  block.hidden = false;

  const options = [...block.querySelectorAll('.pda-pref-option')];
  const status = block.querySelector('#pda-pref-status');

  const paint = (show) => {
    for (const btn of options) {
      const active = (btn.dataset.pref === 'show') === show;
      btn.classList.toggle('pda-pref-option--active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  };

  // Load the current value; until it resolves the options stay unpainted
  // so a slow read never flashes the wrong selection.
  status.textContent = 'Loading…';
  let busy = true;
  getShowIndicators().then((show) => {
    // The modal may have been closed (and the backdrop removed) while
    // the read was in flight — painting a detached node is harmless,
    // so no explicit guard needed.
    paint(show);
    status.textContent = '';
    busy = false;
  });

  for (const btn of options) {
    btn.addEventListener('click', async () => {
      if (busy) return;
      const show = btn.dataset.pref === 'show';
      busy = true;
      paint(show);
      status.textContent = 'Saving…';
      const result = await setShowIndicators(show);
      busy = false;
      if (result?.success) {
        status.textContent = show
          ? 'Saved — indicators will show on your PDA within a minute.'
          : 'Saved — your PDA goes silent within a minute (scrapes keep contributing).';
      } else {
        // Revert the highlight to the stored value so the UI never
        // claims a save that didn't land.
        const actual = await getShowIndicators();
        paint(actual);
        status.textContent = 'Save failed — please try again.';
      }
    });
  }
}

function closeModal() {
  if (!currentBackdrop) return;
  currentBackdrop.remove();
  currentBackdrop = null;
  document.removeEventListener('keydown', onKeydown);
}

function onKeydown(e) {
  if (e.key === 'Escape') closeModal();
}

function onCopyClick(e) {
  const btn = e.currentTarget;
  const url = btn.getAttribute('data-url') || SCRIPT_URL;
  const original = btn.textContent;

  // Try the async clipboard API first; fall back to a temporary textarea
  // since older iPad browser engines still need the execCommand path.
  const done = () => {
    btn.textContent = 'Copied ✓';
    btn.classList.add('copied');
    setTimeout(() => {
      btn.textContent = original;
      btn.classList.remove('copied');
    }, 1800);
  };
  const fail = () => {
    btn.textContent = 'Copy failed';
    setTimeout(() => { btn.textContent = original; }, 1800);
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done, () => legacyCopy(url) ? done() : fail());
  } else {
    legacyCopy(url) ? done() : fail();
  }
}

function legacyCopy(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
