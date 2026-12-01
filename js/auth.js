/* ============================================================
   ODYSSEY — js/auth.js
   Player authentication & MariaDB/HeidiSQL progress sync client.
   Resolves the live HTTPS API endpoint automatically via
   api-config.json on GitHub (or local/manual override) so the
   Android APK WebView can reach the laptop MariaDB backend cleanly.
   ============================================================ */

const AUTH_KEY = "odyssey-auth-v1";
const OVERRIDE_KEY = "odyssey-api-override";
const REMOTE_CONFIG_URL = "https://raw.githubusercontent.com/SwarupRock/ODYSSEY/main/api-config.json";
const DEFAULT_API_URL = "https://sizes-introduce-substitute-concern.trycloudflare.com";

const CHAPTER_LABELS = [
  "Prologue — The Fall of Troy",
  "Chapter I — Polyphemus's Cave",
  "Chapter II — The Bag of Winds",
  "Chapter III — Circe's Island",
  "Chapter IV — The Underworld",
  "Chapter V — Sirens, Scylla & Charybdis",
  "Chapter VI — Return to Ithaca",
];

export function chapterTitleFor(idx) {
  const n = Number(idx);
  if (!Number.isFinite(n) || n < 0) return CHAPTER_LABELS[0];
  if (n >= CHAPTER_LABELS.length) return CHAPTER_LABELS[CHAPTER_LABELS.length - 1];
  return CHAPTER_LABELS[Math.floor(n)];
}

function cleanUrl(u) {
  return String(u || "").trim().replace(/\/+$/, "");
}

async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch {}
    if (!res.ok) {
      const err = new Error(data.error || `Server error (${res.status})`);
      err.httpStatus = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export const Auth = {
  session: null,
  apiUrl: DEFAULT_API_URL,
  serverOnline: null,
  _syncTimer: null,
  _pendingSave: null,
  _syncInFlight: false,

  load() {
    try {
      const raw = localStorage.getItem(AUTH_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.token && parsed.user) {
          this.session = parsed;
        }
      }
    } catch {}
    const override = cleanUrl(localStorage.getItem(OVERRIDE_KEY));
    if (override) {
      this.apiUrl = override;
    } else if (this.session?.apiUrl) {
      this.apiUrl = cleanUrl(this.session.apiUrl);
    }
    return this.session;
  },

  _persist() {
    try {
      if (this.session) {
        this.session.apiUrl = this.apiUrl;
        localStorage.setItem(AUTH_KEY, JSON.stringify(this.session));
      } else {
        localStorage.removeItem(AUTH_KEY);
      }
    } catch {}
  },

  isLoggedIn() {
    return Boolean(this.session && this.session.token && this.session.user && this.session.user.username);
  },

  getUser() {
    return this.session ? this.session.user : null;
  },

  getOverrideUrl() {
    return cleanUrl(localStorage.getItem(OVERRIDE_KEY) || "");
  },

  setOverrideUrl(url) {
    const cleaned = cleanUrl(url);
    try {
      if (cleaned) {
        localStorage.setItem(OVERRIDE_KEY, cleaned);
        this.apiUrl = cleaned;
      } else {
        localStorage.removeItem(OVERRIDE_KEY);
      }
    } catch {}
    this._persist();
  },

  async resolveApiUrl(forceRemote = false) {
    const override = this.getOverrideUrl();
    if (override) {
      this.apiUrl = override;
      return this.apiUrl;
    }

    // If running in desktop/local dev browser directly against localhost
    const isLocalHost = typeof location !== "undefined" &&
      ["localhost", "127.0.0.1"].includes(location.hostname) &&
      location.protocol === "http:";
    if (isLocalHost && !forceRemote) {
      try {
        const h = await fetchJsonWithTimeout("http://127.0.0.1:3000/api/health", {}, 1200);
        if (h && h.ok) {
          this.apiUrl = "http://127.0.0.1:3000";
          this.serverOnline = true;
          return this.apiUrl;
        }
      } catch {}
    }

    // Fetch live tunnel URL from GitHub api-config.json (HTTPS)
    try {
      const cfg = await fetchJsonWithTimeout(`${REMOTE_CONFIG_URL}?t=${Date.now()}`, { cache: "no-store" }, 3500);
      if (cfg && cfg.apiUrl) {
        this.apiUrl = cleanUrl(cfg.apiUrl);
        this._persist();
        return this.apiUrl;
      }
    } catch {}

    // Fallback to bundled ./api-config.json inside APK assets
    try {
      const localCfg = await fetchJsonWithTimeout(`./api-config.json?t=${Date.now()}`, { cache: "no-store" }, 1500);
      if (localCfg && localCfg.apiUrl) {
        this.apiUrl = cleanUrl(localCfg.apiUrl);
        return this.apiUrl;
      }
    } catch {}

    return this.apiUrl || DEFAULT_API_URL;
  },

  async checkHealth() {
    await this.resolveApiUrl();
    try {
      const data = await fetchJsonWithTimeout(`${this.apiUrl}/api/health`, {}, 3500);
      this.serverOnline = Boolean(data && data.ok);
    } catch {
      this.serverOnline = false;
    }
    return this.serverOnline;
  },

  async _postWithRetry(path, body, useAuth = false) {
    await this.resolveApiUrl();
    const headers = { "Content-Type": "application/json" };
    if (useAuth && this.session?.token) {
      headers.Authorization = `Bearer ${this.session.token}`;
    }
    try {
      return await fetchJsonWithTimeout(
        `${this.apiUrl}${path}`,
        { method: "POST", headers, body: JSON.stringify(body || {}) },
        7000
      );
    } catch (err) {
      // Only re-resolve tunnel URL if the network/server itself was unreachable
      if (!err.httpStatus && !this.getOverrideUrl()) {
        const prev = this.apiUrl;
        await this.resolveApiUrl(true);
        if (this.apiUrl && this.apiUrl !== prev) {
          return await fetchJsonWithTimeout(
            `${this.apiUrl}${path}`,
            { method: "POST", headers, body: JSON.stringify(body || {}) },
            7000
          );
        }
      }
      throw err;
    }
  },

  async login(username, password, localSave = null) {
    const data = await this._postWithRetry("/api/login", {
      username: String(username || "").trim(),
      password: String(password || ""),
      save: localSave || undefined,
    });
    this.session = { token: data.token, user: data.user, apiUrl: this.apiUrl };
    this.serverOnline = true;
    this._persist();
    return data.user;
  },

  async register(username, password, initialSave = null) {
    const data = await this._postWithRetry("/api/register", {
      username: String(username || "").trim(),
      password: String(password || ""),
      save: initialSave || undefined,
    });
    this.session = { token: data.token, user: data.user, apiUrl: this.apiUrl };
    this.serverOnline = true;
    this._persist();
    return data.user;
  },

  async logout() {
    if (this.session?.token) {
      try {
        await this._postWithRetry("/api/logout", {}, true);
      } catch {}
    }
    this.session = null;
    this._pendingSave = null;
    clearTimeout(this._syncTimer);
    this._persist();
  },

  syncProgress(saveData, immediate = false) {
    if (!this.isLoggedIn() || !saveData) return;
    this._pendingSave = JSON.parse(JSON.stringify(saveData));
    clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(() => this._flushSync(), immediate ? 10 : 250);
  },

  async _flushSync() {
    if (!this.isLoggedIn() || !this._pendingSave || this._syncInFlight) return;
    const payloadSave = this._pendingSave;
    this._pendingSave = null;
    this._syncInFlight = true;
    try {
      const chap = Number.isFinite(Number(payloadSave.lastChapter)) ? Number(payloadSave.lastChapter) : 0;
      const unlocked = Number.isFinite(Number(payloadSave.unlocked)) ? Number(payloadSave.unlocked) : 1;
      const completed = Array.isArray(payloadSave.completed) ? payloadSave.completed : [];
      const hubris = Number.isFinite(Number(payloadSave.hubris)) ? Number(payloadSave.hubris) : 0;

      const data = await this._postWithRetry("/api/progress", {
        current_chapter: chap,
        unlocked_chapter: unlocked,
        completed_chapters: completed,
        hubris,
        save: payloadSave,
      }, true);

      if (data && data.user && this.session) {
        this.session.user = data.user;
        this.serverOnline = true;
        this._persist();
      }
    } catch (err) {
      // Keep pending save for next retry if temporarily offline
      if (!this._pendingSave) this._pendingSave = payloadSave;
      this.serverOnline = false;
      console.warn("Progress sync deferred:", err.message);
    } finally {
      this._syncInFlight = false;
      if (this._pendingSave) {
        this._syncTimer = setTimeout(() => this._flushSync(), 5000);
      }
    }
  },
};
