"use strict";

const app = document.getElementById("app");
const state = { config: null, user: null, tab: "tokens", pending: null };

// The frontend (dev.aallyn.net) talks to the API (api.aallyn.net) cross-origin.
const API_BASE = "https://api.aallyn.net";

// --- Theme (light / dark, persisted) ---------------------------------------

const THEME_KEY = "kiwi_theme";
function currentTheme() { return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark"; }
function applyTheme(t) { document.documentElement.setAttribute("data-theme", t); localStorage.setItem(THEME_KEY, t); }
// Apply immediately (before first paint) to avoid a flash of the wrong theme.
document.documentElement.setAttribute("data-theme", currentTheme());

function themeBtn() {
  const icon = currentTheme() === "dark" ? "☀" : "☾";
  return `<button class="theme-toggle" type="button" aria-label="Toggle light or dark theme" title="Toggle theme">${icon}</button>`;
}
function syncThemeToggles() {
  const icon = currentTheme() === "dark" ? "☀" : "☾";
  document.querySelectorAll(".theme-toggle").forEach((b) => { b.textContent = icon; });
}
document.addEventListener("click", (e) => {
  if (e.target.closest(".theme-toggle")) {
    applyTheme(currentTheme() === "dark" ? "light" : "dark");
    syncThemeToggles();
  }
});

// --- API helper ------------------------------------------------------------

const API = {
  token: localStorage.getItem("kiwi_jwt"),
  refresh: localStorage.getItem("kiwi_refresh"),

  setTokens(access, refresh) {
    this.token = access;
    localStorage.setItem("kiwi_jwt", access);
    if (refresh) { this.refresh = refresh; localStorage.setItem("kiwi_refresh", refresh); }
  },
  clear() {
    this.token = null; this.refresh = null;
    localStorage.removeItem("kiwi_jwt");
    localStorage.removeItem("kiwi_refresh");
  },

  // Swap an expired access token for a fresh one. A refresh token works once, so calls
  // and browser tabs that find the session expired together take turns: the second one
  // to use the same token would be logged out.
  _tryRefresh() {
    this._renewing ||= this._renew().finally(() => { this._renewing = null; });
    return this._renewing;
  },
  async _renew() {
    const swap = async () => {
      this.refresh = localStorage.getItem("kiwi_refresh");
      if (!this.refresh) return false;
      const res = await fetch(API_BASE + "/auth/refresh", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: this.refresh }),
      });
      if (res.status === 429 || res.status >= 500) throw { code: "unavailable", message: "The API isn't answering right now." };
      if (!res.ok) {
        // Another tab may have just used this token; its new one takes a moment to show up here.
        const stale = () => localStorage.getItem("kiwi_refresh") === this.refresh;
        for (let i = 0; i < 20 && stale(); i++) await new Promise((done) => setTimeout(done, 50));
        return stale() ? false : swap();
      }
      const data = await res.json();
      this.setTokens(data.access_token, data.refresh_token);
      return true;
    };
    return navigator.locks ? navigator.locks.request("kiwi_refresh", swap) : swap();
  },

  call(path, opts = {}) { return this._call(path, opts, true); },

  // Multipart upload - separate from `call` because file ingest endpoints
  // (leaderboards, market) take a `file` field, and FormData mustn't be
  // JSON-serialised. Mirrors `_call`'s auth-refresh-on-401 behaviour.
  multipart(path, formData, opts = {}) { return this._multipart(path, formData, opts, true); },

  async _multipart(path, formData, { query = null } = {}, allowRefresh = true) {
    const headers = {};
    if (this.token) headers["Authorization"] = "Bearer " + this.token;
    let url = API_BASE + path;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v != null && v !== "") qs.set(k, String(v));
      }
      const s = qs.toString();
      if (s) url += "?" + s;
    }
    // Don't set Content-Type - fetch derives the multipart boundary itself.
    const res = await fetch(url, { method: "POST", headers, body: formData });
    let data = null;
    try { data = await res.json(); } catch (_) { /* no body */ }
    if (res.status === 401 && allowRefresh) {
      if (await this._tryRefresh()) return this._multipart(path, formData, { query }, false);
      this.clear();
      const wasLoggedIn = !!state.user;
      state.user = null;
      location.hash = "";
      renderAuth("login");
      if (wasLoggedIn) toast("Your session expired - please log in again.", "err");
      throw { code: "session_expired", message: "Session expired" };
    }
    if (!res.ok) throw (data && data.error) || { code: String(res.status), message: `HTTP ${res.status}` };
    return data;
  },

  async _call(path, { method = "GET", body = null, auth = true } = {}, allowRefresh = true) {
    const headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (auth && this.token) headers["Authorization"] = "Bearer " + this.token;
    const res = await fetch(API_BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch (_) { /* no body */ }

    if (res.status === 401 && auth && allowRefresh) {
      if (await this._tryRefresh()) return this._call(path, { method, body, auth }, false);
      // Refresh failed - the session is truly gone. Bounce to login gracefully.
      this.clear();
      const wasLoggedIn = !!state.user;
      state.user = null;
      location.hash = "";
      renderAuth("login");
      if (wasLoggedIn) toast("Your session expired - please log in again.", "err");
      throw { code: "session_expired", message: "Session expired" };
    }
    if (!res.ok) throw (data && data.error) || { code: String(res.status), message: `HTTP ${res.status}` };
    // Any admin write can empty (or fill) a review queue, so re-count the sidebar
    // badges once the panel settles - one hook instead of a call per handler.
    if (method !== "GET" && path.startsWith("/admin/")) queuePendingRefresh();
    return data;
  },
};

// --- Utilities -------------------------------------------------------------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmt(iso) { return iso ? new Date(iso).toLocaleString() : "-"; }
function fmtDay(iso) { return iso ? new Date(iso).toLocaleDateString() : "-"; }

// Local password-strength heuristic (no network - the server still does the
// authoritative HaveIBeenPwned breach check and rejects compromised passwords).
function passwordStrength(pw) {
  if (!pw) return { score: 0, label: "", pct: 0 };
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (/^(?:password|qwerty|12345|letmein|admin|welcome)/i.test(pw)) score = Math.min(score, 1);
  score = Math.max(0, Math.min(score, 4));
  return { score, label: ["Very weak", "Weak", "Fair", "Good", "Strong"][score], pct: (score / 4) * 100 };
}

function attachStrengthMeter(input) {
  if (!input) return;
  const meter = document.createElement("div");
  meter.className = "pw-meter";
  meter.innerHTML = `<div class="pw-meter-bar"><span></span></div><div class="pw-meter-label"></div>`;
  input.insertAdjacentElement("afterend", meter);
  const bar = meter.querySelector("span");
  const label = meter.querySelector(".pw-meter-label");
  const colors = ["#f85149", "#f85149", "#d29922", "#3fb950", "#3fb950"];
  const update = () => {
    const s = passwordStrength(input.value);
    bar.style.width = s.pct + "%";
    bar.style.background = colors[s.score];
    label.textContent = input.value ? s.label : "";
  };
  input.addEventListener("input", update);
  update();
}

function toast(msg, kind = "ok") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast " + kind;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4000);
}

// --- Captcha (Turnstile / hCaptcha, provider-driven) -----------------------

const captcha = { widgetId: null, token: null };

function loadCaptchaScript(provider) {
  return new Promise((resolve) => {
    const ready = provider === "hcaptcha" ? window.hcaptcha : window.turnstile;
    if (ready) return resolve();
    const s = document.createElement("script");
    s.src = provider === "hcaptcha"
      ? "https://js.hcaptcha.com/1/api.js?render=explicit"
      : "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true; s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => resolve();
    document.head.appendChild(s);
  });
}

async function mountCaptcha(el) {
  captcha.token = null; captcha.widgetId = null;
  const { captcha_provider: provider, captcha_sitekey: key } = state.config;
  if (!key) { el.innerHTML = ""; return; }
  await loadCaptchaScript(provider);
  const lib = provider === "hcaptcha" ? window.hcaptcha : window.turnstile;
  if (!lib) { el.innerHTML = "<p class='err-text'>Captcha failed to load.</p>"; return; }
  captcha.widgetId = lib.render(el, {
    sitekey: key,
    callback: (t) => { captcha.token = t; },
    "expired-callback": () => { captcha.token = null; },
  });
}
function resetCaptcha() {
  const { captcha_provider: p } = state.config || {};
  const lib = p === "hcaptcha" ? window.hcaptcha : window.turnstile;
  if (lib && captcha.widgetId != null) { try { lib.reset(captcha.widgetId); } catch (_) {} }
  captcha.token = null;
}

// --- Auth views ------------------------------------------------------------

function renderAuth(tab = "login") {
  document.body.classList.remove("app-shell");  // auth view = centered card, normal page flow
  app.innerHTML = `
    <div class="auth-wrap">${themeBtn()}<div class="auth-card">
      <div class="brand"><span class="mark">◆</span> ${esc(state.config?.app_name || "Kiwi API")}</div>
      <p class="sub">Developer portal</p>
      <div class="tabs">
        <button data-tab="login" class="${tab === "login" ? "active" : ""}">Log in</button>
        <button data-tab="signup" class="${tab === "signup" ? "active" : ""}">Sign up</button>
      </div>
      <div id="auth-body"></div>
      ${state.config.github_oauth_enabled ? `
        <div class="oauth-sep">or</div>
        <button class="btn" id="github-btn" style="width:100%">Sign in with GitHub</button>` : ""}
    </div></div>`;
  app.querySelectorAll(".tabs button").forEach((b) =>
    b.addEventListener("click", () => renderAuth(b.dataset.tab)));
  const gh = document.getElementById("github-btn");
  if (gh) gh.addEventListener("click", () => { window.location = API_BASE + "/auth/oauth/github/start"; });
  syncThemeToggles();
  tab === "login" ? renderLogin() : renderSignup();
}

function renderLogin() {
  document.getElementById("auth-body").innerHTML = `
    <form id="login-form">
      <label>Email</label><input type="email" name="email" required autocomplete="username">
      <label>Password</label><input type="password" name="password" required autocomplete="current-password">
      <div id="cap" style="margin-top:16px"></div>
      <div class="err-text" id="login-err"></div>
      <button class="btn primary" style="width:100%;margin-top:16px">Log in</button>
      <p class="field-help" style="text-align:center;margin-top:14px">
        <a href="#" id="forgot-link">Forgot your password?</a></p>
    </form>`;
  mountCaptcha(document.getElementById("cap"));
  document.getElementById("forgot-link").addEventListener("click", (e) => { e.preventDefault(); renderForgot(); });
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target; const err = document.getElementById("login-err"); err.textContent = "";
    if (state.config.captcha_sitekey && !captcha.token) { err.textContent = "Please complete the captcha."; return; }
    const btn = f.querySelector("button"); btn.disabled = true;
    try {
      const r = await API.call("/auth/login", { auth: false, method: "POST",
        body: { email: f.email.value, password: f.password.value, captcha_token: captcha.token } });
      API.setTokens(r.access_token, r.refresh_token);
      await loadDashboard();
    } catch (ex) {
      err.textContent = ex.message;
      if (ex.code === "email_unverified") {
        err.innerHTML = `${esc(ex.message)} <a href="#" id="resend-link">Resend verification email</a>`;
        document.getElementById("resend-link").addEventListener("click", async (e2) => {
          e2.preventDefault();
          try {
            const rr = await API.call("/auth/resend-verification", { auth: false, method: "POST", body: { email: f.email.value } });
            toast(rr.message, "ok");
          } catch (ex2) { toast(ex2.message, "err"); }
        });
      }
      resetCaptcha(); btn.disabled = false;
    }
  });
}

function renderSignup() {
  document.getElementById("auth-body").innerHTML = `
    <form id="signup-form">
      <label>Email</label><input type="email" name="email" required autocomplete="username">
      <label>Display name <span class="muted">(optional)</span></label><input type="text" name="display_name">
      <label>Password</label><input type="password" name="password" required minlength="8" autocomplete="new-password">
      <div id="cap" style="margin-top:16px"></div>
      <div class="err-text" id="signup-err"></div>
      <button class="btn primary" style="width:100%;margin-top:16px">Create account</button>
    </form>`;
  attachStrengthMeter(document.querySelector('#signup-form input[name="password"]'));
  mountCaptcha(document.getElementById("cap"));
  document.getElementById("signup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target; const err = document.getElementById("signup-err"); err.textContent = "";
    if (state.config.captcha_sitekey && !captcha.token) { err.textContent = "Please complete the captcha."; return; }
    const btn = f.querySelector("button"); btn.disabled = true;
    try {
      await API.call("/auth/signup", { auth: false, method: "POST", body: {
        email: f.email.value, password: f.password.value,
        display_name: f.display_name.value || null, captcha_token: captcha.token,
      } });
      // Mirrors EMAIL_SPAM_NOTICE in app/auth/router.py - signup returns the user
      // object (no message), so the spam guidance is added here on the portal side.
      toast("Account created - verify your email to finish signing up. Don't see it? "
        + "Check your spam folder and mark it 'Not spam' so future emails reach your inbox.", "ok");
      renderAuth("login");
    } catch (ex) { err.textContent = ex.message; resetCaptcha(); btn.disabled = false; }
  });
}

function renderForgot() {
  document.getElementById("auth-body").innerHTML = `
    <form id="forgot-form">
      <p class="field-help">Enter your email and we'll send a reset link.</p>
      <label>Email</label><input type="email" name="email" required>
      <div id="cap" style="margin-top:16px"></div>
      <div class="err-text" id="forgot-err"></div>
      <button class="btn primary" style="width:100%;margin-top:16px">Send reset link</button>
      <p class="field-help" style="text-align:center;margin-top:14px"><a href="#" id="back-login">Back to log in</a></p>
    </form>`;
  mountCaptcha(document.getElementById("cap"));
  document.getElementById("back-login").addEventListener("click", (e) => { e.preventDefault(); renderLogin(); });
  document.getElementById("forgot-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = document.getElementById("forgot-err"); err.textContent = "";
    if (state.config.captcha_sitekey && !captcha.token) { err.textContent = "Please complete the captcha."; return; }
    try {
      const r = await API.call("/auth/forgot-password", { auth: false, method: "POST",
        body: { email: e.target.email.value, captcha_token: captcha.token } });
      toast(r.message, "ok"); renderLogin();
    } catch (ex) { err.textContent = ex.message; resetCaptcha(); }
  });
}

// --- Dashboard -------------------------------------------------------------

const TABS = ["tokens", "creators", "activity", "account", "overview", "pageviews", "events", "users", "siteusers", "config", "leaderboards", "ingest", "marketitems", "giveaways", "drops", "customart", "sitetheme", "discord", "supporters", "claims", "mods", "codexes", "gamedata", "updates", "botstats"];
const MASTER_TABS = new Set(["overview", "pageviews", "events", "users", "siteusers", "config", "leaderboards", "ingest", "marketitems", "giveaways", "drops", "customart", "sitetheme", "discord", "supporters", "claims", "mods", "codexes", "gamedata", "updates", "botstats"]);

// Inline SVG icons (the portal ships no icon font). 16px, currentColor stroke.
const ICONS = {
  tokens:       '<circle cx="8" cy="15" r="4"/><path d="M11 12.5 20 3.5M17.5 6l2 2M19.5 4l1.5 1.5"/>',
  activity:     '<path d="M3 12h4l3 7 4-15 3 8h4"/>',
  creators:     '<path d="M12 3 3 7.5 12 12l9-4.5L12 3Z"/><path d="M3 12l9 4.5 9-4.5"/><circle cx="18.5" cy="18.5" r="3"/><path d="M18.5 17v3M17 18.5h3"/>',
  account:      '<circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 4-6 8-6s8 2 8 6"/>',
  overview:     '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  pageviews:    '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  events:       '<circle cx="4" cy="6" r="1.3"/><circle cx="4" cy="12" r="1.3"/><circle cx="4" cy="18" r="1.3"/><path d="M9 6h11M9 12h11M9 18h7"/>',
  users:        '<circle cx="8.5" cy="8" r="3.2"/><path d="M3 19c0-3 2.4-4.7 5.5-4.7S14 16 14 19"/><path d="M15 5.2A3.2 3.2 0 0 1 15 12M16 14.6c2.6.3 4 1.9 4 4.4"/>',
  config:       '<path d="M4 7h7M17.5 7H20M4 17h7M17.5 17H20"/><circle cx="14" cy="7" r="2.4"/><circle cx="14" cy="17" r="2.4"/>',
  modules:      '<path d="M12 3 3 7.5 12 12l9-4.5L12 3Z"/><path d="M3 12l9 4.5 9-4.5M3 16.5 12 21l9-4.5"/>',
  leaderboards: '<rect x="3" y="11" width="5" height="9" rx="1"/><rect x="9.5" y="5" width="5" height="15" rx="1"/><rect x="16" y="14" width="5" height="6" rx="1"/>',
  ingest:       '<path d="M12 3v11m0 0 4-4m-4 4-4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  drops:        '<path d="M12 3v9m0 0 3.5-3.5M12 12 8.5 8.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  customart:    '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
  sitetheme:    '<path d="M3 5h18M3 5v15h18V5M8 3v4M16 3v4"/><path d="m7 17 3.5-5 2.5 3.5 1.5-2L17 17"/>',
  giveaways:    '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v9h14v-9M12 8v13"/><path d="M12 8S11 4 8.5 4a2 2 0 1 0 0 4H12zM12 8s1-4 3.5-4a2 2 0 1 1 0 4H12z"/>',
  discord:      '<path d="M4 6h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 4v-4H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z"/><circle cx="9.5" cy="11.5" r="1"/><circle cx="14.5" cy="11.5" r="1"/>',
  supporters:   '<path d="M12 20.3 4.6 12.9a4.4 4.4 0 0 1 6.2-6.2l1.2 1.2 1.2-1.2a4.4 4.4 0 0 1 6.2 6.2L12 20.3Z"/>',
  claims:       '<path d="M12 3 5 6v5c0 4 3 6.5 7 8 4-1.5 7-4 7-8V6l-7-3Z"/><path d="M9.5 12l2 2 3.5-3.5"/>',
  botstats:     '<path d="M4 20V4M4 20h16"/><rect x="7" y="12" width="3" height="5"/><rect x="12" y="8" width="3" height="9"/><rect x="17" y="14" width="3" height="3"/>',
  mods:         '<path d="M12 3 3 7.5 12 12l9-4.5L12 3Z"/><path d="M3 12l9 4.5 9-4.5M3 16.5 12 21l9-4.5"/>',
  codexes:      '<path d="M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2V5Z"/><path d="M8 7h7M8 10h7"/>',
  gamedata:     '<ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/><path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  updates:      '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>',
  siteusers:    '<circle cx="12" cy="7.5" r="3.3"/><path d="M5.5 20c0-3.4 2.9-5.3 6.5-5.3S18.5 16.6 18.5 20"/><path d="M3 4.5h18"/>',
  marketitems:  '<path d="M20.5 11.3 12.7 3.5a1.5 1.5 0 0 0-1.1-.4L5 3.4a1.5 1.5 0 0 0-1.6 1.6l-.3 6.6a1.5 1.5 0 0 0 .4 1.1l7.8 7.8a1.5 1.5 0 0 0 2.1 0l7.1-7.1a1.5 1.5 0 0 0 0-2.1Z"/><circle cx="8" cy="8" r="1.3"/>',
};
function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

// Per-tab metadata: sidebar label + breadcrumb group. The Admin-panel block
// only renders for masters; "Modules" is a labelled subgroup so new per-feature
// admin pages slot in without touching the shell.
const TAB_META = {
  tokens:       { group: "API management", label: "Tokens" },
  creators:     { group: "API management", label: "Creators" },
  activity:     { group: "API management", label: "Activity" },
  account:      { group: "API management", label: "Account" },
  overview:     { group: "Admin panel", label: "Overview" },
  pageviews:    { group: "Admin panel", label: "Site Analytics" },
  events:       { group: "Admin panel", label: "Events" },
  users:        { group: "Admin panel", label: "Users" },
  siteusers:    { group: "Admin panel", label: "Dashboard users" },
  config:       { group: "Admin panel", label: "Configuration" },
  leaderboards: { group: "Admin panel · Modules", label: "Leaderboards" },
  ingest:       { group: "Admin panel · Modules", label: "Ingest" },
  marketitems:  { group: "Admin panel · Modules", label: "Market items" },
  giveaways:    { group: "Admin panel · Modules", label: "Giveaways" },
  drops:        { group: "Admin panel · Modules", label: "File drops" },
  customart:    { group: "Admin panel · Modules", label: "Custom art" },
  sitetheme:    { group: "Admin panel · Modules", label: "Site theme" },
  discord:      { group: "Admin panel · Modules", label: "Discord" },
  supporters:   { group: "Admin panel · Modules", label: "Supporters" },
  claims:       { group: "Admin panel · Modules", label: "Trove claims" },
  mods:         { group: "Admin panel · Modules", label: "Mods hub" },
  codexes:      { group: "Admin panel · Modules", label: "Codexes" },
  gamedata:     { group: "Admin panel · Modules", label: "Game data" },
  updates:      { group: "Admin panel · Modules", label: "Updates archive" },
  botstats:     { group: "Admin panel · Modules", label: "Bot stats" },
};

function tabFromHash() {
  let h = location.hash.replace(/^#/, "");
  if (h === "admin") h = "overview";  // legacy alias - old #admin deep-links
  return TABS.includes(h) ? h : null;
}

async function loadDashboard() {
  state.user = await API.call("/auth/me");
  // Honour a deep-linked tab (e.g. dev.aallyn.net/#activity).
  const hashed = tabFromHash();
  if (hashed) state.tab = hashed;
  renderDashboard();
}

function renderDashboard() {
  document.body.classList.add("app-shell");  // full-height app shell (sidebar + scrolling main)
  const u = state.user;
  const verified = u.is_verified
    ? '<span class="badge ok">verified</span>'
    : '<span class="badge warn">unverified</span>';
  // Non-admins landing on a master-only tab fall back to tokens.
  if (MASTER_TABS.has(state.tab) && !u.is_superuser) state.tab = "tokens";
  if (!TABS.includes(state.tab)) state.tab = "tokens";

  const navItem = (tab, sub) =>
    `<button class="nav-item${sub ? " nav-sub" : ""}" data-tab="${tab}" role="tab">${icon(tab)}<span class="nav-label">${TAB_META[tab].label}</span></button>`;
  const adminNav = u.is_superuser ? `
          <p class="nav-group">Admin panel <span class="badge muted">master</span></p>
          ${navItem("overview")}
          ${navItem("pageviews")}
          ${navItem("events")}
          ${navItem("users")}
          ${navItem("siteusers")}
          ${navItem("config")}
          <p class="nav-subgroup">${icon("modules")}<span>Modules</span></p>
          ${navItem("leaderboards", true)}
          ${navItem("ingest", true)}
          ${navItem("marketitems", true)}
          ${navItem("giveaways", true)}
          ${navItem("drops", true)}
          ${navItem("customart", true)}
          ${navItem("sitetheme", true)}
          ${navItem("discord", true)}
          ${navItem("supporters", true)}
          ${navItem("claims", true)}
          ${navItem("mods", true)}
          ${navItem("codexes", true)}
          ${navItem("gamedata", true)}
          ${navItem("updates", true)}` : "";

  app.innerHTML = `
    <div class="topbar">
      <div class="brand"><span class="mark">◆</span> ${esc(state.config?.app_name || "Kiwi API")}</div>
      <div class="who"><span class="who-id">${esc(u.email)} ${verified}</span> ${themeBtn()}
        <a class="portal-support" href="https://trove.aallyn.net/support" target="_blank" rel="noopener" title="Support the project" aria-label="Support">♥</a>
        <button class="btn small" id="logout">Log out</button></div>
      <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="side-nav">
        <span class="sr-only">Menu: </span><span class="nav-toggle-cur"></span>
        <span class="nav-count" hidden aria-hidden="true"></span><span class="sr-only nav-count-sr"></span>
        <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </button>
    </div>
    <div class="shell">
      <aside class="sidebar" id="side-nav">
        <nav role="tablist">
          <p class="nav-group">API management</p>
          ${navItem("tokens")}
          ${navItem("creators")}
          ${navItem("activity")}
          ${navItem("account")}
          ${adminNav}
        </nav>
      </aside>
      <main class="main">
        <div class="main-head">
          <div class="crumb" id="crumb"></div>
          <button class="live-btn" id="live-btn" type="button" hidden></button>
        </div>
        <div id="tab-body"></div>
      </main>
    </div>`;
  document.getElementById("logout").addEventListener("click", async () => {
    try { await API.call("/auth/logout", { method: "POST", auth: false, body: { refresh_token: localStorage.getItem("kiwi_refresh") } }); } catch (_) {}
    API.clear(); location.hash = ""; renderAuth("login");
  });
  // Nav clicks navigate via the URL hash, so the back button moves between tabs.
  const navBtn = app.querySelector(".nav-toggle");
  app.querySelectorAll(".nav-item").forEach((b) =>
    b.addEventListener("click", () => {
      if (app.classList.contains("nav-open")) { setNav(false); navBtn.focus(); }
      if (location.hash.replace(/^#/, "") === b.dataset.tab) selectTab();  // same tab -> just refresh
      else location.hash = b.dataset.tab;
    }));
  navBtn.addEventListener("click", () => setNav(!app.classList.contains("nav-open")));
  document.getElementById("live-btn").addEventListener("click", toggleLive);
  if (u.is_superuser) live(app.querySelector(".sidebar"), 30, refreshPending);
  setNav(false);
  syncThemeToggles();
  // Reflect the current tab in the URL without adding a history entry on load.
  if (tabFromHash() !== state.tab) history.replaceState(null, "", "#" + state.tab);
  selectTab();
}

function selectTab() {
  const bodyEl = document.getElementById("tab-body");
  if (!bodyEl) return;  // dashboard not mounted (e.g. logged out)
  paintPendingBadges();  // repaint from cache, then re-count in the background
  refreshPending();
  app.querySelectorAll(".nav-item").forEach((b) => {
    const on = b.dataset.tab === state.tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  const meta = TAB_META[state.tab];
  const crumb = document.getElementById("crumb");
  if (crumb && meta) {
    crumb.innerHTML =
      `<span>${esc(meta.group)}</span><span class="crumb-sep">›</span><span class="cur">${esc(meta.label)}</span>`;
  }
  const cur = app.querySelector(".nav-toggle-cur");
  if (cur && meta) cur.innerHTML = `${icon(state.tab)}<span>${esc(meta.label)}</span>`;
  setNav(false);
  if (state.tab === "tokens") renderTokens();
  else if (state.tab === "creators") renderCreators();
  else if (state.tab === "activity") renderActivity();
  else if (state.tab === "account") renderAccount();
  else if (state.tab === "overview") renderOverview();
  else if (state.tab === "pageviews") renderPageviews();
  else if (state.tab === "events") renderEvents();
  else if (state.tab === "users") renderUsers();
  else if (state.tab === "siteusers") renderSiteUsers();
  else if (state.tab === "config") renderConfigTab();
  else if (state.tab === "leaderboards") renderLeaderboards();
  else if (state.tab === "ingest") renderIngest();
  else if (state.tab === "marketitems") renderMarketItems();
  else if (state.tab === "giveaways") renderGiveaways();
  else if (state.tab === "drops") renderDrops();
  else if (state.tab === "customart") renderCustomArt();
  else if (state.tab === "sitetheme") renderSiteTheme();
  else if (state.tab === "discord") renderDiscord();
  else if (state.tab === "supporters") renderSupporters();
  else if (state.tab === "claims") renderClaims();
  else if (state.tab === "mods") renderModsModeration();
  else if (state.tab === "codexes") renderCodexes();
  else if (state.tab === "gamedata") renderGameData();
  else if (state.tab === "updates") renderUpdatesAdmin();
  else if (state.tab === "botstats") renderBotStats();
  else renderTokens();
  paintLive();
}

// --- Live pages -------------------------------------------------------------
// live(el, seconds, load) keeps one part of a page current for as long as it is on
// screen: load(true) asks again and repaints through paint(), which leaves the page
// alone when nothing changed. `hold` is what must not move under the pointer: true for
// the whole part (a queue with buttons on its rows), or a selector inside it.

const LIVE_KEY = "kiwi_live";
const Live = { on: localStorage.getItem(LIVE_KEY) !== "off", jobs: [] };
const HOVERS = window.matchMedia("(hover: hover)");

function live(el, seconds, load, hold = null) {
  Live.jobs = Live.jobs.filter((j) => j.el !== el);
  const every = seconds * 1000, at = Date.now();
  Live.jobs.push({ el, every, load, hold, at, next: at + every, busy: false, failed: false });
  paintLive();
}

function liveInUse({ el, hold }) {
  if (document.querySelector(".modal-overlay")) return true;
  const focus = document.activeElement, picked = window.getSelection();
  if (el.contains(focus) && focus.matches("input, select, textarea")) return true;
  if (picked && !picked.isCollapsed && el.contains(picked.anchorNode)) return true;
  if (el.querySelector("details[open], .stray-pick:checked")) return true;
  if (hold && hold !== true && el.querySelector(`${hold}:focus-visible`)) return true;
  return !!hold && HOVERS.matches && (hold === true ? el.matches(":hover") : !!el.querySelector(`${hold}:hover`));
}

async function liveRun(job) {
  const from = Date.now();
  job.busy = true;
  try { await job.load(true); job.failed = false; job.at = Date.now(); }
  catch (_) { job.failed = true; }  // the page keeps its last values
  job.busy = false;
  // A slow report is asked for less often, so a page left open stays cheap.
  job.next = Date.now() + Math.max(job.every, (Date.now() - from) * 20);
  paintLive();
}

function liveTick() {
  Live.jobs = Live.jobs.filter((j) => j.el.isConnected);
  if (Live.on && !document.hidden && state.user) {
    Live.jobs.forEach((j) => { if (!j.busy && Date.now() >= j.next && !liveInUse(j)) liveRun(j); });
  }
  paintLive();
}
setInterval(liveTick, 1000);
document.addEventListener("visibilitychange", liveTick);

const LIVE_TEXT = {
  on: ["Live", "This page updates by itself. Press to pause."],
  off: ["Paused", "Updates are paused. Press to resume."],
  wait: ["Waiting", "Updates wait while you are using this part of the page. Press to pause."],
  down: ["Can't update", "The last update failed and is being tried again. Press to pause."],
};

function paintLive() {
  const btn = document.getElementById("live-btn"), body = document.getElementById("tab-body");
  if (!btn || !body) return;
  const mine = Live.jobs.filter((j) => body.contains(j.el));
  btn.hidden = !mine.length;
  if (btn.hidden) return;
  const now = !Live.on ? "off" : mine.some((j) => j.failed) ? "down"
    : mine.some((j) => !j.busy && Date.now() > j.next + 3000) ? "wait" : "on";
  const [label, title] = LIVE_TEXT[now];
  const html = `<span class="live-dot" aria-hidden="true"></span>${label}<span class="live-at">${new Date(Math.max(...mine.map((j) => j.at))).toLocaleTimeString()}</span>`;
  if (btn._html === html) return;
  btn._html = html;
  btn.innerHTML = html;
  btn.title = title;
  btn.dataset.state = now;
}

function toggleLive() {
  Live.on = !Live.on;
  localStorage.setItem(LIVE_KEY, Live.on ? "on" : "off");
  if (Live.on) Live.jobs.forEach((j) => { j.next = 0; });
  liveTick();
}

// Fetches for one part of a page. The newest question wins, whatever order the answers
// come back in; null means there is nothing to paint.
const _asked = new WeakMap();
async function ask(el, quiet, get, loading = "Loading…") {
  const n = (_asked.get(el) || 0) + 1;
  _asked.set(el, n);
  if (quiet !== true) el.innerHTML = `<div class="loading">${loading}</div>`;
  try {
    const data = await get();
    return _asked.get(el) === n ? data : null;
  } catch (ex) {
    if (quiet === true) throw ex;
    if (_asked.get(el) === n) el.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    return null;
  }
}

// Says whether it repainted, so handlers are wired once.
const _painted = new WeakMap();
function paint(el, html, quiet) {
  const was = _painted.get(el);
  if (was && was.html === html && was.first === el.firstChild) return false;
  const job = quiet === true && Live.jobs.find((j) => j.el === el);
  if (job && liveInUse(job)) return false;
  const focus = el.contains(document.activeElement) && document.activeElement;
  el.innerHTML = html;
  _painted.set(el, { html, first: el.firstChild });
  if (focus) {  // stays on the same row's button, wherever that row went
    const key = [...focus.attributes].filter((a) => a.name === "id" || a.name.startsWith("data-"))
      .map((a) => `[${a.name}="${CSS.escape(a.value)}"]`).join("");
    if (key) el.querySelector(key)?.focus({ preventScroll: true });
  }
  if (job && job.hold === true) {  // a tap already on its way must not land on a row that just moved
    el.style.pointerEvents = "none";
    setTimeout(() => { el.style.pointerEvents = ""; }, 400);
  }
  return true;
}

// A page drawn in one piece gets a wrapper of its own, gone when another page opens.
function livePage(id, seconds, load, quiet) {
  if (quiet !== true) {
    document.getElementById("tab-body").innerHTML = `<div id="${id}"></div>`;
    live(document.getElementById(id), seconds, load, true);
  }
  return document.getElementById(id);
}

// --- Review-queue badges ---------------------------------------------------
// Modules that hold a queue (custom art, Trove claims, Mods hub) report how many
// items are waiting on a master decision; the sidebar shows the count so nothing
// sits unnoticed. One cheap counts call, refreshed on every tab switch.

let _pendingTimer = null;
function queuePendingRefresh() {
  clearTimeout(_pendingTimer);
  _pendingTimer = setTimeout(refreshPending, 400);
}

async function refreshPending() {
  if (!state.user?.is_superuser) return;
  try { state.pending = await API.call("/admin/pending"); }
  catch (_) { return; }  // a failed count must never break the panel
  paintPendingBadges();
}

function paintPendingBadges() {
  const counts = state.pending?.counts || {};
  const detail = state.pending?.detail || {};
  app.querySelectorAll(".nav-item").forEach((b) => {
    const tab = b.dataset.tab;
    const n = counts[tab] || 0;
    const label = TAB_META[tab].label;
    let pill = b.querySelector(".nav-count");
    if (!n) {
      pill?.remove();
      b.removeAttribute("title");
      b.removeAttribute("aria-label");
      return;
    }
    if (!pill) {
      pill = document.createElement("span");
      pill.className = "nav-count";
      pill.setAttribute("aria-hidden", "true");   // the count is in the button's label
      b.appendChild(pill);
    }
    pill.textContent = n > 99 ? "99+" : String(n);
    const lines = (detail[tab] || []).map((d) => `${d.count} ${d.label}`);
    b.title = lines.join("\n");
    b.setAttribute("aria-label", `${label} - ${lines.join(", ")}`);
  });
  const toggle = app.querySelector(".nav-toggle");
  if (toggle) {
    const total = Object.values(counts).reduce((s, n) => s + (n || 0), 0);
    const pill = toggle.querySelector(".nav-count");
    pill.hidden = !total;
    pill.textContent = total > 99 ? "99+" : String(total);
    toggle.querySelector(".nav-count-sr").textContent = total ? `, ${total} waiting for review` : "";
  }
}

// Phones: the sidebar is a sheet under the topbar, opened from the current-page button.
function setNav(open) {
  const btn = app.querySelector(".nav-toggle");
  if (!btn) return;
  if (open) app.style.setProperty("--nav-top", app.querySelector(".topbar").getBoundingClientRect().bottom + "px");
  app.classList.toggle("nav-open", open);
  btn.setAttribute("aria-expanded", String(open));
}
app.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && app.classList.contains("nav-open")) {
    setNav(false);
    app.querySelector(".nav-toggle")?.focus();
  }
});

// Browser back/forward (and manual hash edits) switch tabs when logged in.
window.addEventListener("hashchange", () => {
  if (!state.user) return;
  const t = tabFromHash();
  if (t && t !== state.tab) { state.tab = t; selectTab(); }
});

// --- Modal helper ----------------------------------------------------------

let _modalSeq = 0;

function modal(title, innerHtml, onConfirm, confirmLabel = "Confirm") {
  const titleId = `modal-title-${++_modalSeq}`;
  const lastFocused = document.activeElement;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
      <h3 id="${titleId}">${esc(title)}</h3>
      <div class="modal-body">${innerHtml}</div>
      <div class="err-text modal-err"></div>
      <div class="modal-actions">
        <button class="btn" data-cancel type="button">Cancel</button>
        <button class="btn primary" data-confirm type="button">${esc(confirmLabel)}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const focusable = () => Array.from(overlay.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
  )).filter((el) => el.offsetParent !== null);

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
    if (lastFocused && lastFocused.focus) lastFocused.focus();  // restore focus
  };

  function onKey(e) {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "Tab") {  // focus trap
      const items = focusable();
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }
  document.addEventListener("keydown", onKey, true);

  overlay.querySelector("[data-cancel]").addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("[data-confirm]").addEventListener("click", async () => {
    const errEl = overlay.querySelector(".modal-err"); errEl.textContent = "";
    const btn = overlay.querySelector("[data-confirm]"); btn.disabled = true;
    try {
      await onConfirm(overlay);
      close();
    } catch (ex) { errEl.textContent = ex.message || "Something went wrong."; btn.disabled = false; }
  });

  // Focus the first field (or the confirm button) when the dialog opens.
  const first = overlay.querySelector(".modal-body input, .modal-body select, .modal-body textarea")
    || overlay.querySelector("[data-confirm]");
  if (first) first.focus();
  return overlay;
}

function openRevokeToken(token, after) {
  const reasons = state.config.revoke_reasons || [];
  const opts = reasons.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join("");
  const overlay = modal("Revoke token", `
    <p class="hint">Revoking <b>${esc(token.name)}</b> (<span class="mono">${esc(token.prefix)}…</span>) is permanent.
      A reason is required.</p>
    <label>Reason</label>
    <select id="revoke-reason">${opts}<option value="__other">Other…</option></select>
    <input id="revoke-custom" placeholder="Custom reason" style="display:none;margin-top:8px" maxlength="200">
  `, async () => {
    const sel = document.getElementById("revoke-reason");
    let reason = sel.value === "__other" ? document.getElementById("revoke-custom").value.trim() : sel.value;
    if (!reason) throw new Error("Please provide a reason.");
    await API.call(`/tokens/${token.id}/revoke`, { method: "POST", body: { reason } });
    toast("Token revoked.", "ok");
    after();
  }, "Revoke");
  const sel = overlay.querySelector("#revoke-reason");
  sel.addEventListener("change", () => {
    overlay.querySelector("#revoke-custom").style.display = sel.value === "__other" ? "block" : "none";
  });
}

function openEditToken(token, after) {
  // Pinned IPs are stored HASHED - we can't show what's currently set, only
  // the count. Submitting REPLACES the whole list; submitting an empty box
  // drops every IP restriction on the token.
  const pinHint = token.allowed_ip_count
    ? `<span class="muted">${token.allowed_ip_count} pinned (hidden - IPs are hashed server-side)</span>`
    : `<span class="muted">none pinned</span>`;
  modal("Edit token", `
    <label>Name</label>
    <input id="edit-name" value="${esc(token.name)}" maxlength="80">
    <label>Allowed IPs <span class="muted">(optional - one per line. Replaces the whole list; leave empty to drop all pinning.)</span></label>
    <p class="field-help">Current: ${pinHint}</p>
    <textarea id="edit-ips" rows="3" placeholder="203.0.113.4"></textarea>
    <p class="field-help">The secret and scopes can't be changed.</p>
  `, async () => {
    const name = document.getElementById("edit-name").value.trim();
    const ips = document.getElementById("edit-ips").value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (!name) throw new Error("Name can't be empty.");
    await API.call(`/tokens/${token.id}`, { method: "PATCH", body: { name, allowed_ips: ips } });
    toast("Token updated.", "ok");
    after();
  }, "Save");
}

function openRotateToken(token, after) {
  modal("Rotate token", `
    <p class="hint">Issue a brand-new secret for <b>${esc(token.name)}</b>
      (<span class="mono">${esc(token.prefix)}…</span>). The name, scopes, allowed IPs and
      expiry stay the same, but the <b>old secret stops working immediately</b>.</p>
    <p class="field-help">Use this if a key may have leaked. Update the secret wherever it's used.</p>
  `, async () => {
    const t = await API.call(`/tokens/${token.id}/rotate`, { method: "POST" });
    // Stash the one-time secret so it survives the list re-render below.
    state.lastRotated = { id: t.id, token: t.token };
    toast("Token rotated - copy the new secret.", "ok");
    after();
  }, "Rotate");
}

// --- Tokens tab ------------------------------------------------------------

function curlExample(token) {
  return `# Use this token once data endpoints are published:\ncurl ${API_BASE}/v1/<endpoint> \\\n  -H "Authorization: Bearer ${token}"`;
}

const USAGE_SNIPPET = `export KIWI_TOKEN="kiwi_…"\n\n# Authenticate any future data endpoint with the token:\ncurl ${API_BASE}/v1/<endpoint> \\\n  -H "Authorization: Bearer $KIWI_TOKEN"`;

// Render a one-time secret with a copy button and a ready-to-run curl example.
function revealSecret(slot, token, label) {
  slot.innerHTML = `
    <div class="secret">
      <strong>${esc(label)}</strong>
      <span class="mono" id="secret-val">${esc(token)}</span>
      <button class="btn small" id="copy-secret">Copy token</button>
      <details style="margin-top:12px">
        <summary class="curl-summary">Show curl example</summary>
        <pre class="curl-block"><code>${esc(curlExample(token))}</code></pre>
        <button class="btn small" id="copy-curl">Copy curl</button>
      </details>
    </div>`;
  slot.querySelector("#copy-secret").addEventListener("click", () =>
    navigator.clipboard.writeText(token).then(() => toast("Token copied.", "ok")));
  slot.querySelector("#copy-curl").addEventListener("click", () =>
    navigator.clipboard.writeText(curlExample(token)).then(() => toast("curl copied.", "ok")));
  slot.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function renderTokens() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `<div class="loading">Loading tokens…</div>`;
  let tokens = [];
  try { tokens = await API.call("/tokens"); } catch (ex) { body.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }

  const unverified = !state.user.is_verified && state.config.require_verified_for_tokens;
  const banner = unverified ? `
    <div class="banner">
      <span>Verify your email to create API tokens.</span>
      <button class="btn small" id="resend">Resend email</button>
    </div>` : "";

  const scopeBadge = (t) => t.scopes === 0
    ? '<span class="badge ok">all</span>'
    : (t.scope_names.length ? t.scope_names.map((s) => `<code>${esc(s)}</code>`).join(" ") : `<code>${t.scopes}</code>`);

  const active = tokens.filter((t) => !t.revoked);
  const revoked = tokens.filter((t) => t.revoked);

  const activeRows = active.length ? active.map((t) => {
    const expired = t.expires_at && new Date(t.expires_at) < new Date();
    return `
    <tr>
      <td>${esc(t.name)}</td>
      <td class="mono">${esc(t.prefix)}…</td>
      <td>${scopeBadge(t)}</td>
      <td>${t.request_count}</td>
      <td class="muted">${fmt(t.last_used_at)}</td>
      <td class="muted">${t.expires_at ? fmtDay(t.expires_at) : "never"}</td>
      <td>${expired ? '<span class="badge warn">expired</span>' : '<span class="badge ok">active</span>'}</td>
      <td style="white-space:nowrap">
        <button class="btn small" data-edit="${t.id}">Edit</button>
        <button class="btn small" data-rotate="${t.id}">Rotate</button>
        <button class="btn small danger" data-revoke="${t.id}">Revoke</button>
      </td>
    </tr>`; }).join("") : `<tr><td colspan="8" class="muted">No active tokens.</td></tr>`;

  const revokedRows = revoked.map((t) => `
    <tr>
      <td>${esc(t.name)}</td>
      <td class="mono">${esc(t.prefix)}…</td>
      <td class="muted">${esc(t.revoke_reason || "-")}</td>
      <td class="muted">${fmt(t.revoked_at)}</td>
    </tr>`).join("");

  const scopeChecks = (state.config.scopes || []).map((s) =>
    `<label class="chk"><input type="checkbox" name="scope" value="${s.bit}"> <b>${esc(s.key)}</b> <span class="muted">${esc(s.description)} · bit <code>${s.bit}</code></span></label>`
  ).join("") || '<span class="muted">No scopes defined yet.</span>';

  body.innerHTML = `
    ${banner}
    <div class="card">
      <h2>Create a token</h2>
      <p class="hint">The secret is shown once. Store it somewhere safe. You can create up to ${state.config.token_creation_daily_limit} tokens per day.</p>
      <form id="create-form">
        <label>Name</label>
        <input name="name" required placeholder="my-laptop" ${unverified ? "disabled" : ""}>

        <label>Scopes <span class="muted">(at least one, or All scopes)</span></label>
        <div class="checks">${scopeChecks}</div>
        <label class="chk"><input type="checkbox" id="all-scopes"> <b>All scopes</b>
          <span class="muted">grant every scope, including ones added later (mask 0)</span></label>
        <p class="field-help" id="mask-preview"></p>

        <label>Allowed IPs <span class="muted">(optional - one exact IP per line. Stored hashed; you won't be able to see them again.)</span></label>
        <textarea name="ips" rows="2" placeholder="203.0.113.4" ${unverified ? "disabled" : ""}></textarea>

        <label>Expires</label>
        <select name="expiry" ${unverified ? "disabled" : ""}>
          <option value="30" selected>30 days</option>
          <option value="60">60 days</option>
          <option value="90">90 days</option>
          <option value="0">Unlimited</option>
        </select>

        <div class="err-text" id="create-err"></div>
        <button class="btn primary" style="margin-top:14px" ${unverified ? "disabled" : ""}>Create token</button>
      </form>
      <div id="new-token"></div>
    </div>
    <div class="card">
      <h2>Your tokens</h2>
      <table>
        <thead><tr><th>Name</th><th>Prefix</th><th>Scopes</th><th>Requests</th><th>Last used</th><th>Expires</th><th>Status</th><th></th></tr></thead>
        <tbody>${activeRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h2>Using your tokens</h2>
      <p class="hint">Send the token as a Bearer credential - there's no login call, the token <em>is</em> the credential.</p>
      <pre class="curl-block"><code>${esc(USAGE_SNIPPET)}</code></pre>
      <button class="btn small" id="copy-usage">Copy</button>
      <p class="field-help">Full HTTP reference at <a href="https://docs.aallyn.net" target="_blank" rel="noopener">docs.aallyn.net</a>.</p>
    </div>
    ${revoked.length ? `
    <details class="card revoked-section">
      <summary>Revoked tokens (${revoked.length})</summary>
      <table style="margin-top:12px">
        <thead><tr><th>Name</th><th>Prefix</th><th>Reason</th><th>Revoked</th></tr></thead>
        <tbody>${revokedRows}</tbody>
      </table>
    </details>` : ""}`;

  if (unverified) {
    document.getElementById("resend").addEventListener("click", async (e) => {
      e.target.disabled = true;
      try { const r = await API.call("/auth/resend-verification", { method: "POST" }); toast(r.message, "ok"); }
      catch (ex) { toast(ex.message, "err"); e.target.disabled = false; }
    });
  }

  // A freshly rotated secret is shown once, the same way a newly created one is.
  if (state.lastRotated) {
    const { token } = state.lastRotated;
    state.lastRotated = null;
    const slot = document.getElementById("new-token");
    if (slot) revealSecret(slot, token, "Rotated secret - copy it now, it won't be shown again:");
  }

  document.getElementById("copy-usage").addEventListener("click", () =>
    navigator.clipboard.writeText(USAGE_SNIPPET).then(() => toast("Copied.", "ok")));

  const byId = Object.fromEntries(tokens.map((t) => [t.id, t]));
  body.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => openEditToken(byId[b.dataset.edit], renderTokens)));
  body.querySelectorAll("[data-rotate]").forEach((b) =>
    b.addEventListener("click", () => openRotateToken(byId[b.dataset.rotate], renderTokens)));
  body.querySelectorAll("[data-revoke]").forEach((b) =>
    b.addEventListener("click", () => openRevokeToken(byId[b.dataset.revoke], renderTokens)));

  const form = document.getElementById("create-form");
  if (form && !unverified) {
    const allBox = document.getElementById("all-scopes");
    const preview = document.getElementById("mask-preview");
    const scopeBoxes = () => form.querySelectorAll('input[name="scope"]');
    const computeMask = () => {
      if (allBox.checked) return 0;
      let m = 0;
      form.querySelectorAll('input[name="scope"]:checked').forEach((c) => { m |= Number(c.value); });
      return m;
    };
    const updatePreview = () => {
      if (allBox.checked) { preview.textContent = "Mask: 0 (all scopes)"; return; }
      const m = computeMask();
      preview.textContent = m === 0 ? "Mask: 0 - pick a scope, or enable All scopes" : `Mask: ${m}`;
    };
    // "All scopes" supersedes the individual picks.
    allBox.addEventListener("change", () => {
      scopeBoxes().forEach((c) => { c.disabled = allBox.checked; });
      updatePreview();
    });
    scopeBoxes().forEach((c) => c.addEventListener("change", updatePreview));
    updatePreview();

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target; const err = document.getElementById("create-err"); err.textContent = "";
      const all_scopes = allBox.checked;
      const mask = computeMask();
      const allowed_ips = f.ips.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      if (!all_scopes && mask === 0) { err.textContent = "Pick at least one scope, or enable All scopes."; return; }
      const expiry = f.expiry.value;
      const body = {
        name: f.name.value, scopes: mask, allowed_ips,
        expires_in_days: expiry === "0" ? null : Number(expiry),
      };
      try {
        const t = await API.call("/tokens", { method: "POST", body });
        revealSecret(document.getElementById("new-token"), t.token,
          "New token - copy it now, it won't be shown again:");
        f.reset();
        scopeBoxes().forEach((c) => { c.disabled = false; });
        updatePreview();
        // The revealed secret stays put; the token list refreshes next tab visit.
      } catch (ex) { err.textContent = ex.message; }
    });
  }
}

// --- Creators tab ----------------------------------------------------------
// A creator (Dashboard account on trove.aallyn.net) can hand out a "creator
// token" that connects THIS API account to their Mods Hub mods. The token is a
// one-time connect code, not a credential: once connected, ordinary API tokens
// carrying `mods:write` do the work. The creator keeps control - they choose
// which of their mods a connection covers, and can cut it at any time.

const CREATOR_SNIPPET = `# Publish a release as a connected creator:
curl -X POST ${API_BASE}/v1/mods/hub/projects/<handle>/<slug>/releases \
  -H "Authorization: Bearer $KIWI_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"tag":"v1.1.0","title":"Stable","ref":"main","status":"published"}'`;

function openConnectCreator(after) {
  modal("Connect a creator", `
    <p class="hint">Paste the <b>creator token</b> the creator generated on their
      Dashboard (Mods → API access). It's used once, to make the connection.</p>
    <label>Creator token</label>
    <input id="creator-token" placeholder="kiwi_creator_…" autocomplete="off">
    <label>Label <span class="muted">(optional)</span></label>
    <input id="creator-label" maxlength="60" placeholder="release CI">
    <p class="field-help">The creator sees this label in their connections list, so
      make it recognisable - it's how they tell your connections apart.</p>
  `, async () => {
    const token = document.getElementById("creator-token").value.trim();
    if (!token) throw new Error("Paste the creator token.");
    const link = await API.call("/v1/mods/hub/creator-links", {
      method: "POST",
      body: { token, label: document.getElementById("creator-label").value.trim() },
    });
    toast(`Connected to ${link.creator.display_name}.`, "ok");
    after();
  }, "Connect");
}

function openDisconnectCreator(link, after) {
  modal("Disconnect creator", `
    <p class="hint">Stop managing <b>${esc(link.creator.display_name)}</b>'s mods from
      this account. Nothing you've already published changes.</p>
    <p class="field-help">You'll need a fresh creator token from them to reconnect.</p>
  `, async () => {
    await API.call(`/v1/mods/hub/creator-links/${link.id}`, { method: "DELETE" });
    toast("Disconnected.", "ok");
    after();
  }, "Disconnect");
}

async function renderCreators() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `<div class="loading">Loading creators…</div>`;
  let links = [];
  try {
    const r = await API.call("/v1/mods/hub/creator-links");
    links = r.items || [];
  } catch (ex) { body.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }

  const scopeCell = (l) => l.all_projects
    ? '<span class="badge ok">all mods</span>'
    : (l.projects.length
        ? l.projects.map((p) => `<code>${esc(p.title || p.slug)}</code>`).join(" ")
        : '<span class="badge warn">no mods</span>');

  const rows = links.length ? links.map((l) => `
    <tr>
      <td>${esc(l.creator.display_name)}<div class="muted mono">${esc(l.creator.handle)}</div></td>
      <td>${esc(l.label || "-")}</td>
      <td>${scopeCell(l)}</td>
      <td>${l.request_count}</td>
      <td class="muted">${fmt(l.last_used_at)}</td>
      <td><button class="btn small danger" data-drop="${l.id}">Disconnect</button></td>
    </tr>`).join("")
    : `<tr><td colspan="6" class="muted">No creators connected yet.</td></tr>`;

  body.innerHTML = `
    <div class="card">
      <h2>Connected creators</h2>
      <p class="hint">Mods on the Hub belong to Dashboard accounts. Connect to a
        creator and you can manage their mods over the API - create mods, cut and
        publish releases, edit metadata, images and visibility.</p>
      <table>
        <thead><tr><th>Creator</th><th>Label</th><th>Covers</th><th>Requests</th><th>Last used</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <button class="btn primary" style="margin-top:14px" id="connect-creator">Connect a creator</button>
    </div>
    <div class="card">
      <h2>Using a connection</h2>
      <p class="hint">Connections don't authenticate anything by themselves. Calls
        use one of your own API tokens, and that token needs the
        <code>mods:write</code> scope - add it on the <b>Tokens</b> tab.</p>
      <pre class="curl-block"><code>${esc(CREATOR_SNIPPET)}</code></pre>
      <button class="btn small" id="copy-creator-usage">Copy</button>
      <p class="field-help">Connected to more than one creator? Routes that don't name a
        mod (like creating one) take <code>?creator=&lt;handle&gt;</code> or the
        <code>X-Kiwi-Creator</code> header to say which account to act as.</p>
      <p class="field-help">Deleting mods or releases, git access and profile edits stay
        with the creator on the website.</p>
    </div>`;

  document.getElementById("connect-creator")
    .addEventListener("click", () => openConnectCreator(renderCreators));
  document.getElementById("copy-creator-usage").addEventListener("click", () =>
    navigator.clipboard.writeText(CREATOR_SNIPPET).then(() => toast("Copied.", "ok")));
  const byId = Object.fromEntries(links.map((l) => [l.id, l]));
  body.querySelectorAll("[data-drop]").forEach((b) =>
    b.addEventListener("click", () => openDisconnectCreator(byId[b.dataset.drop], renderCreators)));
}

// --- Activity tab ----------------------------------------------------------

async function renderActivity(days = 7) {
  const body = document.getElementById("tab-body");
  body.innerHTML = `<div class="loading">Loading activity…</div>`;
  let a;
  try { a = await API.call(`/tokens/activity?days=${days}`); }
  catch (ex) { body.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }

  const maxDay = Math.max(1, ...a.by_day.map((d) => d.count));
  const bars = a.by_day.length ? a.by_day.map((d) =>
    `<div class="bar" title="${esc(d.date)}: ${d.count} req" style="height:${(d.count / maxDay) * 100}%"></div>`).join("") : "";
  const labels = a.by_day.map((d) => `<span>${esc(d.date.slice(5))}</span>`).join("");

  const eps = a.by_endpoint.length ? a.by_endpoint.map((e) => `
    <tr><td class="mono">${esc(e.method)} ${esc(e.route)}</td><td>${e.count}</td>
    <td>${e.error_count}</td><td>${e.avg_duration_ms} ms</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No requests in this window.</td></tr>`;

  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Usage - last ${days} days</h2>
        <button class="btn small" id="csv-btn" style="flex:0 0 auto">Download CSV</button>
        <select id="days" style="max-width:140px;flex:0 0 auto">
          <option value="1">24 hours</option><option value="7">7 days</option>
          <option value="30">30 days</option><option value="90">90 days</option>
        </select>
      </div>
      <div class="stat-grid">
        <div class="stat"><div class="n">${a.total_requests}</div><div class="l">Requests</div></div>
        <div class="stat"><div class="n">${a.error_count}</div><div class="l">Errors</div></div>
        <div class="stat"><div class="n">${a.avg_duration_ms} ms</div><div class="l">Avg latency</div></div>
      </div>
      <div class="bars">${bars}</div>
      <div class="bar-labels">${labels}</div>
    </div>
    <div class="card">
      <h2>By endpoint</h2>
      <table>
        <thead><tr><th>Endpoint</th><th>Requests</th><th>Errors</th><th>Avg latency</th></tr></thead>
        <tbody>${eps}</tbody>
      </table>
    </div>`;
  const sel = document.getElementById("days"); sel.value = String(days);
  sel.addEventListener("change", () => renderActivity(Number(sel.value)));

  document.getElementById("csv-btn").addEventListener("click", () => {
    downloadCSV(
      `kiwi-activity-${days}d.csv`,
      ["date", "requests", "errors", "avg_ms"],
      a.by_day.map((d) => [d.date, d.count, d.error_count, d.avg_duration_ms]),
    );
    toast("Activity CSV downloaded.", "ok");
  });
}

// --- Account tab -----------------------------------------------------------

async function loadSessions() {
  const el = document.getElementById("sessions-list");
  if (!el) return;
  let sessions;
  try { sessions = await API.call("/auth/sessions"); }
  catch (ex) { el.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }
  if (!sessions.length) { el.innerHTML = '<p class="muted">No active sessions.</p>'; return; }
  el.innerHTML = `<table>
    <thead><tr><th>Device</th><th>IP</th><th>Last used</th><th></th></tr></thead>
    <tbody>${sessions.map((s) => `
      <tr>
        <td>${esc((s.user_agent || "Unknown").slice(0, 48))} ${s.current ? '<span class="badge ok">this device</span>' : ""}</td>
        <td class="mono">${esc(s.ip || "-")}</td>
        <td class="muted">${fmt(s.last_used_at)}</td>
        <td>${s.current ? "" : `<button class="btn small danger" data-session="${s.id}">Revoke</button>`}</td>
      </tr>`).join("")}</tbody>
  </table>`;
  el.querySelectorAll("[data-session]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await API.call(`/auth/sessions/${b.dataset.session}`, { method: "DELETE" });
        toast("Session revoked.", "ok"); loadSessions();
      } catch (ex) { toast(ex.message, "err"); }
    }));
}

function renderAccount() {
  const u = state.user;
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2>Account</h2>
      <table>
        <tr><td class="muted">Email</td><td>${esc(u.email)} ${u.is_verified
          ? '<span class="badge ok">verified</span>' : '<span class="badge warn">unverified</span>'}</td></tr>
        <tr><td class="muted">Display name</td><td>${esc(u.display_name || "-")}
          <button class="btn small" id="edit-profile" style="margin-left:8px">Edit</button></td></tr>
        <tr><td class="muted">Member since</td><td>${fmtDay(u.created_at)}</td></tr>
        <tr><td class="muted">Last login</td><td>${fmt(u.last_login_at)}</td></tr>
      </table>
      ${u.is_verified ? "" : `<button class="btn small" id="resend2" style="margin-top:14px">Resend verification email</button>`}
    </div>

    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Active sessions</h2>
        <button class="btn small danger" id="logout-all" style="flex:0 0 auto">Log out everywhere</button>
      </div>
      <div id="sessions-list"><div class="muted">Loading…</div></div>
    </div>

    <div class="card">
      <h2>Change password</h2>
      <form id="pw-form">
        <label>Current password</label><input type="password" name="current" required autocomplete="current-password">
        <label>New password</label><input type="password" name="next" required minlength="8" autocomplete="new-password">
        <div class="err-text" id="pw-err"></div>
        <button class="btn primary" style="margin-top:14px">Update password</button>
      </form>
    </div>

    <div class="card">
      <h2>Change email</h2>
      <p class="hint">We'll send a confirmation link to the new address; the change applies once you click it.</p>
      <form id="email-form">
        <label>New email</label><input type="email" name="email" required>
        <label>Current password</label><input type="password" name="password" required autocomplete="current-password">
        <div class="err-text" id="email-err"></div>
        <button class="btn primary" style="margin-top:14px">Send confirmation</button>
      </form>
    </div>

    <div class="card">
      <h2>Your data</h2>
      <p class="hint">Download everything we hold about your account, or delete it permanently.</p>
      <div class="row">
        <button class="btn" id="export-btn" style="flex:0 0 auto">Download my data</button>
        <button class="btn danger" id="delete-btn" style="flex:0 0 auto">Delete account…</button>
      </div>
    </div>`;

  attachStrengthMeter(document.querySelector('#pw-form input[name="next"]'));

  document.getElementById("edit-profile").addEventListener("click", () => {
    modal("Edit profile", `
      <label>Display name</label>
      <input id="pf-name" maxlength="80" value="${esc(state.user.display_name || "")}" placeholder="Your name">
      <p class="field-help">Shown in your account. Leave blank to remove it.</p>
    `, async () => {
      const name = document.getElementById("pf-name").value.trim();
      state.user = await API.call("/auth/me", { method: "PATCH", body: { display_name: name || null } });
      toast("Profile updated.", "ok");
      selectTab();  // re-render the account view with the new value
    }, "Save");
  });

  const resend2 = document.getElementById("resend2");
  if (resend2) resend2.addEventListener("click", async () => {
    resend2.disabled = true;
    try { const r = await API.call("/auth/resend-verification", { auth: false, method: "POST", body: { email: state.user.email } }); toast(r.message, "ok"); }
    catch (ex) { toast(ex.message, "err"); resend2.disabled = false; }
  });

  document.getElementById("pw-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target; const err = document.getElementById("pw-err"); err.textContent = "";
    try {
      // Returns fresh tokens - every other session was just logged out.
      const r = await API.call("/auth/change-password", { method: "POST",
        body: { current_password: f.current.value, new_password: f.next.value } });
      API.setTokens(r.access_token, r.refresh_token);
      toast("Password updated. Other sessions were logged out.", "ok");
      f.reset();
      loadSessions();
    } catch (ex) { err.textContent = ex.message; }
  });

  document.getElementById("logout-all").addEventListener("click", async () => {
    if (!confirm("Log out of all sessions on every device?")) return;
    try { await API.call("/auth/logout-all", { method: "POST" }); } catch (_) {}
    API.clear(); renderAuth("login");
  });

  document.getElementById("export-btn").addEventListener("click", async () => {
    try { downloadJSON(await API.call("/auth/me/export"), "kiwi-export.json"); toast("Export downloaded.", "ok"); }
    catch (ex) { toast(ex.message, "err"); }
  });

  document.getElementById("delete-btn").addEventListener("click", () => {
    modal("Delete account", `
      <p class="hint">This permanently deletes your account, tokens, sessions, and usage data.
        This cannot be undone.</p>
      <label>Type your email to confirm</label>
      <input id="del-email" placeholder="${esc(state.user.email)}">
    `, async () => {
      const email = document.getElementById("del-email").value.trim();
      await API.call("/auth/delete-account", { method: "POST", body: { confirm_email: email } });
      API.clear();
      toast("Your account has been deleted.", "ok");
      renderAuth("login");
    }, "Delete forever");
  });

  loadSessions();

  document.getElementById("email-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target; const err = document.getElementById("email-err"); err.textContent = "";
    try {
      const r = await API.call("/auth/change-email", { method: "POST",
        body: { new_email: f.email.value, password: f.password.value } });
      toast(r.message, "ok"); f.reset();
    } catch (ex) { err.textContent = ex.message; }
  });
}

// --- Admin tab (superusers only) -------------------------------------------

const adminScope = (t) => t.scopes === 0
  ? '<span class="badge ok">all</span>'
  : (t.scope_names.length ? t.scope_names.map((s) => `<code>${esc(s)}</code>`).join(" ") : `<code>${t.scopes}</code>`);

// Admin · Overview - at-a-glance KPIs for the selected window.
async function renderOverview() {
  let days = 30;
  document.getElementById("tab-body").innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0" id="ov-title"></h2>
        <select id="ov-days" aria-label="Period" style="max-width:140px;flex:0 0 auto">
          <option value="1">24 hours</option><option value="7">7 days</option>
          <option value="30">30 days</option><option value="90">90 days</option>
        </select>
      </div>
      <div id="ov-stats"></div>
    </div>`;
  const stats = document.getElementById("ov-stats"), sel = document.getElementById("ov-days");
  const load = async (quiet) => {
    if (quiet !== true) document.getElementById("ov-title").textContent = `Overview - last ${days} days`;
    const o = await ask(stats, quiet, () => API.call(`/admin/activity?days=${days}`), "Loading overview…");
    if (o) paint(stats, `<div class="stat-grid">
        <div class="stat"><div class="n">${o.total_requests}</div><div class="l">Requests</div></div>
        <div class="stat"><div class="n">${o.error_count}</div><div class="l">Errors</div></div>
        <div class="stat"><div class="n">${o.rate_limited}</div><div class="l">Rate-limit hits</div></div>
      </div>`, quiet);
  };
  sel.value = String(days);
  sel.addEventListener("change", () => { days = Number(sel.value); load(); });
  live(stats, 10, load);
  load();
}

// --- Site analytics ---------------------------------------------------------
// One report (GET /admin/pageviews) drives everything: KPI tiles that compare with
// the previous window, a chart of the chosen metric, and breakdown tables. Clicking a
// table row narrows every figure to the visits that match it.

const pvState = { days: 30, metric: "visitors", compare: true, filters: {}, engBy: "all", speedBy: "device" };
let _pvNow = null;  // the last "on the site now" answer, kept across repaints

const PV_FILTER_LABEL = {
  channel: "Channel", source: "Source", device: "Device", browser: "Browser",
  os: "OS", lang: "Language", entry: "Entry page",
};
const PV_CHANNEL = {
  direct: "Direct", search: "Search engines", social: "Social",
  ai: "AI assistants", referral: "Other sites", email: "Email", campaign: "Campaigns",
};
const PV_LANG = {
  en: "English", de: "German", es: "Spanish", fr: "French", ja: "Japanese", ko: "Korean",
  "pt-PT": "Portuguese", ru: "Russian", th: "Thai", "zh-CN": "Chinese",
};
const PV_METRICS = [
  { k: "visitors", label: "Visitors", of: (s) => s.visitors },
  { k: "visits", label: "Visits", of: (s) => s.visits },
  { k: "pageviews", label: "Page views", of: (s) => s.pageviews },
  { k: "ppv", label: "Pages / visit", of: (s) => (s.visits ? s.pageviews / s.visits : 0), dec: 2 },
  { k: "bounce", label: "Bounce rate", of: (s) => (s.visits ? (s.bounces / s.visits) * 100 : 0), pct: true, lowerIsBetter: true },
  { k: "time", label: "Time per visit", of: (s) => (s.visits ? s.engaged / s.visits : 0), time: true },
];

function pvTime(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return m < 60 ? `${m}m ${String(s).padStart(2, "0")}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function pvFmt(metric, v) {
  if (metric.time) return pvTime(v);
  if (metric.pct) return `${v.toFixed(1)}%`;
  if (metric.dec) return v.toFixed(metric.dec);
  return Math.round(v).toLocaleString();
}

// Change vs the previous window. Rates move in points, counts in percent; bounce
// rate is inverted so a drop reads as good.
function pvDelta(metric, cur, prev) {
  if (prev == null) return "";
  if (!prev && !cur) return "";
  if (!prev) return `<span class="pv-delta up">new</span>`;
  const diff = metric.pct ? cur - prev : ((cur - prev) / prev) * 100;
  if (Math.abs(diff) < 0.05) return `<span class="pv-delta flat">±0${metric.pct ? " pts" : "%"}</span>`;
  const good = metric.lowerIsBetter ? diff < 0 : diff > 0;
  const txt = `${diff > 0 ? "▲" : "▼"} ${Math.abs(diff).toFixed(Math.abs(diff) < 10 ? 1 : 0)}${metric.pct ? " pts" : "%"}`;
  return `<span class="pv-delta ${good ? "up" : "down"}">${txt}</span>`;
}

function pvLabel(dim, key) {
  if (key == null || key === "") return dim === "source" ? "Direct" : "Unknown";
  if (dim === "channel") return PV_CHANNEL[key] || key;
  if (dim === "lang") return PV_LANG[key] ? `${PV_LANG[key]} (${key})` : key;
  if (dim === "device") return key.charAt(0).toUpperCase() + key.slice(1);
  return key;
}

function pvQuery() {
  const q = new URLSearchParams({ days: String(pvState.days) });
  for (const [k, v] of Object.entries(pvState.filters)) q.set(k, v);
  return q.toString();
}

// Line chart of one metric, previous window dashed underneath, days before the
// stats script existed shaded so a short history doesn't read as a drop.
function pvChart(report, metric) {
  const W = 760, H = 240, padL = 52, padR = 16, padT = 16, padB = 28;
  const iw = W - padL - padR, ih = H - padT - padB;
  const cur = report.series, n = cur.length;
  const prev = pvState.compare && report.previous ? report.previous.series : null;
  const vals = cur.map((s) => metric.of(s));
  const pvals = prev ? prev.map((s) => metric.of(s)) : [];
  const maxV = Math.max(metric.pct ? 10 : 1, ...vals, ...pvals) * 1.08;
  const x = (i) => (n <= 1 ? padL + iw / 2 : padL + (iw * i) / (n - 1));
  const y = (v) => padT + ih * (1 - v / maxV);
  const path = (arr) => arr.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");

  let grid = "";
  for (let t = 0; t <= 4; t++) {
    const v = (maxV * t) / 4, gy = y(v);
    grid += `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${W - padR}" y2="${gy.toFixed(1)}" stroke="var(--border)"/>`;
    grid += `<text x="${padL - 8}" y="${(gy + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--faint)">${esc(pvFmt(metric, metric.pct || metric.dec || metric.time ? v : Math.round(v)))}</text>`;
  }

  // Buckets before tracking began.
  let zone = "";
  if (report.tracking_since) {
    const start = new Date(report.tracking_since).getTime();
    const bucketEnd = (b) => new Date(b.length > 10 ? `${b}:00Z` : `${b}T00:00:00Z`).getTime()
      + (report.granularity === "hour" ? 3600e3 : 86400e3);
    let first = cur.findIndex((s) => bucketEnd(s.bucket) > start);
    if (first === -1) first = n;
    if (first > 0) {
      const x1 = first >= n ? W - padR : (x(first - 1) + x(first)) / 2;
      zone = `<rect x="${padL}" y="${padT}" width="${(x1 - padL).toFixed(1)}" height="${ih}" fill="var(--panel-2)"/>
        <text x="${((padL + x1) / 2).toFixed(1)}" y="${padT + 14}" text-anchor="middle" font-size="10" fill="var(--faint)">not tracked yet</text>`;
    }
  }

  const every = Math.max(1, Math.ceil(n / 7));
  let xl = "";
  cur.forEach((s, i) => {
    if (i % every === 0 || i === n - 1) {
      const lbl = report.granularity === "hour" ? s.bucket.slice(11, 16) : s.bucket.slice(5);
      xl += `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="var(--faint)">${lbl}</text>`;
    }
  });

  const area = n ? `${path(vals)} L${x(n - 1).toFixed(1)} ${padT + ih} L${x(0).toFixed(1)} ${padT + ih} Z` : "";
  return `<div class="pv-chart-wrap">
    <svg viewBox="0 0 ${W} ${H}" class="pv-chart" id="pv-chart" tabindex="0" role="img"
         aria-label="${esc(metric.label)} over time. Use the arrow keys to read each point.">
      ${zone}${grid}
      ${prev ? `<path d="${path(pvals)}" fill="none" stroke="var(--faint)" stroke-width="1.5" stroke-dasharray="4 4"/>` : ""}
      <path d="${area}" fill="var(--accent)" fill-opacity="0.12"/>
      <path d="${path(vals)}" fill="none" stroke="var(--accent)" stroke-width="2"/>
      ${xl}
      <line id="pv-cross" x1="0" x2="0" y1="${padT}" y2="${padT + ih}" stroke="var(--muted)" stroke-width="1" visibility="hidden"/>
      <circle id="pv-dot" r="4" fill="var(--accent)" visibility="hidden"/>
    </svg>
    <div class="pv-tip" id="pv-tip" hidden></div>
  </div>`;
}

function wirePvChart(report, metric) {
  const svg = document.getElementById("pv-chart");
  if (!svg) return;
  const cur = report.series, n = cur.length;
  const prev = pvState.compare && report.previous ? report.previous.series : null;
  const tip = document.getElementById("pv-tip"), cross = document.getElementById("pv-cross"), dot = document.getElementById("pv-dot");
  const W = 760, padL = 52, padR = 16, iw = W - padL - padR;
  const vals = cur.map((s) => metric.of(s));
  const maxV = Math.max(metric.pct ? 10 : 1, ...vals, ...(prev ? prev.map((s) => metric.of(s)) : [])) * 1.08;
  const x = (i) => (n <= 1 ? padL + iw / 2 : padL + (iw * i) / (n - 1));
  const y = (v) => 16 + (240 - 16 - 28) * (1 - v / maxV);
  let idx = -1;
  const show = (i) => {
    idx = Math.max(0, Math.min(n - 1, i));
    const s = cur[idx], cx = x(idx);
    cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", cx); dot.setAttribute("cy", y(vals[idx])); dot.setAttribute("visibility", "visible");
    const when = report.granularity === "hour" ? `${s.bucket.slice(0, 10)} ${s.bucket.slice(11)} UTC` : s.bucket;
    const p = prev && prev[idx];
    tip.innerHTML = `<strong>${esc(when)}</strong><br>${esc(metric.label)}: ${esc(pvFmt(metric, vals[idx]))}`
      + (p ? `<br><span class="muted">Previous (${esc(p.bucket.slice(report.granularity === "hour" ? 11 : 5))}): ${esc(pvFmt(metric, metric.of(p)))}</span>` : "");
    tip.hidden = false;
    const box = svg.getBoundingClientRect();
    const left = (cx / W) * box.width;
    tip.style.left = `${Math.min(Math.max(left, 70), box.width - 70)}px`;
  };
  const hide = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); };
  svg.addEventListener("mousemove", (e) => {
    const box = svg.getBoundingClientRect();
    const vx = ((e.clientX - box.left) / box.width) * W;
    show(Math.round(((vx - padL) / iw) * (n - 1)));
  });
  svg.addEventListener("mouseleave", hide);
  svg.addEventListener("blur", hide);
  svg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      show(idx < 0 ? n - 1 : idx + (e.key === "ArrowRight" ? 1 : -1));
    } else if (e.key === "Escape") hide();
  });
}

// A breakdown table: sortable columns, a bar wash behind each label, and (for visit
// dimensions) a click that filters the whole report to that value.
function pvTable(id, title, rows, opt) {
  return `<div class="card pv-card"><h3>${esc(title)}</h3>${pvTableInner(id, rows, opt)}</div>`;
}

function pvTableInner(id, rows, opt) {
  const total = rows.reduce((a, r) => a + (r[opt.primary] || 0), 0) || 1;
  const sort = opt.sort || opt.primary;
  const sorted = rows.slice().sort((a, b) => (opt.col(b, sort) - opt.col(a, sort)) || 0);
  const shown = opt.all ? sorted : sorted.slice(0, 10);
  const max = Math.max(1, ...rows.map((r) => r[opt.primary] || 0));
  const head = opt.cols.map((c) => `<th class="num"><button type="button" class="pv-sort${c.k === sort ? " on" : ""}" data-tbl="${id}" data-sort="${c.k}">${esc(c.h)}</button></th>`).join("");
  const body = shown.length ? shown.map((r) => {
    const pct = ((r[opt.primary] || 0) / max) * 100;
    const label = opt.label(r.key);
    const click = opt.dim && r.key != null ? ` class="pv-click" tabindex="0" data-dim="${opt.dim}" data-val="${esc(r.key)}" title="Show only these visits"` : "";
    const share = Math.round(((r[opt.primary] || 0) / total) * 100);
    return `<tr${click}>
      <td class="pv-lbl"><span class="pv-wash" style="width:${pct.toFixed(1)}%"></span><span class="pv-lbl-text${opt.mono ? " mono" : ""}" title="${esc(label)}">${esc(label)}</span></td>
      ${opt.cols.map((c) => `<td class="num">${c.k === opt.primary ? `${esc(c.f(r))} <span class="pv-share">${share}%</span>` : esc(c.f(r))}</td>`).join("")}
    </tr>`;
  }).join("") : `<tr><td colspan="${opt.cols.length + 1}" class="muted">Nothing yet.</td></tr>`;
  const more = rows.length > 10
    ? `<button type="button" class="btn small pv-more" data-tbl="${id}">${opt.all ? "Show top 10" : `Show all ${rows.length}`}</button>` : "";
  return `<table class="pv-table"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

// Sort / show-all / filter clicks for the tables inside `el`.
function wirePvTables(el, rerender) {
  el.addEventListener("click", (e) => {
    const sortBtn = e.target.closest(".pv-sort");
    const moreBtn = e.target.closest(".pv-more");
    const row = e.target.closest(".pv-click");
    if (sortBtn) {
      pvTableState[sortBtn.dataset.tbl] = { ...(pvTableState[sortBtn.dataset.tbl] || {}), sort: sortBtn.dataset.sort };
      rerender();
    } else if (moreBtn) {
      const st = pvTableState[moreBtn.dataset.tbl] || {};
      pvTableState[moreBtn.dataset.tbl] = { ...st, all: !st.all };
      rerender();
    } else if (row) {
      pvState.filters[row.dataset.dim] = row.dataset.val;
      renderPageviews();
    }
  });
  el.addEventListener("keydown", (e) => {
    const row = e.target.closest(".pv-click");
    if (row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); row.click(); }
  });
}

const PV_VISIT_COLS = [
  { k: "visits", h: "Visits", f: (r) => r.visits.toLocaleString() },
  { k: "visitors", h: "Visitors", f: (r) => r.visitors.toLocaleString() },
  { k: "bounce", h: "Bounce", f: (r) => (r.visits ? `${Math.round((r.bounces / r.visits) * 100)}%` : "-") },
  { k: "time", h: "Time", f: (r) => pvTime(r.visits ? r.engaged / r.visits : 0) },
];
const PV_HIT_COLS = [
  { k: "views", h: "Views", f: (r) => r.views.toLocaleString() },
  { k: "visitors", h: "Visitors", f: (r) => r.visitors.toLocaleString() },
  { k: "time", h: "Time on page", f: (r) => pvTime(r.views ? r.engaged / r.views : 0) },
];
function pvVisitCol(r, k) {
  if (k === "bounce") return r.visits ? r.bounces / r.visits : 0;
  if (k === "time") return r.visits ? r.engaged / r.visits : 0;
  return r[k] || 0;
}
function pvHitCol(r, k) { return k === "time" ? (r.views ? r.engaged / r.views : 0) : (r[k] || 0); }

const PV_TABLES = [
  { id: "channels", title: "Channels", dim: "channel", label: (k) => pvLabel("channel", k) },
  { id: "sources", title: "Sources", dim: "source", label: (k) => pvLabel("source", k) },
  { id: "entries", title: "Entry pages", dim: "entry", label: (k) => k || "Unknown", mono: true },
  { id: "exits", title: "Exit pages", label: (k) => k || "Unknown", mono: true },
  { id: "sections", title: "Sections", hits: true, label: (k) => k || "Unknown", mono: true },
  { id: "pages", title: "Pages", hits: true, label: (k) => k || "Unknown", mono: true },
  { id: "devices", title: "Devices", dim: "device", label: (k) => pvLabel("device", k) },
  { id: "browsers", title: "Browsers", dim: "browser", label: (k) => pvLabel("browser", k) },
  { id: "os", title: "Operating systems", dim: "os", label: (k) => pvLabel("os", k) },
  { id: "langs", title: "Site language", dim: "lang", label: (k) => pvLabel("lang", k) },
];
const pvTableState = {};

function pvTablesHTML(report) {
  return PV_TABLES.map((t) => {
    const st = pvTableState[t.id] || {};
    return pvTable(t.id, t.title, report[t.id] || [], {
      dim: t.dim, label: t.label, mono: t.mono, all: st.all, sort: st.sort,
      primary: t.hits ? "views" : "visits",
      cols: t.hits ? PV_HIT_COLS : PV_VISIT_COLS,
      col: t.hits ? pvHitCol : pvVisitCol,
    });
  }).join("");
}

async function pvLiveTick() {
  _pvNow = await API.call("/admin/pageviews/live");
  pvShowNow();
}

function pvShowNow() {
  const el = document.getElementById("pv-live");
  if (!el || !_pvNow) return;
  const pages = _pvNow.pages.map((p) => `${p.path} (${p.visitors})`).join("\n");
  el.innerHTML = `<span class="pv-live-dot" aria-hidden="true"></span>${_pvNow.visitors.toLocaleString()} on the site now`;
  el.title = pages ? `Being read now:\n${pages}` : "Nobody right now";
}

// --- Time on site and load speed ---------------------------------------------
// Time on site: visits per band of foreground seconds. Each band doubles the last, so
// a healthy audience draws a bell and instant exits spike on the left. Load speed: the
// landing page of each visit, timed on the visitor's own device.

const PV_ENG_SPLITS = { all: "All visits", channel: "Channel", device: "Device" };
const PV_SPEED_SPLITS = { device: "Device", browser: "Browser", entry: "Entry page" };
const PV_SERIES = ["var(--accent)", "var(--green)", "var(--amber)", "var(--violet)", "var(--red)"];
const PV_ENG_MIN = 25;   // fewer measured visits than this is noise, not a curve
// Google's Core Web Vitals lines (good up to, poor above), scored on the 75th percentile.
const PV_RATE = { vis: [2500, 4000], ttfb: [800, 1800], cls: [100, 250] };

function pvMs(v) {
  if (v == null) return "–";
  return v < 1000 ? `${Math.round(v / 10) * 10} ms` : `${(v / 1000).toFixed(1)} s`;
}
function pvCls(v) { return v == null ? "–" : (v / 1000).toFixed(2); }
function pvShare(a, b) { return b ? `${((a / b) * 100).toFixed(1)}%` : "–"; }
function pvSec(s) { return s >= 60 ? `${s / 60}m` : `${s}s`; }
function pvBandName(bounds, j) {   // column j = band j + 1
  return j === bounds.length - 1 ? `${pvSec(bounds[j])} or more` : `${pvSec(bounds[j])} – ${pvSec(bounds[j + 1])}`;
}
function pvRating(kind, v) {
  const t = PV_RATE[kind];
  if (v == null || !t) return "";
  const [cls, word] = v <= t[0] ? ["good", "Good"] : v <= t[1] ? ["warn", "Needs work"] : ["poor", "Poor"];
  return `<span class="pv-rate ${cls}">${word}</span>`;
}
function pvStat(label, value, sub, extra) {
  return `<div class="stat pv-stat"><div class="l">${esc(label)}</div><div class="n">${esc(value)}${extra || ""}</div>${sub ? `<div class="pv-sub">${esc(sub)}</div>` : ""}</div>`;
}
function pvSeg(name, options, current) {
  return `<div class="pv-seg" role="group" aria-label="Split by">${Object.entries(options).map(([k, label]) =>
    `<button type="button" data-seg="${name}" data-val="${k}" aria-pressed="${k === current}">${esc(label)}</button>`).join("")}</div>`;
}
function pvNiceStep(x) {
  const p = 10 ** Math.floor(Math.log10(x));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((v) => v >= x);
}

// Monotone cubic through the band centres: smooth, but never dips below zero or
// invents a peak the bars don't have.
function pvSmooth(pts) {
  const n = pts.length;
  if (n < 2) return "";
  const dx = [], m = [], t = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i]; }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], q = a * a + b * b;
    if (q > 9) { const k = 3 / Math.sqrt(q); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  const f = (v) => v.toFixed(1);
  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${f(pts[i][0] + h)},${f(pts[i][1] + t[i] * h)} ${f(pts[i + 1][0] - h)},${f(pts[i + 1][1] - t[i + 1] * h)} ${f(pts[i + 1][0])},${f(pts[i + 1][1])}`;
  }
  return d;
}

// Band 0 is "no time measured": counted, but kept out of the curve.
function pvEngShape(g) {
  const measured = g.n.slice(1).reduce((a, b) => a + b, 0);
  return { measured, share: g.n.slice(1).map((v) => (measured ? (v * 100) / measured : 0)) };
}

function pvEngSeries(E) {
  const by = pvState.engBy;
  if (by === "all") {
    const out = [{ name: "This period", g: E.total, color: PV_SERIES[0], bars: true }];
    if (pvState.compare && E.previous && pvEngShape(E.previous).measured >= PV_ENG_MIN)
      out.push({ name: "Previous period", g: E.previous, color: "var(--faint)", dash: true });
    return { series: out.map((sr) => ({ ...sr, ...pvEngShape(sr.g) })), hidden: 0 };
  }
  const series = [];
  let hidden = 0;
  for (const g of E.split[by] || []) {
    const shape = pvEngShape(g);
    if (shape.measured < PV_ENG_MIN || series.length >= PV_SERIES.length) { hidden++; continue; }
    series.push({ name: pvLabel(by, g.key), key: g.key, g, color: PV_SERIES[series.length], ...shape });
  }
  return { series, hidden };
}

const PV_ENG_W = 760, PV_ENG_H = 250, PV_ENG_M = { l: 44, r: 12, t: 26, b: 28 };

function pvEngChart(E, series) {
  const bounds = E.bounds, nb = bounds.length, W = PV_ENG_W, H = PV_ENG_H, M = PV_ENG_M;
  const iw = W - M.l - M.r, ih = H - M.t - M.b, bw = iw / nb;
  const peak = Math.max(1, ...series.flatMap((sr) => sr.share));
  const step = pvNiceStep(peak / 5), ticks = Math.ceil(peak / step), max = step * ticks;
  const cx = (j) => M.l + (j + 0.5) * bw;
  const y = (v) => M.t + ih - (v * ih) / max;
  let out = `<rect id="pv-eng-hot" x="0" y="${M.t}" width="${bw.toFixed(1)}" height="${ih}" fill="var(--panel-2)" visibility="hidden"/>`;
  for (let i = 0; i <= ticks; i++) {
    const v = step * i, yy = y(v);
    out += `<line x1="${M.l}" x2="${W - M.r}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="var(--border)"/>`;
    out += `<text x="${M.l - 8}" y="${(yy + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--muted)">${+v.toFixed(1)}%</text>`;
  }
  bounds.forEach((b, j) => {
    out += `<text x="${(M.l + j * bw).toFixed(1)}" y="${H - 8}" text-anchor="${j ? "middle" : "start"}" font-size="10" fill="var(--muted)">${pvSec(b)}</text>`;
  });
  series.slice().reverse().forEach((sr) => {
    if (sr.bars) sr.share.forEach((v, j) => {
      out += `<rect x="${(M.l + j * bw + bw * 0.15).toFixed(1)}" y="${y(v).toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${Math.max(0, y(0) - y(v)).toFixed(1)}" rx="3" fill="${sr.color}" fill-opacity="0.18"/>`;
    });
    out += `<path d="${pvSmooth(sr.share.map((v, j) => [cx(j), y(v)]))}" fill="none" stroke="${sr.color}" stroke-width="2"${sr.dash ? ' stroke-dasharray="4 4"' : ""}/>`;
  });
  // The median, placed inside its band on the log scale.
  const med = pvState.engBy === "all" ? E.total.median : null;
  if (med && med >= bounds[0]) {
    let j = bounds.findIndex((b) => med < b);
    if (j < 0) j = nb;
    const lo = bounds[j - 1], hi = bounds[j] || lo * 2;
    const xm = M.l + (j - 1) * bw + bw * Math.min(1, Math.max(0, Math.log(med / lo) / Math.log(hi / lo)));
    out += `<line x1="${xm.toFixed(1)}" x2="${xm.toFixed(1)}" y1="${M.t - 8}" y2="${M.t + ih}" stroke="var(--text)" stroke-width="1" stroke-dasharray="2 3"/>`;
    out += `<text x="${xm.toFixed(1)}" y="${M.t - 12}" text-anchor="${xm > W - 90 ? "end" : "middle"}" font-size="10" fill="var(--text)">median ${esc(pvTime(med))}</text>`;
  }
  return `<div class="pv-chart-wrap">
    <svg viewBox="0 0 ${W} ${H}" class="pv-chart" id="pv-eng-chart" tabindex="0" role="img"
         aria-label="Share of visits by time on site. Use the arrow keys to read each band.">${out}</svg>
    <div class="pv-tip" id="pv-eng-tip" hidden></div>
  </div>`;
}

function wirePvEngChart(E, series) {
  const svg = document.getElementById("pv-eng-chart");
  if (!svg) return;
  const nb = E.bounds.length, W = PV_ENG_W, M = PV_ENG_M, bw = (W - M.l - M.r) / nb;
  const tip = document.getElementById("pv-eng-tip"), hot = document.getElementById("pv-eng-hot");
  let idx = -1;
  const show = (j) => {
    idx = Math.max(0, Math.min(nb - 1, j));
    hot.setAttribute("x", (M.l + idx * bw).toFixed(1));
    hot.setAttribute("visibility", "visible");
    tip.innerHTML = `<strong>${esc(pvBandName(E.bounds, idx))}</strong>` + series.map((sr) => {
      const n = sr.g.n[idx + 1];
      return `<br><span class="pv-swatch" style="background:${sr.color}"></span> ${sr.share[idx].toFixed(1)}% · ${esc(sr.name)} · ${n.toLocaleString()} visit${n === 1 ? "" : "s"}`;
    }).join("");
    tip.hidden = false;
    const box = svg.getBoundingClientRect();
    const left = ((M.l + (idx + 0.5) * bw) / W) * box.width;
    tip.style.left = `${Math.min(Math.max(left, tip.offsetWidth / 2), box.width - tip.offsetWidth / 2)}px`;
  };
  const hide = () => { tip.hidden = true; hot.setAttribute("visibility", "hidden"); };
  svg.addEventListener("mousemove", (e) => {
    const box = svg.getBoundingClientRect();
    const j = Math.floor((((e.clientX - box.left) / box.width) * W - M.l) / bw);
    if (j < 0 || j >= nb) hide(); else show(j);
  });
  svg.addEventListener("mouseleave", hide);
  svg.addEventListener("blur", hide);
  svg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      show(idx < 0 ? 0 : idx + (e.key === "ArrowRight" ? 1 : -1));
    } else if (e.key === "Escape") hide();
  });
}

function drawPvEng(report) {
  const el = document.getElementById("pv-eng");
  const E = report.engagement;
  const head = `<div class="pv-card-head"><h3>Time on site</h3>${pvSeg("eng", PV_ENG_SPLITS, pvState.engBy)}</div>`;
  const tot = E.total, all = tot.n.reduce((a, b) => a + b, 0), { measured } = pvEngShape(tot);
  if (!measured) {
    el.innerHTML = `${head}<p class="muted">No visits with time measured in this period.</p>`;
    return;
  }
  const sum = (from, to) => tot.n.slice(from, to).reduce((a, b) => a + b, 0);
  const prevMed = pvState.compare && E.previous && E.previous.median != null ? `previous period ${pvTime(E.previous.median)}` : "";
  const stats = [
    pvStat("Median visit", pvTime(tot.median), prevMed || "of visits with time measured"),
    pvStat("Leave within 4 s", pvShare(sum(1, 3), measured), `${sum(1, 3).toLocaleString()} visits`),
    pvStat("Stay over 1 min", pvShare(sum(7), measured), `${sum(7).toLocaleString()} visits`),
    pvStat("No time measured", pvShare(tot.n[0], all), `${tot.n[0].toLocaleString()} of ${all.toLocaleString()} visits`),
  ].join("");
  const { series, hidden } = pvEngSeries(E);
  const chart = series.length
    ? pvEngChart(E, series)
    : `<p class="muted">No ${esc(PV_ENG_SPLITS[pvState.engBy].toLowerCase())} has ${PV_ENG_MIN} or more visits with time measured in this period.</p>`;
  const keys = series.map((sr) => {
    const label = `<span class="pv-swatch${sr.dash ? " pv-swatch-dash" : ""}"${sr.dash ? "" : ` style="background:${sr.color}"`}></span>${esc(sr.name)}
      <span class="pv-key-n">${sr.measured.toLocaleString()} measured${sr.g.median != null ? ` · median ${esc(pvTime(sr.g.median))}` : ""}</span>`;
    return sr.key != null
      ? `<button type="button" class="pv-key pv-key-btn" data-fdim="${pvState.engBy}" data-fval="${esc(sr.key)}" title="Show only these visits">${label}</button>`
      : `<span class="pv-key">${label}</span>`;
  }).join("");
  const more = hidden ? `<span class="pv-key-n">${hidden} more with fewer than ${PV_ENG_MIN} measured visits not shown</span>` : "";
  el.innerHTML = `${head}<div class="pv-stats">${stats}</div>${chart}
    <div class="pv-legend pv-legend-wrap">${keys}${more}</div>
    <p class="hint" style="margin:12px 0 0">Foreground seconds per visit, in bands that double. A healthy audience draws a bell; visitors who leave at once show up on the left. Visits with no time measured (closed at once, or opened in a background tab and never looked at) are left out of the curve.</p>`;
  wirePvEngChart(E, series);
}

const PV_SPEED_COLS = [
  { k: "n", h: "Visits", f: (r) => r.n.toLocaleString() },
  { k: "p50", h: "Median", f: (r) => pvMs(r.p50) },
  { k: "p75", h: "p75", f: (r) => pvMs(r.p75) },
  { k: "slow", h: "Over 3 s", f: (r) => pvShare(r.slow, r.seen) },
  { k: "ttfb", h: "Server p75", f: (r) => pvMs(r.ttfb) },
  { k: "cls", h: "Shift p75", f: (r) => pvCls(r.cls) },
];
function pvSpeedCol(r, k) { return k === "slow" ? (r.seen ? r.slow / r.seen : 0) : (r[k] == null ? -1 : r[k]); }

function drawPvSpeed(report) {
  const el = document.getElementById("pv-speed");
  const S = report.speed, t = S.total, by = pvState.speedBy;
  const head = (note) => `<div class="pv-card-head"><h3>Load speed</h3>${note ? `<span class="muted pv-card-note">${esc(note)}</span>` : ""}${pvSeg("speed", PV_SPEED_SPLITS, by)}</div>`;
  if (!t || !t.n) {
    el.innerHTML = `${head("")}<p class="muted">No load timings in this period yet.</p>`;
    return;
  }
  const stats = [
    pvStat("Visible in", pvMs(t.p50), "median"),
    pvStat("1 in 4 waits over", pvMs(t.p75), "75th percentile, what Google scores", pvRating("vis", t.p75)),
    pvStat(`Over ${S.slow_ms / 1000} s`, pvShare(t.slow, t.seen), `${t.slow.toLocaleString()} of ${t.seen.toLocaleString()} visits`),
    pvStat("Server response", pvMs(t.ttfb), "time to first byte, p75", pvRating("ttfb", t.ttfb)),
    pvStat("Layout shift", pvCls(t.cls), t.cls_n ? `p75 · ${pvShare(t.cls_poor, t.cls_n)} jump badly` : "not reported yet", pvRating("cls", t.cls)),
    pvStat("Fully loaded", pvMs(t.load), `p75 · page ready ${pvMs(t.dcl)}`),
  ].join("");
  const sec = (v) => v / 1000;
  const labels = S.bounds.map((b, i) => (i ? `${sec(S.bounds[i - 1])} – ${sec(b)} s` : `Under ${sec(b)} s`))
    .concat([`Over ${sec(S.bounds[S.bounds.length - 1])} s`, "No paint timing"]);
  const top = Math.max(1, ...S.bands);
  const bars = S.bands.map((n, i) => {
    if (!n && i === S.bands.length - 1) return "";
    const lower = i ? S.bounds[i - 1] : 0;
    const tone = i === S.bands.length - 1 ? "none" : lower >= 5000 ? "poor" : lower >= S.slow_ms ? "warn" : "good";
    return `<div class="pv-band"><span class="pv-band-l">${esc(labels[i])}</span>
      <span class="pv-band-bar"><i class="${tone}" style="width:${Math.max(n ? 1 : 0, (n / top) * 100).toFixed(1)}%"></i></span>
      <span class="pv-band-n">${n.toLocaleString()} <span class="pv-share">${Math.round((n / t.n) * 100)}%</span></span></div>`;
  }).join("");
  const st = pvTableState[`speed-${by}`] || {};
  const table = pvTableInner(`speed-${by}`, S.split[by] || [], {
    dim: by, label: (k) => (by === "entry" ? k || "Unknown" : pvLabel(by, k)), mono: by === "entry",
    all: st.all, sort: st.sort, primary: "n", cols: PV_SPEED_COLS, col: pvSpeedCol,
  });
  el.innerHTML = `${head(`landing page of ${t.n.toLocaleString()} of ${report.totals.visits.toLocaleString()} visits`)}
    <div class="pv-stats six">${stats}</div>
    <div class="pv-speed-body"><div class="pv-bands">${bars}</div><div class="pv-speed-table">${table}</div></div>
    <p class="hint" style="margin:12px 0 0">Timed on each visit's first page, on the visitor's own device; later pages reuse its cached files. Visible is when the largest element was painted (the first paint in browsers that don't report it, such as Safari). Google rates a page good when 3 in 4 visits see it within 2.5 s and its layout shift stays under 0.1. Only Chromium browsers report layout shift.</p>`;
}

async function renderPageviews(days, quiet) {
  if (days) pvState.days = days;
  let body = document.getElementById("pv-root");
  const opened = !body;
  if (opened) {
    document.getElementById("tab-body").innerHTML = `<div id="pv-page">
      <div id="pv-root"><div class="loading">Loading site analytics…</div></div>
      <div class="card" id="pv-fb" style="margin-top:18px" hidden></div>
    </div>`;
    body = document.getElementById("pv-root");
    live(body, 30, () => renderPageviews(0, true), ".pv-chart");
    live(document.getElementById("pv-page"), 30, pvLiveTick);
    live(document.getElementById("pv-fb"), 60, loadPvFeedback);
  }
  // Only an error is painted over the figures already on screen, never a loading state.
  const n = (_asked.get(body) || 0) + 1;
  _asked.set(body, n);
  let report;
  try { report = await API.call(`/admin/pageviews?${pvQuery()}`); }
  catch (ex) {
    if (quiet === true) throw ex;
    if (_asked.get(body) === n) body.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    return;
  }
  if (_asked.get(body) !== n) return;

  const metric = PV_METRICS.find((m) => m.k === pvState.metric) || PV_METRICS[0];
  const t = report.totals;
  const p = report.previous && report.previous.totals;
  const tiles = PV_METRICS.map((m) => {
    return `<button type="button" class="stat pv-tile${m.k === metric.k ? " on" : ""}" data-metric="${m.k}" aria-pressed="${m.k === metric.k}">
      <div class="n">${esc(pvFmt(m, m.of(t)))}</div>
      <div class="l">${esc(m.label)} ${pvDelta(m, m.of(t), p ? m.of(p) : null)}</div>
      ${m.k === "time" && t.median_engaged != null ? `<div class="pv-sub">median ${esc(pvTime(t.median_engaged))}</div>` : ""}
    </button>`;
  }).join("");
  const chips = Object.entries(pvState.filters).map(([k, v]) =>
    `<button type="button" class="pv-chip" data-unfilter="${k}" title="Remove filter">${esc(PV_FILTER_LABEL[k] || k)}: ${esc(pvLabel(k, v))} <span aria-hidden="true">×</span></button>`).join("");
  const since = report.tracking_since ? new Date(report.tracking_since) : null;
  const sinceNote = since
    ? `Counted by the page's own script since ${since.toISOString().slice(0, 10)}: bots, link previews and prefetches aren't counted.`
    : "No visits counted by the page script yet. They appear here within a minute of the first page view.";
  const compareNote = !report.previous ? " The previous period isn't shown because it starts before counting began." : "";

  // data-n: the two cards below are drawn after the paint, so it has to notice their figures too.
  const drawn = paint(body, `
      <div class="card">
        <div class="pv-head">
          <h2>Site analytics</h2>
          <span class="pv-live" id="pv-live" role="status"><span class="pv-live-dot" aria-hidden="true"></span>…</span>
          <label class="pv-compare"><input type="checkbox" id="pv-compare"${pvState.compare ? " checked" : ""}> Compare with previous period</label>
          <select id="pv-days" aria-label="Period">
            <option value="1">Last 24 hours</option><option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option><option value="90">Last 90 days</option>
          </select>
        </div>
        ${chips ? `<div class="pv-chips">${chips}</div>` : ""}
        <div class="pv-tiles">${tiles}</div>
        ${pvChart(report, metric)}
        <div class="pv-legend">
          <span class="pv-key"><span class="pv-swatch" style="background:var(--accent)"></span>${esc(metric.label)}</span>
          ${pvState.compare && report.previous ? `<span class="pv-key"><span class="pv-swatch pv-swatch-dash"></span>Previous period</span>` : ""}
          <span class="pv-gran">${report.granularity === "hour" ? "hourly, UTC" : "daily, UTC"}</span>
        </div>
        <p class="hint" style="margin-top:12px">${esc(sinceNote + compareNote)} A visit ends after 30 minutes without a page view; a bounce is a one-page visit shorter than 10 seconds. Visitors are counted once per day (cookieless hash). Add <span class="mono">?nostats=1</span> to any page to stop counting your own browser.</p>
      </div>
      <div class="card pv-wide" id="pv-eng" data-n="${report.engagement.total.n.join()}"></div>
      <div class="card pv-wide" id="pv-speed" data-n="${(report.speed.total || {}).n || 0}"></div>
      <div class="pv-grid" id="pv-tables">${pvTablesHTML(report)}</div>`, quiet);
  if (opened || fbDays !== pvState.days) loadPvFeedback();
  if (opened) pvLiveTick().catch(() => {});
  if (!drawn) return;
  pvShowNow();

  const sel = document.getElementById("pv-days");
  sel.value = String(pvState.days);
  sel.addEventListener("change", () => renderPageviews(Number(sel.value)));
  document.getElementById("pv-compare").addEventListener("change", (e) => { pvState.compare = e.target.checked; renderPageviews(); });
  body.querySelectorAll(".pv-tile").forEach((b) => b.addEventListener("click", () => { pvState.metric = b.dataset.metric; renderPageviews(); }));
  body.querySelectorAll("[data-unfilter]").forEach((b) => b.addEventListener("click", () => { delete pvState.filters[b.dataset.unfilter]; renderPageviews(); }));
  wirePvChart(report, metric);

  const tables = document.getElementById("pv-tables");
  wirePvTables(tables, () => { tables.innerHTML = pvTablesHTML(report); });

  // Split buttons redraw their card; legend keys filter like a table row.
  const eng = document.getElementById("pv-eng"), speed = document.getElementById("pv-speed");
  const keepFocus = (el, sel) => { const b = el.querySelector(sel); if (b) b.focus(); };
  drawPvEng(report);
  drawPvSpeed(report);
  eng.addEventListener("click", (e) => {
    const seg = e.target.closest("[data-seg]"), key = e.target.closest("[data-fdim]");
    if (seg) {
      pvState.engBy = seg.dataset.val;
      drawPvEng(report);
      keepFocus(eng, `[data-seg][data-val="${seg.dataset.val}"]`);
    } else if (key) {
      pvState.filters[key.dataset.fdim] = key.dataset.fval;
      renderPageviews();
    }
  });
  speed.addEventListener("click", (e) => {
    const seg = e.target.closest("[data-seg]");
    if (!seg) return;
    pvState.speedBy = seg.dataset.val;
    drawPvSpeed(report);
    keepFocus(speed, `[data-seg][data-val="${seg.dataset.val}"]`);
  });
  wirePvTables(speed, () => drawPvSpeed(report));
}

// Design feedback: the homepage's "Do you like the new design?" thumbs, anonymous tallies.
let fbDays = 0;
async function loadPvFeedback(quiet) {
  const card = document.getElementById("pv-fb"), days = fbDays = pvState.days;
  card.hidden = false;
  const fb = await ask(card, quiet, () => API.call(`/admin/design-feedback?days=${days}`), "Loading design feedback…");
  if (fb) paint(card, designFeedbackHTML(fb, days, (n) => Number(n || 0).toLocaleString()), quiet);
}

function designFeedbackHTML(fb, days, num) {
  const liked = (v) => (v.up + v.down) ? `${Math.round(v.up / (v.up + v.down) * 100)}%` : "—";
  const total = fb.total || { up: 0, down: 0 };
  const row = (label, v) => `<tr><td>${esc(label)}</td><td>${num(v.up)}</td><td>${num(v.down)}</td><td>${liked(v)}</td></tr>`;
  const THEME = { auto: "Trove time", light: "Light", dark: "Dark" };
  const themes = Object.entries(fb.by_theme || {}).map(([k, v]) => row(THEME[k] || k, v)).join("");
  const series = (fb.series || []).slice().reverse();
  const dayRows = series.length
    ? series.map((r) => row(r.day, r)).join("")
    : `<tr><td colspan="4" class="muted">No votes in this window yet.</td></tr>`;
  return `
    <h2 style="margin:0 0 6px">Design feedback - last ${days === 1 ? "24 hours" : days + " days"}</h2>
    <div class="stat-grid">
      <div class="stat"><div class="n">${liked(total)}</div><div class="l">Like the new design</div></div>
      <div class="stat"><div class="n">${num(total.up)}</div><div class="l">Thumbs up</div></div>
      <div class="stat"><div class="n">${num(total.down)}</div><div class="l">Thumbs down</div></div>
    </div>
    <p class="hint" style="margin-top:14px">From the corner prompt on the Voxel homepage, asked once per browser. Only the tally is stored (day, look, theme, vote) - nothing about the visitor.</p>
    <table>
      <thead><tr><th>Homepage theme</th><th>Up</th><th>Down</th><th>Liked</th></tr></thead>
      <tbody>${themes}</tbody>
    </table>
    <table style="margin-top:14px">
      <thead><tr><th>Day (UTC)</th><th>Up</th><th>Down</th><th>Liked</th></tr></thead>
      <tbody>${dayRows}</tbody>
    </table>`;
}

// Admin · Users - searchable roster; click a row to drill into one account.
async function renderUsers() {
  let days = 30, users = [];
  document.getElementById("tab-body").innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0" id="users-title">Users</h2>
        <input id="user-search" placeholder="Search email…" style="max-width:220px;flex:0 0 auto">
        <select id="users-days" aria-label="Period" style="max-width:130px;flex:0 0 auto">
          <option value="1">24 hours</option><option value="7">7 days</option>
          <option value="30">30 days</option><option value="90">90 days</option>
        </select>
      </div>
      <p class="hint">Click a user to see their tokens and activity. Request / rate-limit counts are over the selected window.</p>
      <div id="user-list"></div>
    </div>`;
  const list = document.getElementById("user-list");
  const search = document.getElementById("user-search"), sel = document.getElementById("users-days");

  const uRow = (u) => `
    <tr class="clickable" data-user="${u.id}">
      <td>${esc(u.email)}
        ${u.is_superuser ? '<span class="badge ok">admin</span>' : ""}
        ${!u.is_active ? '<span class="badge off">inactive</span>' : (u.is_verified ? "" : '<span class="badge warn">unverified</span>')}</td>
      <td>${u.token_count}</td>
      <td>${u.total_requests}</td>
      <td>${u.rate_limited}</td>
      <td class="muted">${fmt(u.last_used_at)}</td>
    </tr>`;
  const show = (quiet) => {
    const q = search.value.trim().toLowerCase();
    const found = q ? users.filter((u) => u.email.toLowerCase().includes(q)) : users;
    paint(list, `<table>
        <thead><tr><th>User</th><th>Tokens</th><th>Requests</th><th>RL hits</th><th>Last used</th></tr></thead>
        <tbody>${found.length ? found.map(uRow).join("") : `<tr><td colspan="5" class="muted">No matching users.</td></tr>`}</tbody>
      </table>`, quiet);
  };
  const load = async (quiet) => {
    const got = await ask(list, quiet, () => API.call(`/admin/users?days=${days}`), "Loading users…");
    if (!got) return;
    users = got;
    document.getElementById("users-title").textContent = `Users (${users.length})`;
    show(quiet);
  };
  list.addEventListener("click", (e) => {
    const row = e.target.closest("[data-user]");
    if (row) renderAdminUser(row.dataset.user);
  });
  search.addEventListener("input", () => show());
  sel.value = String(days);
  sel.addEventListener("change", () => { days = Number(sel.value); load(); });
  live(list, 30, load);
  load();
}

// Dashboard (site) users: Discord-signup accounts that own the public site,
// distinct from the dev-portal API users above. Only the rows repaint on search
// so the search box keeps focus.

async function renderSiteUsers() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0" id="su-title">Dashboard users</h2>
        <input id="su-search" placeholder="Search username / handle / email…" style="max-width:300px;flex:0 0 auto" autocomplete="off">
      </div>
      <p class="hint">Discord-signup accounts that own the public site — mods, modpacks and profiles. Separate from the API users above. Click a user to manage. Counts are mods / modpacks owned.</p>
      <div id="su-list"></div>
      <p class="field-help" id="su-more"></p>
    </div>`;

  const listEl = document.getElementById("su-list");
  const titleEl = document.getElementById("su-title");
  const moreEl = document.getElementById("su-more");
  const searchEl = document.getElementById("su-search");

  const row = (u) => `
    <tr class="clickable" data-user="${u.id}">
      <td><b>${esc(u.username)}</b>
        ${!u.is_active ? '<span class="badge off">deactivated</span>' : ""}
        ${u.claim_verified ? '<span class="badge ok">claim</span>' : ""}</td>
      <td class="muted">${u.discord_handle ? "@" + esc(u.discord_handle) : "—"}</td>
      <td class="muted">${esc(u.email || "—")}</td>
      <td>${u.mod_count} / ${u.modpack_count}</td>
      <td class="muted">${fmt(u.created_at)}</td>
    </tr>`;

  const load = async (quiet) => {
    const q = searchEl.value.trim();
    const data = await ask(listEl, quiet, () => API.call(`/admin/site-users?limit=100${q ? "&q=" + encodeURIComponent(q) : ""}`));
    if (!data) return;
    const users = data.items || [];
    state._siteUsers = {};
    users.forEach((u) => { state._siteUsers[u.id] = u; });
    titleEl.textContent = `Dashboard users${data.total != null ? ` (${data.total})` : ""}`;
    paint(listEl, `<table>
        <thead><tr><th>Trove username</th><th>Discord handle</th><th>Email</th><th>Mods / Packs</th><th>Joined</th></tr></thead>
        <tbody>${users.length ? users.map(row).join("") : `<tr><td colspan="5" class="muted">No matching users.</td></tr>`}</tbody>
      </table>`, quiet);
    moreEl.textContent = (data.total > users.length)
      ? `Showing ${users.length} of ${data.total}. Refine your search to narrow the list.` : "";
  };

  let t;
  searchEl.addEventListener("input", () => { clearTimeout(t); t = setTimeout(load, 300); });
  listEl.addEventListener("click", (e) => {
    const r = e.target.closest("[data-user]");
    if (r) openSiteUser(state._siteUsers[r.dataset.user], load);
  });
  live(listEl, 30, load);
  load();
}

function openSiteUser(u, after) {
  if (!u) return;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const badges = `${u.is_active ? '<span class="badge ok">active</span>' : '<span class="badge off">deactivated</span>'} ${u.is_verified ? '<span class="badge ok">verified</span>' : '<span class="badge warn">unverified</span>'}`;
  const claim = u.claimed_trove_name
    ? `${esc(u.claimed_trove_name)}${u.claim_verified ? ' <span class="badge ok">verified</span>' : ' <span class="badge warn">unverified</span>'}` : "—";
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true">
      <h3>@${esc(u.username)} ${badges}</h3>
      <div class="modal-body">
        <table style="width:100%"><tbody>
          <tr><td class="muted">Discord handle</td><td>${u.discord_handle ? "@" + esc(u.discord_handle) : "—"}</td></tr>
          <tr><td class="muted">Email</td><td>${esc(u.email || "—")}</td></tr>
          <tr><td class="muted">Display name</td><td>${esc(u.display_name || "—")}</td></tr>
          <tr><td class="muted">Trove claim</td><td>${claim}</td></tr>
          <tr><td class="muted">Owns</td><td>${u.mod_count} mods · ${u.modpack_count} modpacks</td></tr>
          <tr><td class="muted">Joined</td><td>${fmt(u.created_at)}</td></tr>
          <tr><td class="muted">Last login</td><td>${fmt(u.last_login_at)}</td></tr>
          <tr><td class="muted">User ID</td><td class="mono">${esc(u.id)}</td></tr>
        </tbody></table>
        <div class="err-text su-err" style="margin-top:8px"></div>
        <div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">
          <button class="btn small" data-act="username">Change username…</button>
          <button class="btn small" data-act="claimed">Set Trove name…</button>
          <button class="btn small" data-act="refresh-discord"${u.discord_id ? "" : " disabled title='No linked Discord id'"}>Refresh Discord</button>
          <button class="btn small" data-act="logout">Force log out</button>
          <button class="btn small ${u.is_active ? "danger" : "primary"}" data-act="toggle">${u.is_active ? "Deactivate" : "Activate"}</button>
        </div>
        <p class="field-help">Deactivating blocks sign-in and ends every active session immediately. Force log-out ends sessions without disabling the account.</p>
      </div>
      <div class="modal-actions"><button class="btn" data-cancel type="button">Close</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  const errEl = overlay.querySelector(".su-err");
  overlay.querySelector("[data-cancel]").addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });

  const run = async (btn, fn) => {
    errEl.textContent = ""; btn.disabled = true;
    try { await fn(); close(); if (after) after(); }
    catch (ex) { errEl.textContent = ex.message || "Something went wrong."; btn.disabled = false; }
  };

  overlay.querySelector('[data-act="logout"]').addEventListener("click", (e) => run(e.target, async () => {
    await API.call(`/admin/site-users/${u.id}/logout`, { method: "POST" });
    toast("All sessions ended.", "ok");
  }));
  overlay.querySelector('[data-act="toggle"]').addEventListener("click", (e) => run(e.target, async () => {
    const path = u.is_active ? "deactivate" : "activate";
    await API.call(`/admin/site-users/${u.id}/${path}`, { method: "POST" });
    toast(u.is_active ? "Account deactivated." : "Account activated.", "ok");
  }));
  overlay.querySelector('[data-act="refresh-discord"]').addEventListener("click", (e) => {
    if (e.target.disabled) return;
    run(e.target, async () => {
      const res = await API.call(`/admin/site-users/${u.id}/refresh-discord`, { method: "POST" });
      toast(`Discord handle: @${res.discord_handle || "—"}`, "ok");
    });
  });
  overlay.querySelector('[data-act="username"]').addEventListener("click", () => {
    close();
    openSetSiteUsername(u, after);
  });
  overlay.querySelector('[data-act="claimed"]').addEventListener("click", () => {
    close();
    openSetClaimedName(u, after);
  });
}

function openSetClaimedName(u, after) {
  const current = u.claimed_trove_name || "";
  modal("Set Trove name", `
    <p class="hint">Set <b>@${esc(u.username)}</b>'s claimed Trove (leaderboard) name. Setting it marks the claim
      <b>admin-verified</b>; leave it empty to clear the claim.</p>
    <label>Trove name</label>
    <input id="su-claimed" value="${esc(current)}" maxlength="64" autocomplete="off" placeholder="In-game name">
    <p class="field-help">Matched case-insensitively against captured leaderboard rows.</p>
  `, async () => {
    const name = document.getElementById("su-claimed").value.trim();
    const res = await API.call(`/admin/site-users/${u.id}/claimed-name`, { method: "POST", body: { name } });
    toast(res.claimed_trove_name ? `Trove name set to ${res.claimed_trove_name}.` : "Trove claim cleared.", "ok");
    if (after) after();
  }, "Save");
}

function openSetSiteUsername(u, after) {
  modal("Change Trove username", `
    <p class="hint">Override <b>@${esc(u.username)}</b>'s frozen Trove username. This renames the handle on their mods and modpacks (their URLs change to match) and resolves any pending request they have.</p>
    <label>New username</label>
    <input id="su-new-username" value="${esc(u.username)}" maxlength="24" autocomplete="off">
    <p class="field-help">3–24 characters: lowercase letters, numbers, underscores or periods (a period can't start it or repeat).</p>
  `, async () => {
    const name = document.getElementById("su-new-username").value.trim().toLowerCase();
    if (!name) throw new Error("Enter a username.");
    const res = await API.call(`/admin/site-users/${u.id}/username`, { method: "POST", body: { username: name } });
    toast(res.changed === false ? "No change — same username." : `Username set to @${res.username}.`, "ok");
    if (after) after();
  }, "Save");
}

// Admin · Events - cursor-paginated audit log across all users.
async function renderEvents() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `<div class="loading">Loading events…</div>`;
  let users;
  // Fetch the roster once for the user_id -> email lookup the rows display.
  try { users = await API.call(`/admin/users?days=90`); }
  catch (ex) { body.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }
  const emailById = Object.fromEntries(users.map((u) => [u.id, u.email]));

  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Recent events</h2>
        <select id="ev-status" style="max-width:170px;flex:0 0 auto">
          <option value="">All statuses</option>
          <option value="429">429 - rate-limited</option>
          <option value="401">401</option><option value="403">403</option><option value="500">500</option>
        </select>
      </div>
      <p class="hint">Audit log of recent API requests across all users. Filter by status; page with "Load more".</p>
      <div id="ev-list"></div>
      <button class="btn small" id="ev-more" style="margin-top:12px;display:none">Load more</button>
    </div>`;

  const evList = document.getElementById("ev-list");
  const evMore = document.getElementById("ev-more");
  const evStatus = document.getElementById("ev-status");
  let rows = [], cursor = null;
  const evRow = (e) => {
    const cls = e.status_code >= 500 ? "off" : e.status_code >= 400 ? "warn" : "ok";
    return `<tr>
      <td class="muted">${fmt(e.created_at)}</td>
      <td>${esc(emailById[e.user_id] || e.user_id)}</td>
      <td class="mono">${esc(e.method)}</td>
      <td class="mono">${esc(e.route)}</td>
      <td><span class="badge ${cls}">${e.status_code}</span></td>
    </tr>`;
  };
  const show = (quiet) => {
    evMore.style.display = cursor ? "" : "none";
    paint(evList, `<table>
        <thead><tr><th>When</th><th>User</th><th>Method</th><th>Route</th><th>Status</th></tr></thead>
        <tbody>${rows.map(evRow).join("") || `<tr><td colspan="5" class="muted">No events.</td></tr>`}</tbody>
      </table>`, quiet);
  };
  const page = (from) => {
    const qs = new URLSearchParams({ limit: "20" });
    if (evStatus.value) qs.set("status_code", evStatus.value);
    if (from) qs.set("cursor", from);
    return API.call("/admin/events?" + qs.toString());
  };
  const load = async (quiet) => {
    const got = await ask(evList, quiet, () => page(null));
    if (!got) return;
    const known = new Set(rows.map((e) => e.id)), fresh = got.items.filter((e) => !known.has(e.id));
    if (quiet === true && fresh.length < got.items.length) {
      // New rows push out as many at the bottom, so a page left open doesn't grow.
      const keep = Math.max(rows.length, 20);
      rows = fresh.concat(rows);
      if (rows.length > keep) { rows.length = keep; cursor = rows[keep - 1].id; }
    } else {
      rows = got.items;
      cursor = got.next_cursor;
    }
    show(quiet);
  };
  evMore.addEventListener("click", async () => {
    const from = cursor;
    let got;
    evMore.disabled = true;
    try { got = await page(from); }
    catch (ex) { toast(ex.message, "err"); return; }
    finally { evMore.disabled = false; }
    const known = new Set(rows.map((e) => e.id));
    rows = rows.concat(got.items.filter((e) => !known.has(e.id)));
    cursor = got.next_cursor;
    show();
  });
  evStatus.addEventListener("change", () => { rows = []; load(); });
  live(evList, 5, load);
  load();
}

// Admin · Modules · Leaderboards - reset-cadence overrides per board.
async function renderLeaderboards() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Leaderboard reset cadences <span id="lb-board-count" class="badge muted" style="font-size:.62em;vertical-align:middle;font-weight:normal"></span></h2>
        <input id="lb-board-search" placeholder="Search board…" style="max-width:240px;flex:0 0 auto">
      </div>
      <p class="hint">
        Master-only. Override how a board's reset cadence is treated by
        cheater detection. <code>none</code> = the board never resets
        (lifetime accumulating stat); detection on these boards skips
        score-outlier + rank-gap and uses ONLY velocity.
        <code>auto</code> falls back to the hardcoded mapping in
        <code>models.py</code>. Changes apply within a few seconds -
        the cheaters cache is invalidated + the warmer is kicked.
      </p>
      <div id="lb-boards-rows"><div class="loading">Loading boards…</div></div>
    </div>

    <div class="card">
      <h2 style="margin:0 0 6px">Recompute / reset derived data</h2>
      <p class="hint" style="margin:0 0 14px">
        Every leaderboards-derived dataset can be reset &amp; recalculated on its own, so a quick fix doesn't
        rerun the slow ones. <strong>Player</strong> (<a href="https://trove.aallyn.net/activity" target="_blank" rel="noopener">/activity</a>)
        and <strong>Class</strong> (<a href="https://trove.aallyn.net/class-activity" target="_blank" rel="noopener">/class-activity</a>)
        activity are the slow rebuilds - they replay every stored capture (a few minutes, background);
        <strong>Cheaters</strong> and <strong>Views</strong> only recompute the latest capture (seconds, inline).
        Everything here is derived from the captures, so nothing irreplaceable is lost.
        <strong>Rebuild</strong> keeps existing rows; <strong>Reset &amp; recalculate</strong> wipes first.
      </p>
      <div class="row" style="align-items:flex-end;gap:12px;flex-wrap:wrap;margin-bottom:14px">
        <label style="flex:0 0 auto">
          <span class="muted" style="font-size:.78rem;display:block;margin-bottom:4px">Days back for the activity rebuilds (0 = all history)</span>
          <input type="number" id="rc-days" value="0" min="0" max="1000" style="width:140px">
        </label>
      </div>
      <div style="display:grid;gap:10px">
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Player activity</strong> <span class="muted" style="font-size:.78rem">— /activity history</span></span>
          <button class="btn small" id="rc-act-rebuild" type="button">Rebuild</button>
          <button class="btn small danger" id="rc-act-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Class activity</strong> <span class="muted" style="font-size:.78rem">— /class-activity history (raw + clean)</span></span>
          <button class="btn small" id="rc-cls-rebuild" type="button">Rebuild</button>
          <button class="btn small danger" id="rc-cls-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Cheaters</strong> <span class="muted" style="font-size:.78rem">— per-player flag detection, latest capture</span></span>
          <button class="btn small danger" id="rc-cheat-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Alt clusters</strong> <span class="muted" style="font-size:.78rem">— similar-name/near-score groups, latest capture (shares the cheaters pass)</span></span>
          <button class="btn small danger" id="rc-cluster-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Leaderboard views</strong> <span class="muted" style="font-size:.78rem">— page snapshot caches</span></span>
          <button class="btn small danger" id="rc-views-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Rename history</strong> <span class="muted" style="font-size:.78rem">— detected player renames, whole archive (background)</span></span>
          <button class="btn small" id="rc-ren-rebuild" type="button">Rebuild</button>
          <button class="btn small danger" id="rc-ren-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Duplicate names</strong> <span class="muted" style="font-size:.78rem">— names Trove lists twice on one board, whole archive (background). Dates when each duplication started; the live pass only sees the newest capture.</span></span>
          <button class="btn small" id="rc-dup-rebuild" type="button">Rebuild</button>
          <button class="btn small danger" id="rc-dup-reset" type="button">Reset &amp; recalculate</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Player board aggregate</strong> <span class="muted" style="font-size:.78rem">— per-player best/latest/appearances/last played that powers the fast /player profile; maintained at ingest. Rebuild after out-of-order backfills (replays the whole archive in the background, tens of minutes; the live table stays up until a short swap at the end).</span></span>
          <button class="btn small" id="rc-agg-rebuild" type="button">Rebuild</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Last played</strong> <span class="muted" style="font-size:.78rem">— when each player's score last went up, over all history; kept current at ingest. Seed once (whole archive, ~1–2 h, background).</span></span>
          <button class="btn small" id="rc-rise-backfill" type="button">Backfill</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1 1 200px"><strong>Storage tier</strong> <span class="muted" style="font-size:.78rem" id="rc-tier-info">— move entry partitions past the hot window onto the cold disk (frees NVMe; all history stays queryable). The warmer also drips this daily.</span></span>
          <button class="btn small" id="rc-tier-move" type="button">Tier now</button>
        </div>
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap;border-top:1px solid var(--border,#2a2f3a);padding-top:10px">
          <span style="flex:1 1 200px"><strong>Everything</strong> <span class="muted" style="font-size:.78rem">— all four in one go</span></span>
          <button class="btn small danger" id="rc-all-reset" type="button">Reset &amp; recalculate all</button>
        </div>
      </div>
      <p class="hint" id="rc-result" style="margin:14px 0 0"></p>
    </div>

    <div class="card">
      <h2 style="margin:0 0 6px">Delete a bad capture</h2>
      <p class="hint" style="margin:0 0 12px">
        Purge one capture by its anchor (unix seconds) — for an incomplete scrape that slipped in
        (missing / collapsed boards). The hour becomes a clean gap that the activity, cheater, rename
        and day-over-day calculations bridge over; activity history is rebuilt in the background so any
        spike it caused disappears. Derived data only — nothing irreplaceable is lost.
      </p>
      <div class="row" style="align-items:flex-end;gap:12px;flex-wrap:wrap">
        <label style="flex:0 0 auto">
          <span class="muted" style="font-size:.78rem;display:block;margin-bottom:4px">Anchor (unix seconds)</span>
          <input type="number" id="del-anchor" placeholder="1784386380" style="width:200px">
        </label>
        <button class="btn small danger" id="del-anchor-btn" type="button">Delete &amp; recompute</button>
      </div>
      <p class="hint" id="del-anchor-result" style="margin:12px 0 0"></p>
    </div>`;
  renderLeaderboardsBoardsTable();
  wireRecomputeCard();
  wireDeleteCapture();
}

// Admin · Modules · Leaderboards · delete one bad capture by anchor. Backed by
// master POST /v1/leaderboards/delete-anchor (deletes the entries + rebuilds
// activity so the affected window becomes a gap).
function wireDeleteCapture() {
  const inp = document.getElementById("del-anchor");
  const btn = document.getElementById("del-anchor-btn");
  const res = document.getElementById("del-anchor-result");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const a = parseInt(inp.value, 10);
    if (!Number.isFinite(a) || a <= 0) { toast("Enter a valid anchor (unix seconds)", "err"); return; }
    const when = new Date(a * 1000).toISOString().replace("T", " ").slice(0, 16);
    modal("Delete capture " + a + "?",
      `<p>Deletes every entry for the capture at <code>${esc(String(a))}</code> (<b>${esc(when)} UTC</b>) and rebuilds
       activity so any spike it caused becomes a clean gap.</p>
       <p class="hint">Derived from the captures — nothing irreplaceable is lost.</p>`,
      async () => {
        const r = await API.call(`/v1/leaderboards/delete-anchor?anchor=${a}&recompute=true`, { method: "POST" });
        const n = r.entries_deleted || 0;
        res.textContent = n
          ? `Deleted ${n} entries for anchor ${a}. Activity rebuild started in the background — the chart clears in a few minutes.`
          : `No entries found for anchor ${a} (nothing to delete).`;
        toast(n ? "Capture deleted" : "No such capture", n ? "ok" : "err");
      }, "Delete & recompute");
  });
}

// ── Admin · Modules · Leaderboards · recompute / reset ──────────────────────
// Each leaderboards-derived dataset gets its OWN reset & recalculate so a quick
// fix doesn't rerun the slow activity backfills. Player + class activity replay
// the stored captures (master /v1/{activity,class-activity}/backfill, 202 +
// background); cheaters + views only recompute the latest capture
// (/v1/leaderboards/{cheaters,views}/recompute, inline). All accept the session
// JWT via require_master_ingest. "Everything" fires all four at once.
function wireRecomputeCard() {
  const daysEl = document.getElementById("rc-days");
  const resultEl = document.getElementById("rc-result");
  if (!daysEl) return;
  // 0 = ALL stored history (no lower bound); else clamp to [1, 1000] days.
  const days = () => {
    const v = parseInt(daysEl.value, 10);
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.min(1000, v);
  };
  const rangeLabel = () => (days() === 0 ? "the entire stored history" : `the last <strong>${days()} days</strong>`);
  const qs = (reset) => `total_days=${days()}` + (reset ? "&reset=true" : "&force=true");
  const show = (msg) => { resultEl.textContent = msg; };

  const postActivity = (reset) => API.call(`/v1/activity/backfill?${qs(reset)}`, { method: "POST" });
  const postClass = (reset) => API.call(`/v1/class-activity/backfill?${qs(reset)}`, { method: "POST" });
  const postCheaters = () => API.call("/v1/leaderboards/cheaters/recompute", { method: "POST" });
  const postViews = () => API.call("/v1/leaderboards/views/recompute", { method: "POST" });

  // Non-destructive rebuilds (force): no confirmation needed.
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener("click", fn); };
  const rebuild = (label, post) => async () => {
    try { const r = await post(false); show(r.message || `${label} rebuild started.`); toast(`${label} rebuild started`, "ok"); }
    catch (ex) { toast(ex.message || "Failed to start rebuild", "err"); }
  };
  on("rc-act-rebuild", rebuild("Player activity", postActivity));
  on("rc-cls-rebuild", rebuild("Class activity", postClass));

  // Destructive resets: confirm in a modal (onConfirm throws -> stays open on error).
  const onReset = (id, title, bodyHtml, fn) =>
    on(id, () => modal(title, bodyHtml, fn, "Reset & recalculate"));

  onReset(
    "rc-act-reset", "Reset player activity?",
    `<p>Deletes the stored <code>/activity</code> history and recomputes ${rangeLabel()} from the captures.
     Runs in the background (a few minutes); the chart reads empty until it lands.</p>
     <p class="hint">Fully derived from the captures - nothing irreplaceable is lost.</p>`,
    async () => { const r = await postActivity(true); show(r.message || "Player-activity reset + rebuild started."); toast("Player-activity reset started", "ok"); },
  );
  onReset(
    "rc-cls-reset", "Reset class activity?",
    `<p>Deletes the stored <code>/class-activity</code> history (raw + clean views) and recomputes ${rangeLabel()}
     from the captures. Runs in the background; the chart reads empty until it lands.</p>
     <p class="hint">Fully derived from the captures - nothing irreplaceable is lost.</p>`,
    async () => { const r = await postClass(true); show(r.message || "Class-activity reset + rebuild started."); toast("Class-activity reset started", "ok"); },
  );
  onReset(
    "rc-cheat-reset", "Reset cheater detection?",
    `<p>Clears the cached cheater flags (in-process + Redis) and recomputes the latest capture from scratch.
     Runs in the <strong>background</strong> (returns immediately, so it can't hang the page); the
     Cheaters + Alt-clusters tabs refresh within a minute. This single pass also rebuilds the alt clusters.</p>`,
    async () => {
      const r = await postCheaters();
      show(`Recompute started — ${r.redis_snapshots_cleared ?? 0} cached snapshot(s) cleared. `
         + `The Cheaters + Alt-clusters tabs refresh within a minute.`);
      toast("Recompute started", "ok");
    },
  );
  onReset(
    "rc-cluster-reset", "Reset alt-cluster detection?",
    `<p>Recomputes the latest capture's <strong>alt clusters</strong> (similar-name accounts at near-identical scores).
     Runs in the <strong>background</strong> (returns immediately).</p>
     <p class="hint">Clusters and per-player cheater flags are computed in one pass, so this also refreshes the
     Cheaters tab.</p>`,
    async () => {
      await postCheaters();
      show("Alt-cluster recompute started (shares the cheaters pass). The Alt clusters tab refreshes within a minute.");
      toast("Recompute started", "ok");
    },
  );
  onReset(
    "rc-views-reset", "Reset leaderboard views?",
    `<p>Clears the page snapshot caches (anchor list, board lists, entry pages, board-history charts) and
     re-warms the latest captures. Inline - a few seconds.</p>`,
    async () => {
      const r = await postViews();
      show(`Views recomputed: ${r.keys_cleared ?? "?"} keys cleared, ${r.board_charts_warmed ?? "?"} board charts re-warmed.`);
      toast("Views recomputed", "ok");
    },
  );
  onReset(
    "rc-all-reset", "Reset EVERYTHING?",
    `<p>Resets &amp; recalculates <strong>all four</strong>: player activity, class activity, cheaters, and views,
     covering ${rangeLabel()} for the activity rebuilds. The two activity rebuilds run in the background;
     cheaters + views complete inline.</p>
     <p class="hint">All derived from the captures - nothing irreplaceable is lost.</p>`,
    async () => {
      const results = await Promise.allSettled([postActivity(true), postClass(true), postCheaters(), postViews()]);
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed === results.length) throw new Error("All four failed - check the api logs.");
      show(failed ? `${results.length - failed}/${results.length} started; ${failed} failed - check the api logs.`
                  : "All four reset + recompute started (activity in the background).");
      toast(failed ? `${failed} of ${results.length} failed` : "All reset + recompute started", failed ? "err" : "ok");
    },
  );

  // Rename-history backfill: a background walk of the WHOLE archive over adjacent
  // capture pairs within the 1.5h gap (reset-safe: lifetime-board fingerprint).
  // Ignores the "days back" input - it always covers all stored captures. Polls
  // the status endpoint so the result line shows live progress.
  const postRenames = (reset) =>
    API.call(`/v1/leaderboards/renames-backfill?clear_first=${reset ? "true" : "false"}`, { method: "POST" });
  let _renPoll = null;
  const pollRenames = () => {
    if (_renPoll) clearInterval(_renPoll);
    _renPoll = setInterval(async () => {
      let s;
      try { s = await API.call("/v1/leaderboards/renames-backfill-status"); }
      catch (_) { return; }
      if (s && s.running) {
        const total = s.total || 0, done = s.done || 0;
        const pct = total ? Math.floor((done / total) * 100) : 0;
        show(`Rebuilding rename history… ${done}/${total} capture pairs (${pct}%), `
           + `${s.detected || 0} rename(s) found, ${s.skipped_gap || 0} skipped for gap.`);
      } else {
        clearInterval(_renPoll); _renPoll = null;
        if (s) show(`Rename history rebuilt: ${s.detected ?? 0} detected across ${s.done ?? 0} capture pairs `
                  + `(${s.skipped_gap ?? 0} skipped for gap). ${s.recorded_renames ?? 0} recorded total.`);
      }
    }, 1500);
  };
  on("rc-ren-rebuild", async () => {
    try { await postRenames(false); show("Rename-history rebuild started (background)…"); toast("Rename rebuild started", "ok"); pollRenames(); }
    catch (ex) { toast(ex.message || "Failed to start rebuild", "err"); }
  });
  onReset(
    "rc-ren-reset", "Reset rename history?",
    `<p>Deletes every recorded rename and re-detects them across the <strong>whole</strong> stored capture history
     (only adjacent pairs within the 1.5h gap; multi-hour outage gaps are skipped). Reset-safe - the
     lifetime-board fingerprint means daily/weekly resets never look like a rename. Runs in the
     <strong>background</strong>; the Possible-renames tab fills in as it goes.</p>
     <p class="hint">Fully derived from the captures - nothing irreplaceable is lost.</p>`,
    async () => { await postRenames(true); show("Rename history reset + rebuild started (background)…"); toast("Rename reset started", "ok"); pollRenames(); },
  );

  // Duplicate-name backfill: a background walk of EVERY stored capture, folding
  // each anchor's duplicated names into the record so first_anchor dates the real
  // start. NOTE: 'case' groups (spellings differing only in capitalisation) are
  // captured at INGEST from the raw dump, so a reset drops that history until the
  // backlog is re-ingested - the rebuild only recovers same-name groups.
  const postDupes = (reset) =>
    API.call(`/v1/leaderboards/duplicates-backfill?clear_first=${reset ? "true" : "false"}`, { method: "POST" });
  let _dupPoll = null;
  const pollDupes = () => {
    if (_dupPoll) clearInterval(_dupPoll);
    _dupPoll = setInterval(async () => {
      let s;
      try { s = await API.call("/v1/leaderboards/duplicates-backfill-status"); }
      catch (_) { return; }
      if (s && s.running) {
        const total = s.total || 0, done = s.done || 0;
        const pct = total ? Math.floor((done / total) * 100) : 0;
        // Two phases with very different units: 'dating' walks every capture,
        // 'evidence' walks the (much shorter) list of names it found.
        const unit = s.phase === "evidence" ? "names" : "captures";
        show(`Rebuilding duplicate names… [${s.phase || "dating"}] ${done}/${total} ${unit} `
           + `(${pct}%), ${s.detected || 0} name(s) found.`);
      } else {
        clearInterval(_dupPoll); _dupPoll = null;
        // Dated != analysed: evidence is only built for names still in the newest
        // capture (an older window is cold-tiered and costs ~35s apiece), so spell
        // out the split - otherwise "400 dated" reads as 400 analysed when only a
        // handful carry a real verdict.
        if (s) show(`Duplicate names rebuilt: ${s.detected ?? 0} name(s) dated across the archive`
                  + (s.evidenced != null
                      ? ` (${s.evidenced} still current, with evidence; `
                        + `${s.skipped_historical ?? 0} historical, dated only)`
                      : "")
                  + `. ${s.recorded_duplicates ?? 0} recorded total.`);
      }
    }, 1500);
  };
  on("rc-dup-rebuild", async () => {
    try { await postDupes(false); show("Duplicate-name rebuild started (background)…"); toast("Duplicate rebuild started", "ok"); pollDupes(); }
    catch (ex) { toast(ex.message || "Failed to start rebuild", "err"); }
  });
  onReset(
    "rc-dup-reset", "Reset duplicate names?",
    `<p>Deletes every recorded duplicate-name group and re-detects them across the <strong>whole</strong>
     stored capture history. Runs in the <strong>background</strong>; the Possible-duplicates tab fills
     in as it goes.</p>
     <p class="hint">One caveat: capitalisation-only collisions are recorded at ingest from the raw dump,
     so those are <strong>not</strong> rebuilt here — they come back as new captures land (or on a
     backlog re-ingest). Same-name groups are fully derived from stored captures.</p>`,
    async () => { await postDupes(true); show("Duplicate names reset + rebuild started (background)…"); toast("Duplicate reset started", "ok"); pollDupes(); },
  );

  // Player board aggregate: full all-history recompute in the background (seeds
  // the fast /player profile read on an existing dataset). Polls for the count.
  let _aggPoll = null;
  const pollAgg = () => {
    if (_aggPoll) clearInterval(_aggPoll);
    _aggPoll = setInterval(async () => {
      let s;
      try { s = await API.call("/admin/leaderboards/rebuild-player-agg/status"); }
      catch (_) { return; }
      if (s && s.running) {
        const at = s.anchor ? new Date(s.anchor * 1000).toISOString().slice(0, 16).replace("T", " ") : "…";
        show(`Rebuilding player board aggregate… ${(s.captures || 0).toLocaleString()} captures replayed (at ${at} UTC).`);
      } else {
        clearInterval(_aggPoll); _aggPoll = null;
        if (s && s.error) show(`Player aggregate rebuild failed: ${s.error}`);
        else if (s && s.rows != null) show(`Player board aggregate rebuilt: ${s.rows.toLocaleString()} (player, board) rows.`);
      }
    }, 2000);
  };
  on("rc-agg-rebuild", async () => {
    try {
      const r = await API.call("/admin/leaderboards/rebuild-player-agg", { method: "POST" });
      show(r.message || "Player aggregate rebuild started (background)…");
      toast(r.started === false ? "Rebuild already running" : "Aggregate rebuild started", "ok");
      pollAgg();
    } catch (ex) { toast(ex.message || "Failed to start rebuild", "err"); }
  });

  // Last played: replays every stored capture to seed last_rise. Shows how far
  // through the archive it is (by capture time).
  let _risePoll = null;
  const pollRise = () => {
    if (_risePoll) clearInterval(_risePoll);
    _risePoll = setInterval(async () => {
      let s;
      try { s = await API.call("/admin/leaderboards/backfill-last-rise/status"); }
      catch (_) { return; }
      if (s && s.running) {
        const at = s.anchor ? new Date(s.anchor * 1000).toISOString().slice(0, 16).replace("T", " ") : "…";
        show(`Backfilling last played… ${(s.captures || 0).toLocaleString()} captures replayed (at ${at} UTC).`);
      } else {
        clearInterval(_risePoll); _risePoll = null;
        if (s && s.error) show(`Last-played backfill failed: ${s.error}`);
        else if (s && s.rows != null) show(`Last played backfilled: ${s.captures.toLocaleString()} captures replayed, ${s.rows.toLocaleString()} (player, board) rows updated.`);
      }
    }, 3000);
  };
  on("rc-rise-backfill", async () => {
    try {
      const r = await API.call("/admin/leaderboards/backfill-last-rise", { method: "POST" });
      show(r.message || "Last-played backfill started (background)…");
      toast(r.started === false ? "Backfill already running" : "Last-played backfill started", "ok");
      pollRise();
    } catch (ex) { toast(ex.message || "Failed to start backfill", "err"); }
  });

  // Storage tier: move aged entry partitions to the cold tablespace. Shows the
  // live hot/cold split in the row's sub-label and polls while a move runs.
  const _fmtGB = (b) => (b == null ? "?" : (b / 1073741824).toFixed(1) + " GB");
  const _tierInfo = document.getElementById("rc-tier-info");
  const paintTier = (layout) => {
    if (!_tierInfo || !layout) return;
    if (layout.cold_tablespace === false) {
      _tierInfo.textContent = "— cold tablespace not provisioned on this deploy (no-op).";
      return;
    }
    _tierInfo.textContent =
      `— ${layout.hot_partitions} hot (${_fmtGB(layout.hot_bytes)} on NVMe) / `
      + `${layout.cold_partitions} cold (${_fmtGB(layout.cold_bytes)} on the slow disk); `
      + `keeping ${layout.after_days}d hot, ${layout.eligible_partitions} partition(s) `
      + `(${_fmtGB(layout.eligible_bytes)}) eligible to move.`;
  };
  const refreshTier = async () => {
    try { const s = await API.call("/admin/leaderboards/tier-cold/status"); paintTier(s && s.layout); return s; }
    catch (_) { return null; }
  };
  let _tierPoll = null;
  const pollTier = () => {
    if (_tierPoll) clearInterval(_tierPoll);
    _tierPoll = setInterval(async () => {
      const s = await refreshTier();
      if (s && s.last_run && s.last_run.running) {
        show("Cold-tiering partitions… (moving table + indexes to the slow disk)");
      } else {
        clearInterval(_tierPoll); _tierPoll = null;
        const r = s && s.last_run;
        if (r && r.error) show(`Cold-tier move failed: ${r.error}`);
        else if (r && r.moved != null) show(`Cold-tier move done: ${r.moved.length} partition(s), ${_fmtGB(r.moved_bytes)} relocated.`);
      }
    }, 2500);
  };
  on("rc-tier-move", async () => {
    try {
      const r = await API.call("/admin/leaderboards/tier-cold", { method: "POST" });
      show(r.message || "Cold-tier move started (background)…");
      toast(r.started === false ? "Move already running" : "Cold-tier move started", "ok");
      pollTier();
    } catch (ex) { toast(ex.message || "Failed to start cold-tier move", "err"); }
  });
  refreshTier();
}

// Giveaways: "Giveaways" sub-tab (manage/draw/cancel) + "Vault" sub-tab (prize-code
// pool). Backed by /admin/giveaways/* + /admin/vault/*.

const GW_SUBTAB_KEY = "kiwi_gw_subtab";
const GW_STATUS_BADGE = {
  scheduled: '<span class="badge muted">scheduled</span>',
  open:      '<span class="badge ok">open</span>',
  drawn:     '<span class="badge ok">drawn</span>',
  closed:    '<span class="badge warn">closed</span>',
  cancelled: '<span class="badge off">cancelled</span>',
};
const CODE_STATUS_BADGE = {
  available: '<span class="badge ok">available</span>',
  reserved:  '<span class="badge warn">reserved</span>',
  awarded:   '<span class="badge muted">awarded</span>',
};

// datetime-local <-> UTC ISO. The input is naive local time; toISOString() gives
// UTC for the API, and we convert back to local to pre-fill the edit form.
function toLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fromLocalInput(v) {
  return v ? new Date(v).toISOString() : null;
}

async function renderGiveaways() {
  const body = document.getElementById("tab-body");
  const sub = localStorage.getItem(GW_SUBTAB_KEY) === "vault" ? "vault" : "giveaways";
  body.innerHTML = `
    <div class="config-subtabs">
      <button class="config-subtab ${sub === "giveaways" ? "active" : ""}" data-gsub="giveaways">Giveaways</button>
      <button class="config-subtab ${sub === "vault" ? "active" : ""}" data-gsub="vault">Vault</button>
    </div>
    <div id="gw-pane"><div class="loading">Loading…</div></div>`;
  body.querySelectorAll("[data-gsub]").forEach((b) =>
    b.addEventListener("click", () => { localStorage.setItem(GW_SUBTAB_KEY, b.dataset.gsub); renderGiveaways(); }));
  if (sub === "vault") renderVaultPane();
  else renderGiveawaysPane();
}

async function renderGiveawaysPane(quiet) {
  const pane = document.getElementById("gw-pane");
  if (quiet !== true) live(pane, 30, renderGiveawaysPane, true);
  const items = await ask(pane, quiet, () => API.call("/admin/giveaways"));
  if (!items) return;

  const row = (g) => `
    <tr>
      <td>${esc(g.title)}<div class="muted" style="font-size:.82rem">${esc(g.prize_name)}</div></td>
      <td>${GW_STATUS_BADGE[g.status] || esc(g.status)}</td>
      <td class="muted" style="font-size:.84rem;white-space:nowrap">${fmt(g.starts_at)} →<br>${fmt(g.ends_at)}</td>
      <td>${g.entry_count}</td>
      <td>${g.winner_username ? esc(g.winner_username) : '<span class="muted">-</span>'}</td>
      <td style="white-space:nowrap">${(g.status === "open" || g.status === "scheduled") ? `
        <button class="btn small" data-edit="${g.id}">Edit</button>
        <button class="btn small" data-draw="${g.id}">Draw</button>
        <button class="btn small danger" data-cancel="${g.id}">Cancel</button>` : ""}</td>
    </tr>`;

  if (!paint(pane, `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Giveaways (${items.length})</h2>
        <button class="btn primary small" id="gw-new">+ New giveaway</button>
      </div>
      <p class="hint">Scheduled giveaways open + auto-draw on their dates (checked every minute). "Draw" forces an immediate draw; the winner is emailed their code automatically.</p>
      ${items.length ? `<table>
        <thead><tr><th>Giveaway</th><th>Status</th><th>Window</th><th>Entries</th><th>Winner</th><th></th></tr></thead>
        <tbody>${items.map(row).join("")}</tbody>
      </table>` : `<p class="muted">No giveaways yet. Add a prize code to the Vault, then create one.</p>`}
    </div>`, quiet)) return;

  document.getElementById("gw-new").addEventListener("click", () => openGiveawayForm(null));
  pane.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => openGiveawayForm(items.find((g) => g.id === b.dataset.edit))));
  pane.querySelectorAll("[data-draw]").forEach((b) =>
    b.addEventListener("click", () => confirmGiveawayAction(b.dataset.draw, "draw")));
  pane.querySelectorAll("[data-cancel]").forEach((b) =>
    b.addEventListener("click", () => confirmGiveawayAction(b.dataset.cancel, "cancel")));
}

async function openGiveawayForm(existing) {
  let items;
  try { items = await API.call("/admin/vault/items"); }
  catch (ex) { toast(ex.message, "err"); return; }
  // Drawers with an available code, plus this giveaway's current drawer (edit).
  const selectable = items.filter((it) => it.available > 0 || (existing && it.id === existing.vault_item_id));
  if (!selectable.length) {
    toast("Add a drawer with codes to the Vault first.", "err");
    localStorage.setItem(GW_SUBTAB_KEY, "vault"); renderGiveaways();
    return;
  }
  const opts = selectable.map((it) =>
    `<option value="${it.id}" ${existing && it.id === existing.vault_item_id ? "selected" : ""}>${esc(it.name)} (${it.available} available)</option>`).join("");

  modal(existing ? "Edit giveaway" : "New giveaway", `
    <label>Title <span class="muted">(the event, e.g. "Weekend Giveaway")</span></label>
    <input id="gw-title" value="${existing ? esc(existing.title) : ""}" maxlength="160">
    <label>Prize drawer <span class="muted">(one available code is reserved)</span></label>
    <select id="gw-item">${opts}</select>
    <label>Description <span class="muted">(optional - defaults to the drawer's)</span></label>
    <textarea id="gw-desc" rows="3">${existing ? esc(existing.description || "") : ""}</textarea>
    <div class="row" style="gap:12px">
      <div style="flex:1"><label>Starts</label><input type="datetime-local" id="gw-start" style="width:100%" value="${existing ? toLocalInput(existing.starts_at) : ""}"></div>
      <div style="flex:1"><label>Ends</label><input type="datetime-local" id="gw-end" style="width:100%" value="${existing ? toLocalInput(existing.ends_at) : ""}"></div>
    </div>
  `, async () => {
    const body = {
      title: document.getElementById("gw-title").value.trim(),
      vault_item_id: document.getElementById("gw-item").value,
      description: document.getElementById("gw-desc").value.trim() || null,
      starts_at: fromLocalInput(document.getElementById("gw-start").value),
      ends_at: fromLocalInput(document.getElementById("gw-end").value),
    };
    if (!body.title) throw new Error("Title is required.");
    if (!body.starts_at || !body.ends_at) throw new Error("Start and end dates are required.");
    if (existing) await API.call(`/admin/giveaways/${existing.id}`, { method: "PATCH", body });
    else await API.call("/admin/giveaways", { method: "POST", body });
    toast(existing ? "Giveaway updated." : "Giveaway created.", "ok");
    renderGiveawaysPane();
  }, existing ? "Save" : "Create");
}

function confirmGiveawayAction(id, action) {
  const draw = action === "draw";
  modal(draw ? "Draw the winner now?" : "Cancel this giveaway?",
    `<p>${draw
      ? "A random entrant is picked immediately and emailed the code. This can't be undone."
      : "The giveaway is cancelled and its prize code returned to the vault."}</p>`,
    async () => {
      await API.call(`/admin/giveaways/${id}/${action}`, { method: "POST" });
      toast(draw ? "Winner drawn + emailed." : "Giveaway cancelled.", "ok");
      renderGiveawaysPane();
    }, draw ? "Draw now" : "Cancel giveaway");
}

async function renderVaultPane() {
  const pane = document.getElementById("gw-pane");
  let items;
  try { items = await API.call("/admin/vault/items"); }
  catch (ex) { pane.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }

  const drawer = (it) => `
    <div class="card" data-drawer="${it.id}" style="margin-bottom:12px">
      <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
        <div style="flex:1;min-width:180px">
          <h3 style="margin:0">${esc(it.name)}</h3>
          ${it.description ? `<div class="muted" style="font-size:.85rem">${esc(it.description)}</div>` : ""}
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <span class="badge ok">${it.available} available</span>
          ${it.reserved ? `<span class="badge warn">${it.reserved} reserved</span>` : ""}
          ${it.awarded ? `<span class="badge muted">${it.awarded} awarded</span>` : ""}
          <button class="btn small primary" data-addcodes="${it.id}">+ Codes</button>
          <button class="btn small" data-toggle="${it.id}">View codes</button>
          <button class="btn small" data-editdrawer="${it.id}">Edit</button>
          <button class="btn small danger" data-deldrawer="${it.id}">Delete</button>
        </div>
      </div>
      <div id="codes-${it.id}" hidden></div>
    </div>`;

  pane.innerHTML = `
    <div class="row" style="align-items:center;margin-bottom:10px">
      <h2 style="flex:1;margin:0">Vault (${items.length} drawer${items.length === 1 ? "" : "s"})</h2>
      <button class="btn primary small" id="drawer-new">+ New drawer</button>
    </div>
    <p class="hint">A drawer is a named prize (e.g. "Trove Radiant Mount"). Write the name + description <b>once</b>, then bulk-add codes to it - one per line. A giveaway draws one available code from a drawer.</p>
    ${items.length ? items.map(drawer).join("") : `<p class="muted">No drawers yet. Create one, then add codes to it.</p>`}`;

  document.getElementById("drawer-new").addEventListener("click", () => openDrawerForm(null));
  pane.querySelectorAll("[data-editdrawer]").forEach((b) =>
    b.addEventListener("click", () => openDrawerForm(items.find((i) => i.id === b.dataset.editdrawer))));
  pane.querySelectorAll("[data-addcodes]").forEach((b) =>
    b.addEventListener("click", () => openAddCodes(b.dataset.addcodes)));
  pane.querySelectorAll("[data-deldrawer]").forEach((b) =>
    b.addEventListener("click", () => modal("Delete drawer?",
      "<p>Deletes the drawer and its unused codes. Drawers with reserved/awarded codes can't be deleted.</p>",
      async () => {
        await API.call(`/admin/vault/items/${b.dataset.deldrawer}`, { method: "DELETE" });
        toast("Drawer deleted.", "ok"); renderVaultPane();
      }, "Delete")));
  pane.querySelectorAll("[data-toggle]").forEach((b) =>
    b.addEventListener("click", () => toggleCodes(b.dataset.toggle, b)));
}

async function toggleCodes(itemId, btn) {
  const host = document.getElementById("codes-" + itemId);
  if (!host.hidden) { host.hidden = true; btn.textContent = "View codes"; return; }
  host.hidden = false; btn.textContent = "Hide codes";
  host.innerHTML = `<p class="muted" style="margin:10px 0 0">Loading…</p>`;
  let codes;
  try { codes = await API.call(`/admin/vault/items/${itemId}/codes`); }
  catch (ex) { host.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }
  if (!codes.length) { host.innerHTML = `<p class="muted" style="margin:10px 0 0">No codes in this drawer yet.</p>`; return; }
  host.innerHTML = `
    <table style="margin-top:12px">
      <thead><tr><th>Code</th><th>Status</th><th>Awarded to</th><th></th></tr></thead>
      <tbody>${codes.map((c) => `
        <tr>
          <td class="mono" style="word-break:break-all">${esc(c.code)}</td>
          <td>${CODE_STATUS_BADGE[c.status] || esc(c.status)}</td>
          <td class="muted" style="font-size:.84rem">${c.awarded_to_email ? esc(c.awarded_to_email) : "-"}</td>
          <td>${c.status === "available" ? `<button class="btn small danger" data-delcode="${c.id}">Delete</button>` : ""}</td>
        </tr>`).join("")}</tbody>
    </table>`;
  host.querySelectorAll("[data-delcode]").forEach((b) =>
    b.addEventListener("click", () => modal("Delete code?",
      "<p>Remove this code from the drawer.</p>",
      async () => {
        await API.call(`/admin/vault/codes/${b.dataset.delcode}`, { method: "DELETE" });
        toast("Code deleted.", "ok"); renderVaultPane();
      }, "Delete")));
}

function openDrawerForm(existing) {
  modal(existing ? "Edit drawer" : "New drawer", `
    <label>Name <span class="muted">(the prize, e.g. "Trove Radiant Mount")</span></label>
    <input id="dr-name" value="${existing ? esc(existing.name) : ""}" maxlength="120">
    <label>Description <span class="muted">(optional - shown to entrants + in the win email)</span></label>
    <textarea id="dr-desc" rows="3">${existing ? esc(existing.description || "") : ""}</textarea>
  `, async () => {
    const body = {
      name: document.getElementById("dr-name").value.trim(),
      description: document.getElementById("dr-desc").value.trim() || null,
    };
    if (!body.name) throw new Error("Name is required.");
    if (existing) await API.call(`/admin/vault/items/${existing.id}`, { method: "PATCH", body });
    else await API.call("/admin/vault/items", { method: "POST", body });
    toast(existing ? "Drawer updated." : "Drawer created.", "ok");
    renderVaultPane();
  }, existing ? "Save" : "Create");
}

function openAddCodes(itemId) {
  modal("Add codes", `
    <label>Codes <span class="muted">(one per line - paste as many as you like)</span></label>
    <textarea id="ac-codes" rows="10" class="mono" placeholder="ABCD-1234-EFGH\nWXYZ-5678-IJKL\n…"></textarea>
  `, async () => {
    const codes = document.getElementById("ac-codes").value.split(/\r?\n/);
    if (!codes.some((c) => c.trim())) throw new Error("Paste at least one code.");
    const r = await API.call(`/admin/vault/items/${itemId}/codes`, { method: "POST", body: { codes } });
    toast(`Added ${r.added} code${r.added === 1 ? "" : "s"}${r.skipped ? ` (${r.skipped} duplicate/blank skipped)` : ""}.`, "ok");
    renderVaultPane();
  }, "Add codes");
}


// ── Admin · Modules · File drops ────────────────────────────────────────────
// One-off upload links: mint one, hand out the URL + PIN, collect what lands on
// it. Backed by /admin/drops/*. The PIN is argon2-hashed server-side, so the
// create response is the only place it is ever readable - it gets its own dialog
// rather than a toast, because closing it means minting a new link.

function dropBadge(d) {
  if (d.revoked) return `<span class="badge muted">Turned off</span>`;
  if (new Date(d.expires_at) <= new Date()) return `<span class="badge warn">Expired</span>`;
  if (d.upload_count >= d.max_uploads) return `<span class="badge muted">Used up</span>`;
  return `<span class="badge ok">Open</span>`;
}

function dropSize(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  let i = 0, n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  // A round number stays round: "256 MB", not "256.0 MB".
  const shown = i === 0 || n % 1 === 0 ? n.toFixed(0) : n.toFixed(1);
  return `${shown} ${units[i]}`;
}

async function renderDrops(quiet) {
  const pane = livePage("drops-page", 30, renderDrops, quiet);
  const drops = await ask(pane, quiet, () => API.call("/admin/drops"));
  if (!drops) return;

  const fileRow = (f) => `
    <tr>
      <td style="word-break:break-all">${esc(f.filename)}</td>
      <td class="muted">${dropSize(f.size)}</td>
      <td class="muted" style="font-size:.84rem">${new Date(f.uploaded_at).toLocaleString()}</td>
      <td class="muted" style="font-size:.84rem">${f.note ? esc(f.note) : "-"}</td>
      <td style="white-space:nowrap">
        <button class="btn small" data-dl="${f.id}" data-name="${esc(f.filename)}">Download</button>
        <button class="btn small danger" data-delfile="${f.id}">Delete</button>
      </td>
    </tr>`;

  const card = (d) => `
    <div class="card" style="margin-bottom:12px">
      <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
        <div style="flex:1;min-width:200px">
          <h3 style="margin:0">${esc(d.label)}</h3>
          <div class="mono" style="font-size:.8rem;word-break:break-all;opacity:.75">${esc(d.url)}</div>
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          ${dropBadge(d)}
          <span class="badge muted">${d.upload_count}/${d.max_uploads} used</span>
          <span class="badge muted">${dropSize(d.max_file_bytes)} max</span>
          <button class="btn small" data-copy="${esc(d.url)}">Copy link</button>
          <button class="btn small" data-extend="${d.id}">Extend</button>
          <button class="btn small" data-toggle="${d.id}" data-on="${d.revoked ? "1" : "0"}">${d.revoked ? "Turn back on" : "Turn off"}</button>
          <button class="btn small danger" data-deldrop="${d.id}">Delete</button>
        </div>
      </div>
      <div class="muted" style="font-size:.84rem;margin-top:6px">
        ${new Date(d.expires_at) <= new Date() ? "Expired" : "Expires"} ${new Date(d.expires_at).toLocaleString()}
      </div>
      ${d.uploads.length ? `
        <table style="margin-top:12px">
          <thead><tr><th>File</th><th>Size</th><th>Received</th><th>Message</th><th></th></tr></thead>
          <tbody>${d.uploads.map(fileRow).join("")}</tbody>
        </table>` : `<p class="muted" style="margin:12px 0 0;font-size:.88rem">Nothing uploaded yet.</p>`}
    </div>`;

  if (!paint(pane, `
    <div class="row" style="align-items:center;margin-bottom:10px">
      <h2 style="flex:1;margin:0">File drops (${drops.length})</h2>
      <button class="btn primary small" id="drop-new">+ New drop</button>
    </div>
    <p class="hint">A drop is a link plus a PIN that someone can upload a file to - no account, nothing else on the page. It stops working when it expires or runs out of uploads, whichever comes first. What lands on it is downloadable from here and nowhere else.</p>
    ${drops.length ? drops.map(card).join("") : `<p class="muted">No drops yet. Make one when you need a file from someone.</p>`}`, quiet)) return;

  document.getElementById("drop-new").addEventListener("click", openDropForm);
  pane.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", () =>
      navigator.clipboard.writeText(b.dataset.copy).then(() => toast("Link copied.", "ok"))));
  pane.querySelectorAll("[data-extend]").forEach((b) =>
    b.addEventListener("click", () => openDropExtend(b.dataset.extend)));
  pane.querySelectorAll("[data-toggle]").forEach((b) =>
    b.addEventListener("click", async () => {
      const on = b.dataset.on === "1";
      try {
        await API.call(`/admin/drops/${b.dataset.toggle}`, { method: "PATCH", body: { revoked: !on } });
        toast(on ? "Link turned back on." : "Link turned off.", "ok");
        renderDrops();
      } catch (ex) { toast(ex.message, "err"); }
    }));
  pane.querySelectorAll("[data-deldrop]").forEach((b) =>
    b.addEventListener("click", () => modal("Delete this drop?",
      "<p>The link stops working and every file uploaded through it is deleted from the server. This can't be undone.</p>",
      async () => {
        await API.call(`/admin/drops/${b.dataset.deldrop}`, { method: "DELETE" });
        toast("Drop deleted.", "ok"); renderDrops();
      }, "Delete")));
  pane.querySelectorAll("[data-delfile]").forEach((b) =>
    b.addEventListener("click", () => modal("Delete this file?",
      "<p>Removes the file from the server. The link's used-up count stays as it is.</p>",
      async () => {
        await API.call(`/admin/drops/uploads/${b.dataset.delfile}`, { method: "DELETE" });
        toast("File deleted.", "ok"); renderDrops();
      }, "Delete")));
  pane.querySelectorAll("[data-dl]").forEach((b) =>
    b.addEventListener("click", () => downloadDropFile(b.dataset.dl, b.dataset.name)));
}

// The download is bearer-authenticated, so it can't be a plain <a href> - fetch
// it with the token and hand the browser a blob.
async function downloadDropFile(uploadId, filename) {
  const path = `/admin/drops/uploads/${uploadId}/download`;
  const get = () => fetch(API_BASE + path, { headers: { Authorization: "Bearer " + API.token } });
  try {
    let res = await get();
    if (res.status === 401 && await API._tryRefresh()) res = await get();
    if (!res.ok) throw new Error("That file couldn't be fetched.");
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (ex) { toast(ex.message || "Download failed.", "err"); }
}

function openDropForm() {
  const pin = String(Math.floor(Math.random() * 900000) + 100000);   // 6 digits
  modal("New drop", `
    <label>What's it for <span class="muted">(shown to whoever opens the link)</span></label>
    <input id="nd-label" maxlength="120" placeholder="Send me your Trove log">
    <label>PIN <span class="muted">(digits only - they'll need this too)</span></label>
    <input id="nd-pin" class="mono" value="${pin}" maxlength="12" inputmode="numeric">
    <label>Uploads allowed <span class="muted">(1 = single use)</span></label>
    <input id="nd-uses" type="number" min="1" max="100" value="1">
    <label>Expires in (hours)</label>
    <input id="nd-hours" type="number" min="1" max="2160" value="24">
    <label>Largest file (MB)</label>
    <input id="nd-mb" type="number" min="1" max="2048" value="256">
  `, async () => {
    const body = {
      label: document.getElementById("nd-label").value.trim(),
      pin: document.getElementById("nd-pin").value.trim(),
      max_uploads: Number(document.getElementById("nd-uses").value),
      expires_in_hours: Number(document.getElementById("nd-hours").value),
      max_file_mb: Number(document.getElementById("nd-mb").value),
    };
    if (!body.label) throw new Error("Say what the drop is for.");
    if (!/^[0-9]{4,12}$/.test(body.pin)) throw new Error("The PIN must be 4-12 digits.");
    const created = await API.call("/admin/drops", { method: "POST", body });
    renderDrops();
    showDropSecret(created);
  }, "Create");
}

// Shown once, right after creation: the PIN is hashed the moment it is stored,
// so this dialog is the only place it can be read.
function showDropSecret(d) {
  modal("Send these two things", `
    <p class="hint">The PIN isn't stored in a readable form - this is the only time it's shown. If it's lost, make a new drop.</p>
    <label>Link</label>
    <input id="ds-url" class="mono" readonly value="${esc(d.url)}">
    <label>PIN</label>
    <input id="ds-pin" class="mono" readonly value="${esc(d.pin)}">
    <button class="btn small" id="ds-copy" type="button" style="margin-top:10px">Copy both</button>
  `, async () => {}, "Done");
  document.getElementById("ds-copy").addEventListener("click", () =>
    navigator.clipboard.writeText(d.url + "\nPIN: " + d.pin)
      .then(() => toast("Link + PIN copied.", "ok")));
}

function openDropExtend(dropId) {
  modal("Extend this drop", `
    <label>Add hours <span class="muted">(from now if it has already expired)</span></label>
    <input id="de-hours" type="number" min="1" max="2160" value="24">
  `, async () => {
    const hours = Number(document.getElementById("de-hours").value);
    if (!hours || hours < 1) throw new Error("Enter a number of hours.");
    await API.call(`/admin/drops/${dropId}`, { method: "PATCH", body: { extend_hours: hours } });
    toast("Deadline extended.", "ok");
    renderDrops();
  }, "Extend");
}


// ── Admin · Modules · Custom art ────────────────────────────────────────────
// Requests from trove.aallyn.net/zakros-ui-requests for Zakros UI Chat + Nameplate. Approve
// or deny each one (a denial emails its reason), then Release hands every approved
// request to the worker on the server, which builds and publishes silently. Steam
// is pushed by hand, so released requests stay listed until marked done.

// The website's theme schedule (/admin/site-theme). Days are Trove days, so a
// theme turns at the server reset. Every change re-reads the list and saves it whole.
const themeDay = (d) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined,
  { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });

async function saveSiteTheme(change) {
  const { follow_events, entries } = await API.call("/admin/site-theme");
  const body = { follow_events, entries };
  change(body);
  await API.call("/admin/site-theme", { method: "PUT", body });
}

async function renderSiteTheme() {
  const pane = document.getElementById("tab-body");
  pane.innerHTML = `<div class="loading">Loading…</div>`;
  let data;
  try { data = await API.call("/admin/site-theme"); }
  catch (ex) { pane.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }
  const name = (key) => (data.themes.find((t) => t.key === key) || { label: key }).label;
  const status = (e) => e.last_day < data.today ? '<span class="badge muted">ended</span>'
    : e.first_day > data.today ? '<span class="badge warn">scheduled</span>' : '<span class="badge ok">showing</span>';

  pane.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Site theme</h2>
        <button class="btn primary small" id="st-new">+ Schedule a theme</button>
      </div>
      <p class="hint">A theme shows from the server reset on its first day until the reset after its last day. Trove is on ${esc(themeDay(data.today))}.</p>
      <label class="chk"><input type="checkbox" id="st-events"${data.follow_events ? " checked" : ""}> <span>Follow Trove events automatically <span class="muted">(off: only the season shows on days with nothing scheduled)</span></span></label>
      ${data.entries.length ? `<div style="overflow-x:auto;margin-top:12px"><table>
        <thead><tr><th>Theme</th><th>First day</th><th>Last day</th><th>Status</th><th></th></tr></thead>
        <tbody>${data.entries.map((e) => `
          <tr>
            <td>${esc(name(e.theme))}</td>
            <td>${esc(themeDay(e.first_day))}</td>
            <td>${esc(themeDay(e.last_day))}</td>
            <td>${status(e)}</td>
            <td style="white-space:nowrap">
              <button class="btn small" data-edit="${esc(e.first_day)}">Edit</button>
              <button class="btn small danger" data-remove="${esc(e.first_day)}">Remove</button></td>
          </tr>`).join("")}</tbody>
      </table></div>` : `<p class="muted" style="margin-top:12px">Nothing scheduled.</p>`}
    </div>`;

  const at = (day) => data.entries.find((e) => e.first_day === day);
  document.getElementById("st-new").addEventListener("click", () => openThemeForm(data, null));
  document.getElementById("st-events").addEventListener("change", async (ev) => {
    const on = ev.target.checked;
    try { await saveSiteTheme((b) => { b.follow_events = on; }); toast("Saved.", "ok"); }
    catch (ex) { toast(ex.message, "err"); }
    renderSiteTheme();
  });
  pane.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => openThemeForm(data, at(b.dataset.edit))));
  pane.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", () => {
    const e = at(b.dataset.remove);
    modal("Remove this theme?", `<p>${esc(name(e.theme))}, ${esc(themeDay(e.first_day))} to ${esc(themeDay(e.last_day))}.</p>`,
      async () => {
        await saveSiteTheme((body) => { body.entries = body.entries.filter((x) => x.first_day !== e.first_day); });
        toast("Removed.", "ok"); renderSiteTheme();
      }, "Remove");
  }));
}

function openThemeForm(data, existing) {
  modal(existing ? "Edit theme" : "Schedule a theme", `
    <label for="st-theme">Theme</label>
    <select id="st-theme">${data.themes.map((t) =>
      `<option value="${esc(t.key)}"${existing && existing.theme === t.key ? " selected" : ""}>${esc(t.label)}</option>`).join("")}</select>
    <div class="row" style="gap:12px">
      <div style="flex:1"><label for="st-first">First day</label><input type="date" id="st-first" style="width:100%" value="${esc(existing ? existing.first_day : data.today)}"></div>
      <div style="flex:1"><label for="st-last">Last day</label><input type="date" id="st-last" style="width:100%" value="${esc(existing ? existing.last_day : "")}"></div>
    </div>`,
    async () => {
      const entry = {
        theme: document.getElementById("st-theme").value,
        first_day: document.getElementById("st-first").value,
        last_day: document.getElementById("st-last").value,
      };
      if (!entry.first_day || !entry.last_day) throw new Error("Pick a first and a last day.");
      await saveSiteTheme((b) => {
        if (existing) b.entries = b.entries.filter((x) => x.first_day !== existing.first_day);
        b.entries.push(entry);
      });
      toast("Saved.", "ok"); renderSiteTheme();
    }, "Save");
}

const ART_BADGE = { pending: "warn", approved: "ok", queued: "muted", building: "muted",
                    released: "ok", failed: "warn", denied: "muted" };
async function renderCustomArt(quiet) {
  const pane = livePage("art-page", 10, renderCustomArt, quiet);
  const items = (await ask(pane, quiet, () => API.call("/admin/custom-art")))?.items;
  if (!items) return;

  const by = (...statuses) => items.filter((r) => statuses.includes(r.status));
  const pending = by("pending"), approved = by("approved"), running = by("queued", "building");
  const failed = by("failed"), finished = by("released", "denied").slice(0, 30);
  const steam = [...new Set(items.filter((r) => r.steam_pending)
    .flatMap((r) => Object.entries(r.versions).map(([mod, v]) => `${mod} ${v}`)))];

  const actions = (r) => {
    if (r.status === "pending") return `
      <button class="btn small primary" data-approve="${r.id}" data-name="${esc(r.name)}">Approve</button>
      <button class="btn small danger" data-deny="${r.id}">Deny</button>`;
    if (r.status === "approved") return `<button class="btn small danger" data-deny="${r.id}">Deny</button>`;
    if (r.status === "failed") return `<button class="btn small" data-retry="${r.id}">Retry</button>`;
    return "";
  };
  const pictures = (r) => Object.entries(r.pictures).map(([slot, p]) => `
    <figure class="art-fig">
      <img class="art-thumb${slot === "banner" ? " banner" : ""}" data-art="${r.id}" data-slot="${slot}" alt="">
      <figcaption class="muted">${slot === "banner" ? "banner" : r.kind === "club" ? "club picture" : "profile picture"} · ${p.width}×${p.height}</figcaption>
      <div class="art-mock" data-lane="${slot === "banner" ? "banner" : r.kind === "club" ? "club" : "pfp"}" data-name="${esc(r.name)}"></div>
    </figure>`).join("");
  const card = (r) => `
    <div class="card art-card">
      <div class="art-row">
        ${pictures(r)}
        <div class="art-info">
          <h3><span class="art-name">${esc(r.name)}</span> <span class="badge ${ART_BADGE[r.status]}">${esc(r.status)}</span></h3>
          <div class="muted art-meta">${r.kind === "club" ? "Club" : "Player"} · ${esc(r.label)} · ${r.mods.map(esc).join(" + ")}</div>
          <div class="art-meta"><a class="art-email" href="mailto:${esc(r.email)}">${esc(r.email)}</a> · ${new Date(r.created_at).toLocaleString()}</div>
          ${r.note ? `<p class="art-note">${esc(r.note)}</p>` : ""}
          ${r.reason ? `<p class="muted art-sub">Denied: ${esc(r.reason)}</p>` : ""}
          ${Object.keys(r.versions).length ? `<p class="muted art-sub">Shipped in ${Object.entries(r.versions).map(([m, v]) => esc(`${m} ${v}`)).join(", ")}</p>` : ""}
          ${r.log ? `<details class="art-log"><summary>Worker log</summary><pre class="mono">${esc(r.log)}</pre></details>` : ""}
        </div>
        ${actions(r) ? `<div class="art-actions">${actions(r)}</div>` : ""}
      </div>
    </div>`;
  const section = (title, rows, extra = "") => rows.length || extra ? `
    <div class="row" style="align-items:center;margin:18px 0 10px">
      <h3 style="flex:1;margin:0">${title} (${rows.length})</h3>${extra}
    </div>${rows.map(card).join("")}` : "";

  if (!paint(pane, `
    <h2 style="margin:0 0 6px">Custom art</h2>
    <p class="hint">Requests from <a href="https://trove.aallyn.net/zakros-ui-requests" target="_blank" rel="noopener">/zakros-ui-requests</a>. Approve or deny each one - a denial emails the reason. <b>Release</b> hands every approved request to the worker, which adds the pictures, rebuilds Chat (and Nameplate for banners) and publishes silently to the hub and Trovesaurus. Steam stays with you.</p>
    ${steam.length ? `
      <div class="card" style="margin:12px 0">
        <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
          <div style="flex:1"><b>Steam still to push:</b> ${steam.map(esc).join(", ")}</div>
          <button class="btn small" id="art-steam">Steam done</button>
        </div>
      </div>` : ""}
    ${section("Pending", pending)}
    ${section("Approved", approved, approved.length ? `<button class="btn primary small" id="art-release">Release ${approved.length} approved</button>` : "")}
    ${section("Releasing", running)}
    ${section("Failed", failed)}
    ${section("Recent", finished)}
    ${items.length ? "" : `<p class="muted">No requests yet.</p>`}`, quiet)) return;

  pane.querySelectorAll("img[data-art]").forEach((img) => loadArtImage(img));
  document.getElementById("art-release")?.addEventListener("click", () => modal(
    "Release approved art?",
    `<p>${approved.length} picture(s) go into a silent release of every mod they belong to. The page updates as the worker runs.</p>`,
    async () => {
      const res = await API.call("/admin/custom-art/release", { method: "POST" });
      toast(`${res.queued} queued for release.`, "ok"); renderCustomArt();
    }, "Release"));
  document.getElementById("art-steam")?.addEventListener("click", async () => {
    try { await API.call("/admin/custom-art/steam-done", { method: "POST" }); toast("Cleared.", "ok"); renderCustomArt(); }
    catch (ex) { toast(ex.message, "err"); }
  });
  pane.querySelectorAll("[data-approve]").forEach((b) => b.addEventListener("click", () => modal(
    "Approve this request",
    `<label>Name <span class="muted">(the file name the mods match on - fix it here if it's off)</span></label>
     <input id="art-approve-name" value="${esc(b.dataset.name)}" maxlength="64">`,
    async () => {
      const name = document.getElementById("art-approve-name").value.trim();
      await API.call(`/admin/custom-art/${b.dataset.approve}/approve`, { method: "POST", body: { name } });
      toast("Approved.", "ok"); renderCustomArt();
    }, "Approve")));
  pane.querySelectorAll("[data-deny]").forEach((b) => b.addEventListener("click", () => modal(
    "Deny this request",
    `<label>Reason <span class="muted">(emailed to the person who asked)</span></label>
     <textarea id="art-deny-reason" rows="4" maxlength="2000"></textarea>`,
    async () => {
      const reason = document.getElementById("art-deny-reason").value.trim();
      if (reason.length < 3) throw new Error("Give a reason - it's what they'll read.");
      await API.call(`/admin/custom-art/${b.dataset.deny}/deny`, { method: "POST", body: { reason } });
      toast("Denied and emailed.", "ok"); renderCustomArt();
    }, "Deny")));
  pane.querySelectorAll("[data-retry]").forEach((b) => b.addEventListener("click", async () => {
    try {
      const res = await API.call(`/admin/custom-art/${b.dataset.retry}/retry`, { method: "POST" });
      toast(`${res.queued} queued again.`, "ok"); renderCustomArt();
    } catch (ex) { toast(ex.message, "err"); }
  }));
}

// The picture is bearer-authenticated, so it can't be a plain <img src>. It is read in as a
// data: URL - the portal's CSP allows images from 'self' and data: only, so a blob: URL is
// blocked. The in-game preview under it comes from art-mock.js, the site's own file,
// served to the portal by nginx (portal/nginx.conf).
async function loadArtImage(img) {
  const get = () => fetch(`${API_BASE}/admin/custom-art/${img.dataset.art}/image/${img.dataset.slot}`,
    { headers: { Authorization: "Bearer " + API.token } });
  try {
    let res = await get();
    if (res.status === 401 && await API._tryRefresh()) res = await get();
    if (!res.ok) return;
    const blob = await res.blob();
    img.src = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
    await img.decode();
    const mock = img.parentElement.querySelector(".art-mock");
    if (mock && window.ArtMock) {
      window.ArtMock.render(mock, mock.dataset.lane, img,
        { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight }, mock.dataset.name);
    }
  } catch (_) {}
}


// Reset-cadence table: per-board dropdown PATCHes /admin/leaderboards/boards/{uuid}.
// Search filters the cached list client-side (no round-trip per keystroke).
let _lbBoards = [];

async function renderLeaderboardsBoardsTable() {
  const host = document.getElementById("lb-boards-rows");
  if (!host) return;
  try {
    const data = await API.call("/admin/leaderboards/boards");
    _lbBoards = data.items || [];
  } catch (ex) {
    host.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    return;
  }
  if (!_lbBoards.length) {
    host.innerHTML = `<p class="muted">No leaderboards captured yet.</p>`;
    return;
  }
  paintLeaderboardsBoards("");
  const search = document.getElementById("lb-board-search");
  if (search) {
    search.addEventListener("input", (e) => {
      paintLeaderboardsBoards(e.target.value.trim().toLowerCase());
    });
  }
}

function paintLeaderboardsBoards(q) {
  const host = document.getElementById("lb-boards-rows");
  if (!host) return;
  const list = (q
    ? _lbBoards.filter((b) =>
        b.name.toLowerCase().includes(q) ||
        b.category.toLowerCase().includes(q) ||
        String(b.uuid).includes(q))
    : _lbBoards.slice()
  ).sort((a, b) => a.uuid - b.uuid);
  const countEl = document.getElementById("lb-board-count");
  if (countEl) countEl.textContent = q
    ? `${list.length} / ${_lbBoards.length}`   // matched / total while searching
    : `${_lbBoards.length}`;
  if (!list.length) {
    host.innerHTML = `<p class="muted">No matching boards.</p>`;
    return;
  }
  const cadenceBadge = (effective) => {
    if (effective === "daily")  return '<span class="badge ok">daily</span>';
    if (effective === "weekly") return '<span class="badge ok">weekly</span>';
    // "none" + "default" are both lifetime semantically; surface them
    // distinctly so the admin knows whether they pinned it explicitly.
    if (effective === "none") return '<span class="badge warn">none</span>';
    return '<span class="badge muted">default</span>';
  };
  const overrideValue = (b) =>
    b.reset_kind_override === null || b.reset_kind_override === undefined
      ? "" : b.reset_kind_override;
  const row = (b) => `
    <tr data-uuid="${b.uuid}">
      <td><code>${b.uuid}</code></td>
      <td>${esc(b.name)}</td>
      <td class="muted">${esc(b.category)}</td>
      <td>${cadenceBadge(b.effective_reset_kind)}</td>
      <td>
        <select data-act="set-cadence" style="max-width:140px">
          <option value=""${overrideValue(b) === "" ? " selected" : ""}>auto</option>
          <option value="daily"${overrideValue(b) === "daily" ? " selected" : ""}>daily</option>
          <option value="weekly"${overrideValue(b) === "weekly" ? " selected" : ""}>weekly</option>
          <option value="none"${overrideValue(b) === "none" ? " selected" : ""}>none</option>
        </select>
      </td>
    </tr>`;
  host.innerHTML = `
    <table>
      <thead><tr><th>UUID</th><th>Board</th><th>Category</th><th>Effective</th><th>Override</th></tr></thead>
      <tbody>${list.map(row).join("")}</tbody>
    </table>`;

  host.querySelectorAll("[data-uuid]").forEach((tr) => {
    const uuid = Number(tr.dataset.uuid);
    const select = tr.querySelector('[data-act="set-cadence"]');
    select.addEventListener("change", async () => {
      const next = select.value === "" ? null : select.value;
      select.disabled = true;
      try {
        const updated = await API.call(`/admin/leaderboards/boards/${uuid}`, {
          method: "PATCH",
          body: { reset_kind_override: next },
        });
        // Refresh the cached row so subsequent renders / filter changes
        // reflect the new state without a full re-fetch.
        const idx = _lbBoards.findIndex((b) => b.uuid === uuid);
        if (idx >= 0) _lbBoards[idx] = updated;
        // Repaint just this row's effective badge - selecting a value
        // already shows in the dropdown, so we only need to update the
        // visible cadence column.
        const effCell = tr.querySelector("td:nth-child(4)");
        if (effCell) {
          effCell.innerHTML =
            updated.effective_reset_kind === "daily"  ? '<span class="badge ok">daily</span>' :
            updated.effective_reset_kind === "weekly" ? '<span class="badge ok">weekly</span>' :
            updated.effective_reset_kind === "none"   ? '<span class="badge warn">none</span>' :
                                                        '<span class="badge muted">default</span>';
        }
        toast(`Saved ${updated.name} → ${updated.effective_reset_kind}`, "ok");
      } catch (ex) {
        toast(`Failed: ${ex.message}`, "err");
      } finally {
        select.disabled = false;
      }
    });
  });
}

// Configuration tab (master-only): every runtime-tunable knob. Categories come
// from the server registry, so a new category needs no UI change.

const CONFIG_CATEGORY_LABELS = {
  features: "Site features",
  feedback: "Feedback endpoint",
  api_rate_limits: "API rate limits",
  auth_rate_limits: "Auth flow rate limits",
  archive_rate_limits: "Archive-query rate limits",
  scope_multipliers: "Per-scope rate-limit multipliers",
  rate_limit_alerts: "Rate-limit alert digest",
  ingest_cooldown: "Ingest cooldown",
  cheater_detection: "Cheater detection",
  class_activity: "Class activity",
  trove_status: "Trove server status",
  community_feeds: "Community feeds",
  regional_access: "Regional access",
  custom_art: "Custom art",
};

async function renderConfigTab() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Runtime configuration</h2>
        <span class="muted" style="font-size:12px">master-only · changes apply within 5s</span>
      </div>
      <p class="hint">
        Tunables that don't require an env-var edit or container restart.
        Edit applies on the next request (5 s cache). Reset clears the override
        so the code default takes effect again. Settings flagged with ⚠
        require an API container restart because they're bound into the
        FastAPI dependency tree at startup.
      </p>
      <div id="config-body"><div class="loading">Loading config…</div></div>
    </div>

    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">App releases</h2>
        <span class="muted" style="font-size:12px">master-only</span>
      </div>
      <p class="hint">
        Release info (latest version, download counts, changelog) is mirrored from
        GitHub every 30 minutes, so a version you just published won't show on the
        site or reach the app's update check until the next cycle. This pulls it
        now - the same work the timer does, without restarting the API container.
      </p>
      <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
        <span style="flex:1 1 200px"><strong>Releases &amp; changelog</strong>
          <span class="muted" style="font-size:.78rem">— re-reads GitHub and upserts every release + the grouped changelog</span></span>
        <button class="btn small" id="cfg-btt-refresh" type="button">Pull from GitHub now</button>
      </div>
      <p class="hint" id="cfg-btt-result" style="margin:12px 0 0"></p>
    </div>`;
  renderConfigCard();
  wireBttRefresh();
}

// "I just published a release, show it now" - the manual trigger for the timer
// that mirrors GitHub into Mongo (app/trove/btt_releases.py).
function wireBttRefresh() {
  const btn = document.getElementById("cfg-btt-refresh");
  const out = document.getElementById("cfg-btt-result");
  if (!btn || !out) return;
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = "Pulling…";
    out.textContent = "Reading GitHub…";
    try {
      const r = await API.call("/admin/btt/refresh-releases", { method: "POST" });
      const bits = [];
      if (r.releases != null) bits.push(`${r.releases} release(s) stored`);
      if (r.changelog != null) bits.push(`${r.changelog} changelog group(s)`);
      if (r.downloads != null) bits.push(`${Number(r.downloads).toLocaleString()} total downloads`);
      const versions = Object.entries(r.latest || {})
        .map(([k, v]) => `${k} → ${v}`).join(" · ");
      out.textContent = (bits.join(", ") || "Nothing returned")
        + (versions ? `. Latest: ${versions}` : "")
        + (r.rate_limited ? " (GitHub rate-limited the commits call; changelog kept its cached groups.)" : "")
        + (r.errors && r.errors.length ? ` Problems: ${r.errors.join("; ")}` : "");
      toast(r.ok ? "Release info refreshed" : "Refreshed with problems", r.ok ? "ok" : "err");
    } catch (ex) {
      out.textContent = `Refresh failed: ${ex.message || ex}`;
      toast(ex.message || "Refresh failed", "err");
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });
}

const CONFIG_SUBTAB_KEY = "kiwi_config_subtab";
function readConfigSubtab() {
  try { return localStorage.getItem(CONFIG_SUBTAB_KEY); } catch (_) { return null; }
}
function writeConfigSubtab(v) {
  try { localStorage.setItem(CONFIG_SUBTAB_KEY, v); } catch (_) {}
}

async function renderConfigCard() {
  const bodyEl = document.getElementById("config-body");
  if (!bodyEl) return;
  let data;
  try {
    data = await API.call("/admin/config");
  } catch (ex) {
    bodyEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    return;
  }

  // Group by category - preserve server-side ordering within each.
  const byCategory = {};
  for (const item of data.items) {
    (byCategory[item.category] ||= []).push(item);
  }
  const categories = Object.keys(byCategory);
  if (!categories.length) {
    bodyEl.innerHTML = `<p class="muted">No tunables registered.</p>`;
    return;
  }
  // Pick active sub-tab: stored value if still valid, else first.
  const stored = readConfigSubtab();
  const active = (stored && categories.includes(stored)) ? stored : categories[0];

  const renderValue = (item) => {
    if (item.secret) {
      // Mask: show ●●● + the last 4 of the value if any, blank if empty.
      const v = String(item.value ?? "");
      return v ? `<span class="mono">●●● ${esc(v.slice(-4))}</span>`
               : `<span class="muted">(not set)</span>`;
    }
    if (item.value === null || item.value === undefined || item.value === "") {
      return `<span class="muted">(empty)</span>`;
    }
    return `<span class="mono">${esc(String(item.value))}</span>`;
  };

  const renderRow = (item) => {
    const stateBadge = item.is_default
      ? '<span class="badge muted">default</span>'
      : '<span class="badge ok">overridden</span>';
    return `
      <tr data-key="${esc(item.key)}">
        <td>
          <code>${esc(item.key)}</code> ${stateBadge}
          <div class="muted" style="font-size:12px;margin-top:4px;max-width:560px">${esc(item.description)}</div>
        </td>
        <td data-label="Value">${renderValue(item)}</td>
        <td class="muted" data-label="Updated" style="white-space:nowrap">${item.updated_at ? fmt(item.updated_at) : "-"}</td>
        <td class="cfg-actions" style="white-space:nowrap">
          <button class="btn small" data-act="edit">Edit</button>
          <button class="btn small" data-act="reset"${item.is_default ? " disabled" : ""}>Reset</button>
        </td>
      </tr>`;
  };

  // Sub-tab strip - one chip per category, badge with count.
  const subtabs = categories.map((cat) => {
    const label = CONFIG_CATEGORY_LABELS[cat] || cat;
    const count = byCategory[cat].length;
    const overridden = byCategory[cat].filter((i) => !i.is_default).length;
    const overrideBadge = overridden
      ? `<span class="badge ok" style="margin-left:6px">${overridden}</span>`
      : "";
    return `
      <button type="button" class="config-subtab${cat === active ? " active" : ""}"
              data-subtab="${esc(cat)}">
        ${esc(label)}
        <span class="muted" style="margin-left:8px;font-size:11px">${count}</span>
        ${overrideBadge}
      </button>`;
  }).join("");

  // Single-table body for the active sub-tab. Switching sub-tabs
  // re-renders ONLY this region, not the whole tab.
  const activeItems = byCategory[active] || [];
  const tableHtml = `
    <table class="cfg-table">
      <thead><tr><th>Setting</th><th>Value</th><th>Updated</th><th></th></tr></thead>
      <tbody>${activeItems.map(renderRow).join("")}</tbody>
    </table>`;

  bodyEl.innerHTML = `
    <div class="config-subtabs" role="tablist">${subtabs}</div>
    <div id="config-subtab-body">${tableHtml}</div>`;

  bodyEl.querySelectorAll("[data-subtab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.subtab;
      if (next === active) return;
      writeConfigSubtab(next);
      renderConfigCard();
    });
  });

  // Wire row actions on the visible sub-tab only.
  bodyEl.querySelectorAll("[data-key]").forEach((tr) => {
    const key = tr.dataset.key;
    const item = data.items.find((i) => i.key === key);
    tr.querySelector('[data-act="edit"]').addEventListener("click", () => editSetting(item));
    const rb = tr.querySelector('[data-act="reset"]');
    if (rb && !rb.disabled) rb.addEventListener("click", () => resetSetting(item));
  });
}


function editSetting(item) {
  // Type-appropriate input driven by the registry (bool→select, int/float→number,
  // string/secret→textarea).
  let inputHtml;
  if (item.type === "bool") {
    const v = String(!!item.value);
    inputHtml = `
      <select id="cfg-input" style="width:100%">
        <option value="true"${v === "true" ? " selected" : ""}>true</option>
        <option value="false"${v === "false" ? " selected" : ""}>false</option>
      </select>`;
  } else if (item.type === "int" || item.type === "float") {
    const step = item.type === "int" ? "1" : "any";
    const min = item.min_value != null ? ` min="${item.min_value}"` : "";
    const max = item.max_value != null ? ` max="${item.max_value}"` : "";
    inputHtml = `<input id="cfg-input" type="number" step="${step}"${min}${max} value="${esc(String(item.value ?? ""))}" style="width:100%">`;
  } else {
    // String (and secrets): textarea handles long values + word-wrap.
    // For secrets we DON'T pre-fill - master must paste the value in fresh,
    // which is safer than echoing it on every edit.
    const placeholder = item.secret
      ? "Paste new value (current value is hidden for security)"
      : "Value";
    const val = item.secret ? "" : esc(String(item.value ?? ""));
    inputHtml = `<textarea id="cfg-input" rows="3" placeholder="${placeholder}" style="width:100%;font-family:inherit">${val}</textarea>`;
  }
  const rangeHint = (item.min_value != null || item.max_value != null)
    ? `<p class="hint">Range: ${item.min_value ?? "–∞"} to ${item.max_value ?? "+∞"}</p>` : "";
  const defaultHint = `<p class="hint">Code default: <code>${esc(String(item.default))}</code></p>`;

  modal(
    `Edit ${item.key}`,
    `<p>${esc(item.description)}</p>${inputHtml}${rangeHint}${defaultHint}`,
    async () => {
      const raw = document.getElementById("cfg-input").value;
      let value;
      if (item.type === "bool")        value = (raw === "true");
      else if (item.type === "int")    value = parseInt(raw, 10);
      else if (item.type === "float")  value = parseFloat(raw);
      else                              value = raw;  // string
      try {
        await API.call(`/admin/config/${encodeURIComponent(item.key)}`, {
          method: "PUT", body: { value },
        });
        await renderConfigCard();
      } catch (ex) {
        alert("Save failed: " + ex.message);
      }
    },
    "Save",
  );
}


function resetSetting(item) {
  modal(
    `Reset ${item.key}?`,
    `<p>The override will be dropped and the code default (<code>${esc(String(item.default))}</code>) will take effect again within 5 seconds.</p>`,
    async () => {
      try {
        await API.call(`/admin/config/${encodeURIComponent(item.key)}`, { method: "DELETE" });
        await renderConfigCard();
      } catch (ex) {
        alert("Reset failed: " + ex.message);
      }
    },
    "Reset to default",
  );
}


async function renderAdminUser(userId, days = 30) {
  const body = document.getElementById("tab-body");
  body.innerHTML = `<div class="loading">Loading user…</div>`;
  let user, tokens, activity;
  try {
    [user, tokens, activity] = await Promise.all([
      API.call(`/admin/users/${userId}`),
      API.call(`/admin/users/${userId}/tokens`),
      API.call(`/admin/users/${userId}/activity?days=${days}`),
    ]);
  } catch (ex) { body.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; return; }

  const tokenRows = tokens.length ? tokens.map((t) => `
    <tr>
      <td>${esc(t.name)}</td>
      <td class="mono">${esc(t.prefix)}…</td>
      <td>${adminScope(t)}</td>
      <td>${t.allowed_ip_count > 0 ? `${t.allowed_ip_count} pinned <span class="muted">(hashed)</span>` : '<span class="muted">any</span>'}</td>
      <td>${t.request_count}</td>
      <td>${t.revoked ? '<span class="badge off">revoked</span>' : '<span class="badge ok">active</span>'}</td>
      <td>${t.revoked ? "" : `<button class="btn small danger" data-revoke="${t.id}">Revoke</button>`}</td>
    </tr>`).join("") : `<tr><td colspan="7" class="muted">No tokens.</td></tr>`;

  const eps = activity.by_endpoint.length ? activity.by_endpoint.map((e) => `
    <tr><td class="mono">${esc(e.method)} ${esc(e.route)}</td><td>${e.count}</td>
    <td>${e.error_count}</td><td>${e.avg_duration_ms} ms</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No requests in this window.</td></tr>`;

  body.innerHTML = `
    <button class="btn small" id="admin-back" style="margin-bottom:16px">← All users</button>
    <div class="card">
      <h2>${esc(user.email)} ${user.is_superuser ? '<span class="badge ok">admin</span>' : ""}</h2>
      <table>
        <tr><td class="muted">Status</td><td>${user.is_active ? "active" : '<span class="badge off">inactive</span>'} ·
          ${user.is_verified ? "verified" : '<span class="badge warn">unverified</span>'}</td></tr>
        <tr><td class="muted">Member since</td><td>${fmtDay(user.created_at)}</td></tr>
        <tr><td class="muted">Last login</td><td>${fmt(user.last_login_at)}</td></tr>
      </table>
      ${user.is_superuser ? "" : `<div class="row" style="margin-top:12px">
        <button class="btn small ${user.is_active ? "danger" : ""}" id="terminate-user" style="flex:0 0 auto">${user.is_active ? "Terminate access" : "Reactivate"}</button>
      </div>`}
      <div class="stat-grid" style="margin-top:14px">
        <div class="stat"><div class="n">${activity.total_requests}</div><div class="l">Requests (${days}d)</div></div>
        <div class="stat"><div class="n">${activity.error_count}</div><div class="l">Errors</div></div>
        <div class="stat"><div class="n">${activity.rate_limited}</div><div class="l">Rate-limit hits</div></div>
      </div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Tokens</h2>
        <button class="btn small danger" id="revoke-all" style="flex:0 0 auto">Revoke all</button>
      </div>
      <table>
        <thead><tr><th>Name</th><th>Prefix</th><th>Scopes</th><th>IPs</th><th>Requests</th><th>Status</th><th></th></tr></thead>
        <tbody>${tokenRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h2>Activity by endpoint</h2>
      <table>
        <thead><tr><th>Endpoint</th><th>Requests</th><th>Errors</th><th>Avg latency</th></tr></thead>
        <tbody>${eps}</tbody>
      </table>
    </div>`;

  document.getElementById("admin-back").addEventListener("click", () => renderUsers());
  document.getElementById("terminate-user")?.addEventListener("click", async () => {
    const terminating = user.is_active;
    if (terminating && !confirm(`Terminate ${user.email}? This revokes every token, ends their sessions and blocks sign-in.`)) return;
    try {
      const r = await API.call(`/admin/users/${userId}/${terminating ? "terminate" : "reactivate"}`, { method: "POST" });
      toast(terminating ? `Access terminated · ${r.revoked} token(s) revoked.` : "Account reactivated. Old tokens stay revoked.", "ok");
      renderAdminUser(userId, days);
    } catch (ex) { toast(ex.message, "err"); }
  });
  document.getElementById("revoke-all").addEventListener("click", async () => {
    if (!confirm(`Revoke ALL active tokens for ${user.email}?`)) return;
    try {
      const r = await API.call(`/admin/users/${userId}/tokens`, { method: "DELETE" });
      toast(`Revoked ${r.revoked} token(s).`, "ok"); renderAdminUser(userId, days);
    } catch (ex) { toast(ex.message, "err"); }
  });
  body.querySelectorAll("[data-revoke]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Revoke this token?")) return;
      try {
        await API.call(`/admin/tokens/${b.dataset.revoke}/revoke`, { method: "POST" });
        toast("Token revoked.", "ok"); renderAdminUser(userId, days);
      } catch (ex) { toast(ex.message, "err"); }
    }));
}

// --- Ingest tab (master-only) ---------------------------------------------
// Manual cfg replay UI for the four bot-cfg endpoints. Same data shapes the
// bot uses: leaderboards/market take the raw .cfg as a multipart `file`,
// rotations/challenge + rotations/chaos-chest take `{name}` parsed from
// QuestLog.cfg / WelcomeLog.cfg respectively.

const INGEST_KINDS = [
  {
    key: "leaderboards",
    title: "Leaderboards",
    cfg: "LeaderBot.cfg",
    description: "Replay a LeaderBot.cfg dump through /v1/leaderboards/insert. Idempotent on the anchor.",
    mode: "multipart",
    endpoint: "/v1/leaderboards/insert",
    timestampField: true,
  },
  {
    key: "market",
    title: "Market",
    cfg: "GrainusMod.cfg",
    description: "Replay a GrainusMod.cfg dump through /v1/market/insert. Listings upsert by UUID.",
    mode: "multipart",
    endpoint: "/v1/market/insert",
  },
  {
    key: "store",
    title: "Store",
    cfg: "StoreLog.cfg",
    description: "Replay a StoreLog.cfg dump through /v1/store/insert. Products upsert by code; price history appends on change.",
    mode: "multipart",
    endpoint: "/v1/store/insert",
    timestampField: true,
  },
  {
    key: "challenge",
    title: "Challenge",
    cfg: "QuestLog.cfg",
    description: "Parse the `challenge = …` line and POST {name} to /v1/rotations/challenge/insert. The server infers the 20-min window anchor from now.",
    mode: "parse-name",
    endpoint: "/v1/rotations/challenge/insert",
    parseKey: "challenge",
  },
  {
    key: "chaoschest",
    title: "Chaos Chest",
    cfg: "WelcomeLog.cfg",
    description: "Parse the `chaoschest = …` line and POST {name} to /v1/rotations/chaos-chest/insert. The server infers the weekly anchor from now.",
    mode: "parse-name",
    endpoint: "/v1/rotations/chaos-chest/insert",
    parseKey: "chaoschest",
  },
];

// --- Discord (master) ------------------------------------------------------
// Slash commands are defined server-side (app/discord/commands.py) but Discord
// only learns them via a PUT. This tab previews the local set and pushes it on
// demand so there's no CLI step. Master-only (router-level superuser dep).
async function renderDiscord() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Discord commands</h2>
      <p class="hint" style="margin:0">
        Slash commands are defined in the API code, but Discord only learns about
        them when you push them here - editing a command and redeploying does
        nothing on its own. Global pushes can take up to ~1 hour to appear in
        clients; a guild push is instant (handy while testing).
      </p>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Defined commands</h2>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="discord-cmd-list"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 6px">Push to Discord</h2>
      <p class="hint" style="margin:0 0 14px">
        Bulk-overwrites the app's registered slash commands with the set above,
        using the configured bot token. Leave the guild id blank to push globally.
      </p>
      <div class="row" style="align-items:center">
        <input type="text" id="discord-guild" placeholder="Guild id (optional · instant push)">
        <button class="btn primary" data-act="push">Push to Discord</button>
        <button class="btn" data-act="clear-guild">Clear guild commands</button>
      </div>
      <p class="hint" style="margin:10px 0 0">
        Seeing each command <strong>twice</strong> in one server? That's a leftover
        per-guild test push on top of the global commands. Put that server's id above
        and click <strong>Clear guild commands</strong> - the global set then shows alone.
      </p>
      <div id="discord-push-result" class="ingest-result"></div>
    </div>`;

  const listEl = document.getElementById("discord-cmd-list");
  async function loadCommands() {
    listEl.innerHTML = `<div class="loading">Loading…</div>`;
    try {
      const data = await API.call("/admin/discord/commands");
      listEl.innerHTML = data.count
        ? data.commands.map((c) =>
            `<div class="row" style="align-items:baseline;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)">
               <code style="flex:0 0 auto">/${esc(c.name)}</code>
               <span class="muted" style="flex:1">${esc(c.description || "")}</span>
             </div>`).join("")
        : `<p class="muted" style="margin:0">No commands defined.</p>`;
    } catch (ex) {
      listEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    }
  }
  body.querySelector('[data-act="refresh"]').addEventListener("click", loadCommands);
  loadCommands();

  const result = document.getElementById("discord-push-result");
  body.querySelector('[data-act="push"]').addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const guild = document.getElementById("discord-guild").value.trim();
    btn.disabled = true;
    result.className = "ingest-result";
    result.textContent = "Pushing…";
    try {
      const qs = guild ? `?guild_id=${encodeURIComponent(guild)}` : "";
      const data = await API.call("/admin/discord/register-commands" + qs, { method: "POST" });
      const where = data.scope === "guild" ? `to guild ${data.guild_id}` : "globally";
      const note = data.scope === "global" ? " It can take up to ~1h to appear in clients." : "";
      result.className = "ingest-result ok";
      result.textContent = `Pushed ${data.count} command(s) ${where}.${note}`;
      toast(`Pushed ${data.count} command(s) to Discord`, "ok");
      loadCommands();
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
      toast("Discord push failed", "err");
    } finally {
      btn.disabled = false;
    }
  });

  body.querySelector('[data-act="clear-guild"]').addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const guild = document.getElementById("discord-guild").value.trim();
    if (!guild) {
      result.className = "ingest-result err";
      result.textContent = "Enter the guild id to clear its commands.";
      return;
    }
    btn.disabled = true;
    result.className = "ingest-result";
    result.textContent = "Clearing…";
    try {
      const qs = `?guild_id=${encodeURIComponent(guild)}`;
      await API.call("/admin/discord/clear-guild-commands" + qs, { method: "POST" });
      result.className = "ingest-result ok";
      result.textContent = `Cleared guild-scoped commands for ${guild}. The global commands remain.`;
      toast("Cleared guild commands", "ok");
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
      toast("Clear failed", "err");
    } finally {
      btn.disabled = false;
    }
  });
}

// --- Codexes module (master) ----------------------------------------------
// The codex (parsed binfab game data) is materialized in Postgres from the update
// archive and refreshes itself: a parser-code change bumps CODEX_PARSER_VERSION
// and the next sync force-rebuilds the branch; a game update applies as a delta.
// This tab shows the state and offers a manual force-rebuild to apply a parser
// change immediately (every prefab re-parsed, UPSERTed in place - no empty window).
async function renderCodexes() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Codexes</h2>
        <select id="cdx-branch" style="max-width:160px">
          <option value="live-us">Live (live-us)</option>
          <option value="pts">PTS (pts)</option>
        </select>
      </div>
      <p class="hint" style="margin:0 0 14px">
        Parsed Trove game data materialized in Postgres. It rebuilds automatically
        when the parser version advances (after a deploy) or a game update lands.
        Force a rebuild here to apply a parser change right away instead of waiting
        for the next sync - every prefab is re-parsed and upserted in place.
      </p>
      <div id="cdx-status"><div class="loading">Loading…</div></div>
      <div class="row" style="align-items:center;margin-top:14px">
        <button class="btn primary" data-act="rebuild">Rebuild now</button>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="cdx-result" class="ingest-result"></div>
    </div>`;

  const branchSel = document.getElementById("cdx-branch");
  const statusEl = document.getElementById("cdx-status");
  const result = document.getElementById("cdx-result");
  let pollTimer = null;
  const stop = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
  const branch = () => branchSel.value;

  function renderStatus(s) {
    const rb = s.rebuild || {};
    const stale = s.parser_version < s.current_parser_version;
    const rows = [
      ["Entries", Number(s.entry_count || 0).toLocaleString()],
      ["Parser version", `${s.parser_version}${stale ? ` → ${s.current_parser_version} (rebuild pending on next sync)` : " · current"}`],
    ];
    if (rb.running) rows.push(["Rebuild", "running…"]);
    else if (rb.error) rows.push(["Last rebuild", `failed: ${rb.error}`]);
    else if (rb.counts) rows.push(["Last rebuild", `indexed ${Number(rb.counts.indexed || 0).toLocaleString()} · removed ${rb.counts.removed || 0}`]);
    paint(statusEl, rows.map(([k, v]) =>
      `<div class="row" style="gap:10px;padding:5px 0;border-bottom:1px solid var(--border)">
         <span class="muted" style="flex:0 0 130px">${esc(k)}</span><span style="flex:1">${esc(String(v))}</span></div>`).join(""));
    return !!rb.running;
  }

  async function loadStatus(quiet) {
    if (!document.body.contains(statusEl)) return stop();  // left the tab
    try {
      const s = await API.call(`/admin/codexes/status?branch=${encodeURIComponent(branch())}`);
      const running = renderStatus(s);
      if (running && !pollTimer) pollTimer = setInterval(loadStatus, 3000);
      if (!running) stop();
    } catch (ex) {
      if (quiet === true) throw ex;
      statusEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
      stop();
    }
  }

  branchSel.addEventListener("change", () => {
    result.textContent = ""; result.className = "ingest-result"; stop(); loadStatus();
  });
  body.querySelector('[data-act="refresh"]').addEventListener("click", loadStatus);

  body.querySelector('[data-act="rebuild"]').addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    result.className = "ingest-result";
    result.textContent = "Starting rebuild…";
    try {
      const data = await API.call(`/admin/codexes/rebuild?branch=${encodeURIComponent(branch())}`, { method: "POST" });
      result.className = "ingest-result ok";
      result.textContent = data.message || (data.started ? "Rebuild started." : "Rebuild already running.");
      toast(data.started ? "Codex rebuild started" : "Rebuild already running", "ok");
      loadStatus();
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
      toast("Rebuild failed to start", "err");
    } finally {
      btn.disabled = false;
    }
  });

  live(statusEl, 15, loadStatus);
  loadStatus();
}

// --- Game data (master) ------------------------------------------------------
// The decoders rebuild assets/gamedata/*.json after every live patch. A
// decoder that fails keeps serving its previous file; this tab shows which, why,
// and reruns them once fixed.

async function renderGameData() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Game data</h2>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
        <button class="btn primary" data-act="run-all">Rebuild all</button>
      </div>
      <p class="hint" style="margin:0 0 14px">
        Class stats, abilities, allies, gems, rings, PvP curves and delve modifiers are
        decoded from the game files after every live patch. When a decoder fails, the
        site keeps its previous data and the error shows here. A decoder also reruns
        by itself once a deploy changes its code, so fixing it is usually enough.
      </p>
      <div id="gd-meta"></div>
      <div id="gd-result" class="ingest-result"></div>
      <div id="gd-table"><div class="loading">Loading…</div></div>
    </div>`;

  const meta = document.getElementById("gd-meta");
  const table = document.getElementById("gd-table");
  const result = document.getElementById("gd-result");
  let pollTimer = null;
  const stop = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
  const STATE = {
    ok: ["ok", "OK"], failed: ["off", "FAILED"], interrupted: ["off", "INTERRUPTED"],
    running: ["warn", "RUNNING"], never: ["muted", "NOT RUN"],
  };
  const patch = (r) => r ? `#${r.ordinal}${r.version_tag ? ` · ${r.version_tag}` : ""}` : "—";

  function row(d) {
    const [cls, label] = STATE[d.state] || ["muted", d.state];
    const last = d.last, good = d.last_ok;
    const lastLine = last
      ? `${esc(fmt(last.started_at))} · ${esc(last.trigger)} · patch ${esc(patch(last))}${last.duration_ms != null ? ` · ${(last.duration_ms / 1000).toFixed(1)}s` : ""}`
      : "never run";
    const goodLine = good
      ? `${Number(good.entries || 0).toLocaleString()} entries from patch ${esc(patch(good))}, ${esc(fmt(good.finished_at))}`
      : "none yet";
    const error = last && last.ok === false
      ? `<div class="err-text" style="margin-top:6px">${esc(last.error || "failed")}</div>
         ${last.traceback ? `<details style="margin-top:4px"><summary class="curl-summary">Traceback</summary><pre class="mono" style="white-space:pre-wrap;max-height:320px;overflow:auto">${esc(last.traceback)}</pre></details>` : ""}
         ${/shrank/.test(last.error || "") ? `<button class="btn small" data-run="${esc(d.name)}" data-shrink="1" style="margin-top:6px">Accept smaller output</button>` : ""}`
      : "";
    return `<tr>
      <td><strong>${esc(d.title)}</strong><div class="muted mono">${esc(d.output)}</div></td>
      <td><span class="badge ${cls}">${label}</span></td>
      <td>${lastLine}${error}</td>
      <td>${goodLine}<div class="muted">serving the ${esc(d.serving)}</div></td>
      <td><button class="btn small" data-run="${esc(d.name)}" ${d.state === "running" ? "disabled" : ""}>Run</button></td>
    </tr>`;
  }

  function render(s, quiet) {
    meta.innerHTML = s.enabled
      ? `<p class="muted" style="margin:0 0 10px">Branch ${esc(s.branch)} · current patch ${esc(patch({ ordinal: s.ordinal, version_tag: s.version_tag }))}${s.running ? " · <strong>rebuilding…</strong>" : ""}</p>`
      : `<p class="err-text" style="margin:0 0 10px">GAMEDATA_DIR isn't set on this server, so nothing rebuilds and the repo copies are served.</p>`;
    paint(table, `<table>
      <thead><tr><th>Decoder</th><th>Status</th><th>Last run</th><th>Last good data</th><th></th></tr></thead>
      <tbody>${s.decoders.map(row).join("")}</tbody></table>`, quiet);
    return s.running || s.decoders.some((d) => d.state === "running");
  }

  async function load(quiet) {
    if (!document.body.contains(table)) return stop();  // left the tab
    try {
      const running = render(await API.call("/admin/gamedata"), quiet);
      if (running && !pollTimer) pollTimer = setInterval(load, 3000);
      if (!running) stop();
    } catch (ex) {
      if (quiet === true) throw ex;
      table.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
      stop();
    }
  }

  async function run(btn, name, shrink) {
    btn.disabled = true;
    result.className = "ingest-result";
    result.textContent = "Starting…";
    const q = new URLSearchParams();
    if (name) q.set("name", name);
    if (shrink) q.set("allow_shrink", "true");
    try {
      const data = await API.call(`/admin/gamedata/run?${q}`, { method: "POST" });
      result.className = "ingest-result ok";
      result.textContent = data.message;
      toast(data.started ? "Rebuild started" : "A rebuild is already running", "ok");
      setTimeout(load, 800);
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
      toast("Rebuild failed to start", "err");
    } finally {
      btn.disabled = false;
    }
  }

  body.querySelector('[data-act="refresh"]').addEventListener("click", load);
  body.querySelector('[data-act="run-all"]').addEventListener("click", (e) => run(e.currentTarget, null, false));
  table.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-run]");
    if (btn) run(btn, btn.dataset.run, btn.dataset.shrink === "1");
  });

  live(table, 15, load, true);
  load();
}

// --- Updates archive (master) ----------------------------------------------
// The archive browser can sort files by "last modified" (the version that last
// touched each file). Ingest records that per file going forward; this tab runs a
// one-off backfill so files captured before the field existed sort correctly too.
async function renderUpdatesAdmin() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Updates archive</h2>
        <select id="upa-branch" style="max-width:160px">
          <option value="live-us">Live (live-us)</option>
          <option value="pts">PTS (pts)</option>
        </select>
      </div>
      <p class="hint" style="margin:0 0 14px">
        The /updates browser can sort by <strong>Last modified</strong> — the version
        that last changed each file. New captures set this automatically. Run the
        backfill once per branch to compute it for files captured before the feature
        existed (recomputed from the change-log, safe to re-run).
      </p>
      <div id="upa-status"><div class="loading">Loading…</div></div>
      <div class="row" style="align-items:center;margin-top:14px">
        <button class="btn primary" data-act="backfill">Backfill last-modified</button>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="upa-result" class="ingest-result"></div>
    </div>`;

  const branchSel = document.getElementById("upa-branch");
  const statusEl = document.getElementById("upa-status");
  const result = document.getElementById("upa-result");
  let pollTimer = null;
  const stop = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
  const branch = () => branchSel.value;

  function renderStatus(s) {
    const bf = s.backfill || {};
    const rows = [];
    if (bf.running) rows.push(["Backfill", `running… ${Number(bf.updated || 0).toLocaleString()} files updated`]);
    else if (bf.error) rows.push(["Last backfill", `failed: ${bf.error}`]);
    else if (bf.done) rows.push(["Last backfill", `updated ${Number(bf.updated || 0).toLocaleString()} files`]);
    else rows.push(["Backfill", "not run this session"]);
    paint(statusEl, rows.map(([k, v]) =>
      `<div class="row" style="gap:10px;padding:5px 0;border-bottom:1px solid var(--border)">
         <span class="muted" style="flex:0 0 130px">${esc(k)}</span><span style="flex:1">${esc(String(v))}</span></div>`).join(""));
    return !!bf.running;
  }

  async function loadStatus(quiet) {
    if (!document.body.contains(statusEl)) return stop();  // left the tab
    try {
      const s = await API.call(`/admin/updates/backfill-modified/status?branch=${encodeURIComponent(branch())}`);
      const running = renderStatus(s);
      if (running && !pollTimer) pollTimer = setInterval(loadStatus, 3000);
      if (!running) stop();
    } catch (ex) {
      if (quiet === true) throw ex;
      statusEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
      stop();
    }
  }

  branchSel.addEventListener("change", () => {
    result.textContent = ""; result.className = "ingest-result"; stop(); loadStatus();
  });
  body.querySelector('[data-act="refresh"]').addEventListener("click", loadStatus);

  body.querySelector('[data-act="backfill"]').addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    result.className = "ingest-result";
    result.textContent = "Starting backfill…";
    try {
      const data = await API.call(`/admin/updates/backfill-modified?branch=${encodeURIComponent(branch())}`, { method: "POST" });
      result.className = "ingest-result ok";
      result.textContent = data.message || (data.started ? "Backfill started." : "Backfill already running.");
      toast(data.started ? "Backfill started" : "Backfill already running", "ok");
      loadStatus();
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
      toast("Backfill failed to start", "err");
    } finally {
      btn.disabled = false;
    }
  });

  live(statusEl, 15, loadStatus);
  loadStatus();
}

// --- Bot stats (master) ----------------------------------------------------
// Read-only view of the gateway bot's reach (servers + users it can see) and
// slash-command usage. Written by the bot (presence) + the interactions endpoint
// (per-command counts); served by GET /admin/bot/stats.
function _statBlock(label, value) {
  return `<div style="min-width:120px">
      <div style="font-size:30px;font-weight:700;line-height:1.1">${value}</div>
      <div class="muted" style="font-size:12px;margin-top:2px">${esc(label)}</div>
    </div>`;
}

async function renderBotStats() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Bot statistics</h2>
      <p class="hint" style="margin:0 0 12px">
        Live reach of the Kiwi gateway bot and how often each slash command runs.
        Presence is refreshed by the bot each minute; command counts persist in the database.
      </p>
      <button class="btn" data-act="refresh">Refresh</button>
    </div>
    <div id="botstats-body"><div class="loading">Loading…</div></div>`;

  const el = document.getElementById("botstats-body");
  const fmt = (n) => (typeof n === "number" ? n.toLocaleString() : "—");

  async function load(quiet) {
    const data = await ask(el, quiet, () => API.call("/admin/bot/stats"));
    if (!data) return;
    const when = data.updated_at ? new Date(data.updated_at).toLocaleString() : "never";
    const rows = (data.commands || []).length
      ? data.commands.map((c) =>
          `<div class="row" style="align-items:baseline;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)">
             <code style="flex:0 0 auto">/${esc(c.name)}</code>
             <span style="flex:1"></span>
             <strong>${fmt(c.count)}</strong>
           </div>`).join("")
      : `<p class="muted" style="margin:0">No commands used yet.</p>`;
    paint(el, `
      <div class="card">
        <div class="row" style="gap:32px;flex-wrap:wrap">
          ${_statBlock("Servers", fmt(data.guild_count))}
          ${_statBlock("Users it can see", fmt(data.member_count))}
          ${_statBlock("Commands used", fmt(data.total_commands))}
        </div>
        <p class="hint" style="margin:14px 0 0">Presence updated: ${esc(when)}</p>
      </div>
      <div class="card">
        <h2 style="margin:0 0 10px">Command usage</h2>
        ${rows}
      </div>`, quiet);
  }
  body.querySelector('[data-act="refresh"]').addEventListener("click", load);
  live(el, 30, load);
  load();
}


// Supporters (master): CRUD over the public credits list, exposed tokenless at
// /v1/misc/supporters.
async function renderSupporters() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Supporters</h2>
      <p class="hint" style="margin:0">
        The credits list shown on
        <a href="https://trove.aallyn.net/support" target="_blank" rel="noopener">trove.aallyn.net/support</a>
        and exposed tokenless at <code>/v1/misc/supporters</code>. Names appear in the order you add them.
      </p>
    </div>
    <div class="card">
      <div class="row" style="align-items:center">
        <input type="text" id="supporter-name" placeholder="Supporter name" autocomplete="off" spellcheck="false">
        <button class="btn primary" data-act="add">Add</button>
      </div>
      <div id="supporter-result" class="ingest-result"></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Current list</h2>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="supporter-list"><div class="loading">Loading…</div></div>
    </div>`;

  const listEl = document.getElementById("supporter-list");
  const result = document.getElementById("supporter-result");
  const input = document.getElementById("supporter-name");

  async function load() {
    listEl.innerHTML = `<div class="loading">Loading…</div>`;
    try {
      const data = await API.call("/admin/supporters");
      if (!data.count) {
        listEl.innerHTML = `<p class="muted" style="margin:0">No supporters yet — add one above.</p>`;
        return;
      }
      listEl.innerHTML = data.items.map((s) =>
        `<div class="row" style="align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)">
           <span style="flex:1;font-weight:600">${esc(s.name)}</span>
           <button class="btn small" data-remove="${esc(s.name)}">Remove</button>
         </div>`).join("");
      listEl.querySelectorAll("[data-remove]").forEach((b) =>
        b.addEventListener("click", () => remove(b.dataset.remove)));
    } catch (ex) {
      listEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    }
  }

  async function add() {
    const name = input.value.trim();
    if (!name) return;
    result.className = "ingest-result";
    result.textContent = "Adding…";
    try {
      await API.call("/admin/supporters", { method: "POST", body: { name } });
      result.className = "ingest-result ok";
      result.textContent = `Added ${name}.`;
      input.value = "";
      toast(`Added ${name}`, "ok");
      load();
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
    }
  }

  async function remove(name) {
    if (!window.confirm(`Remove "${name}" from supporters?`)) return;
    try {
      await API.call(`/admin/supporters/${encodeURIComponent(name)}`, { method: "DELETE" });
      toast(`Removed ${name}`, "ok");
      load();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  document.querySelector('[data-act="add"]').addEventListener("click", add);
  document.querySelector('[data-act="refresh"]').addEventListener("click", load);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });
  load();
}

// Admin · Market items - the bot's marketplace scan allow-list. Only items on
// this list are persisted at ingest; everything else is dropped. Stored in the
// DB (MarketInterestItem), served tokenless at /v1/misc/interest-items, and
// edited here without a redeploy. Single add/remove plus a bulk paste-replace.
async function renderMarketItems() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Market items</h2>
      <p class="hint" style="margin:0">
        The marketplace scan allow-list. The bot only persists listings for items on
        this list — everything else is dropped at ingest. Served tokenless at
        <code>/v1/misc/interest-items</code>. Edits take effect immediately, no redeploy.
      </p>
    </div>
    <div class="card">
      <div class="row" style="align-items:center">
        <input type="text" id="mi-name" placeholder="Item name (exact in-game name)" autocomplete="off" spellcheck="false">
        <button class="btn primary" data-act="add">Add</button>
      </div>
      <div id="mi-result" class="ingest-result"></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px;flex-wrap:wrap">
        <h2 style="flex:1;margin:0">Categories <span class="badge muted" id="mc-count">…</span></h2>
        <button type="button" class="btn small" data-act="mc-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 10px">
        Sidebar groups for the public <code>/market</code> page, shown as collapsible
        sections in the order below. Membership is stored by item <em>name</em>,
        separately from the allow-list — removing an item (or bulk-replacing the whole
        list) never uncategorizes it; re-add the item and it lands back in its group.
        Items in no category render under “Other”.
      </p>
      <div class="row" style="align-items:center">
        <input type="text" id="mc-name" placeholder="New category name" autocomplete="off" spellcheck="false">
        <button class="btn primary" data-act="mc-create">Create</button>
      </div>
      <div id="mc-result" class="ingest-result"></div>
      <div id="mc-list" style="margin-top:10px"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:8px;gap:10px;flex-wrap:wrap">
        <h2 style="flex:1;margin:0">Current list <span class="badge muted" id="mi-count">…</span></h2>
        <input type="search" id="mi-filter" placeholder="Filter…" autocomplete="off" spellcheck="false" style="max-width:200px;flex:0 0 auto">
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="mi-list"><div class="loading">Loading…</div></div>
    </div>
    <div class="card" style="border:1px solid rgba(248,113,113,.45)">
      <h2 style="margin:0 0 6px;color:#f87171">Bulk replace</h2>
      <p class="hint" style="margin:0 0 10px">
        Paste a full list (one item per line) to <strong>replace</strong> the entire allow-list.
        Everything currently stored is dropped, then the new list is inserted (de-duped, trimmed,
        sorted). Irreversible; an empty list is refused. Use single remove above for one-offs.
      </p>
      <textarea id="mi-bulk" rows="8" placeholder="Fresh Diamond&#10;Golden Egg&#10;…" spellcheck="false"
        style="width:100%;font-family:var(--mono,monospace);font-size:.85rem"></textarea>
      <div class="row" style="align-items:center;margin-top:10px">
        <button class="btn small" data-act="prefill" type="button">Prefill from current</button>
        <button class="btn danger" data-act="replace" type="button" style="margin-left:auto">Replace entire list</button>
      </div>
      <div id="mi-bulk-result" class="ingest-result"></div>
    </div>`;

  const listEl = document.getElementById("mi-list");
  const countEl = document.getElementById("mi-count");
  const result = document.getElementById("mi-result");
  const input = document.getElementById("mi-name");
  const filterEl = document.getElementById("mi-filter");
  const bulkEl = document.getElementById("mi-bulk");
  const bulkResult = document.getElementById("mi-bulk-result");
  const mcList = document.getElementById("mc-list");
  const mcCount = document.getElementById("mc-count");
  const mcResult = document.getElementById("mc-result");
  const mcName = document.getElementById("mc-name");
  let items = [];
  let cats = [];
  const mcOpen = new Set();   // expanded category ids (transient)
  // Same blueprint-render thumbnails the /market page shows. Cosmetic:
  // loaded best-effort after the lists; names without a resolvable codex
  // model simply render without an image (and a 404 removes itself).
  let itemImages = {};
  let imageBranch = "live-us";

  // name -> category name, for the badge on the allow-list rows.
  function catOf(name) {
    for (const c of cats) if (c.items.includes(name)) return c.name;
    return null;
  }

  function thumb(name, size) {
    const bp = itemImages[name];
    if (!bp) return "";
    const src = API_BASE + "/site/codexes/render?blueprint=" + encodeURIComponent(bp)
      + "&branch=" + encodeURIComponent(imageBranch) + "&dim=" + (size * 2);
    return `<img loading="lazy" decoding="async" alt="" src="${esc(src)}"
      style="width:${size}px;height:${size}px;image-rendering:pixelated;object-fit:contain;vertical-align:-4px;flex:0 0 auto"
      onerror="this.remove()">`;
  }

  function draw() {
    const q = filterEl.value.trim().toLowerCase();
    const rows = q ? items.filter((it) => it.name.toLowerCase().includes(q)) : items;
    countEl.textContent = q ? `${rows.length.toLocaleString()} / ${items.length.toLocaleString()}`
                            : items.length.toLocaleString();
    if (!items.length) {
      listEl.innerHTML = `<p class="muted" style="margin:0">No items yet — add one above.</p>`;
      return;
    }
    if (!rows.length) {
      listEl.innerHTML = `<p class="muted" style="margin:0">No items match “${esc(filterEl.value.trim())}”.</p>`;
      return;
    }
    listEl.innerHTML = rows.map((it) => {
      const tag = it.added_by
        ? `<span class="badge muted" title="Added by an admin on ${esc(fmtDay(it.added_at))}">admin</span>`
        : `<span class="badge muted" title="Seeded from the bundled list">seeded</span>`;
      const cat = catOf(it.name);
      const catTag = cat
        ? `<span class="badge" title="Category on the /market sidebar">${esc(cat)}</span>`
        : "";
      return `<div class="row" style="align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)">
           ${thumb(it.name, 24)}
           <span style="flex:1;font-weight:600">${esc(it.name)}</span>
           ${catTag}
           ${tag}
           <button class="btn small" data-remove="${esc(it.name)}">Remove</button>
         </div>`;
    }).join("");
    listEl.querySelectorAll("[data-remove]").forEach((b) =>
      b.addEventListener("click", () => remove(b.dataset.remove)));
  }

  async function load() {
    listEl.innerHTML = `<div class="loading">Loading…</div>`;
    try {
      const data = await API.call("/admin/market/interest-items");
      items = data.items || [];
      draw();
    } catch (ex) {
      listEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    }
  }

  async function add() {
    const name = input.value.trim();
    if (!name) return;
    result.className = "ingest-result";
    result.textContent = "Adding…";
    try {
      await API.call("/admin/market/interest-items", { method: "POST", body: { name } });
      result.className = "ingest-result ok";
      result.textContent = `Added ${name}.`;
      input.value = "";
      toast(`Added ${name}`, "ok");
      load().then(loadImages);
    } catch (ex) {
      result.className = "ingest-result err";
      result.textContent = ex.message;
    }
  }

  async function remove(name) {
    if (!window.confirm(`Remove "${name}" from the market allow-list?`)) return;
    try {
      await API.call(`/admin/market/interest-items/${encodeURIComponent(name)}`, { method: "DELETE" });
      toast(`Removed ${name}`, "ok");
      load();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  async function replace() {
    const names = bulkEl.value.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!names.length) {
      bulkResult.className = "ingest-result err";
      bulkResult.textContent = "Paste at least one item (an empty list is refused).";
      return;
    }
    if (!window.confirm(`Replace the ENTIRE allow-list with these ${names.length} line(s)? This drops all current items and cannot be undone.`)) return;
    bulkResult.className = "ingest-result";
    bulkResult.textContent = "Replacing…";
    try {
      const r = await API.call("/admin/market/interest-items", { method: "PUT", body: { items: names } });
      bulkResult.className = "ingest-result ok";
      bulkResult.textContent = `Replaced: ${r.removed.toLocaleString()} removed, ${r.added.toLocaleString()} now stored.`;
      toast("Allow-list replaced", "ok");
      load().then(loadImages);
    } catch (ex) {
      bulkResult.className = "ingest-result err";
      bulkResult.textContent = ex.message;
    }
  }

  // ── Categories - collapsible /market sidebar groups ──────────────────
  // Membership is item NAMES on the category doc (decoupled from the
  // allow-list docs), so removes / bulk replaces above never uncategorize.

  function drawCats() {
    mcCount.textContent = cats.length.toLocaleString();
    if (!cats.length) {
      mcList.innerHTML = `<p class="muted" style="margin:0">No categories yet — the /market sidebar renders one flat list. Create one above.</p>`;
      return;
    }
    const tracked = new Set(items.map((it) => it.name));
    mcList.innerHTML = cats.map((c, idx) => {
      const open = mcOpen.has(c.id);
      const inCat = new Set(c.items);
      // Per-category suggestions: allow-list items NOT already in it.
      const dlOptions = items.filter((it) => !inCat.has(it.name))
        .map((it) => `<option value="${esc(it.name)}"></option>`).join("");
      const chips = c.items.map((n) => {
        const known = tracked.has(n);
        const warnTitle = known ? "" : ` title="Not on the allow-list right now — kept so it survives allow-list edits; re-add the item to show it again"`;
        const style = `display:inline-flex;align-items:center;gap:5px${known ? "" : ";opacity:.55"}`;
        return `<span class="badge muted"${warnTitle} style="${style}">${thumb(n, 16)}${esc(n)}${known ? "" : " ⚠"}
            <a href="#" data-mc-drop="${esc(c.id)}" data-mc-item="${esc(n)}"
               style="text-decoration:none" title="Remove from category">✕</a></span>`;
      }).join(" ");
      return `<div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;margin-bottom:8px">
        <div class="row" style="align-items:center;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn small" data-mc-toggle="${esc(c.id)}"
                  title="${open ? "Collapse" : "Expand"}" aria-expanded="${open}">${open ? "▾" : "▸"}</button>
          <span style="flex:1;font-weight:600">${esc(c.name)}
            <span class="badge muted">${c.items.length.toLocaleString()}</span></span>
          <button type="button" class="btn small" data-mc-up="${esc(c.id)}" title="Move up" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="btn small" data-mc-down="${esc(c.id)}" title="Move down" ${idx === cats.length - 1 ? "disabled" : ""}>↓</button>
          <button type="button" class="btn small" data-mc-rename="${esc(c.id)}">Rename</button>
          <button type="button" class="btn small danger" data-mc-del="${esc(c.id)}">Delete</button>
        </div>
        <div ${open ? "" : "hidden"} style="margin-top:8px">
          <div class="row" style="align-items:center;gap:8px;margin-bottom:8px">
            <input type="text" list="mc-dl-${esc(c.id)}" data-mc-add-input="${esc(c.id)}"
                   placeholder="Add item by name…" autocomplete="off" spellcheck="false" style="flex:1">
            <datalist id="mc-dl-${esc(c.id)}">${dlOptions}</datalist>
            <button type="button" class="btn small primary" data-mc-add="${esc(c.id)}">Add</button>
          </div>
          <details style="margin-bottom:8px">
            <summary class="hint" style="cursor:pointer">Bulk add (one item per line)</summary>
            <textarea data-mc-bulk-input="${esc(c.id)}" rows="5" spellcheck="false"
              placeholder="Fresh Diamond&#10;Golden Egg&#10;…"
              style="width:100%;margin-top:8px;font-family:var(--mono,monospace);font-size:.85rem"></textarea>
            <div class="row" style="align-items:center;margin-top:6px">
              <span class="hint" style="flex:1">Names already in the category are skipped; names off the allow-list are kept (shown with ⚠).</span>
              <button type="button" class="btn small primary" data-mc-bulk-add="${esc(c.id)}">Add all</button>
            </div>
          </details>
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            ${chips || `<span class="muted" style="font-size:.85rem">No items yet.</span>`}
          </div>
        </div>
      </div>`;
    }).join("");

    mcList.querySelectorAll("[data-mc-toggle]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.mcToggle;
        if (mcOpen.has(id)) mcOpen.delete(id); else mcOpen.add(id);
        drawCats();
      }));
    mcList.querySelectorAll("[data-mc-up]").forEach((b) =>
      b.addEventListener("click", () => moveCat(b.dataset.mcUp, -1)));
    mcList.querySelectorAll("[data-mc-down]").forEach((b) =>
      b.addEventListener("click", () => moveCat(b.dataset.mcDown, +1)));
    mcList.querySelectorAll("[data-mc-rename]").forEach((b) =>
      b.addEventListener("click", () => renameCat(b.dataset.mcRename)));
    mcList.querySelectorAll("[data-mc-del]").forEach((b) =>
      b.addEventListener("click", () => deleteCat(b.dataset.mcDel)));
    mcList.querySelectorAll("[data-mc-add]").forEach((b) =>
      b.addEventListener("click", () => addCatItem(b.dataset.mcAdd)));
    mcList.querySelectorAll("[data-mc-bulk-add]").forEach((b) =>
      b.addEventListener("click", () => bulkAddCatItems(b.dataset.mcBulkAdd)));
    mcList.querySelectorAll("[data-mc-add-input]").forEach((inp) =>
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); addCatItem(inp.dataset.mcAddInput); }
      }));
    mcList.querySelectorAll("[data-mc-drop]").forEach((a) =>
      a.addEventListener("click", (e) => {
        e.preventDefault();
        dropCatItem(a.dataset.mcDrop, a.dataset.mcItem);
      }));
  }

  async function loadCats() {
    try {
      const data = await API.call("/admin/market/categories");
      cats = data.categories || [];
      drawCats();
      draw();   // refresh the category badges on the allow-list rows
    } catch (ex) {
      mcList.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    }
  }

  // Thumbnail map - the same /market-page renderer (item name -> codex
  // blueprint, drawn by /site/codexes/render). Cosmetic, so a failure just
  // leaves the lists image-less.
  async function loadImages() {
    try {
      const data = await API.call("/admin/market/item-images");
      itemImages = data.images || {};
      if (data.branch) imageBranch = data.branch;
      draw();
      drawCats();
    } catch (_) { /* thumbnails are decoration - never block the tab */ }
  }

  async function createCat() {
    const name = mcName.value.trim();
    if (!name) return;
    mcResult.className = "ingest-result";
    mcResult.textContent = "Creating…";
    try {
      const c = await API.call("/admin/market/categories", { method: "POST", body: { name } });
      mcResult.className = "ingest-result ok";
      mcResult.textContent = `Created ${name}.`;
      mcName.value = "";
      mcOpen.add(c.id);
      toast(`Created ${name}`, "ok");
      loadCats();
    } catch (ex) {
      mcResult.className = "ingest-result err";
      mcResult.textContent = ex.message;
    }
  }

  async function renameCat(id) {
    const c = cats.find((x) => x.id === id);
    if (!c) return;
    const name = window.prompt("New name for this category:", c.name);
    if (!name || !name.trim() || name.trim() === c.name) return;
    try {
      await API.call(`/admin/market/categories/${encodeURIComponent(id)}`,
        { method: "PATCH", body: { name: name.trim() } });
      toast("Renamed", "ok");
      loadCats();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  async function deleteCat(id) {
    const c = cats.find((x) => x.id === id);
    if (!c) return;
    if (!window.confirm(`Delete category "${c.name}"? Its ${c.items.length} item(s) just become uncategorized ("Other") — the items themselves are untouched.`)) return;
    try {
      await API.call(`/admin/market/categories/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast(`Deleted ${c.name}`, "ok");
      loadCats();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  async function moveCat(id, dir) {
    const idx = cats.findIndex((x) => x.id === id);
    const to = idx + dir;
    if (idx < 0 || to < 0 || to >= cats.length) return;
    const order = cats.map((x) => x.id);
    [order[idx], order[to]] = [order[to], order[idx]];
    try {
      await API.call("/admin/market/categories/order", { method: "PUT", body: { ids: order } });
      loadCats();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  async function addCatItem(id) {
    const inp = mcList.querySelector(`[data-mc-add-input="${CSS.escape(id)}"]`);
    const c = cats.find((x) => x.id === id);
    if (!inp || !c) return;
    const name = inp.value.trim();
    if (!name) return;
    if (c.items.includes(name)) { toast("Already in this category", "err"); return; }
    try {
      await API.call(`/admin/market/categories/${encodeURIComponent(id)}`,
        { method: "PATCH", body: { items: c.items.concat([name]) } });
      inp.value = "";
      loadCats();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  async function bulkAddCatItems(id) {
    const ta = mcList.querySelector(`[data-mc-bulk-input="${CSS.escape(id)}"]`);
    const c = cats.find((x) => x.id === id);
    if (!ta || !c) return;
    const pasted = [...new Set(ta.value.split("\n").map((s) => s.trim()).filter(Boolean))];
    if (!pasted.length) { toast("Paste at least one item name", "err"); return; }
    const inCat = new Set(c.items);
    const fresh = pasted.filter((n) => !inCat.has(n));
    if (!fresh.length) { toast("All of those are already in this category", "err"); return; }
    try {
      await API.call(`/admin/market/categories/${encodeURIComponent(id)}`,
        { method: "PATCH", body: { items: c.items.concat(fresh) } });
      const skipped = pasted.length - fresh.length;
      const note = skipped ? ", " + skipped + " duplicate(s) skipped" : "";
      toast("Added " + fresh.length + " item(s)" + note, "ok");
      loadCats();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  async function dropCatItem(id, name) {
    const c = cats.find((x) => x.id === id);
    if (!c) return;
    try {
      await API.call(`/admin/market/categories/${encodeURIComponent(id)}`,
        { method: "PATCH", body: { items: c.items.filter((n) => n !== name) } });
      loadCats();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  document.querySelector('[data-act="add"]').addEventListener("click", add);
  document.querySelector('[data-act="refresh"]').addEventListener("click", load);
  document.querySelector('[data-act="replace"]').addEventListener("click", replace);
  document.querySelector('[data-act="prefill"]').addEventListener("click", () => {
    bulkEl.value = items.map((it) => it.name).join("\n");
  });
  document.querySelector('[data-act="mc-create"]').addEventListener("click", createCat);
  document.querySelector('[data-act="mc-refresh"]').addEventListener("click", loadCats);
  mcName.addEventListener("keydown", (e) => { if (e.key === "Enter") createCat(); });
  filterEl.addEventListener("input", draw);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });
  load().then(loadCats).then(loadImages);
}

async function renderClaims() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Trove name claims</h2>
      <p class="hint" style="margin:0">
        Players claim an in-game name on the
        <a href="https://trove.aallyn.net/dashboard" target="_blank" rel="noopener">User Dashboard</a>.
        Verification is <strong>manual</strong> — approve a claim here to mark it verified,
        or reject it to release the name. There is no automatic ownership check.
      </p>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:14px">
        <h2 style="flex:1;margin:0">Pending claims</h2>
        <label class="row" style="gap:6px;align-items:center;font-size:.85rem;margin:0">
          <input type="checkbox" id="claims-show-all"> Show all
        </label>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="claims-list"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">Username change requests</h2>
        <button type="button" class="btn small" data-act="uname-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 8px">Users request to change their frozen <strong>Trove username</strong>
        (their mod handle). <strong>Approve</strong> renames the account + re-homes their mod/modpack URLs;
        <strong>Reject</strong> asks for a reason shown to the user.</p>
      <div id="uname-list"><div class="loading">Loading…</div></div>
    </div>`;

  const listEl = document.getElementById("claims-list");
  const showAll = document.getElementById("claims-show-all");

  async function load(quiet) {
    const data = await ask(listEl, quiet, () => API.call(`/admin/site-claims?pending_only=${showAll.checked ? "false" : "true"}`));
    if (!data) return;
    const rows = data.items.map((c) => {
      const when = c.claimed_at ? new Date(c.claimed_at).toLocaleString() : "—";
      const status = c.claim_verified
        ? `<span style="color:#5dd078;font-size:.74rem;font-weight:700">✓ verified</span>`
        : `<span style="color:#f9c74f;font-size:.74rem;font-weight:700">pending</span>`;
      const actions = c.claim_verified
        ? `<button class="btn small" data-reject="${esc(c.user_id)}">Release</button>`
        : `<button class="btn small primary" data-approve="${esc(c.user_id)}">Approve</button>
           <button class="btn small" data-reject="${esc(c.user_id)}">Reject</button>`;
      return `<div class="row" style="align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
          <div style="flex:1;min-width:0">
            <div style="font-weight:600">${esc(c.claimed_trove_display || c.claimed_trove_name || "—")} &nbsp;${status}</div>
            <div class="muted" style="font-size:.8rem">${esc(c.display_name || c.username)} · claimed ${esc(when)}</div>
          </div>
          ${actions}
        </div>`;
    }).join("");
    if (!paint(listEl, rows || `<p class="muted" style="margin:0">No ${showAll.checked ? "" : "pending "}claims.</p>`, quiet)) return;
    listEl.querySelectorAll("[data-approve]").forEach((b) =>
      b.addEventListener("click", () => act(b.dataset.approve, "approve")));
    listEl.querySelectorAll("[data-reject]").forEach((b) =>
      b.addEventListener("click", () => act(b.dataset.reject, "reject")));
  }

  async function act(userId, kind) {
    if (kind === "reject" && !window.confirm("Reject this claim and release the name?")) return;
    try {
      await API.call(`/admin/site-claims/${encodeURIComponent(userId)}/${kind}`, { method: "POST" });
      toast(kind === "approve" ? "Claim approved" : "Claim released", "ok");
      load();
    } catch (ex) {
      toast(ex.message, "err");
    }
  }

  // ── Username change requests ──
  async function loadUnames(quiet) {
    const el = document.getElementById("uname-list");
    const data = await ask(el, quiet, () => API.call("/admin/username-requests?status=pending"));
    if (!data) return;
    const rows = (data.items || []).map((r) => {
      const when = r.created_at ? new Date(r.created_at).toLocaleString() : "—";
      return `<div class="row" style="align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
          <div style="flex:1;min-width:0">
            <div style="font-weight:600"><code>${esc(r.current_username)}</code> → <code>${esc(r.requested_username)}</code></div>
            <div class="muted" style="font-size:.8rem">requested ${esc(when)}</div>
          </div>
          <button class="btn small primary" data-uname-approve="${esc(r.id)}">Approve</button>
          <button class="btn small" data-uname-reject="${esc(r.id)}">Reject</button>
        </div>`;
    }).join("");
    if (!paint(el, rows || `<p class="muted" style="margin:0">No pending requests.</p>`, quiet)) return;
    el.querySelectorAll("[data-uname-approve]").forEach((b) =>
      b.addEventListener("click", () => unameAct(b.dataset.unameApprove, "approve")));
    el.querySelectorAll("[data-uname-reject]").forEach((b) =>
      b.addEventListener("click", () => unameAct(b.dataset.unameReject, "reject")));
  }
  async function unameAct(id, kind) {
    let reason = "";
    if (kind === "reject") {
      reason = window.prompt("Reason for denying this username change (shown to the user):", "");
      if (reason === null) return;
    }
    try {
      await API.call(`/admin/username-requests/${encodeURIComponent(id)}/${kind}`,
        kind === "reject" ? { method: "POST", body: { reason } } : { method: "POST" });
      toast(kind === "approve" ? "Username changed" : "Request rejected", "ok");
      loadUnames();
    } catch (ex) { toast(ex.message, "err"); }
  }

  document.querySelector('[data-act="refresh"]').addEventListener("click", load);
  document.querySelector('[data-act="uname-refresh"]').addEventListener("click", loadUnames);
  showAll.addEventListener("change", load);
  live(listEl, 20, load, true);
  live(document.getElementById("uname-list"), 20, loadUnames, true);
  load();
  loadUnames();
}

// Asks for the reason a moderator is removing something; the owner sees it on the
// content page (and by email if they opted in). Resolves true once it's taken down.
function openTakedown(kind, label, path) {
  return new Promise((resolve) => {
    const overlay = modal(`Take down ${kind}`, `
      <p class="hint" style="margin:0 0 10px"><strong>${esc(label)}</strong> will disappear from public view.
        The owner can still open it and will see this reason, plus how to appeal.</p>
      <label for="takedown-reason">Reason shown to the owner</label>
      <textarea id="takedown-reason" rows="4" maxlength="2000" required
        placeholder="e.g. Contains assets copied from another creator's mod without permission."></textarea>`,
      async (ov) => {
        const reason = ov.querySelector("#takedown-reason").value.trim();
        if (reason.length < 3) throw new Error("Give the owner a reason.");
        await API.call(path, { method: "POST", body: { reason } });
        toast(`${kind[0].toUpperCase()}${kind.slice(1)} taken down`, "ok");
        resolve(true);
      }, "Take down");
    new MutationObserver((_, obs) => {
      if (!overlay.isConnected) { obs.disconnect(); resolve(false); }
    }).observe(document.body, { childList: true });
  });
}

// Mods hub moderation (master). "Take down" drops the project from all public
// listings + detail reads (the owner still sees it, flagged); "Restore" reverses
// it. Backed by /admin/mods/* (see app/admin/router.py).

async function renderModsModeration() {
  const body = document.getElementById("tab-body");
  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Mods hub moderation</h2>
      <p class="hint" style="margin:0">
        Reports filed against shared mods on the
        <a href="https://trove.aallyn.net/mods" target="_blank" rel="noopener">Mods Hub</a>.
        <strong>Take down</strong> hides a project from all public listings and detail reads
        (the owner still sees it, flagged); <strong>Restore</strong> reverses it.
      </p>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:14px">
        <h2 style="flex:1;margin:0">Open reports</h2>
        <label class="row" style="gap:6px;align-items:center;font-size:.85rem;margin:0">
          <input type="checkbox" id="mods-show-resolved"> Show resolved
        </label>
        <button type="button" class="btn small" data-act="refresh">Refresh</button>
      </div>
      <div id="mods-reports"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">All projects</h2>
        <input type="text" id="mods-q" placeholder="Search title/tags" style="flex:1">
        <input type="text" id="mods-owner" placeholder="Owner" style="width:130px">
        <select id="mods-vis" style="width:120px">
          <option value="">Any visibility</option>
          <option value="public">Public</option>
          <option value="unlisted">Unlisted</option>
          <option value="draft">Draft</option>
        </select>
        <select id="mods-sort" style="width:150px">
          <option value="updated">Recently updated</option>
          <option value="created">Newest</option>
          <option value="popularity">Most popular</option>
          <option value="downloads">Most downloads</option>
          <option value="stars">Most stars</option>
          <option value="size">Largest on disk</option>
        </select>
        <button type="button" class="btn small" data-act="search">Search</button>
      </div>
      <div id="mods-projects"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">Stray mod import</h2>
        <button type="button" class="btn small" data-act="stray-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 10px">Import <strong>stray</strong> (unclaimed) mods.
        <strong>Bulk import</strong> brings everything in, visible; <strong>Resync</strong> refreshes download
        counts + changed files and queues any newly-found mods for approval below.</p>
      <div id="stray-state" class="muted" style="font-size:.85rem;margin-bottom:8px">Loading…</div>
      <div class="row" style="gap:8px">
        <button type="button" class="btn small" data-act="stray-import">Bulk import</button>
        <button type="button" class="btn small" data-act="stray-resync">Resync</button>
        <button type="button" class="btn small" data-act="stray-author">Import one author…</button>
      </div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">Stray mods</h2>
        <input type="text" id="stray-q" placeholder="Search title/author" style="flex:1">
        <select id="stray-status" style="width:160px">
          <option value="approved">Approved</option>
          <option value="pending">Pending approval</option>
          <option value="rejected">Rejected</option>
          <option value="">All unclaimed</option>
        </select>
        <button type="button" class="btn small" data-act="stray-pending-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 8px">Imported, unclaimed mods. Tick rows to <strong>assign many at once</strong> to a user by their ID, or use the per-row actions. Pending mods also show Approve / Reject.</p>
      <div id="stray-pending"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">Mod claims</h2>
        <button type="button" class="btn small" data-act="claims-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 8px">Users requesting to claim a stray mod. <strong>Approve</strong> hands the mod over (it becomes their regular mod).</p>
      <div id="mod-claims"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">Modpacks</h2>
        <input type="text" id="modpacks-q" placeholder="Search title/tags" style="flex:1">
        <input type="text" id="modpacks-owner" placeholder="Owner" style="width:130px">
        <select id="modpacks-vis" style="width:120px">
          <option value="">Any visibility</option>
          <option value="public">Public</option>
          <option value="unlisted">Unlisted</option>
          <option value="draft">Draft</option>
        </select>
        <button type="button" class="btn small" data-act="modpacks-search">Search</button>
      </div>
      <p class="hint" style="margin:0 0 8px">User-curated bundles of mods. <strong>Take down</strong> hides one from public view; <strong>Delete</strong> removes it.</p>
      <div id="modpacks-list"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">Embeddable viewer</h2>
        <button type="button" class="btn small" data-act="embed-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 10px">Mods a partner site has open for preview right now
        (<code>/v1/embed/tmod</code>). Uploads are never written to disk - they sit in Redis for
        <code>embed.upload_ttl_minutes</code> and expire on their own, so there is nothing to clean
        up and this drops to zero by itself. Who may embed is <code>embed.allowed_origins</code>,
        both in Configuration.</p>
      <div id="embed-uploads" class="muted" style="font-size:.85rem">Loading…</div>
    </div>
    <div class="card">
      <div class="row" style="align-items:center;margin-bottom:6px;gap:10px">
        <h2 style="flex:1;margin:0">BTT mod blocklist</h2>
        <button type="button" class="btn small" data-act="bttbl-refresh">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 10px">Mods BetterTroveTools hides from its external mod catalog tab: the list,
        installs, update checks and links. Ids are the catalog's own, not Mods Hub ids; hashes are md5. Mods taken
        down here are hidden by their hashes automatically. Steam Workshop item ids, and every item by a listed
        Workshop author, are unsubscribed from and deleted wherever they are installed.</p>
      <form id="bttbl-form" class="row" style="gap:8px;align-items:flex-start;flex-wrap:wrap;margin-bottom:10px">
        <select id="bttbl-kind" aria-label="Entry type" style="width:150px">
          <option value="author">Author id</option>
          <option value="mod">Mod id</option>
          <option value="hash">File hash (md5)</option>
          <option value="workshop">Steam Workshop item id</option>
          <option value="workshop_author">Steam Workshop author (SteamID64)</option>
        </select>
        <textarea id="bttbl-values" rows="1" aria-label="Values" spellcheck="false"
          placeholder="One or more, separated by commas or new lines"
          style="flex:2 1 260px;font-family:var(--mono,monospace);font-size:.85rem"></textarea>
        <input type="text" id="bttbl-note" aria-label="Note" placeholder="Note (optional)" maxlength="500" style="flex:1 1 160px">
        <button type="submit" class="btn small">Add</button>
      </form>
      <div id="bttbl-list"><div class="loading">Loading…</div></div>
    </div>`;

  const listEl = document.getElementById("mods-reports");
  const showResolved = document.getElementById("mods-show-resolved");
  const projEl = document.getElementById("mods-projects");

  async function load(quiet) {
    const data = await ask(listEl, quiet, () => API.call(`/admin/mods/reports?resolved=${showResolved.checked ? "true" : "false"}`));
    if (!data) return;
    const rows = (data.items || []).map((r) => {
      const when = r.created_at ? new Date(r.created_at).toLocaleString() : "—";
      const label = r.target_label || r.target_url;
      return `<div class="row" style="align-items:flex-start;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
          <div style="flex:1;min-width:0">
            <div style="font-weight:600">
              <span class="badge muted">${esc(r.target_type)}</span>
              <a href="https://trove.aallyn.net${esc(r.target_url)}" target="_blank" rel="noopener">${esc(label)}</a>
              ${r.resolved ? '<span style="color:#5dd078;font-size:.74rem;font-weight:700">· resolved</span>' : ''}
            </div>
            <div class="muted" style="font-size:.8rem">${esc(r.target_url)} · ${esc(when)}</div>
            <div style="font-size:.86rem;margin-top:3px">${esc(r.reason)}</div>
          </div>
          <div class="row" style="gap:6px;flex:0 0 auto">
            ${r.resolved ? "" : `<button class="btn small" data-dismiss="${esc(r.id)}" data-label="${esc(label)}">Dismiss</button>`}
            ${r.resolved ? "" : `<button class="btn small danger" data-takedown="${esc(r.target_id)}" data-kind="${esc(r.target_type)}" data-label="${esc(label)}">Take down</button>`}
          </div>
        </div>`;
    }).join("");
    if (!paint(listEl, rows || `<p class="muted" style="margin:0">No ${showResolved.checked ? "resolved " : "open "}reports.</p>`, quiet)) return;
    listEl.querySelectorAll("[data-takedown]").forEach((b) =>
      b.addEventListener("click", () => takedown(b.dataset.takedown, b.dataset.label, b.dataset.kind)));
    listEl.querySelectorAll("[data-dismiss]").forEach((b) =>
      b.addEventListener("click", () => dismissReport(b.dataset.dismiss, b.dataset.label)));
  }

  async function dismissReport(reportId, label = "") {
    if (!window.confirm(`Dismiss the report against "${label || reportId}"? The mod stays up; the report is marked resolved.`)) return;
    try {
      await API.call(`/admin/mods/reports/${encodeURIComponent(reportId)}/dismiss`, { method: "POST" });
      toast("Report dismissed", "ok");
      load();
    } catch (ex) { toast(ex.message, "err"); }
  }

  const TAKEDOWN_PATHS = {
    mod: (id) => `/admin/mods/projects/${encodeURIComponent(id)}/takedown`,
    modpack: (id) => `/admin/modpacks/${encodeURIComponent(id)}/takedown`,
    profile: (id) => `/admin/mods/profiles/${encodeURIComponent(id)}/takedown`,
  };

  async function takedown(id, label = "", kind = "mod") {
    if (await openTakedown(kind, label || id, TAKEDOWN_PATHS[kind](id))) load();
  }

  async function restore(id) {
    try {
      await API.call(`/admin/mods/projects/${encodeURIComponent(id)}/restore`, { method: "POST" });
      toast("Mod restored", "ok");
      load();
    } catch (ex) { toast(ex.message, "err"); }
  }

  async function loadProjects() {
    projEl.innerHTML = `<div class="loading">Loading…</div>`;
    const params = new URLSearchParams();
    const q = document.getElementById("mods-q").value.trim();
    const owner = document.getElementById("mods-owner").value.trim();
    const vis = document.getElementById("mods-vis").value;
    const sort = document.getElementById("mods-sort").value;
    if (q) params.set("q", q);
    if (owner) params.set("owner", owner);
    if (vis) params.set("visibility", vis);
    if (sort) params.set("sort", sort);
    try {
      const data = await API.call(`/admin/mods/projects?${params.toString()}`);
      if (!data.items || !data.items.length) {
        projEl.innerHTML = `<p class="muted" style="margin:0">No projects.</p>`;
        return;
      }
      projEl.innerHTML = `<p class="muted" style="margin:0 0 6px;font-size:.8rem">${data.total} total</p>` +
        data.items.map((p) => {
          const flags = `<span class="badge muted">${esc(p.visibility)}</span>` +
            (p.taken_down ? ' <span class="badge warn">taken down</span>' : '');
          const tdBtn = p.taken_down
            ? `<button class="btn small" data-restore="${esc(p.id)}">Restore</button>`
            : `<button class="btn small" data-takedown="${esc(p.id)}" data-label="${esc(p.slug)}">Take down</button>`;
          const assignBtn = p.is_stray
            ? `<button class="btn small" data-assign="${esc(p.id)}" data-label="${esc(p.title)}">Assign…</button>` : "";
          return `<div class="row" style="align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
              <div style="flex:1;min-width:0">
                <div style="font-weight:600">
                  <a href="https://trove.aallyn.net/mods/${encodeURIComponent(p.handle || "")}/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">${esc(p.title)}</a> ${flags}
                </div>
                <div class="muted" style="font-size:.8rem">${esc(p.handle || "?")}/${esc(p.slug)} · by ${esc(p.owner_username)} · ${Number(p.download_count || 0)} downloads · ${Number(p.star_count || 0)}★ · ${formatBytes(Number(p.size_bytes || 0))} · updated ${fmtDay(p.updated_at)}</div>
              </div>
              ${assignBtn}
              ${tdBtn}
              <button class="btn small danger" data-delete="${esc(p.id)}" data-label="${esc(p.slug)}">Delete</button>
            </div>`;
        }).join("");
      projEl.querySelectorAll("[data-assign]").forEach((b) =>
        b.addEventListener("click", () => assignStray([b.dataset.assign], b.dataset.label)));
      projEl.querySelectorAll("[data-takedown]").forEach((b) =>
        b.addEventListener("click", () => takedown(b.dataset.takedown, b.dataset.label).then(loadProjects)));
      projEl.querySelectorAll("[data-restore]").forEach((b) =>
        b.addEventListener("click", () => restore(b.dataset.restore).then(loadProjects)));
      projEl.querySelectorAll("[data-delete]").forEach((b) =>
        b.addEventListener("click", () => deleteProject(b.dataset.delete, b.dataset.label)));
    } catch (ex) {
      projEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    }
  }

  async function deleteProject(id, label = "") {
    if (!window.confirm(`Permanently delete "${label || id}"? This removes its branches, commits and releases.`)) return;
    try {
      await API.call(`/admin/mods/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast("Project deleted", "ok");
      loadProjects();
    } catch (ex) { toast(ex.message, "err"); }
  }

  // ── Stray (imported) mods: catalog import + approval queue + claims ──
  async function loadStrayState(quiet) {
    const el = document.getElementById("stray-state");
    try {
      const s = await API.call("/admin/mods/stray/import");
      const counts = `${s.processed}/${s.total} (imported ${s.imported}, updated ${s.updated}, pending ${s.pending_added}, failed ${s.failed})`;
      if (s.running) el.innerHTML = `<strong>Running…</strong> ${esc(s.phase)} · ${counts}`;
      else if (s.phase === "done") el.innerHTML = `Last run: done · ${counts}`;
      else if (s.phase === "error") el.innerHTML = `<span class="err-text">Last run errored: ${esc(s.last_error || "")}</span>`;
      else el.textContent = "Idle — no import run yet.";
    } catch (ex) {
      if (quiet === true) throw ex;
      el.innerHTML = `<span class="err-text">${esc(ex.message)}</span>`;
    }
  }
  async function startImport(resync) {
    const msg = resync ? "Resync stray mods now?"
      : "Bulk-import all stray mods now? This mirrors every mod file and may take a while.";
    if (!window.confirm(msg)) return;
    try {
      const r = await API.call(`/admin/mods/stray/import?resync=${resync ? "true" : "false"}`, { method: "POST" });
      toast(r.started ? "Import started" : (r.reason || "Already running"), r.started ? "ok" : "err");
      loadStrayState();
    } catch (ex) { toast(ex.message, "err"); }
  }
  async function startAuthorImport() {
    const author = (window.prompt("Source author ID (the number in their user= profile link):") || "").trim();
    if (!author) return;
    const owner = (window.prompt("Hand their mods to User ID (blank = leave them stray):") || "").trim();
    const params = new URLSearchParams({ author_id: author });
    if (owner) params.set("owner_id", owner);
    try {
      const r = await API.call(`/admin/mods/stray/import?${params.toString()}`, { method: "POST" });
      toast(r.started ? "Author import started" : (r.reason || "Already running"), r.started ? "ok" : "err");
      loadStrayState();
    } catch (ex) { toast(ex.message, "err"); }
  }
  async function loadPending(quiet) {
    const el = document.getElementById("stray-pending");
    const statusEl = document.getElementById("stray-status");
    const status = statusEl ? statusEl.value : "approved";   // "" = all unclaimed
    const q = (document.getElementById("stray-q") || {}).value.trim();
    const label = status || "unclaimed";
    const params = new URLSearchParams({ status, limit: "200" });
    if (q) params.set("q", q);
    const data = await ask(el, quiet, () => API.call(`/admin/mods/stray?${params.toString()}`));
    if (!data) return;
    if (!data.items || !data.items.length) {
      paint(el, `<p class="muted" style="margin:0">No ${esc(label)} stray mods${q ? " matching your search" : ""}.</p>`, quiet);
      return;
    }
    if (!paint(el, `
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px;flex-wrap:wrap">
        <label class="chk" style="margin:0;font-size:.82rem;flex:0 0 auto"><input type="checkbox" id="stray-all"> Select all</label>
        <span class="muted" style="font-size:.8rem;flex:1">${data.total} ${esc(label)}${data.total > data.items.length ? ` · showing ${data.items.length}` : ""}</span>
        <button type="button" class="btn small" id="stray-bulk-assign" disabled>Assign selected…</button>
      </div>` + data.items.map((p) => `
      <div style="display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
        <input type="checkbox" class="stray-pick" style="width:auto;flex:0 0 auto;margin:0" data-id="${esc(p.id)}" data-label="${esc(p.title)}">
        <div style="flex:1;min-width:0">
          <div style="font-weight:600"><a href="https://trove.aallyn.net/mods/stray/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">${esc(p.title)}</a>
            ${p.stray_status && p.stray_status !== status ? `<span class="badge muted" style="font-size:.7rem">${esc(p.stray_status)}</span>` : ""}</div>
          <div class="muted" style="font-size:.8rem">by ${esc(p.author || "?")} · ${Number(p.download_count || 0)} downloads</div>
        </div>
        <button class="btn small" data-assign="${esc(p.id)}" data-label="${esc(p.title)}">Assign…</button>
        ${p.stray_status === "pending" ? `<button class="btn small" data-approve="${esc(p.id)}">Approve</button>
        <button class="btn small danger" data-reject="${esc(p.id)}">Reject</button>` : ""}
      </div>`).join(""), quiet)) return;
    const picks = () => Array.from(el.querySelectorAll(".stray-pick:checked")).map((c) => c.dataset.id);
    const bulkBtn = document.getElementById("stray-bulk-assign");
    const syncBulk = () => { const n = picks().length; bulkBtn.disabled = !n; bulkBtn.textContent = n ? `Assign ${n} selected…` : "Assign selected…"; };
    el.querySelectorAll(".stray-pick").forEach((c) => c.addEventListener("change", syncBulk));
    document.getElementById("stray-all").addEventListener("change", (e) => {
      el.querySelectorAll(".stray-pick").forEach((c) => { c.checked = e.target.checked; });
      syncBulk();
    });
    bulkBtn.addEventListener("click", () => { const ids = picks(); if (ids.length) assignStray(ids); });
    el.querySelectorAll("[data-approve]").forEach((b) => b.addEventListener("click", () => strayAction(b.dataset.approve, "approve")));
    el.querySelectorAll("[data-reject]").forEach((b) => b.addEventListener("click", () => strayAction(b.dataset.reject, "reject")));
    el.querySelectorAll("[data-assign]").forEach((b) => b.addEventListener("click", () => assignStray([b.dataset.assign], b.dataset.label)));
  }
  async function strayAction(id, action) {
    try {
      await API.call(`/admin/mods/stray/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      toast(action === "approve" ? "Approved" : "Rejected", "ok");
      loadPending();
    } catch (ex) { toast(ex.message, "err"); }
  }
  // Proactively hand one or more stray mods to a known modder by User ID - no claim
  // request. `ids` is an array of project ids; one entry = single assign.
  function assignStray(ids, label = "") {
    const many = ids.length > 1;
    const what = many ? `${ids.length} selected mods` : esc(label || ids[0]);
    modal(many ? "Assign mods to a user" : "Assign mod to a user", `
      <p class="hint">Hand <b>${what}</b> directly to a user by their database <b>User ID</b>. They stop being stray
        and become that user's mods (re-homed to <span class="mono">/mods/&lt;username&gt;/…</span>). No claim request.</p>
      <label>User ID</label>
      <input id="assign-uid" maxlength="32" autocomplete="off" placeholder="e.g. 6612ab9f…">
      <p class="field-help">The SiteUser database id — copy it from the <b>Dashboard users</b> tab (open a user → User ID).</p>
    `, async () => {
      const userId = document.getElementById("assign-uid").value.trim();
      if (!userId) throw new Error("Enter a User ID.");
      const res = await API.call(`/admin/mods/stray/assign`,
        { method: "POST", body: { user_id: userId, project_ids: ids } });
      const n = (res.assigned || []).length;
      const failed = (res.errors || []).length;
      const suffix = failed ? ` (${failed} skipped)` : "";
      toast(n ? `Assigned ${n} mod${n === 1 ? "" : "s"} to @${res.owner_handle}${suffix}`
              : `Nothing assigned${suffix}`, n ? "ok" : "err");
      loadPending(); loadProjects();
    }, "Assign");
  }
  async function loadClaims(quiet) {
    const el = document.getElementById("mod-claims");
    const data = await ask(el, quiet, () => API.call("/admin/mods/claims?status=pending"));
    if (!data) return;
    const rows = (data.items || []).map((c) => {
      const when = c.created_at ? new Date(c.created_at).toLocaleString() : "—";
      return `<div class="row" style="align-items:flex-start;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
          <div style="flex:1;min-width:0">
            <div style="font-weight:600">${esc(c.project_title || c.project_slug)}</div>
            <div class="muted" style="font-size:.8rem">claimed by ${esc(c.claimant_username)} · ${esc(when)}</div>
            ${c.message ? `<div style="font-size:.85rem;margin-top:3px">${esc(c.message)}</div>` : ""}
          </div>
          <button class="btn small" data-claim-approve="${esc(c.id)}">Approve</button>
          <button class="btn small danger" data-claim-reject="${esc(c.id)}">Reject</button>
        </div>`;
    }).join("");
    if (!paint(el, rows || `<p class="muted" style="margin:0">No pending claims.</p>`, quiet)) return;
    el.querySelectorAll("[data-claim-approve]").forEach((b) => b.addEventListener("click", () => claimAction(b.dataset.claimApprove, "approve")));
    el.querySelectorAll("[data-claim-reject]").forEach((b) => b.addEventListener("click", () => claimAction(b.dataset.claimReject, "reject")));
  }
  async function claimAction(id, action) {
    if (action === "approve" && !window.confirm("Approve this claim and hand the mod over to the user?")) return;
    try {
      await API.call(`/admin/mods/claims/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      toast(action === "approve" ? "Handed over" : "Claim rejected", "ok");
      loadClaims();
      loadProjects();
    } catch (ex) { toast(ex.message, "err"); }
  }

  // ── Modpacks moderation ──
  async function loadModpacks() {
    const el = document.getElementById("modpacks-list");
    el.innerHTML = `<div class="loading">Loading…</div>`;
    const params = new URLSearchParams();
    const q = document.getElementById("modpacks-q").value.trim();
    const owner = document.getElementById("modpacks-owner").value.trim();
    const vis = document.getElementById("modpacks-vis").value;
    if (q) params.set("q", q);
    if (owner) params.set("owner", owner);
    if (vis) params.set("visibility", vis);
    try {
      const data = await API.call(`/admin/modpacks?${params.toString()}`);
      if (!data.items || !data.items.length) { el.innerHTML = `<p class="muted" style="margin:0">No modpacks.</p>`; return; }
      el.innerHTML = `<p class="muted" style="margin:0 0 6px;font-size:.8rem">${data.total} total</p>` + data.items.map((p) => {
        const flags = `<span class="badge muted">${esc(p.visibility)}</span>` + (p.taken_down ? ' <span class="badge warn">taken down</span>' : '');
        const tdBtn = p.taken_down
          ? `<button class="btn small" data-mp-restore="${esc(p.id)}">Restore</button>`
          : `<button class="btn small" data-mp-takedown="${esc(p.id)}" data-label="${esc(p.slug)}">Take down</button>`;
        return `<div class="row" style="align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
            <div style="flex:1;min-width:0">
              <div style="font-weight:600"><a href="https://trove.aallyn.net/modpacks/${encodeURIComponent(p.handle || "")}/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">${esc(p.title)}</a> ${flags}</div>
              <div class="muted" style="font-size:.8rem">${esc(p.handle || "?")}/${esc(p.slug)} · by ${esc(p.owner_username)} · ${Number(p.mod_count || 0)} mods · ${Number(p.download_count || 0)} downloads</div>
            </div>
            ${tdBtn}
            <button class="btn small danger" data-mp-delete="${esc(p.id)}" data-label="${esc(p.slug)}">Delete</button>
          </div>`;
      }).join("");
      el.querySelectorAll("[data-mp-takedown]").forEach((b) => b.addEventListener("click", () => modpackAction(b.dataset.mpTakedown, "takedown", b.dataset.label)));
      el.querySelectorAll("[data-mp-restore]").forEach((b) => b.addEventListener("click", () => modpackAction(b.dataset.mpRestore, "restore")));
      el.querySelectorAll("[data-mp-delete]").forEach((b) => b.addEventListener("click", () => deleteModpack(b.dataset.mpDelete, b.dataset.label)));
    } catch (ex) { el.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`; }
  }
  async function modpackAction(id, action, label = "") {
    if (action === "takedown") {
      if (await openTakedown("modpack", label || id, `/admin/modpacks/${encodeURIComponent(id)}/takedown`)) loadModpacks();
      return;
    }
    try {
      await API.call(`/admin/modpacks/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      toast(action === "takedown" ? "Modpack taken down" : "Modpack restored", "ok");
      loadModpacks();
    } catch (ex) { toast(ex.message, "err"); }
  }
  async function deleteModpack(id, label = "") {
    if (!window.confirm(`Permanently delete modpack "${label || id}"? This cannot be undone.`)) return;
    try {
      await API.call(`/admin/modpacks/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast("Modpack deleted", "ok");
      loadModpacks();
    } catch (ex) { toast(ex.message, "err"); }
  }

  // ── Embeddable viewer: live mod previews (nothing stored) ────────────
  const embedEl = () => document.getElementById("embed-uploads");
  async function loadEmbedUploads(quiet) {
    if (quiet !== true) embedEl().textContent = "Loading…";
    try {
      const s = await API.call("/admin/embed/uploads");
      if (!s.redis) {
        embedEl().innerHTML = `<span style="color:var(--warn,#e0a33e)">Redis unavailable — mod
          previews can't be held, so partner uploads are failing.</span>`;
        return;
      }
      const mb = (s.bytes / 1048576).toFixed(1);
      embedEl().innerHTML = s.live
        ? `<strong>${s.live}</strong> mod${s.live === 1 ? "" : "s"} being previewed ·
           <strong>${mb} MB</strong> held`
        : `No previews open right now.`;
    } catch (ex) { if (quiet === true) throw ex; embedEl().textContent = ex.message; }
  }

  document.querySelector('[data-act="refresh"]').addEventListener("click", load);
  document.querySelector('[data-act="search"]').addEventListener("click", loadProjects);
  document.getElementById("mods-sort").addEventListener("change", loadProjects);
  document.querySelector('[data-act="stray-refresh"]').addEventListener("click", loadStrayState);
  document.querySelector('[data-act="stray-import"]').addEventListener("click", () => startImport(false));
  document.querySelector('[data-act="stray-resync"]').addEventListener("click", () => startImport(true));
  document.querySelector('[data-act="stray-author"]').addEventListener("click", startAuthorImport);
  document.querySelector('[data-act="stray-pending-refresh"]').addEventListener("click", loadPending);
  document.getElementById("stray-status").addEventListener("change", loadPending);
  let _strayQT;
  document.getElementById("stray-q").addEventListener("input", () => { clearTimeout(_strayQT); _strayQT = setTimeout(loadPending, 300); });
  document.querySelector('[data-act="claims-refresh"]').addEventListener("click", loadClaims);
  document.querySelector('[data-act="modpacks-search"]').addEventListener("click", loadModpacks);
  document.querySelector('[data-act="embed-refresh"]').addEventListener("click", loadEmbedUploads);
  showResolved.addEventListener("change", load);
  live(listEl, 30, load, true);
  live(document.getElementById("stray-state"), 10, loadStrayState);
  live(document.getElementById("stray-pending"), 60, loadPending, true);
  live(document.getElementById("mod-claims"), 30, loadClaims, true);
  live(embedEl(), 10, loadEmbedUploads);
  load();
  loadProjects();
  loadStrayState();
  loadPending();
  loadClaims();
  loadModpacks();
  loadEmbedUploads();
  wireBttBlocklistCard();
}

function wireBttBlocklistCard() {
  const listEl = document.getElementById("bttbl-list");
  const KIND = { author: "Author", mod: "Mod", hash: "Hash", workshop: "Workshop", workshop_author: "Workshop author" };

  async function load() {
    listEl.innerHTML = `<div class="loading">Loading…</div>`;
    try {
      const { items } = await API.call("/admin/btt/mod-blocklist");
      if (!items.length) {
        listEl.innerHTML = `<p class="muted" style="margin:0">Nothing blocked yet.</p>`;
        return;
      }
      listEl.innerHTML = items.map((e) => `<div class="row" style="align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)">
          <span class="badge muted">${esc(KIND[e.kind] || e.kind)}</span>
          <code>${esc(e.value)}</code>
          <span class="muted" style="flex:1;min-width:0;font-size:.85rem">${esc(e.note)}</span>
          <span class="muted" style="font-size:.8rem">${fmtDay(e.created_at)}</span>
          <button class="btn small" data-bttbl-del="${esc(e.id)}" data-label="${esc(e.value)}">Remove</button>
        </div>`).join("");
      listEl.querySelectorAll("[data-bttbl-del]").forEach((b) => b.addEventListener("click", async () => {
        if (!window.confirm(`Remove ${b.dataset.label} from the blocklist?`)) return;
        try {
          await API.call(`/admin/btt/mod-blocklist/${encodeURIComponent(b.dataset.bttblDel)}`, { method: "DELETE" });
          toast("Removed", "ok");
          load();
        } catch (ex) { toast(ex.message, "err"); }
      }));
    } catch (ex) {
      listEl.innerHTML = `<p class="err-text">${esc(ex.message)}</p>`;
    }
  }

  document.getElementById("bttbl-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const values = document.getElementById("bttbl-values");
    const note = document.getElementById("bttbl-note");
    try {
      const { added } = await API.call("/admin/btt/mod-blocklist", { method: "POST", body: {
        kind: document.getElementById("bttbl-kind").value, values: values.value, note: note.value } });
      toast(added.length ? `Added ${added.length}` : "Already on the list", "ok");
      values.value = "";
      note.value = "";
      load();
    } catch (ex) { toast(ex.message, "err"); }
  });
  document.querySelector('[data-act="bttbl-refresh"]').addEventListener("click", load);
  load();
}

async function renderIngest() {
  const body = document.getElementById("tab-body");
  const cardHtml = INGEST_KINDS.map((k) => `
    <div class="card ingest-card" data-kind="${esc(k.key)}">
      <h3 style="margin:0 0 4px">${esc(k.title)}</h3>
      <p class="hint" style="margin:0 0 10px">${esc(k.description)}</p>
      <p class="hint" style="margin:0 0 14px"><strong>Source:</strong> <code>${esc(k.cfg)}</code></p>
      <div class="row" style="align-items:center">
        <label class="btn small" style="flex:0 0 auto;margin:0;cursor:pointer">
          Choose .cfg…
          <input type="file" accept=".cfg,.txt,text/plain" style="display:none" data-act="file">
        </label>
        <span class="muted ingest-filename" data-act="filename">No file chosen</span>
      </div>
      ${k.timestampField ? `
        <label style="display:block;margin-top:12px">
          <span class="muted" style="font-size:.78rem;display:block;margin-bottom:4px">
            Anchor override (unix seconds, optional - for back-fills)
          </span>
          <input type="number" data-act="timestamp" placeholder="e.g. 1780830000" style="width:100%">
        </label>` : ""}
      <div class="row" style="margin-top:14px;justify-content:flex-end">
        <button class="btn primary small" data-act="submit" disabled>Insert</button>
      </div>
      <div data-act="result" class="ingest-result"></div>
    </div>
  `).join("");

  body.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px">Manual cfg ingest</h2>
      <p class="hint" style="margin:0">
        Replay a captured cfg through the same ingest path the bot uses.
        Useful for back-fills, recovering missed captures, or testing the
        server side without running the bot. Every endpoint here is
        master-only and your session token is used directly.
      </p>
    </div>
    <div class="ingest-grid">${cardHtml}</div>
    <div class="card" id="backlog-card">
      <h2 style="margin:0 0 6px">Backlog re-ingest <span class="badge muted" style="font-weight:normal">no upload</span></h2>
      <p class="hint" style="margin:0 0 12px">
        Every dump the API receives is saved server-side (gzipped, keyed by anchor). Re-ingest the
        whole backlog here — the <strong>server</strong> reads from disk and paces itself, so there's
        no upload and no memory pile-up, and the heavy cheaters/activity compute runs <strong>once at
        the end</strong>. You can also drop <code>&lt;unix&gt;.cfg</code> files straight into the
        backlog folder on the host.
      </p>
      <div class="row" style="align-items:center;gap:12px;flex-wrap:wrap">
        <span class="muted" id="backlog-count">…</span>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:.85rem">
          <input type="checkbox" id="backlog-clear"> reset everything first
        </label>
        <button class="btn small" id="backlog-refresh" type="button" style="margin-left:auto">Refresh</button>
        <button class="btn primary small" id="backlog-go" type="button">Re-ingest backlog</button>
      </div>
      <div id="backlog-progress" style="margin-top:12px"></div>
    </div>
    <div class="card" id="bulk-lb-card">
      <h2 style="margin:0 0 6px">Bulk leaderboard back-fill</h2>
      <p class="hint" style="margin:0 0 12px">
        Select many LeaderBot cfg files at once — the anchor is read from each
        <strong>filename</strong> (the bot saves backlog files as <code>&lt;unix&gt;.cfg</code>).
        They're ingested oldest-first, one at a time, with the 14-day limit lifted so
        historical captures land at their real anchor.
      </p>
      <div class="row" style="align-items:center;gap:10px">
        <label class="btn small" style="flex:0 0 auto;margin:0;cursor:pointer">
          Choose .cfg files…
          <input type="file" accept=".cfg,.txt,text/plain" multiple style="display:none" id="bulk-lb-files">
        </label>
        <span class="muted" id="bulk-lb-count">No files chosen</span>
        <button class="btn primary small" id="bulk-lb-go" disabled style="margin-left:auto">Ingest</button>
      </div>
      <div id="bulk-lb-list" style="margin-top:12px"></div>
    </div>
    <div class="card" id="lb-reset-card" style="border:1px solid rgba(248,113,113,.45)">
      <h2 style="margin:0 0 6px;color:#f87171">Danger zone — reset leaderboards</h2>
      <p class="hint" style="margin:0 0 12px">
        Wipes <strong>all</strong> leaderboard entries (hot + archive), the activity history,
        and every cheater/activity cache. Board reset-cadence overrides are kept. This is
        irreversible — re-ingest from backlog to rebuild. Type <code>RESET</code> to enable.
      </p>
      <div class="row" style="align-items:center;gap:12px;flex-wrap:wrap">
        <input type="text" id="lb-reset-confirm" placeholder="Type RESET" autocomplete="off" spellcheck="false" style="flex:0 0 auto">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:.85rem">
          <input type="checkbox" id="lb-reset-drop-boards"> also drop board metadata
        </label>
        <button class="btn small danger" id="lb-reset-go" disabled style="margin-left:auto">Reset everything</button>
      </div>
      <div id="lb-reset-result" class="ingest-result"></div>
    </div>
    <div class="card" id="mkt-reset-card" style="border:1px solid rgba(248,113,113,.45)">
      <h2 style="margin:0 0 6px;color:#f87171">Danger zone — reset market data</h2>
      <p class="hint" style="margin:0 0 12px">
        Wipes <strong>every</strong> stored marketplace listing (active + historical tail).
        The interest-items allow-list is kept. Use this to clear seed/demo data before the
        live hourly scrape takes over. Irreversible. Type <code>RESET</code> to enable.
      </p>
      <div class="row" style="align-items:center;gap:12px;flex-wrap:wrap">
        <input type="text" id="mkt-reset-confirm" placeholder="Type RESET" autocomplete="off" spellcheck="false" style="flex:0 0 auto">
        <button class="btn small danger" id="mkt-reset-go" disabled style="margin-left:auto">Wipe market data</button>
      </div>
      <div id="mkt-reset-result" class="ingest-result"></div>
    </div>
    <div class="card" id="store-reset-card" style="border:1px solid rgba(248,113,113,.45)">
      <h2 style="margin:0 0 6px;color:#f87171">Danger zone — reset store data</h2>
      <p class="hint" style="margin:0 0 12px">
        Wipes <strong>every</strong> stored store product (including price history),
        every category, and the ingest state. Use this after a bad ingest or a cfg-format
        change; the next StoreLog dump repopulates from scratch (first_seen restarts).
        Irreversible. Type <code>RESET</code> to enable.
      </p>
      <div class="row" style="align-items:center;gap:12px;flex-wrap:wrap">
        <input type="text" id="store-reset-confirm" placeholder="Type RESET" autocomplete="off" spellcheck="false" style="flex:0 0 auto">
        <button class="btn small danger" id="store-reset-go" disabled style="margin-left:auto">Wipe store data</button>
      </div>
      <div id="store-reset-result" class="ingest-result"></div>
    </div>
    <div class="card" id="ingest-log-card">
      <div class="row" style="align-items:center;margin-bottom:6px">
        <h2 style="flex:1;margin:0">Recent submissions</h2>
        <button type="button" class="btn small" data-act="refresh-ingest-log">Refresh</button>
      </div>
      <p class="hint" style="margin:0 0 14px">
        Last 20 ingest calls (both bot and master submissions) - endpoint,
        when, who, and a summary of what landed. 30-day rolling history.
      </p>
      <div id="ingest-log-body"><div class="loading">Loading…</div></div>
    </div>`;

  for (const card of body.querySelectorAll("[data-kind]")) {
    const kind = INGEST_KINDS.find((k) => k.key === card.dataset.kind);
    wireIngestCard(card, kind);
  }
  wireBulkLeaderboards();
  wireBacklogReingest();
  wireStoreReset();
  wireLeaderboardReset();
  wireMarketReset();
  document.querySelector('[data-act="refresh-ingest-log"]')
    .addEventListener("click", renderIngestLog);
  live(document.getElementById("ingest-log-body"), 15, renderIngestLog);
  renderIngestLog();
}

// Bulk leaderboard back-fill: many cfg files at once, each anchored by the unix
// timestamp in its filename (the bot's `backlog/<name>/<unix>.cfg`). Ingested
// oldest-first, sequentially, with ?backfill=true so the 14-day anchor limit
// is lifted for historical re-seeds. Each insert is 202-accepted; the actual
// boards/entries land in the ingest log below.
const _BULK_COL = { pending: "#9aa4b2", run: "#9aa4b2", ok: "#5dd078", err: "#f87171", skip: "#9aa4b2" };
const _BULK_ICON = { pending: "·", run: "…", ok: "✓", err: "✗", skip: "⊘" };

function parseAnchorFromName(name) {
  // Take the first plausible 10-digit unix-seconds value (2020 .. 2035) in the
  // filename - tolerates a prefix like `LeaderBot20k_1780830000.cfg`.
  for (const m of (name.match(/\d{9,11}/g) || [])) {
    const n = parseInt(m, 10);
    if (n >= 1577836800 && n <= 2051222400) return n;
  }
  return null;
}

function fmtAnchor(unix) {
  const d = new Date(unix * 1000);
  if (isNaN(d.getTime())) return String(unix);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

function renderBulkList(listEl, entries) {
  if (!entries.length) { listEl.innerHTML = ""; return; }
  listEl.innerHTML = entries.map((e) => `
    <div class="row" style="align-items:baseline;gap:10px;padding:4px 0;border-bottom:1px solid var(--border)">
      <span style="flex:0 0 14px;color:${_BULK_COL[e.status]}">${_BULK_ICON[e.status]}</span>
      <code style="flex:0 0 auto">${esc(e.file.name)}</code>
      <span class="muted" style="flex:1">${e.anchor != null ? esc(fmtAnchor(e.anchor)) : "— no anchor"}</span>
      <span style="flex:0 0 auto;color:${_BULK_COL[e.status]}">${esc(e.msg)}</span>
    </div>`).join("");
}

function wireBulkLeaderboards() {
  const filesInput = document.getElementById("bulk-lb-files");
  const countEl = document.getElementById("bulk-lb-count");
  const goBtn = document.getElementById("bulk-lb-go");
  const listEl = document.getElementById("bulk-lb-list");
  if (!filesInput) return;
  let entries = [];

  filesInput.addEventListener("change", () => {
    entries = [...filesInput.files].map((file) => ({
      file, anchor: parseAnchorFromName(file.name), status: "pending", msg: "",
    }));
    // Oldest-first so the warmer settles on the newest anchor at the end.
    entries.sort((a, b) => (a.anchor || 0) - (b.anchor || 0));
    const withAnchor = entries.filter((e) => e.anchor != null).length;
    const skipped = entries.length - withAnchor;
    countEl.textContent = entries.length
      ? `${entries.length} file(s) · ${withAnchor} with anchor${skipped ? ` · ${skipped} skipped` : ""}`
      : "No files chosen";
    goBtn.disabled = withAnchor === 0;
    goBtn.textContent = `Ingest ${withAnchor} file(s)`;
    renderBulkList(listEl, entries);
  });

  goBtn.addEventListener("click", async () => {
    filesInput.disabled = true;
    goBtn.disabled = true;
    for (const e of entries) {
      if (e.anchor == null) { e.status = "skip"; e.msg = "no anchor in filename"; renderBulkList(listEl, entries); continue; }
      e.status = "run"; e.msg = "ingesting…"; renderBulkList(listEl, entries);
      try {
        const fd = new FormData();
        fd.append("file", e.file);
        // sync=true → the request WAITS for the dump to fully persist, so the
        // client paces itself (one dump in memory at a time - no OOM pile-up).
        // warm=false → skip per-file warming; we warm once at the end.
        const r = await API.multipart("/v1/leaderboards/insert", fd, {
          query: { timestamp: String(e.anchor), backfill: "true", sync: "true", warm: "false" },
        });
        if (r && r.accepted === false) { e.status = "err"; e.msg = r.message || "failed"; }
        else { e.status = "ok"; e.msg = (r && r.message) || "ingested"; }
      } catch (ex) {
        e.status = "err"; e.msg = (ex && ex.message) || String(ex);
      }
      renderBulkList(listEl, entries);
    }
    const ok = entries.filter((e) => e.status === "ok").length;
    const failed = entries.filter((e) => e.status === "err").length;
    // Every file was a PURE insert (no per-file calc). Run the deferred
    // calculations ONCE now: warm the latest-anchor caches (cheaters + live
    // activity + page snapshots) and recompute the player- AND class-activity
    // histories from the re-seeded captures. All best-effort + background; don't
    // block the ack.
    if (ok) {
      try { await API.call("/v1/leaderboards/warm", { method: "POST" }); } catch (_) {}
      await Promise.allSettled([
        API.call("/v1/activity/backfill?total_days=730&force=true", { method: "POST" }),
        API.call("/v1/class-activity/backfill?total_days=730&force=true", { method: "POST" }),
      ]);
    }
    filesInput.disabled = false;
    goBtn.disabled = false;
    toast(`Bulk back-fill: ${ok} ingested${failed ? `, ${failed} failed` : ""} · recomputing`, failed ? "err" : "ok");
    renderIngestLog();
  });
}

// Backlog re-ingest: server-side replay of the saved dumps (no upload). Poll the
// status endpoint while it runs to show live progress; the poll auto-stops when
// the tab changes (the progress element is gone) or the run finishes.
let _backlogPoll = null;

function stopBacklogPoll() {
  if (_backlogPoll) { clearInterval(_backlogPoll); _backlogPoll = null; }
}

function renderBacklogProgress(s) {
  const cnt = document.getElementById("backlog-count");
  const el = document.getElementById("backlog-progress");
  if (!el) { stopBacklogPoll(); return; }
  if (cnt) cnt.textContent = `${s && s.backlog_files != null ? s.backlog_files : "?"} file(s) in backlog`;
  if (!s || (!s.running && !s.total)) {
    // Idle: surface WHERE the server is scanning so a missing bind-mount / wrong
    // path is obvious instead of a silent empty list.
    el.innerHTML = s && s.backlog_dir
      ? `<p class="hint" style="margin:0;font-size:.78rem">Scanning <code>${esc(s.backlog_dir)}/leaderboards/</code>${
          s.backlog_dir_exists ? "" : ` — <span class="err-text">folder not found in the container. Recreate the api container so the bind-mount + new code take effect (<code>./deploy.sh</code>).</span>`
        }</p>`
      : "";
    return;
  }
  const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
  const phase = s.running
    ? (s.phase === "recomputing" ? "recomputing (warmer + activity)…" : "ingesting…")
    : "done";
  const errs = (s.errors || []).slice(0, 6).map((e) =>
    `<div class="err-text" style="font-size:.78rem">anchor ${esc(String(e.anchor))}: ${esc(e.error)}</div>`).join("");
  el.innerHTML = `
    <div class="row" style="align-items:center;gap:10px">
      <div style="flex:1;height:8px;background:var(--panel-2,#1b212b);border-radius:99px;overflow:hidden">
        <div style="height:100%;width:${pct}%;background:var(--accent,#4cc9f0);transition:width .3s"></div>
      </div>
      <span class="muted" style="flex:0 0 auto">${s.done || 0}/${s.total || 0}</span>
    </div>
    <div class="muted" style="margin-top:6px;font-size:.82rem">
      ${esc(phase)} · ${s.ok || 0} ok · ${s.failed || 0} failed${s.last_anchor ? ` · last ${esc(fmtAnchor(s.last_anchor))}` : ""}
    </div>
    ${errs}`;
}

async function pollBacklog() {
  if (!document.getElementById("backlog-progress")) { stopBacklogPoll(); return; }
  let s;
  try { s = await API.call("/v1/leaderboards/reingest-status"); } catch (_) { return; }
  renderBacklogProgress(s);
  if (!s.running) {
    stopBacklogPoll();
    const go = document.getElementById("backlog-go");
    if (go) go.disabled = false;
  }
}

function startBacklogPoll() {
  stopBacklogPoll();
  _backlogPoll = setInterval(pollBacklog, 1500);
  pollBacklog();
}

function wireBacklogReingest() {
  const go = document.getElementById("backlog-go");
  const refresh = document.getElementById("backlog-refresh");
  const clearEl = document.getElementById("backlog-clear");
  if (!go) return;

  const loadOnce = async () => {
    try {
      const s = await API.call("/v1/leaderboards/reingest-status");
      renderBacklogProgress(s);
      if (s.running) { go.disabled = true; startBacklogPoll(); }
    } catch (ex) {
      const cnt = document.getElementById("backlog-count");
      const el = document.getElementById("backlog-progress");
      if (cnt) cnt.textContent = "status unavailable";
      if (el) el.innerHTML = `<p class="err-text" style="font-size:.8rem">${esc((ex && ex.message) || "request failed")} — the endpoint may not be live yet; recreate the api container (<code>./deploy.sh</code>).</p>`;
    }
  };

  go.addEventListener("click", async () => {
    const clear = clearEl && clearEl.checked;
    const msg = clear
      ? "RESET all leaderboard data, then re-ingest the entire backlog from scratch?"
      : "Re-ingest the entire backlog?";
    if (!window.confirm(msg)) return;
    go.disabled = true;
    try {
      const qs = clear ? "?clear_first=true" : "";
      const r = await API.call("/v1/leaderboards/reingest-backlog" + qs, { method: "POST" });
      if (!r.started) { toast(r.message || "Backlog is empty", "err"); go.disabled = false; return; }
      toast(`Re-ingesting ${r.files} backlog file(s)…`, "ok");
      startBacklogPoll();
    } catch (ex) {
      toast((ex && ex.message) || "Re-ingest failed to start", "err");
      go.disabled = false;
    }
  });
  refresh.addEventListener("click", loadOnce);
  loadOnce();
}

function wireLeaderboardReset() {
  const confirmEl = document.getElementById("lb-reset-confirm");
  const dropEl = document.getElementById("lb-reset-drop-boards");
  const goBtn = document.getElementById("lb-reset-go");
  const resultEl = document.getElementById("lb-reset-result");
  if (!confirmEl) return;
  const armed = () => confirmEl.value.trim().toUpperCase() === "RESET";
  confirmEl.addEventListener("input", () => { goBtn.disabled = !armed(); });
  goBtn.addEventListener("click", async () => {
    if (!window.confirm("Wipe ALL leaderboard data, activity history, and cheater caches? This cannot be undone.")) return;
    goBtn.disabled = true;
    resultEl.className = "ingest-result";
    resultEl.textContent = "Resetting…";
    try {
      const qs = dropEl && dropEl.checked ? "?drop_boards=true" : "";
      const r = await API.call("/v1/leaderboards/reset" + qs, { method: "POST" });
      resultEl.className = "ingest-result ok";
      resultEl.innerHTML = `<strong>✓ Reset.</strong> <code>${esc(JSON.stringify(r))}</code>`;
      confirmEl.value = "";
      toast("Leaderboards reset", "ok");
      renderIngestLog();
    } catch (ex) {
      resultEl.className = "ingest-result err";
      resultEl.textContent = (ex && ex.message) || String(ex);
    } finally {
      goBtn.disabled = !armed();
    }
  });
}

function wireMarketReset() {
  const confirmEl = document.getElementById("mkt-reset-confirm");
  const goBtn = document.getElementById("mkt-reset-go");
  const resultEl = document.getElementById("mkt-reset-result");
  if (!confirmEl) return;
  const armed = () => confirmEl.value.trim().toUpperCase() === "RESET";
  confirmEl.addEventListener("input", () => { goBtn.disabled = !armed(); });
  goBtn.addEventListener("click", async () => {
    if (!window.confirm("Wipe ALL stored market listings? This cannot be undone.")) return;
    goBtn.disabled = true;
    resultEl.className = "ingest-result";
    resultEl.textContent = "Wiping…";
    try {
      const r = await API.call("/v1/market/reset", { method: "POST" });
      resultEl.className = "ingest-result ok";
      resultEl.innerHTML = `<strong>✓ Wiped.</strong> <code>${esc(JSON.stringify(r))}</code>`;
      confirmEl.value = "";
      toast("Market data wiped", "ok");
      renderIngestLog();
    } catch (ex) {
      resultEl.className = "ingest-result err";
      resultEl.textContent = (ex && ex.message) || String(ex);
    } finally {
      goBtn.disabled = !armed();
    }
  });
}

function wireStoreReset() {
  const confirmEl = document.getElementById("store-reset-confirm");
  const goBtn = document.getElementById("store-reset-go");
  const resultEl = document.getElementById("store-reset-result");
  if (!confirmEl) return;
  const armed = () => confirmEl.value.trim().toUpperCase() === "RESET";
  confirmEl.addEventListener("input", () => { goBtn.disabled = !armed(); });
  goBtn.addEventListener("click", async () => {
    if (!window.confirm("Wipe ALL stored store products, price history and categories? This cannot be undone.")) return;
    goBtn.disabled = true;
    resultEl.className = "ingest-result";
    resultEl.textContent = "Wiping…";
    try {
      const r = await API.call("/v1/store/reset", { method: "POST" });
      resultEl.className = "ingest-result ok";
      resultEl.innerHTML = `<strong>✓ Wiped.</strong> <code>${esc(JSON.stringify(r))}</code>`;
      confirmEl.value = "";
      toast("Store data wiped", "ok");
      renderIngestLog();
    } catch (ex) {
      resultEl.className = "ingest-result err";
      resultEl.textContent = (ex && ex.message) || String(ex);
    } finally {
      goBtn.disabled = !armed();
    }
  });
}

const INGEST_ENDPOINT_LABELS = {
  "/v1/leaderboards/insert": { label: "Leaderboards", cls: "ingest-log-lb" },
  "/v1/market/insert":       { label: "Market",       cls: "ingest-log-mkt" },
  "/v1/market/reset":        { label: "Market reset", cls: "ingest-log-mkt" },
  "/v1/store/insert":        { label: "Store",        cls: "ingest-log-mkt" },
  "/v1/store/reset":         { label: "Store reset",  cls: "ingest-log-mkt" },
  "/v1/rotations/challenge/insert":   { label: "Challenge",   cls: "ingest-log-chl" },
  "/v1/rotations/chaos-chest/insert": { label: "Chaos Chest", cls: "ingest-log-cc" },
};

function fmtIngestSummary(endpoint, summary) {
  // Endpoint-specific short rendering. Falls through to a JSON dump for
  // unknown shapes so a future ingest type doesn't disappear silently.
  if (!summary) return "";
  switch (endpoint) {
    case "/v1/leaderboards/insert": {
      const parts = [];
      if (summary.boards != null)  parts.push(`${summary.boards} board(s)`);
      if (summary.entries != null) parts.push(`${summary.entries.toLocaleString()} entries`);
      if (summary.anchor)          parts.push(`anchor ${fmt(new Date(summary.anchor * 1000).toISOString())}`);
      if (summary.bytes != null)   parts.push(`${(summary.bytes / 1024).toFixed(0)} KB`);
      return parts.join(" · ");
    }
    case "/v1/market/insert": {
      const parts = [];
      if (summary.parsed != null)              parts.push(`parsed ${summary.parsed}`);
      if (summary.imported != null)            parts.push(`imported ${summary.imported}`);
      if (summary.ignored_not_in_list != null) parts.push(`skipped ${summary.ignored_not_in_list}`);
      if (summary.bytes != null)               parts.push(`${(summary.bytes / 1024).toFixed(0)} KB`);
      return parts.join(" · ");
    }
    case "/v1/market/reset": {
      if (summary.removed != null) return `${summary.removed.toLocaleString()} listing(s) wiped`;
      return "";
    }
    case "/v1/store/insert": {
      const parts = [];
      if (summary.products != null)      parts.push(`${summary.products} product(s)`);
      if (summary.categories != null)    parts.push(`${summary.categories} tab(s)`);
      if (summary.created != null && summary.created > 0) parts.push(`${summary.created} new`);
      if (summary.price_changes != null && summary.price_changes > 0) parts.push(`${summary.price_changes} price change(s)`);
      if (summary.bytes != null)         parts.push(`${(summary.bytes / 1024).toFixed(0)} KB`);
      return parts.join(" · ");
    }
    case "/v1/store/reset": {
      if (summary.removed != null) return `${summary.removed.toLocaleString()} doc(s) wiped`;
      return "";
    }
    case "/v1/rotations/challenge/insert":
    case "/v1/rotations/chaos-chest/insert": {
      const parts = [];
      if (summary.name) parts.push(`name = ${summary.name}`);
      if (summary.refreshed != null) parts.push(summary.refreshed ? "refreshed" : "new");
      return parts.join(" · ");
    }
    default:
      return `<code class="mono">${esc(JSON.stringify(summary))}</code>`;
  }
}

async function renderIngestLog(quiet) {
  const bodyEl = document.getElementById("ingest-log-body");
  if (!bodyEl) return;
  const rows = await ask(bodyEl, quiet, () => API.call("/admin/ingest/log?limit=20"));
  if (!rows) return;
  if (!rows.length) {
    paint(bodyEl, `<p class="muted">No submissions yet - try uploading a cfg above.</p>`, quiet);
    return;
  }
  paint(bodyEl, `
    <table>
      <thead><tr>
        <th>When</th><th>Endpoint</th><th>By</th><th>Summary</th><th>Status</th>
      </tr></thead>
      <tbody>
        ${rows.map((r) => {
          const ep = INGEST_ENDPOINT_LABELS[r.endpoint] || { label: r.endpoint, cls: "" };
          const status = r.success
            ? `<span class="badge ok">OK</span>`
            : `<span class="badge off" title="${esc(r.error || "")}">FAIL</span>`;
          const summaryRendered = fmtIngestSummary(r.endpoint, r.summary);
          // Auth-method indicator: small pill next to the email so an
          // operator can tell at a glance whether the bot pushed this
          // row or whether the master submitted through the portal.
          // Token submissions also include the token name (e.g. the
          // bot's "trove-bot") so multiple tokens can be distinguished.
          let authPill = "";
          if (r.auth_via === "token") {
            const label = r.token_name ? `bot: ${r.token_name}` : "bot";
            authPill = `<span class="badge ingest-log-via-token" title="Submitted via API token">${esc(label)}</span>`;
          } else {
            authPill = `<span class="badge muted" title="Submitted via portal session">portal</span>`;
          }
          return `
            <tr>
              <td class="muted" style="white-space:nowrap">${fmt(r.timestamp)}</td>
              <td><span class="badge ${ep.cls}">${esc(ep.label)}</span></td>
              <td style="font-size:.85rem">
                <div class="muted">${esc(r.user_email)}</div>
                <div style="margin-top:3px">${authPill}</div>
              </td>
              <td style="font-size:.85rem">${summaryRendered}</td>
              <td>${status}</td>
            </tr>`;
        }).join("")}
      </tbody>
    </table>`, quiet);
}

function wireIngestCard(card, kind) {
  const fileInput = card.querySelector('[data-act="file"]');
  const filenameEl = card.querySelector('[data-act="filename"]');
  const submitBtn = card.querySelector('[data-act="submit"]');
  const resultEl = card.querySelector('[data-act="result"]');
  const tsInput = card.querySelector('[data-act="timestamp"]');

  let file = null;
  fileInput.addEventListener("change", () => {
    file = fileInput.files[0] || null;
    filenameEl.textContent = file ? `${file.name} (${formatBytes(file.size)})` : "No file chosen";
    submitBtn.disabled = !file;
    resultEl.innerHTML = "";
    resultEl.className = "ingest-result";
  });

  submitBtn.addEventListener("click", async () => {
    if (!file) return;
    submitBtn.disabled = true;
    resultEl.className = "ingest-result";
    resultEl.innerHTML = `<span class="muted">Uploading…</span>`;
    try {
      let result;
      if (kind.mode === "multipart") {
        const fd = new FormData();
        fd.append("file", file);
        const query = tsInput && tsInput.value ? { timestamp: tsInput.value } : null;
        result = await API.multipart(kind.endpoint, fd, { query });
      } else {
        const name = await parseCfgValue(file, kind.parseKey);
        if (!name) {
          resultEl.className = "ingest-result err";
          resultEl.innerHTML = `Cfg did not contain a usable <code>${esc(kind.parseKey)} = …</code> line (saw nothing or <code>none</code>).`;
          submitBtn.disabled = false;
          return;
        }
        result = await API.call(kind.endpoint, { method: "POST", body: { name } });
      }
      resultEl.className = "ingest-result ok";
      resultEl.innerHTML = `<strong>✓ Inserted.</strong> <code>${esc(JSON.stringify(result))}</code>`;
      // Reflect the new row in the Recent submissions table without a
      // page reload - fire-and-forget so a render hiccup doesn't mask
      // the success ack the user just got.
      renderIngestLog();
    } catch (ex) {
      resultEl.className = "ingest-result err";
      resultEl.innerHTML = esc(ex.message || String(ex));
    } finally {
      submitBtn.disabled = false;
    }
  });
}

async function parseCfgValue(file, key) {
  const text = await file.text();
  const prefix = key + " = ";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      const v = line.slice(prefix.length).trim();
      if (!v || v === "none") return null;
      return v;
    }
  }
  return null;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}


// --- Boot ------------------------------------------------------------------

const FALLBACK_CONFIG = {
  app_name: "Kiwi API", captcha_provider: "turnstile", captcha_sitekey: null,
  require_verified_for_tokens: true, scopes: [], token_creation_daily_limit: 3, revoke_reasons: [],
  github_oauth_enabled: false,
};

function downloadBlob(content, type, filename) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

function downloadJSON(obj, filename) {
  downloadBlob(JSON.stringify(obj, null, 2), "application/json", filename);
}

function downloadCSV(filename, headers, rows) {
  const cell = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const csv = [headers.join(","), ...rows.map((r) => r.map(cell).join(","))].join("\n");
  downloadBlob(csv, "text/csv;charset=utf-8", filename);
}

// Handle the GitHub OAuth redirect landing on dev.aallyn.net/#oauth=<code>.
async function handleOAuthRedirect() {
  const hash = location.hash.slice(1);
  if (hash.startsWith("oauth=")) {
    const code = hash.slice(6);
    history.replaceState(null, "", location.pathname);
    try {
      const r = await API.call("/auth/oauth/exchange", { auth: false, method: "POST", body: { code } });
      API.setTokens(r.access_token, r.refresh_token);
      await loadDashboard();
      return true;
    } catch (_) { toast("GitHub sign-in failed.", "err"); }
  } else if (hash.startsWith("oauth_error=")) {
    history.replaceState(null, "", location.pathname);
    toast("GitHub sign-in failed (" + hash.slice(12) + ").", "err");
  }
  return false;
}

(async function init() {
  // Never let a bad/blocked /config response leave state.config null - the whole
  // SPA would crash. Always end up with a usable object.
  try {
    const cfg = await API.call("/config", { auth: false });
    state.config = (cfg && typeof cfg === "object") ? cfg : FALLBACK_CONFIG;
  } catch (_) {
    state.config = FALLBACK_CONFIG;
  }

  if (await handleOAuthRedirect()) return;

  if (API.token) {
    try { await loadDashboard(); return; }
    catch (_) { API.clear(); }
  }
  renderAuth("login");
})();
