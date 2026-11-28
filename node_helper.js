const NodeHelper = require("node_helper");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const ALLOWED_ENDPOINT_DOMAINS = ["miele.com", "miele-iot.com"];
const CALLBACK_PATH = "/MMM-Miele/oauth/callback";

// Miele has two login providers: the new one (Keycloak, default) and the
// legacy one, which takes the country as "vg". A client is registered with one
// of them, so the provider is never switched automatically.
const NEW_AUTH_ENDPOINT = "https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/auth";
const NEW_TOKEN_ENDPOINT = "https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/token";
const LEGACY_AUTH_ENDPOINT = "https://api.mcs3.miele.com/thirdparty/login";
const LEGACY_TOKEN_ENDPOINT = "https://api.mcs3.miele.com/thirdparty/token";
const COUNTRY_PATTERN = /^([a-z]{2})-([a-z]{2})$/i;
const OAUTH_STATE_MAX_AGE = 10 * 60 * 1000;
const MIN_UPDATE_GAP = 15 * 1000;
// MagicMirror serves the whole modules folder as static files, except names that
// start with a dot, so every file holding a secret is a dotfile. Older versions
// used the names without the dot; those files are renamed on start.
const SECRETS_FILE = ".secrets.json";
const LEGACY_SECRETS_FILE = "secrets.json";
const SOUND_SETTINGS_FILE = "sound-settings.json";
const SOUNDS_DIR = "sounds";
const SOUND_FILE_PATTERN = /^\w[\w .()-]{0,80}\.(mp3|wav|ogg|m4a)$/i;
const BUILTIN_TONES = ["chime", "dingdong", "beep", "melody", "bell", "alarm"];
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_BODY_BYTES = 4096;
const SETTINGS_TOKEN_FILE = ".settings-token.json";
const SESSION_COOKIE = "mmm_miele_settings";
const SESSION_MAX_AGE = 365 * 24 * 60 * 60; // seconds
const LOGIN_WINDOW = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const DEFAULT_SOUND_SETTINGS = {
  enabled: true,
  tone: "chime",
  volume: 70,
  repeat: 2,
  quietHours: { enabled: false, start: "22:00", end: "07:00" }
};

// Miele status raw values (status.value_raw)
const MIELE_STATUS_ACTIVE = [5, 6, 11]; // running, pause, rinse hold
const MIELE_STATUS_FINISHED = [7]; // end programmed

module.exports = NodeHelper.create({
  start: function () {
    this.config = null;
    this.timer = null;
    this.tokens = null;
    this.tokenExpiresAt = 0;
    this.oauthState = null;
    this.oauthStateCreatedAt = 0;
    this.pendingAuthUrl = null;
    this.routesInitialized = false;
    this.routeRetryTimer = null;
    this.authBrowserOpened = false;
    this.lastUpdateAt = 0;
    this.lastProgramState = null;
    this.soundSettings = this.loadSoundSettings();
    this.settingsToken = null;
    this.loginFailures = [];
  },

  socketNotificationReceived: function (notification, payload) {
    if (notification !== "MMM_MIELE_CONFIG") {
      return;
    }

    // The config is accepted only once. Later messages (page reloads, other
    // browsers) just trigger a refresh and can no longer change endpoints or files.
    if (this.config) {
      if (Date.now() - this.lastUpdateAt > MIN_UPDATE_GAP) {
        this.updateNow();
      }
      return;
    }

    const problems = this.validateConfig(payload);
    if (problems.length) {
      console.log("[MMM-Miele] Rejected config:", problems.join("; "));
      this.sendSocketNotification("MMM_MIELE_ERROR", {
        message: `Invalid configuration: ${problems.join("; ")}`
      });
      return;
    }

    this.config = this.applyAuthProvider(this.applySecrets(payload));
    this.settingsToken = this.loadSettingsToken();

    // finishSound in config.js only provides the starting values; once the
    // settings page has saved sound-settings.json, that file wins.
    if (!fs.existsSync(this.soundSettingsPath()) && payload.finishSound) {
      this.soundSettings = this.validateSoundSettings({ ...DEFAULT_SOUND_SETTINGS, ...payload.finishSound }).settings;
    }
    this.loadTokens();
    this.ensureRoutesEventually();
    this.scheduleUpdates();

    setTimeout(() => {
      this.updateNow();
    }, 8000);
  },

  isAllowedEndpoint: function (value) {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      return (
        url.protocol === "https:" &&
        ALLOWED_ENDPOINT_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
      );
    } catch (_) {
      return false;
    }
  },

  validateConfig: function (config) {
    const problems = [];

    if (!config || typeof config !== "object") {
      return ["config missing"];
    }

    for (const key of ["authEndpoint", "tokenEndpoint", "apiBase"]) {
      if (!this.isAllowedEndpoint(config[key])) {
        problems.push(`${key} must be an https URL on ${ALLOWED_ENDPOINT_DOMAINS.join(" or ")}`);
      }
    }

    try {
      const redirect = new URL(config.redirectUri);
      if (!["http:", "https:"].includes(redirect.protocol) || redirect.pathname !== CALLBACK_PATH) {
        problems.push(`redirectUri must be an http(s) URL ending in ${CALLBACK_PATH}`);
      }
    } catch (_) {
      problems.push("redirectUri is not a valid URL");
    }

    const tokenFile = config.tokenFile || "tokens.json";
    if (
      typeof tokenFile !== "string" ||
      !/^[\w.-]+\.json$/.test(tokenFile) ||
      [SECRETS_FILE, SETTINGS_TOKEN_FILE].includes(this.dotName(tokenFile))
    ) {
      problems.push("tokenFile must be a plain file name like tokens.json");
    }

    if (config.deviceId !== null && config.deviceId !== undefined && typeof config.deviceId !== "string") {
      problems.push("deviceId must be a string");
    }

    if (config.scope !== undefined && typeof config.scope !== "string") {
      problems.push("scope must be a string");
    }

    if (config.country && (typeof config.country !== "string" || !COUNTRY_PATTERN.test(config.country))) {
      problems.push('country must look like "de-CH" (language-COUNTRY)');
    }

    if (config.authProvider !== undefined && !["auto", "new", "legacy"].includes(config.authProvider)) {
      problems.push('authProvider must be "auto", "new" or "legacy"');
    }

    return problems;
  },

  // Normalizes country to "de-CH" and picks the login provider: the new one
  // unless authProvider is "legacy" ("auto" from an earlier version means new).
  // Endpoints the user changed in config.js are kept; only the defaults are switched.
  applyAuthProvider: function (config) {
    const match = COUNTRY_PATTERN.exec(config.country || "");
    const country = match ? `${match[1].toLowerCase()}-${match[2].toUpperCase()}` : "";
    const provider = config.authProvider === "legacy" ? "legacy" : "new";

    const result = { ...config, country, resolvedAuthProvider: provider };
    if (provider === "legacy") {
      if (config.authEndpoint === NEW_AUTH_ENDPOINT) {
        result.authEndpoint = LEGACY_AUTH_ENDPOINT;
      }
      if (config.tokenEndpoint === NEW_TOKEN_ENDPOINT) {
        result.tokenEndpoint = LEGACY_TOKEN_ENDPOINT;
      }
    } else {
      if (config.authEndpoint === LEGACY_AUTH_ENDPOINT) {
        result.authEndpoint = NEW_AUTH_ENDPOINT;
      }
      if (config.tokenEndpoint === LEGACY_TOKEN_ENDPOINT) {
        result.tokenEndpoint = NEW_TOKEN_ENDPOINT;
      }
    }

    console.log(
      `[MMM-Miele] Login: ${provider} Miele provider` +
      (country ? ` for ${country}` : " (no country set)") +
      ` via ${new URL(result.authEndpoint).host}.`
    );
    return result;
  },

  dotName: function (name) {
    const base = path.basename(String(name));
    return base.startsWith(".") ? base : `.${base}`;
  },

  // Renames a secret file from its old, downloadable name to the dotfile name.
  // Returns the path to read from: the dotfile, or the old file if renaming failed.
  migrateToDotfile: function (legacyName, newName) {
    const legacyPath = path.join(__dirname, legacyName);
    const newPath = path.join(__dirname, newName);

    if (legacyName === newName || !fs.existsSync(legacyPath)) {
      return newPath;
    }

    if (fs.existsSync(newPath)) {
      console.log(
        `[MMM-Miele] Warning: both ${legacyName} and ${newName} exist. ${newName} is used; ` +
        `delete ${legacyName}, it can be downloaded from the MagicMirror web server.`
      );
      return newPath;
    }

    try {
      fs.renameSync(legacyPath, newPath);
      fs.chmodSync(newPath, 0o600);
      console.log(`[MMM-Miele] Renamed ${legacyName} to ${newName} so the web server does not serve it.`);
      return newPath;
    } catch (error) {
      console.log(
        `[MMM-Miele] Warning: could not rename ${legacyName} to ${newName} (${error.message}). ` +
        `${legacyName} can be downloaded from the MagicMirror web server; rename it by hand.`
      );
      return legacyPath;
    }
  },

  // clientId/clientSecret can be kept out of config.js (which MagicMirror sends
  // to every browser): environment variables win, then .secrets.json, then config.
  applySecrets: function (config) {
    const secretsPath = this.migrateToDotfile(LEGACY_SECRETS_FILE, SECRETS_FILE);
    const secretsName = path.basename(secretsPath);
    let fileSecrets = {};
    try {
      fileSecrets = JSON.parse(fs.readFileSync(secretsPath, "utf8")) || {};
    } catch (error) {
      fileSecrets = {};
      console.log(
        error.code === "ENOENT"
          ? `[MMM-Miele] ${secretsName} not found in ${__dirname}.`
          : `[MMM-Miele] Warning: ${secretsName} could not be read (${error.message}). It is ignored.`
      );
    }

    const pick = (envName, key) => {
      if (process.env[envName]) {
        return { value: String(process.env[envName]).trim(), source: envName };
      }
      if (fileSecrets[key]) {
        return { value: String(fileSecrets[key]).trim(), source: secretsName };
      }
      if (config[key]) {
        return { value: String(config[key]).trim(), source: "config.js" };
      }
      return { value: "", source: "nowhere" };
    };

    const id = pick("MIELE_CLIENT_ID", "clientId");
    const secret = pick("MIELE_CLIENT_SECRET", "clientSecret");
    const clientId = id.value;
    const clientSecret = secret.value;

    // The client ID is not secret (it is part of the login link); a shortened
    // form in the log makes it easy to compare with the Developer portal.
    const shortId = clientId.length > 10 ? `${clientId.slice(0, 4)}…${clientId.slice(-4)}` : clientId;
    console.log(
      `[MMM-Miele] Client ID "${shortId}" (${clientId.length} characters) from ${id.source}; ` +
      `client secret from ${secret.source}.`
    );
    if (clientId.includes("@")) {
      console.log(
        "[MMM-Miele] Warning: the client ID looks like an email address. Use the client ID " +
        "from the Miele Developer portal, not your Miele account."
      );
    }

    if (config.clientSecret) {
      console.log(
        "[MMM-Miele] Warning: clientSecret in config.js is visible to every browser that opens MagicMirror. " +
        `Move it to ${SECRETS_FILE} or MIELE_CLIENT_SECRET.`
      );
    }

    return { ...config, clientId, clientSecret };
  },

  ensureRoutesEventually: function () {
    if (this.routesInitialized) {
      return;
    }

    if (this.ensureRoutes()) {
      return;
    }

    if (this.routeRetryTimer) {
      clearTimeout(this.routeRetryTimer);
    }

    this.routeRetryTimer = setTimeout(() => {
      this.ensureRoutesEventually();
    }, 2000);
  },

  getExpressAppSafe: function () {
    if (this.expressApp && typeof this.expressApp.get === "function") {
      return this.expressApp;
    }

    if (this.router && typeof this.router.get === "function") {
      return this.router;
    }

    if (this.parent?.expressApp && typeof this.parent.expressApp.get === "function") {
      return this.parent.expressApp;
    }

    if (this.parent?.app && typeof this.parent.app.get === "function") {
      return this.parent.app;
    }

    return null;
  },

  ensureRoutes: function () {
    if (this.routesInitialized) {
      return true;
    }

    const app = this.getExpressAppSafe();
    if (!app) {
      console.log("[MMM-Miele] Express app not ready yet, retrying route setup.");
      return false;
    }

    // Responses are plain text and never echo request data, so nothing from the
    // URL can end up as HTML on the MagicMirror origin.
    app.get("/MMM-Miele/oauth/start", (req, res) => {
      res.type("text/plain");

      if (!this.config) {
        res.status(503).send("MMM-Miele is not configured yet.");
        return;
      }

      if (this.tokens?.refresh_token) {
        res.status(409).send("MMM-Miele is already authorized. Delete the token file to authorize again.");
        return;
      }

      try {
        res.redirect(this.getOrCreateAuthUrl());
      } catch (error) {
        console.log("[MMM-Miele] Failed to start OAuth:", error.message);
        res.status(500).send("Failed to start OAuth. See the MagicMirror log for details.");
      }
    });

    app.get("/MMM-Miele/oauth/callback", async (req, res) => {
      res.type("text/plain");

      try {
        const { code, state, error } = req.query;

        if (error) {
          throw new Error(`Authorization was denied or failed (${String(error).slice(0, 100)})`);
        }

        if (typeof code !== "string" || !code) {
          throw new Error("Missing authorization code");
        }

        const stateValid =
          typeof state === "string" &&
          typeof this.oauthState === "string" &&
          state.length === this.oauthState.length &&
          crypto.timingSafeEqual(Buffer.from(state), Buffer.from(this.oauthState)) &&
          Date.now() - this.oauthStateCreatedAt < OAUTH_STATE_MAX_AGE;

        if (!stateValid) {
          throw new Error("Invalid or expired OAuth state");
        }

        // Each state can be used only once.
        this.clearPendingAuth();
        await this.exchangeCodeForToken(code);
        this.authBrowserOpened = false;

        res.send("Miele authorization successful. You can close this window.");
        this.updateNow();
      } catch (err) {
        console.log("[MMM-Miele] OAuth callback failed:", err.message);
        res.status(400).send("Miele authorization failed. See the MagicMirror log for details.");
      }
    });

    this.registerSoundRoutes(app);

    this.routesInitialized = true;
    console.log("[MMM-Miele] OAuth and settings routes registered.");
    return true;
  },

  scheduleUpdates: function () {
    if (this.timer) {
      clearInterval(this.timer);
    }

    const interval = Math.max(15000, Number(this.config?.updateInterval) || 60000);
    this.timer = setInterval(() => {
      this.updateNow();
    }, interval);
  },

  updateNow: async function () {
    try {
      if (!this.config) {
        return;
      }

      this.lastUpdateAt = Date.now();

      if (!this.config.clientId || !this.config.clientSecret || !this.config.redirectUri) {
        throw new Error(
          `Missing OAuth2 configuration: clientId, clientSecret (${SECRETS_FILE} or MIELE_CLIENT_SECRET), or redirectUri`
        );
      }

      const token = await this.getValidAccessToken();

      if (!token) {
        const authUrl = this.getOrCreateAuthUrl();

        this.sendSocketNotification("MMM_MIELE_AUTH_REQUIRED", { authUrl });
        this.openAuthUrlOnPi(authUrl);
        return;
      }

      const devices = await this.fetchJson(`${this.config.apiBase}/devices`, token);
      const entries = Object.entries(devices || {});

      if (!entries.length) {
        throw new Error("No devices returned by Miele API");
      }

      let selected;
      if (this.config.deviceId) {
        selected = entries.find(([deviceId]) => deviceId === this.config.deviceId);
        if (!selected) {
          throw new Error(`Configured deviceId not found: ${this.config.deviceId}`);
        }
      } else {
        selected = entries[0];
      }

      const [deviceId, deviceInfo] = selected;
      const ident = deviceInfo?.ident || {};
      const state = await this.fetchJson(
        `${this.config.apiBase}/devices/${encodeURIComponent(deviceId)}/state`,
        token
      );

      const device = this.normalizeDevice(deviceId, ident, state);
      this.sendSocketNotification("MMM_MIELE_STATE", device);
      this.checkProgramFinished(device);
    } catch (error) {
      console.log("[MMM-Miele] updateNow error:", error.message || error);
      this.sendSocketNotification("MMM_MIELE_ERROR", {
        message: error.message || String(error)
      });
    }
  },

  openAuthUrlOnPi: function (authUrl) {
    if (!this.config.autoOpenAuthInBrowser) {
      return;
    }

    if (this.config.autoOpenOnlyOnce && this.authBrowserOpened) {
      return;
    }

    const env = {
      ...process.env,
      DISPLAY: process.env.DISPLAY || ":0",
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`
    };

    execFile("xdg-open", [authUrl], { env }, (error) => {
      if (error) {
        console.log("[MMM-Miele] Failed to open local browser:", error.message);
        return;
      }

      console.log("[MMM-Miele] Opened local browser for OAuth.");
      this.authBrowserOpened = true;
    });
  },

  getOrCreateAuthUrl: function () {
    if (this.pendingAuthUrl && this.oauthState && Date.now() - this.oauthStateCreatedAt < OAUTH_STATE_MAX_AGE) {
      return this.pendingAuthUrl;
    }

    this.oauthState = crypto.randomBytes(24).toString("hex");
    this.oauthStateCreatedAt = Date.now();

    const params = new URLSearchParams({
      client_id: this.config.clientId,
      response_type: "code",
      redirect_uri: this.config.redirectUri,
      state: this.oauthState
    });

    // The legacy provider has no OpenID scopes.
    if (this.config.resolvedAuthProvider !== "legacy") {
      params.set("scope", this.config.scope || "openid mcs_thirdparty_read");
    }

    // Preselects the country on Miele's login page (legacy provider; the new
    // provider ignores it and asks on its own page).
    if (this.config.country) {
      params.set("vg", this.config.country);
    }

    this.pendingAuthUrl = `${this.config.authEndpoint}?${params.toString()}`;
    return this.pendingAuthUrl;
  },

  // The legacy token endpoint takes the country as "vg" as well.
  addCountryToTokenRequest: function (body) {
    if (this.config.resolvedAuthProvider === "legacy" && this.config.country) {
      body.set("vg", this.config.country);
    }
  },

  clearPendingAuth: function () {
    this.pendingAuthUrl = null;
    this.oauthState = null;
    this.oauthStateCreatedAt = 0;
  },

  exchangeCodeForToken: async function (code) {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      code,
      redirect_uri: this.config.redirectUri
    });
    this.addCountryToTokenRequest(body);

    const response = await fetch(this.config.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    });

    if (!response.ok) {
      await this.logErrorBody("Token exchange", response);
      throw new Error(`Token exchange failed (${response.status})`);
    }

    this.setTokens(await response.json());
  },

  refreshAccessToken: async function () {
    if (!this.tokens?.refresh_token) {
      return null;
    }

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: this.tokens.refresh_token
    });
    this.addCountryToTokenRequest(body);

    const response = await fetch(this.config.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    });

    if (!response.ok) {
      await this.logErrorBody("Token refresh", response);

      // A rejected refresh token will never work again: drop it so the module
      // asks for a new authorization instead of failing forever.
      if (response.status === 400 || response.status === 401) {
        this.clearTokens();
      }

      throw new Error(`Token refresh failed (${response.status})`);
    }

    this.setTokens(await response.json());
    return this.tokens.access_token;
  },

  getValidAccessToken: async function () {
    const now = Date.now();

    if (this.tokens?.access_token && now < this.tokenExpiresAt - 60000) {
      return this.tokens.access_token;
    }

    if (this.tokens?.refresh_token) {
      return await this.refreshAccessToken();
    }

    return null;
  },

  setTokens: function (data) {
    this.tokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || this.tokens?.refresh_token || null,
      expires_in: Number(data.expires_in || 3600)
    };

    this.tokenExpiresAt = Date.now() + (this.tokens.expires_in * 1000);
    this.saveTokens();
  },

  // Always a dotfile: "tokens.json" in config.js is stored as ".tokens.json".
  tokenFilePath: function () {
    return path.join(__dirname, this.dotName(this.config.tokenFile || "tokens.json"));
  },

  loadTokens: function () {
    const configured = path.basename(this.config.tokenFile || "tokens.json");
    const readPath = this.migrateToDotfile(configured, this.dotName(configured));

    try {
      const raw = fs.readFileSync(readPath, "utf8");
      const data = JSON.parse(raw);
      this.tokens = data.tokens || null;
      this.tokenExpiresAt = Number(data.tokenExpiresAt || 0);
    } catch (_) {
      this.tokens = null;
      this.tokenExpiresAt = 0;
    }
  },

  saveTokens: function () {
    const file = this.tokenFilePath();

    // Only the MagicMirror user may read the tokens. chmod also fixes files
    // created by older versions with default permissions.
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          tokens: this.tokens,
          tokenExpiresAt: this.tokenExpiresAt
        },
        null,
        2
      ),
      { encoding: "utf8", mode: 0o600 }
    );
    fs.chmodSync(file, 0o600);
  },

  clearTokens: function () {
    this.tokens = null;
    this.tokenExpiresAt = 0;

    try {
      fs.unlinkSync(this.tokenFilePath());
    } catch (_) {
      // No token file yet.
    }
  },

  fetchJson: async function (url, token) {
    let response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json"
      }
    });

    if (response.status === 401 && this.tokens?.refresh_token) {
      const refreshedToken = await this.refreshAccessToken();
      response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${refreshedToken}`,
          Accept: "application/json"
        }
      });
    }

    if (!response.ok) {
      await this.logErrorBody("API request", response);
      throw new Error(`API request failed (${response.status})`);
    }

    return await response.json();
  },

  // Server error bodies go to the log only (shortened), never to the mirror display.
  logErrorBody: async function (label, response) {
    let text = "";
    try {
      text = await response.text();
    } catch (_) {
      text = "";
    }

    console.log(`[MMM-Miele] ${label} failed (${response.status}):`, text.slice(0, 300));
  },

  normalizeDevice: function (deviceId, ident, state) {
    return {
      deviceId,
      name: ident?.deviceName || ident?.type?.value_localized || ident?.type?.value || `Miele ${deviceId}`,
      rawTypeLabel: this.pickValue(ident?.type?.value_localized, ident?.type?.value),
      statusLabel: this.cleanUnknown(this.pickValue(state?.status?.value_localized, state?.status?.value)),
      programPhaseLabel: this.cleanUnknown(this.pickValue(state?.programPhase?.value_localized, state?.programPhase?.value)),
      temperatureLabel: this.cleanUnknown(this.pickValue(state?.temperature?.value_localized, state?.temperature?.value)),
      statusValue: this.cleanRawValue(state?.status?.value),
      statusRaw: this.cleanRawValue(state?.status?.value_raw),
      programPhaseValue: this.cleanRawValue(state?.programPhase?.value),
      deviceTypeValue: this.cleanRawValue(ident?.type?.value),
      elapsedTimeLabel: this.formatTime(state?.elapsedTime),
      remainingTimeLabel: this.formatTime(state?.remainingTime)
    };
  },

  cleanRawValue: function (value) {
    if (value === null || value === undefined || value === -32768 || value === "-32768") {
      return null;
    }

    if (Array.isArray(value)) {
      return value.length ? value[0] : null;
    }

    return value;
  },

  pickValue: function (localized, raw) {
    const localizedValue = this.unwrap(localized);
    if (this.isMeaningful(localizedValue)) {
      return localizedValue;
    }

    const rawValue = this.unwrap(raw);
    if (this.isMeaningful(rawValue)) {
      return rawValue;
    }

    return "";
  },

  unwrap: function (value) {
    if (value === null || value === undefined) {
      return "";
    }

    if (Array.isArray(value)) {
      return value.length > 1 ? value[1] : value[0];
    }

    if (typeof value === "object") {
      if (Object.prototype.hasOwnProperty.call(value, "value_localized")) {
        return this.unwrap(value.value_localized);
      }
      if (Object.prototype.hasOwnProperty.call(value, "value")) {
        return this.unwrap(value.value);
      }
    }

    return String(value);
  },

  isMeaningful: function (value) {
    return value !== "" && value !== null && value !== undefined && value !== "-32768";
  },

  cleanUnknown: function (value) {
    return this.isMeaningful(value) ? value : "";
  },

  formatTime: function (timeObj) {
    if (!timeObj || typeof timeObj !== "object") {
      return "";
    }

    const hrs = Number(timeObj[0] ?? timeObj.hours ?? 0);
    const mins = Number(timeObj[1] ?? timeObj.minutes ?? 0);

    if (Number.isNaN(hrs) || Number.isNaN(mins)) {
      return "";
    }

    return `${hrs}:${String(mins).padStart(2, "0")}`;
  },

  // ---------------------------------------------------------------------------
  // Finish tone
  // ---------------------------------------------------------------------------

  classifyProgramState: function (device) {
    const raw = Number(device?.statusRaw);
    if (MIELE_STATUS_FINISHED.includes(raw)) {
      return "finished";
    }
    if (MIELE_STATUS_ACTIVE.includes(raw)) {
      return "active";
    }

    const s = String(device?.statusLabel || "").toLowerCase();
    if (!s) {
      return "other";
    }
    if (["finish", "done", "complete", "fertig", "programmende", "terminato", "terminé", "finalizado"].some((k) => s.includes(k))) {
      return "finished";
    }
    if (
      s === "uso" ||
      ["in use", "run", "progress", "läuft", "en cours", "esecuzione", "in benutzung", "utilisation", "pause", "pausa"].some((k) => s.includes(k))
    ) {
      return "active";
    }
    return "other";
  },

  checkProgramFinished: function (device) {
    const current = this.classifyProgramState(device);
    const previous = this.lastProgramState;
    this.lastProgramState = current;

    // Only a change from a running program to "finished" rings. The first poll
    // after a start only sets the baseline, so restarting MagicMirror never rings.
    if (previous !== "active" || current !== "finished") {
      return;
    }

    const settings = this.soundSettings;
    if (!settings.enabled) {
      return;
    }
    if (this.isQuietTime(settings.quietHours, new Date())) {
      console.log("[MMM-Miele] Program finished during quiet hours, tone skipped.");
      return;
    }

    console.log("[MMM-Miele] Program finished, playing tone.");
    this.sendSocketNotification("MMM_MIELE_PLAY_TONE", { settings, reason: "finished" });
  },

  isQuietTime: function (quietHours, date) {
    if (!quietHours || !quietHours.enabled) {
      return false;
    }
    const toMinutes = (value) => {
      const [h, m] = value.split(":").map(Number);
      return h * 60 + m;
    };
    const now = date.getHours() * 60 + date.getMinutes();
    const start = toMinutes(quietHours.start);
    const end = toMinutes(quietHours.end);

    if (start === end) {
      return false;
    }
    // A range like 22:00-07:00 runs over midnight.
    return start < end ? now >= start && now < end : now >= start || now < end;
  },

  soundSettingsPath: function () {
    return path.join(__dirname, SOUND_SETTINGS_FILE);
  },

  loadSoundSettings: function () {
    try {
      const data = JSON.parse(fs.readFileSync(this.soundSettingsPath(), "utf8"));
      return this.validateSoundSettings({ ...DEFAULT_SOUND_SETTINGS, ...data }).settings;
    } catch (_) {
      return JSON.parse(JSON.stringify(DEFAULT_SOUND_SETTINGS));
    }
  },

  saveSoundSettings: function (settings) {
    fs.writeFileSync(this.soundSettingsPath(), JSON.stringify(settings, null, 2), "utf8");
    this.soundSettings = settings;
  },

  listSoundFiles: function () {
    try {
      return fs
        .readdirSync(path.join(__dirname, SOUNDS_DIR))
        .filter((name) => SOUND_FILE_PATTERN.test(name))
        .sort();
    } catch (_) {
      return [];
    }
  },

  // Returns { settings, problems }. Unknown fields are dropped; invalid values
  // keep their defaults and are reported.
  validateSoundSettings: function (input) {
    const problems = [];
    const src = input && typeof input === "object" ? input : {};
    const settings = JSON.parse(JSON.stringify(DEFAULT_SOUND_SETTINGS));

    if (typeof src.enabled === "boolean") {
      settings.enabled = src.enabled;
    } else if (src.enabled !== undefined) {
      problems.push("enabled must be true or false");
    }

    if (src.tone !== undefined) {
      const tone = String(src.tone);
      const isBuiltin = BUILTIN_TONES.includes(tone);
      const isFile = tone.startsWith("file:") && this.listSoundFiles().includes(tone.slice(5));
      if (isBuiltin || isFile) {
        settings.tone = tone;
      } else {
        problems.push("unknown tone");
      }
    }

    if (src.volume !== undefined) {
      const volume = Number(src.volume);
      if (Number.isInteger(volume) && volume >= 0 && volume <= 100) {
        settings.volume = volume;
      } else {
        problems.push("volume must be a whole number from 0 to 100");
      }
    }

    if (src.repeat !== undefined) {
      const repeat = Number(src.repeat);
      if (Number.isInteger(repeat) && repeat >= 1 && repeat <= 10) {
        settings.repeat = repeat;
      } else {
        problems.push("repeat must be a whole number from 1 to 10");
      }
    }

    const quiet = src.quietHours;
    if (quiet && typeof quiet === "object") {
      if (typeof quiet.enabled === "boolean") {
        settings.quietHours.enabled = quiet.enabled;
      }
      for (const key of ["start", "end"]) {
        if (quiet[key] === undefined) {
          continue;
        }
        if (typeof quiet[key] === "string" && TIME_PATTERN.test(quiet[key])) {
          settings.quietHours[key] = quiet[key];
        } else {
          problems.push(`quietHours.${key} must be HH:MM`);
        }
      }
    }

    return { settings, problems };
  },

  // Changes must come from the settings page itself: JSON only (a form on another
  // site cannot send that without a CORS preflight, which is never allowed) and,
  // when the browser sends an Origin, the same host.
  isTrustedWriteRequest: function (req) {
    const type = String(req.headers["content-type"] || "").toLowerCase();
    if (!type.startsWith("application/json")) {
      return false;
    }
    const origin = req.headers.origin;
    if (!origin) {
      return true;
    }
    try {
      return new URL(origin).host === req.headers.host;
    } catch (_) {
      return false;
    }
  },

  readJsonBody: function (req) {
    // Use a body that a parser in MagicMirror already read, if there is one.
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      return Promise.resolve(req.body);
    }

    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("Request body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? JSON.parse(text) : {});
        } catch (_) {
          reject(new Error("Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  },

  // ---------------------------------------------------------------------------
  // Settings page access token
  // ---------------------------------------------------------------------------

  // Order: MIELE_SETTINGS_TOKEN, then .settings-token.json (created with a
  // random token on first start). Never from config.js, which MagicMirror sends
  // to every browser.
  loadSettingsToken: function () {
    let token = process.env.MIELE_SETTINGS_TOKEN || "";
    let source = "MIELE_SETTINGS_TOKEN";

    const tokenFile = path.join(__dirname, SETTINGS_TOKEN_FILE);
    if (!token) {
      try {
        token = JSON.parse(fs.readFileSync(tokenFile, "utf8")).token || "";
        source = SETTINGS_TOKEN_FILE;
      } catch (_) {
        token = "";
      }
    }

    if (!token) {
      token = crypto.randomBytes(18).toString("base64url");
      source = SETTINGS_TOKEN_FILE;
      try {
        fs.writeFileSync(tokenFile, JSON.stringify({ token }, null, 2), { encoding: "utf8", mode: 0o600 });
        fs.chmodSync(tokenFile, 0o600);
        console.log(`[MMM-Miele] Created a settings page token in ${SETTINGS_TOKEN_FILE}: ${token}`);
      } catch (error) {
        console.log("[MMM-Miele] Could not save settings token:", error.message);
      }
    }

    token = String(token);
    if (token.length < 12) {
      console.log(`[MMM-Miele] Warning: the settings token from ${source} is shorter than 12 characters.`);
    }
    console.log(`[MMM-Miele] Settings page token loaded from ${source}.`);
    return token;
  },

  // The cookie holds a value derived from the token, not the token itself.
  // Changing the token logs out every browser.
  sessionValue: function () {
    return crypto.createHmac("sha256", this.settingsToken).update("mmm-miele-settings-session").digest("base64url");
  },

  safeEqual: function (a, b) {
    const ha = crypto.createHash("sha256").update(String(a)).digest();
    const hb = crypto.createHash("sha256").update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
  },

  getCookie: function (req, name) {
    const header = String(req.headers.cookie || "");
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index > 0 && part.slice(0, index).trim() === name) {
        return decodeURIComponent(part.slice(index + 1).trim());
      }
    }
    return "";
  },

  isAuthorized: function (req) {
    if (!this.settingsToken) {
      return false;
    }

    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Bearer ")) {
      // Counts toward the same limit as the login form, so it cannot be used to guess.
      if (this.loginBlocked()) {
        return false;
      }
      if (this.safeEqual(auth.slice(7), this.settingsToken)) {
        return true;
      }
      this.loginFailures.push(Date.now());
      return false;
    }

    const cookie = this.getCookie(req, SESSION_COOKIE);
    return !!cookie && this.safeEqual(cookie, this.sessionValue());
  },

  setSessionCookie: function (req, res, value, maxAge) {
    const parts = [
      `${SESSION_COOKIE}=${value}`,
      "Path=/MMM-Miele",
      `Max-Age=${maxAge}`,
      "HttpOnly",
      "SameSite=Strict"
    ];
    if (req.secure || req.headers["x-forwarded-proto"] === "https") {
      parts.push("Secure");
    }
    res.set("Set-Cookie", parts.join("; "));
  },

  // At most LOGIN_MAX_FAILURES wrong tokens per LOGIN_WINDOW, for all clients together.
  loginBlocked: function () {
    const now = Date.now();
    this.loginFailures = this.loginFailures.filter((t) => now - t < LOGIN_WINDOW);
    return this.loginFailures.length >= LOGIN_MAX_FAILURES;
  },

  tryLogin: function (req, res, token) {
    if (this.loginBlocked()) {
      return "blocked";
    }
    if (typeof token !== "string" || !token || !this.safeEqual(token, this.settingsToken)) {
      this.loginFailures.push(Date.now());
      console.log("[MMM-Miele] Settings page: wrong token.");
      return "wrong";
    }
    this.setSessionCookie(req, res, this.sessionValue(), SESSION_MAX_AGE);
    return "ok";
  },

  registerSoundRoutes: function (app) {
    // The page itself contains no settings; it shows a token form until the
    // API accepts the browser. A link with ?token=... logs in directly and
    // then redirects, so the token does not stay in the address bar.
    app.get("/MMM-Miele/settings", (req, res) => {
      res.set("Cache-Control", "no-store");
      res.set("Referrer-Policy", "no-referrer");

      if (typeof req.query?.token === "string") {
        const result = this.tryLogin(req, res, req.query.token);
        res.redirect(result === "ok" ? "/MMM-Miele/settings" : `/MMM-Miele/settings?login=${result}`);
        return;
      }

      res.sendFile(path.join(__dirname, "public", "settings.html"));
    });

    app.get("/MMM-Miele/api/sound", (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!this.isAuthorized(req)) {
        res.status(401).json({ error: "Token required" });
        return;
      }
      res.json({
        settings: this.soundSettings,
        tones: BUILTIN_TONES,
        files: this.listSoundFiles()
      });
    });

    if (typeof app.post !== "function") {
      console.log("[MMM-Miele] Express app has no POST support; settings page is read-only.");
      return;
    }

    const handleWrite = (handler, { requireAuth = true } = {}) => async (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!this.isTrustedWriteRequest(req)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      if (requireAuth && !this.isAuthorized(req)) {
        res.status(401).json({ error: "Token required" });
        return;
      }
      let body;
      try {
        body = await this.readJsonBody(req);
      } catch (error) {
        res.status(400).json({ error: error.message });
        return;
      }
      handler(body, res, req);
    };

    app.post("/MMM-Miele/api/login", handleWrite((body, res, req) => {
      const result = this.tryLogin(req, res, body.token);
      if (result === "blocked") {
        res.status(429).json({ error: "Too many wrong tokens. Try again in 15 minutes." });
      } else if (result === "wrong") {
        res.status(401).json({ error: "Wrong token" });
      } else {
        res.json({ ok: true });
      }
    }, { requireAuth: false }));

    app.post("/MMM-Miele/api/logout", handleWrite((body, res, req) => {
      this.setSessionCookie(req, res, "", 0);
      res.json({ ok: true });
    }, { requireAuth: false }));

    app.post("/MMM-Miele/api/sound", handleWrite((body, res) => {
      const { settings, problems } = this.validateSoundSettings({ ...this.soundSettings, ...body });
      if (problems.length) {
        res.status(400).json({ error: problems.join("; ") });
        return;
      }
      try {
        this.saveSoundSettings(settings);
      } catch (error) {
        console.log("[MMM-Miele] Failed to save sound settings:", error.message);
        res.status(500).json({ error: "Could not save settings. See the MagicMirror log." });
        return;
      }
      console.log("[MMM-Miele] Sound settings saved.");
      res.json({ settings });
    }));

    // Plays the given (unsaved) settings on the mirror, ignoring quiet hours.
    app.post("/MMM-Miele/api/sound/test", handleWrite((body, res) => {
      const { settings, problems } = this.validateSoundSettings({ ...this.soundSettings, ...body });
      if (problems.length) {
        res.status(400).json({ error: problems.join("; ") });
        return;
      }
      this.sendSocketNotification("MMM_MIELE_PLAY_TONE", { settings, reason: "test" });
      res.json({ ok: true });
    }));
  }
});