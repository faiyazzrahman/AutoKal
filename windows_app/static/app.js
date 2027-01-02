/* AutoKal Windows Desktop Frontend Controller */
(() => {
  "use strict";

  const PAGE_SIZE = 100;
  const BOOT_CACHE_KEY = "autokal_boot_cache_v1";
  const VIEW_CACHE_PREFIX = "autokal_view_v1_";
  const memCache = {
    leads: new Map(),      // qs -> { ts, leads, total }
    journey: new Map(),    // leadId -> { ts, data }
    history: new Map(),    // leadId -> { ts, logs }
    analytics: new Map(),  // phaseKey -> { ts, data }
    views: new Map(),      // viewKey -> { ts, data }
    lastWriteTs: 0,
  };

  function clearClientCaches(includePersistent = false) {
    memCache.leads.clear();
    memCache.journey.clear();
    memCache.history.clear();
    memCache.analytics.clear();
    memCache.views.clear();
    memCache.lastWriteTs = Date.now();
    if (includePersistent) {
      try {
        localStorage.removeItem(BOOT_CACHE_KEY);
        const toRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(VIEW_CACHE_PREFIX)) toRemove.push(k);
        }
        toRemove.forEach((k) => localStorage.removeItem(k));
      } catch (_) {}
    }
  }

  function saveViewCache(key, data) {
    const now = Date.now();
    memCache.views.set(key, { ts: now, data });
    try {
      const uid = state.profile?.id || parseJwtSub(state.token);
      if (!uid) return;
      localStorage.setItem(
        VIEW_CACHE_PREFIX + key,
        JSON.stringify({ uid, ts: now, data })
      );
    } catch (_) {}
  }

  function isCacheFresh(entry, ttlMs) {
    return Boolean(entry && entry.ts > memCache.lastWriteTs && Date.now() - entry.ts < ttlMs);
  }

  function loadViewCache(key, maxAgeMs = 12 * 60 * 60 * 1000) {
    const mem = memCache.views.get(key);
    if (mem && Date.now() - mem.ts <= maxAgeMs) return mem;
    try {
      const raw = localStorage.getItem(VIEW_CACHE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const curUid = state.profile?.id || parseJwtSub(state.token);
      if (!parsed || !parsed.uid || (curUid && parsed.uid !== curUid)) return null;
      if (Date.now() - (parsed.ts || 0) > maxAgeMs) return null;
      const entry = { ts: parsed.ts || 0, data: parsed.data };
      memCache.views.set(key, entry);
      return entry;
    } catch (_) {
      return null;
    }
  }

  function parseJwtSub(token) {
    try {
      const part = String(token || "").split(".")[1];
      if (!part) return "";
      const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const pad = "=".repeat((4 - (b64.length % 4)) % 4);
      const payload = JSON.parse(atob(b64 + pad));
      return payload && payload.sub ? String(payload.sub) : "";
    } catch (_) {
      return "";
    }
  }

  function saveBootSnapshot(payload) {
    try {
      const uid = payload?.me?.user_id || parseJwtSub(state.token);
      if (!uid) return;
      const compact = {
        uid,
        savedAt: Date.now(),
        me: payload.me,
        health: payload.health,
        active_phase_id: payload.active_phase_id ?? state.activePhaseId,
        team: payload.team || state.team,
        filters: payload.filters,
        phases: payload.phases || state.phases,
        scripts: payload.scripts || state.scripts,
        devices: payload.devices || state.devices,
        queue_counts: payload.queue_counts || state.queueCounts,
        leads_page: payload.leads_page
          ? {
              total: payload.leads_page.total || 0,
              leads: (payload.leads_page.leads || []).slice(0, PAGE_SIZE),
            }
          : { total: state.totalLeads, leads: state.leads.slice(0, PAGE_SIZE) },
      };
      localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify(compact));
    } catch (_) {}
  }

  function loadBootSnapshot() {
    try {
      const raw = localStorage.getItem(BOOT_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const curUid = parseJwtSub(state.token);
      if (!parsed || !parsed.uid || (curUid && parsed.uid !== curUid)) return null;
      // Ignore snapshots older than 24 hours
      if (Date.now() - (parsed.savedAt || 0) > 24 * 60 * 60 * 1000) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  const SAVED_DISPOSITIONS = new Set([
    "Interested",
    "Callback",
    "No Answer",
    "Switched Off",
    "Busy",
    "Not Interested",
    "Wrong Number",
    "Admitted",
    "Completed",
  ]);
  const state = {
    token: localStorage.getItem("autokal_token") || "",
    refreshToken: localStorage.getItem("autokal_refresh") || "",
    user: null,
    profile: null,
    authMode: "login",
    leads: [],
    totalLeads: 0,
    page: 0,
    selectedLeadId: null,
    checkedIds: new Set(),
    devices: [],
    selectedDeviceId: localStorage.getItem("autokal_device") || "",
    team: [],
    campaigns: [],
    phases: [],
    scripts: [],
    selectedScriptKey: "global",
    scriptEditMode: false,
    scriptFontSize: Number(localStorage.getItem("autokal_script_font") || 14),
    lastSeenScriptStamp: localStorage.getItem("autokal_script_seen") || "",
    activePhaseId: localStorage.getItem("autokal_phase_id") ? Number(localStorage.getItem("autokal_phase_id")) : null,
    assignPhaseId: null,
    analyticsPhaseId: null,
    analyticsDailyPhaseId: null,
    lastAnalyticsData: null,
    cachedFilters: { schools: [], grades: [], coaching_centers: [], groups: [] },
    enrollSelectedLeadIds: [],
    enrollStatuses: new Set(),
    phaseModalColor: "#4f46e5",
    pendingFollowupSourcePhaseId: null,
    queueFilter: "to_call",
    adminScope: "",
    queueCounts: {},
    filtersOpen: false,
    currentView: "dialer",
    demoCsvAvailable: false,
    assignOverview: null,
    assignSource: "unassigned",
    assignMode: "even_split",
    assignMatchCount: 0,
    reclaimFromUserId: null,
    lastCreatedInviteText: "",
    activeCall: null,
    incomingLead: null,
    ringInterval: null,
    lastCallState: null,
    endingRequestedAt: 0,
    callTimerInterval: null,
    muted: false,
    speaker: false,
    autoDial: false,
    autoDialTimer: null,
    autoDialRemaining: 0,
    ws: null,
    wsReconnectTimer: null,
    httpSyncTimer: null,
    refreshPromise: null,
    refreshTimer: null,
    activeDisposition: "Pending",
  };

  const $ = (id) => document.getElementById(id);

  // ── Utilities ───────────────────────────────────────────────────────────────

  function toast(msg, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("toast-container").appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function statusClass(status) {
    return "st-" + String(status || "pending").toLowerCase().replace(/\s+/g, "-");
  }

  function numStatusBadge(status) {
    if (status === "Valid") return '<span class="badge badge-valid">Valid</span>';
    if (status === "Manual Input Needed") return '<span class="badge badge-manual">Manual Input</span>';
    if (status === "Missing") return '<span class="badge badge-missing">Missing</span>';
    return '<span class="badge badge-invalid">Invalid</span>';
  }

  function previewNormalizeBD(raw) {
    const val = (raw || "").trim();
    if (!val) return { text: "Missing", cls: "badge-missing" };
    if (val.toUpperCase().includes("MANUAL")) return { text: "Manual Input", cls: "badge-manual" };
    let cleaned = val.replace(/[\s\-().]/g, "");
    if (cleaned.startsWith("+880")) cleaned = "0" + cleaned.slice(4);
    else if (cleaned.startsWith("880") && cleaned.length === 13) cleaned = "0" + cleaned.slice(3);
    else if (cleaned.startsWith("1") && cleaned.length === 10 && /^\d+$/.test(cleaned)) cleaned = "0" + cleaned;
    if (/^01[3-9]\d{8}$/.test(cleaned) || /^\+\d{8,15}$/.test(cleaned)) {
      return { text: `Valid → ${cleaned}`, cls: "badge-valid" };
    }
    return { text: "Invalid format", cls: "badge-invalid" };
  }

  function parseJwtExpMs(token) {
    try {
      const part = String(token || "").split(".")[1];
      if (!part) return 0;
      const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const pad = "=".repeat((4 - (b64.length % 4)) % 4);
      const payload = JSON.parse(atob(b64 + pad));
      return payload && typeof payload.exp === "number" ? payload.exp * 1000 : 0;
    } catch (_) {
      return 0;
    }
  }

  function isTokenFresh(token, bufferMs = 8 * 60 * 1000) {
    const expMs = parseJwtExpMs(token);
    return expMs > 0 && expMs - Date.now() > bufferMs;
  }

  function scheduleProactiveRefresh() {
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (!state.token || !state.refreshToken) return;
    const expMs = parseJwtExpMs(state.token);
    // Refresh 10 minutes before JWT expiry (minimum 30s delay, fallback 40m if exp missing)
    const delayMs = expMs > 0
      ? Math.max(30 * 1000, Math.min(45 * 60 * 1000, expMs - Date.now() - 10 * 60 * 1000))
      : 40 * 60 * 1000;
    state.refreshTimer = setTimeout(async () => {
      if (!state.refreshToken) return;
      const status = await tryRefreshSession(state.token, true);
      if (status === "ok" || status === "transient") {
        // Retry in 60s if network was briefly unavailable; otherwise scheduled by saveSession
        if (status === "transient") {
          state.refreshTimer = setTimeout(() => tryRefreshSession(state.token, true), 60 * 1000);
        }
      }
    }, delayMs);
  }

  let activeRequests = 0;
  let progressTimer = null;

  function beginTopProgress(path) {
    if (path.startsWith("/api/sync")) return false;
    activeRequests++;
    if (activeRequests === 1) {
      clearTimeout(progressTimer);
      progressTimer = setTimeout(() => {
        if (activeRequests > 0 && $("top-progress")) {
          $("top-progress").classList.add("active");
        }
      }, 90);
    }
    return true;
  }

  function endTopProgress(tracked) {
    if (!tracked) return;
    activeRequests = Math.max(0, activeRequests - 1);
    if (activeRequests === 0) {
      clearTimeout(progressTimer);
      if ($("top-progress")) $("top-progress").classList.remove("active");
    }
  }

  function hideBootLoader() {
    const el = $("app-loader");
    if (!el || el.classList.contains("fade-out")) return;
    el.classList.add("fade-out");
    setTimeout(() => el.classList.add("hidden"), 300);
  }

  function renderTableSkeleton() {
    const tbody = $("leads-tbody");
    if (!tbody) return;
    const isAdmin = isAdminUser();
    const widths = [
      ["68%", "44%"],
      ["54%", "38%"],
      ["74%", "52%"],
      ["60%", "40%"],
      ["64%", "46%"],
    ];
    tbody.innerHTML = widths
      .map(
        ([w1, w2]) => `
          <tr class="skel-row">
            <td class="col-check"></td>
            <td class="col-sl"><div class="skel-bar" style="width:22px"></div></td>
            <td><div class="skel-bar" style="width:${w1}"></div><div class="skel-bar sm" style="width:${w2}"></div></td>
            <td><div class="skel-bar" style="width:94px"></div></td>
            ${isAdmin ? '<td><div class="skel-bar" style="width:66px"></div></td>' : ""}
            <td><div class="skel-bar" style="width:72px"></div></td>
            <td class="col-num"><div class="skel-bar" style="width:26px;margin:auto"></div></td>
            <td><div class="skel-bar" style="width:84%"></div></td>
            <td class="col-actions"><div class="skel-bar" style="width:32px;margin-left:auto"></div></td>
          </tr>
        `
      )
      .join("");
  }

  async function api(path, options = {}, retryRefresh = true) {
    // Sync latest token from localStorage in case another tab refreshed it
    const storedTok = localStorage.getItem("autokal_token") || "";
    if (storedTok && storedTok !== state.token) {
      state.token = storedTok;
      state.refreshToken = localStorage.getItem("autokal_refresh") || state.refreshToken;
    }

    // Proactively refresh before sending if token expires in < 2 minutes
    if (retryRefresh && state.token && state.refreshToken && !isTokenFresh(state.token, 2 * 60 * 1000)) {
      await tryRefreshSession(state.token, false);
    }

    const { responseType, ...fetchOptions } = options;
    const usedToken = state.token;
    const headers = Object.assign({}, fetchOptions.headers || {});
    if (usedToken && !headers.Authorization) {
      headers.Authorization = `Bearer ${usedToken}`;
    }
    if (fetchOptions.body && !(fetchOptions.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const trackedProgress = beginTopProgress(path);
    let resp;
    try {
      resp = await fetch(path, { ...fetchOptions, headers });
    } finally {
      endTopProgress(trackedProgress);
    }
    if (resp.status === 401 && retryRefresh && (state.refreshToken || localStorage.getItem("autokal_refresh"))) {
      const status = await tryRefreshSession(usedToken, false);
      if (status === "ok") return api(path, options, false);
      if (status === "invalid") {
        clearSession();
        showAuth();
        throw new Error("Session signed out. Please sign in again.");
      }
      throw new Error("Connection issue while refreshing session. Retrying…");
    }
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const data = await resp.json();
        detail = data.detail || data.message || detail;
      } catch (_) {}
      throw new Error(detail);
    }
    if (responseType === "blob") return resp.blob();
    const method = String(fetchOptions.method || "GET").toUpperCase();
    if (["POST", "PATCH", "PUT", "DELETE"].includes(method) && !path.startsWith("/api/auth/") && !path.includes("/preview")) {
      clearClientCaches(false);
    }
    const ct = resp.headers.get("content-type") || "";
    if (ct.includes("application/json")) return resp.json();
    return resp.text();
  }

  async function _doRefreshUnderLock(failedToken, forceRefresh) {
    // Re-read localStorage inside lock: another tab or concurrent call may already have rotated tokens!
    const latestToken = localStorage.getItem("autokal_token") || state.token;
    const latestRefresh = localStorage.getItem("autokal_refresh") || state.refreshToken;
    if (!latestRefresh) return "invalid";

    if (!forceRefresh && latestToken && latestToken !== failedToken && isTokenFresh(latestToken, 2 * 60 * 1000)) {
      state.token = latestToken;
      state.refreshToken = latestRefresh;
      scheduleProactiveRefresh();
      return "ok";
    }
    if (forceRefresh && latestToken && isTokenFresh(latestToken, 12 * 60 * 1000)) {
      state.token = latestToken;
      state.refreshToken = latestRefresh;
      scheduleProactiveRefresh();
      return "ok";
    }

    try {
      const resp = await fetch("/api/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: latestRefresh }),
      });
      if (resp.ok) {
        const data = await resp.json();
        saveSession(data.access_token, data.refresh_token || latestRefresh, data.user, data.profile);
        return "ok";
      }
      // Re-check localStorage in case another tab rotated while our request was in flight
      const afterToken = localStorage.getItem("autokal_token") || "";
      if (afterToken && afterToken !== latestToken && isTokenFresh(afterToken, 2 * 60 * 1000)) {
        state.token = afterToken;
        state.refreshToken = localStorage.getItem("autokal_refresh") || latestRefresh;
        scheduleProactiveRefresh();
        return "ok";
      }
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        return "invalid";
      }
      return "transient";
    } catch (_) {
      return "transient";
    }
  }

  async function tryRefreshSession(failedToken = "", forceRefresh = false) {
    if (state.refreshPromise) return state.refreshPromise;
    state.refreshPromise = (async () => {
      try {
        if (navigator.locks && typeof navigator.locks.request === "function") {
          return await navigator.locks.request("autokal_auth_refresh", () =>
            _doRefreshUnderLock(failedToken, forceRefresh)
          );
        }
        return await _doRefreshUnderLock(failedToken, forceRefresh);
      } finally {
        state.refreshPromise = null;
      }
    })();
    return state.refreshPromise;
  }

  function saveSession(token, refresh, user, profile) {
    state.token = token || "";
    state.refreshToken = refresh || "";
    if (user) state.user = user;
    if (profile) state.profile = profile;
    localStorage.setItem("autokal_token", state.token);
    localStorage.setItem("autokal_refresh", state.refreshToken);
    scheduleProactiveRefresh();
  }

  function clearSession() {
    state.token = "";
    state.refreshToken = "";
    state.user = null;
    state.profile = null;
    localStorage.removeItem("autokal_token");
    localStorage.removeItem("autokal_refresh");
    clearClientCaches(true);
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    if (state.httpSyncTimer) {
      clearInterval(state.httpSyncTimer);
      state.httpSyncTimer = null;
    }
  }

  // ── Auth Screen ─────────────────────────────────────────────────────────────

  function showAuth() {
    $("app-shell").classList.add("hidden");
    $("auth-screen").classList.remove("hidden");
    hideBootLoader();
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    $("tab-login").classList.toggle("active", mode === "login");
    $("tab-signup").classList.toggle("active", mode === "signup");
    $("signup-name-group").classList.toggle("hidden", mode !== "signup");
    $("auth-hint").classList.toggle("hidden", mode !== "signup");
    $("auth-submit").textContent = mode === "signup" ? "Create Account" : "Sign In";
    $("auth-error").classList.add("hidden");
    $("auth-success").classList.add("hidden");
  }

  async function handleAuthSubmit(e) {
    e.preventDefault();
    const email = $("auth-email").value.trim();
    const password = $("auth-password").value;
    const fullName = $("auth-name").value.trim();
    $("auth-error").classList.add("hidden");
    $("auth-success").classList.add("hidden");
    $("auth-submit").disabled = true;

    try {
      if (state.authMode === "signup") {
        const res = await api(
          "/api/auth/signup",
          {
            method: "POST",
            body: JSON.stringify({ email, password, full_name: fullName || email.split("@")[0] }),
          },
          false
        );
        if (res.confirmation_required) {
          $("auth-success").textContent = "Account created! Check your email to confirm, then sign in.";
          $("auth-success").classList.remove("hidden");
          setAuthMode("login");
          return;
        }
        saveSession(res.access_token, res.refresh_token, res.user, res.profile);
      } else {
        const res = await api(
          "/api/auth/login",
          { method: "POST", body: JSON.stringify({ email, password }) },
          false
        );
        saveSession(res.access_token, res.refresh_token, res.user, res.profile);
      }
      await enterApp();
    } catch (err) {
      $("auth-error").textContent = err.message;
      $("auth-error").classList.remove("hidden");
    } finally {
      $("auth-submit").disabled = false;
    }
  }

  function applyTeamData(members) {
    state.team = members || [];
    const assigneeSel = $("filter-assignee");
    if (assigneeSel) {
      const current = assigneeSel.value;
      assigneeSel.innerHTML =
        '<option value="">All Callers</option><option value="mine">Assigned to Me</option><option value="unassigned">Unassigned Pool</option>' +
        state.team
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)}</option>`)
          .join("");
      assigneeSel.value = current;
    }
    if ($("edit-assignee")) {
      const curEdit = $("edit-assignee").value;
      $("edit-assignee").innerHTML =
        '<option value="">Unassigned Pool</option>' +
        state.team
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)} (${m.role})</option>`)
          .join("");
      $("edit-assignee").value = curEdit;
    }
    if ($("csv-assign-caller")) {
      $("csv-assign-caller").innerHTML = state.team
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)} (${m.role})</option>`)
        .join("");
    }
  }

  function applyFiltersData(f) {
    if (!f) return;
    state.campaigns = f.campaigns || [];
    state.cachedFilters = {
      schools: f.schools || [],
      grades: f.grades || [],
      coaching_centers: f.coaching_centers || [],
      groups: f.groups || [],
    };
    if ($("filter-campaign")) {
      const sel = $("filter-campaign");
      const cur = sel.value;
      sel.innerHTML =
        '<option value="">All Sheets / Batches</option>' +
        state.campaigns.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");
      sel.value = cur;
    }
    fillSelect($("filter-coaching"), f.coaching_centers, "All Coaching Centers");
    fillSelect($("filter-school"), f.schools, "All Schools");
    fillSelect($("filter-grade"), f.grades, "All Classes");
    fillSelect($("filter-group"), f.groups, "All Groups");
  }

  function applyQueueCountsData(c) {
    if (!c) return;
    state.queueCounts = c;
    $("q-cnt-to-call").textContent = String(c.to_call || 0);
    $("q-cnt-callbacks").textContent = String(c.callbacks || 0);
    $("q-cnt-completed").textContent = String(c.completed || 0);
    $("q-cnt-fix").textContent = String(c.needs_fix || 0);
    $("q-cnt-all").textContent = String(c.all || 0);
    $("nav-count-leads").textContent = String(isAdminUser() ? (c.all || 0) : (c.to_call || 0));
    if ($("nav-count-followups")) $("nav-count-followups").textContent = String(c.callbacks || 0);
    if ($("nav-count-unassigned")) $("nav-count-unassigned").textContent = String(c.unassigned_total || 0);
    if ($("scope-cnt-unassigned")) $("scope-cnt-unassigned").textContent = String(c.unassigned_total || 0);

    if (!isAdminUser()) {
      const total = c.all || 0;
      const done = c.completed || 0;
      const pct = total ? Math.round((done / total) * 100) : 0;
      $("caller-progress-text").textContent = `${done}/${total} done • ${c.my_called_today || 0} today`;
      $("caller-progress-fill").style.width = `${pct}%`;
    }
  }

  function applyPhasesData(phasesList) {
    state.phases = phasesList || [];
    const isAdmin = isAdminUser();
    const myAssignedPhases = state.phases.filter((p) => p.status !== "archived" && (isAdmin || (p.total || 0) > 0));
    if (state.activePhaseId && !myAssignedPhases.some((p) => Number(p.id) === Number(state.activePhaseId))) {
      state.activePhaseId = null;
      localStorage.removeItem("autokal_phase_id");
    }
    if (!isAdmin && !state.activePhaseId && myAssignedPhases.length) {
      const preferred = myAssignedPhases.find((p) => p.status === "active" && (p.to_call || 0) > 0)
        || myAssignedPhases.find((p) => p.status === "active")
        || myAssignedPhases[0];
      if (preferred) {
        state.activePhaseId = Number(preferred.id);
        localStorage.setItem("autokal_phase_id", String(state.activePhaseId));
      }
    }
    const activeCount = myAssignedPhases.filter((p) => p.status === "active").length;
    if ($("nav-count-phases")) $("nav-count-phases").textContent = String(activeCount || myAssignedPhases.length);
    renderDialerPhasePills();
    syncPhaseDropdowns();
    renderActivePhaseScript();
  }

  function applyBootstrapPayload(data, isFromCache = false) {
    const me = data.me || {};
    const health = data.health || {};
    state.profile = me.profile || state.profile;
    state.demoCsvAvailable = Boolean(health.demo_csv_available);
    $("user-name").textContent = me.profile?.full_name || me.email || "Caller";
    $("user-role").textContent = me.profile?.role || "caller";

    const isAdmin = me.profile?.role === "admin";
    $("nav-label-dialer").textContent = isAdmin ? "Dialer & Leads" : "My Calls";
    $("nav-label-analytics").textContent = isAdmin ? "Live Analytics" : "My Progress";
    $("nav-icon-team").textContent = isAdmin ? "👥" : "📱";
    $("nav-label-team").textContent = isAdmin ? "Team & Devices" : "Phone Setup";
    if ($("team-view-title")) {
      $("team-view-title").textContent = isAdmin ? "Team & Paired Android SIM Devices" : "Android Phone Setup";
      $("team-view-subtitle").textContent = isAdmin
        ? "Manage caller accounts, lead assignment roles, and connected Android caller phones."
        : "Pair your Android SIM phone to make calls and answer call-backs directly from your browser.";
    }

    $("nav-assign").classList.toggle("hidden", !isAdmin);
    $("admin-scope-pills").classList.toggle("hidden", !isAdmin);
    $("caller-progress-wrap").classList.toggle("hidden", isAdmin);
    $("filter-assignee").classList.toggle("hidden", !isAdmin);
    $("th-assignee").classList.toggle("hidden", !isAdmin);
    $("edit-assignee-wrap").classList.toggle("hidden", !isAdmin);
    $("btn-import-csv").classList.toggle("hidden", !isAdmin);
    $("btn-quick-assign-tab").classList.toggle("hidden", !isAdmin);
    $("btn-export-csv").classList.toggle("hidden", !isAdmin);
    $("btn-export-xls").classList.toggle("hidden", !isAdmin);
    $("btn-import-demo").classList.toggle("hidden", !(isAdmin && state.demoCsvAvailable));
    if ($("sheet-tools-wrap")) $("sheet-tools-wrap").classList.toggle("hidden", !isAdmin);
    if ($("btn-dialer-new-phase")) $("btn-dialer-new-phase").classList.toggle("hidden", !isAdmin);
    if ($("btn-script-edit-toggle")) $("btn-script-edit-toggle").classList.toggle("hidden", !isAdmin);
    if ($("btn-create-phase")) $("btn-create-phase").classList.toggle("hidden", !isAdmin);
    if ($("btn-bulk-add-phase")) $("btn-bulk-add-phase").classList.toggle("hidden", !isAdmin);
    if ($("btn-lead-add-phase")) $("btn-lead-add-phase").classList.toggle("hidden", !isAdmin);
    if ($("csv-phase-wrap")) $("csv-phase-wrap").classList.toggle("hidden", !isAdmin);
    $("btn-bulk-assign").classList.toggle("hidden", !isAdmin);
    $("btn-bulk-export-xls").classList.toggle("hidden", !isAdmin);
    $("btn-bulk-delete").classList.toggle("hidden", !isAdmin);
    $("csv-assign-wrap").classList.toggle("hidden", !isAdmin);
    if ($("btn-add-member")) $("btn-add-member").classList.toggle("hidden", !isAdmin);
    if ($("team-members-panel")) $("team-members-panel").classList.toggle("hidden", !isAdmin);

    if (isFromCache) {
      state.filtersOpen = false;
      $("filters-bar").classList.add("hidden");
      $("btn-toggle-filters").classList.remove("active");
      state.queueFilter = "to_call";
      state.adminScope = "";
      syncQueuePillsUI();
      syncAdminScopeUI();
    }

    if (data.active_phase_id !== undefined) {
      state.activePhaseId = data.active_phase_id ? Number(data.active_phase_id) : null;
      if (state.activePhaseId) localStorage.setItem("autokal_phase_id", String(state.activePhaseId));
      else localStorage.removeItem("autokal_phase_id");
    }

    applyTeamData(data.team || []);
    applyFiltersData(data.filters);
    applyPhasesData(data.phases || []);
    state.scripts = data.scripts || [];
    const newestScript = state.scripts[0];
    if (newestScript && newestScript.updated_at && state.lastSeenScriptStamp && newestScript.updated_at > state.lastSeenScriptStamp) {
      if ($("script-new-dot")) $("script-new-dot").classList.remove("hidden");
    }
    renderDevices(data.devices || []);
    applyQueueCountsData(data.queue_counts);

    $("auth-screen").classList.add("hidden");
    $("app-shell").classList.remove("hidden");
    hideBootLoader();

    if (data.leads_page) {
      state.leads = data.leads_page.leads || [];
      state.totalLeads = data.leads_page.total || 0;
      const cacheQs = currentFilterQuery();
      cacheQs.set("limit", String(PAGE_SIZE));
      cacheQs.set("offset", String(state.page * PAGE_SIZE));
      if (!isFromCache) {
        memCache.leads.set(cacheQs.toString(), { ts: Date.now(), leads: state.leads, total: state.totalLeads });
      }
      renderLeadsTable();
      updateBulkBar();
      const sel = getSelectedLead();
      if (sel) {
        populateInspector(sel);
        if (!isFromCache) {
          loadLeadCallHistory(sel.id);
          loadLeadPhaseJourney(sel.id);
        }
      } else if (state.leads.length) {
        if (isFromCache) {
          state.selectedLeadId = state.leads[0].id;
          populateInspector(state.leads[0]);
          updateHudForLead(state.leads[0]);
        } else {
          selectLead(state.leads[0].id);
        }
      } else {
        state.selectedLeadId = null;
        $("inspector-body").classList.add("hidden");
        $("inspector-empty").classList.remove("hidden");
        updateHudForLead(null);
      }
    }
  }

  async function enterApp() {
    // Respect direct URL route & optional ?phase=<id> when opening any tab in a new browser tab!
    const route = parseRouteFromLocation();
    if (route.phaseId) {
      if (route.view === "analytics") {
        state.analyticsPhaseId = route.phaseId;
        state.analyticsDailyPhaseId = route.phaseId;
      } else if (route.view === "assign") {
        state.assignPhaseId = route.phaseId;
      } else {
        state.activePhaseId = route.phaseId;
        localStorage.setItem("autokal_phase_id", String(route.phaseId));
      }
    }

    // 1. INSTANT HYDRATION (< 20ms): Render last cached workspace snapshot immediately!
    const cachedBoot = loadBootSnapshot();
    let hydratedFromCache = false;
    if (cachedBoot && cachedBoot.me?.profile) {
      applyBootstrapPayload(cachedBoot, true);
      hydratedFromCache = true;
      if (route.view !== "dialer") {
        // Instantly paint the target tab from its cached snapshot before network returns!
        switchView(route.view, { pushUrl: false, cachedOnly: true });
      } else {
        document.title = VIEW_TITLES.dialer;
      }
    }

    // 2. SINGLE-ROUNDTRIP FRESH SYNC (/api/bootstrap): Revalidate everything in parallel!
    try {
      const qs = new URLSearchParams({
        queue_filter: state.queueFilter || "to_call",
        limit: String(PAGE_SIZE),
      });
      if (state.activePhaseId) qs.set("phase_id", String(state.activePhaseId));
      const boot = await api(`/api/bootstrap?${qs.toString()}`);
      applyBootstrapPayload(boot, !hydratedFromCache);
      saveBootSnapshot(boot);
      const activeRoute = parseRouteFromLocation();
      if (activeRoute.view !== "dialer") {
        switchView(activeRoute.view, { pushUrl: false });
      } else {
        state.currentView = "dialer";
        document.title = VIEW_TITLES.dialer;
      }
      scheduleProactiveRefresh();
      connectWebSocket();
      // Silently pre-warm all other tabs in the background so every click & new tab is instant
      setTimeout(() => prefetchSecondaryViews(), 450);
    } catch (err) {
      if (!state.token && !state.refreshToken) {
        showAuth();
      } else if (!hydratedFromCache) {
        toast("Reconnecting to server…", "warn");
        setTimeout(() => { if (state.token || state.refreshToken) enterApp(); }, 4000);
      }
    }
  }

  // ── Live Sync (WebSocket locally, automatic HTTP fallback on Vercel) ────────

  function startHttpSyncPolling() {
    if (state.httpSyncTimer) return;
    const poll = async () => {
      if (!state.token) return;
      // Save bandwidth & CPU when tab is hidden unless an active call is running
      if (document.hidden && !state.activeCall) return;
      try {
        const msg = await api("/api/sync");
        $("ws-indicator").className = "status-pill online";
        $("ws-label").textContent = "Live Sync";
        renderDevices(msg.devices || []);
        handleLiveCallSync(msg.latest_call || null, msg.incoming_lead || null);
        handleLiveScriptSync(msg.latest_script || null);
      } catch (_) {
        $("ws-indicator").className = "status-pill offline";
        $("ws-label").textContent = "Reconnecting…";
      }
    };
    poll();
    state.httpSyncTimer = setInterval(poll, 1600);
  }

  function connectWebSocket() {
    if (!state.token) return;
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
    }
    // On Vercel / HTTPS serverless hosts, WebSockets aren't supported — use HTTP live sync immediately
    const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname) || location.hostname.startsWith("192.168.");
    if (!isLocal) {
      startHttpSyncPolling();
      return;
    }

    let opened = false;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${location.host}/api/ws?token=${encodeURIComponent(state.token)}`;
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.onopen = () => {
      opened = true;
      if (state.httpSyncTimer) {
        clearInterval(state.httpSyncTimer);
        state.httpSyncTimer = null;
      }
      $("ws-indicator").className = "status-pill online";
      $("ws-label").textContent = "Live Sync";
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "sync") {
          renderDevices(msg.devices || []);
          handleLiveCallSync(msg.latest_call || null, msg.incoming_lead || null);
          handleLiveScriptSync(msg.latest_script || null);
        }
      } catch (_) {}
    };

    ws.onclose = (ev) => {
      if (!opened) {
        // WS unsupported on this host — seamlessly fall back to HTTP live sync
        startHttpSyncPolling();
        return;
      }
      $("ws-indicator").className = "status-pill offline";
      $("ws-label").textContent = "Reconnecting…";
      clearTimeout(state.wsReconnectTimer);
      if (state.token || state.refreshToken) {
        state.wsReconnectTimer = setTimeout(async () => {
          if (ev.code === 4001 || !isTokenFresh(state.token, 2 * 60 * 1000)) {
            await tryRefreshSession(state.token, false);
          }
          if (state.token) connectWebSocket();
        }, 3000);
      }
    };
  }

  // ── Devices & Dual-SIM ──────────────────────────────────────────────────────

  async function loadDevices() {
    try {
      const res = await api("/api/devices?mine_only=true");
      renderDevices(res.devices || []);
    } catch (_) {}
  }

  function renderDevices(devices) {
    state.devices = devices;
    const sel = $("device-select");
    const prev = state.selectedDeviceId || sel.value;

    if (!devices.length) {
      sel.innerHTML = '<option value="">No Android phone paired</option>';
      $("device-dot").className = "dot offline";
      $("device-meta").textContent = "Sign in on Android app to pair";
      $("sim-select").innerHTML = '<option value="0">SIM 1</option><option value="1">SIM 2</option>';
      return;
    }

    sel.innerHTML = devices
      .map((d) => {
        const statusLabel = d.effective_status === "online" ? "Online" : d.effective_status === "busy" ? "In Call" : "Offline";
        return `<option value="${escapeHtml(d.id)}">${escapeHtml(d.device_name)} (${statusLabel})</option>`;
      })
      .join("");

    const chosen = devices.find((d) => d.id === prev) || devices.find((d) => d.is_online) || devices[0];
    state.selectedDeviceId = chosen.id;
    sel.value = chosen.id;
    localStorage.setItem("autokal_device", chosen.id);

    $("device-dot").className = `dot ${chosen.effective_status}`;
    const batt = chosen.battery_level != null ? `${chosen.battery_level}%` : "";
    const dialerBadge = chosen.is_default_dialer ? "Default Caller ✓" : "Fallback Mode";
    $("device-meta").textContent = [batt, dialerBadge].filter(Boolean).join(" • ");

    const simSel = $("sim-select");
    const slots = Array.isArray(chosen.sim_slots) && chosen.sim_slots.length
      ? chosen.sim_slots
      : [{ slot: 0, carrier: "SIM 1" }, { slot: 1, carrier: "SIM 2" }];
    simSel.innerHTML = slots
      .map((s) => {
        const label = `SIM ${(s.slot ?? 0) + 1}${s.carrier ? ": " + s.carrier : ""}`;
        return `<option value="${s.slot ?? 0}">${escapeHtml(label)}</option>`;
      })
      .join("");
    simSel.value = String(chosen.selected_sim_slot ?? 0);
  }

  async function onSimChange() {
    const devId = state.selectedDeviceId;
    if (!devId) return;
    const slot = Number($("sim-select").value || 0);
    try {
      await api(`/api/devices/${devId}/sim`, {
        method: "PATCH",
        body: JSON.stringify({ selected_sim_slot: slot }),
      });
      toast(`Active SIM switched to SIM ${slot + 1}`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function pingDevice() {
    if (!state.selectedDeviceId) {
      toast("No Android phone paired yet. Sign in on the Android app first.", "warn");
      return;
    }
    try {
      await api("/api/calls/control", {
        method: "POST",
        body: JSON.stringify({ device_id: state.selectedDeviceId, command: "PING" }),
      });
      toast("Ping sent to paired Android phone", "info");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ── Live Call HUD & Auto-Dialer ─────────────────────────────────────────────

  function playRingChimeOnce() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.45);
      setTimeout(() => ctx.close(), 600);
    } catch (_) {}
  }

  function startIncomingRing() {
    if (state.ringInterval) return;
    playRingChimeOnce();
    state.ringInterval = setInterval(playRingChimeOnce, 2200);
  }

  function stopIncomingRing() {
    if (state.ringInterval) {
      clearInterval(state.ringInterval);
      state.ringInterval = null;
    }
  }

  function renderIncomingBanner(callLog, incomingLead) {
    const banner = $("incoming-banner");
    if (!banner) return;
    const isIncomingRinging = callLog && callLog.direction === "inbound" && callLog.state === "ringing";
    if (!isIncomingRinging) {
      banner.classList.add("hidden");
      stopIncomingRing();
      return;
    }
    banner.classList.remove("hidden");
    startIncomingRing();

    const isCallback = Boolean(incomingLead);
    $("incoming-badge").textContent = isCallback ? "INCOMING CALL BACK" : "INCOMING CALL";
    $("incoming-name").textContent = incomingLead?.name || callLog.lead_name || callLog.phone_number || "Incoming Caller";
    const metaParts = [
      callLog.phone_number,
      incomingLead?.school,
      incomingLead?.grade,
      incomingLead?.comment ? `Note: ${incomingLead.comment}` : "",
    ].filter(Boolean);
    $("incoming-meta").textContent = metaParts.join(" • ");

    const prevBadge = $("incoming-prev-status");
    if (incomingLead?.call_status) {
      prevBadge.textContent = `${incomingLead.call_status} (${incomingLead.attempts || 0} att.)`;
      prevBadge.className = `badge ${statusClass(incomingLead.call_status)}`;
      prevBadge.classList.remove("hidden");
    } else {
      prevBadge.classList.add("hidden");
    }
  }

  function handleLiveCallSync(callLog, incomingLead = null) {
    const prevState = state.lastCallState;
    const isLive = callLog && ["initiating", "dialing", "ringing", "active"].includes(callLog.state);
    state.activeCall = isLive ? callLog : null;
    state.incomingLead = isLive ? incomingLead : null;
    state.lastCallState = callLog ? callLog.state : null;

    renderIncomingBanner(callLog, incomingLead);

    const hud = $("call-hud");
    const badge = $("hud-state-badge");

    if (isLive) {
      cancelAutoDialCountdown();
      hud.className = `call-hud ${callLog.state === "active" ? "state-active" : "state-dialing"}`;
      const dirPrefix = callLog.direction === "inbound" ? (incomingLead ? "CALL BACK • " : "INCOMING • ") : "";
      badge.textContent = dirPrefix + callLog.state.toUpperCase();
      $("hud-name").textContent = incomingLead?.name || callLog.lead_name || "Active Call";
      $("hud-number").textContent = callLog.phone_number || "";
      if (incomingLead) {
        $("hud-meta").textContent = [incomingLead.coaching_center, incomingLead.school, incomingLead.grade].filter(Boolean).join(" • ") || "Matched Lead Call-Back";
      }
      $("btn-call-now").classList.add("hidden");
      $("btn-end-call").classList.remove("hidden");
      $("btn-end-call").textContent = state.endingRequestedAt ? "✖ Force Reset Call" : "✖ End Call (Tab)";
      startCallTimer(callLog.answered_at || callLog.started_at);
    } else {
      state.endingRequestedAt = 0;
      stopCallTimer();
      hud.className = "call-hud state-idle";
      badge.textContent = callLog?.state === "disconnected" ? "CALL ENDED" : "READY";
      $("hud-timer").textContent = callLog?.duration_seconds ? formatDuration(callLog.duration_seconds) : "00:00";
      $("btn-call-now").classList.remove("hidden");
      $("btn-end-call").classList.add("hidden");
      $("btn-end-call").textContent = "✖ End Call (Tab)";
      state.muted = false;
      state.speaker = false;
      $("btn-mute").classList.remove("active");
      $("btn-speaker").classList.remove("active");

      // Refresh selected lead identity into HUD
      const sel = getSelectedLead();
      if (sel) updateHudForLead(sel);

      // Detect transition from live -> disconnected
      if (prevState && ["initiating", "dialing", "ringing", "active"].includes(prevState)) {
        toast(
          state.autoDial
            ? "Call ended. Select disposition & press Space to Save, Next & Call."
            : "Call ended. Select disposition & press Space to Save & Next.",
          "info"
        );
        if (state.selectedLeadId) loadLeadCallHistory(state.selectedLeadId);
      }
    }
  }

  function startCallTimer(sinceIso) {
    stopCallTimer();
    const startMs = sinceIso ? new Date(sinceIso).getTime() : Date.now();
    const tick = () => {
      const elapsed = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      $("hud-timer").textContent = formatDuration(elapsed);
    };
    tick();
    state.callTimerInterval = setInterval(tick, 1000);
  }

  function stopCallTimer() {
    if (state.callTimerInterval) {
      clearInterval(state.callTimerInterval);
      state.callTimerInterval = null;
    }
  }

  function updateHudForLead(lead) {
    if (state.activeCall) return;
    if (!lead) {
      $("hud-name").textContent = "Select a lead to call";
      $("hud-number").textContent = "—";
      $("hud-meta").textContent = "Coaching Center • School • Grade";
      return;
    }
    $("hud-name").textContent = lead.name || "(No Name)";
    $("hud-number").textContent = lead.number || lead.number_raw || "No valid number";
    const meta = [lead.coaching_center, lead.school, lead.grade, lead.group_name].filter(Boolean).join(" • ");
    $("hud-meta").textContent = meta || lead.source_file || "Lead";
  }

  async function dialSelectedLead(leadOverride = null) {
    const lead = leadOverride || getSelectedLead();
    if (!lead) {
      toast("Select a lead first", "warn");
      return;
    }
    if (!lead.number || lead.number_status !== "Valid") {
      toast("This lead has no valid phone number. Edit the number first.", "warn");
      $("edit-number").focus();
      return;
    }
    if (!state.selectedDeviceId) {
      toast("No Android phone paired. Open the AutoKal Android app and sign in.", "error");
      return;
    }
    cancelAutoDialCountdown();
    const simSlot = Number($("sim-select").value || 0);
    try {
      const res = await api("/api/calls/dial", {
        method: "POST",
        body: JSON.stringify({
          device_id: state.selectedDeviceId,
          lead_id: lead.id,
          phase_id: state.activePhaseId || null,
          phase_lead_id: lead.phase_lead_id || null,
          phone_number: lead.number,
          lead_name: lead.name || "(No Name)",
          sim_slot: simSlot,
        }),
      });
      if (!res.device_online) {
        toast("Dial command queued — Android phone appears offline; open the Android app.", "warn");
      } else {
        toast(`Dialing ${lead.name || lead.number} via SIM ${simSlot + 1}…`, "success");
      }
      if (res.lead) {
        replaceLeadInState(res.lead);
        renderLeadsTable();
        populateInspector(res.lead);
      }
      handleLiveCallSync(res.call_log);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function sendCallControl(command, extraPayload = {}) {
    if (!state.selectedDeviceId) {
      toast("No Android phone paired.", "warn");
      return;
    }
    const payload = Object.assign({}, extraPayload);
    if (command === "END_CALL") {
      // Second click within 15s (or if phone is offline) force-clears a stuck HUD state
      const now = Date.now();
      if (state.endingRequestedAt && now - state.endingRequestedAt < 15000) {
        payload.force_clear = true;
      } else {
        state.endingRequestedAt = now;
        $("btn-end-call").textContent = "✖ Force Reset Call";
      }
    }
    try {
      const res = await api("/api/calls/control", {
        method: "POST",
        body: JSON.stringify({
          device_id: state.selectedDeviceId,
          command,
          lead_id: state.incomingLead?.id || state.selectedLeadId,
          payload,
        }),
      });
      if (command === "ANSWER_CALL") {
        stopIncomingRing();
        if ($("incoming-banner")) $("incoming-banner").classList.add("hidden");
        toast(payload.speaker ? "Answering call-back on speakerphone…" : "Answering incoming call…", "success");
        if (state.incomingLead?.id) {
          const exists = state.leads.some((l) => l.id === state.incomingLead.id);
          if (exists) {
            switchView("dialer");
            selectLead(state.incomingLead.id);
          }
        }
      } else if (command === "REJECT_CALL") {
        stopIncomingRing();
        if ($("incoming-banner")) $("incoming-banner").classList.add("hidden");
        toast("Incoming call declined", "info");
      } else if (command === "END_CALL") {
        if (res.force_cleared) {
          toast("Call state cleared on PC", "info");
          handleLiveCallSync({ ...(state.activeCall || {}), state: "disconnected" });
        } else {
          toast("End Call sent to Android phone (click again to force reset if phone already hung up)", "info");
        }
      } else if (command === "TOGGLE_MUTE") {
        state.muted = !state.muted;
        $("btn-mute").classList.toggle("active", state.muted);
      } else if (command === "TOGGLE_SPEAKER") {
        state.speaker = !state.speaker;
        $("btn-speaker").classList.toggle("active", state.speaker);
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function toggleAutoDial() {
    state.autoDial = !state.autoDial;
    const btn = $("btn-autodial-toggle");
    btn.classList.toggle("active", state.autoDial);
    btn.textContent = state.autoDial ? "⚡ Auto-Call: ON" : "▶ Auto-Call: OFF";
    $("btn-save-next").textContent = state.autoDial
      ? "Save, Next & Call (Space)"
      : "Save & Next (Space)";
    cancelAutoDialCountdown();
    if (state.autoDial) {
      toast("Auto-Call ON — pressing Space (Save & Next) will automatically call the next valid lead.", "success");
    } else {
      toast("Auto-Call OFF", "info");
    }
  }

  function startAutoDialCountdown() {
    cancelAutoDialCountdown();
  }

  function cancelAutoDialCountdown() {
    if (state.autoDialTimer) {
      clearInterval(state.autoDialTimer);
      state.autoDialTimer = null;
    }
    if ($("autodial-countdown")) $("autodial-countdown").classList.add("hidden");
  }

  function selectNextCallableLead(includeCurrent = false) {
    const idx = state.leads.findIndex((l) => l.id === state.selectedLeadId);
    const start = includeCurrent ? Math.max(0, idx) : idx + 1;
    for (let i = start; i < state.leads.length; i++) {
      const l = state.leads[i];
      if (l.number_status === "Valid" && l.number) {
        selectLead(l.id);
        return l;
      }
    }
    return null;
  }

  function updateManualNumberPreview() {
    const p = previewNormalizeBD($("manual-phone-input").value);
    const el = $("manual-number-preview");
    el.textContent = p.text;
    el.className = `inline-preview badge ${p.cls}`;
  }

  async function handleManualCallSubmit(e) {
    e.preventDefault();
    const rawNumber = $("manual-phone-input").value.trim();
    const label = $("manual-name-input").value.trim();
    const saveAsLead = $("manual-save-lead").checked;

    if (!rawNumber) {
      toast("Enter a phone number to call", "warn");
      return;
    }
    if (!state.selectedDeviceId) {
      toast("No Android phone paired. Sign in on your AutoKal Android app first.", "error");
      return;
    }

    $("btn-manual-dial-submit").disabled = true;
    try {
      let leadId = null;
      let dialNumber = rawNumber;
      let leadName = label || rawNumber;

      if (saveAsLead) {
        const created = await api("/api/leads", {
          method: "POST",
          body: JSON.stringify({
            name: label || rawNumber,
            number_raw: rawNumber,
            source_file: "Manual Call",
          }),
        });
        leadId = created.lead.id;
        dialNumber = created.lead.number || rawNumber;
        leadName = created.lead.name || leadName;
        await loadLeads();
        selectLead(leadId);
      }

      const simSlot = Number($("sim-select").value || 0);
      const res = await api("/api/calls/dial", {
        method: "POST",
        body: JSON.stringify({
          device_id: state.selectedDeviceId,
          lead_id: leadId,
          phone_number: dialNumber,
          lead_name: leadName,
          lead_meta: "Manual Call",
          sim_slot: simSlot,
        }),
      });
      closeModals();
      e.target.reset();
      updateManualNumberPreview();
      toast(
        res.device_online
          ? `Dialing ${dialNumber} via SIM ${simSlot + 1}…`
          : "Dial command queued — Android phone appears offline.",
        res.device_online ? "success" : "warn"
      );
      handleLiveCallSync(res.call_log);
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-manual-dial-submit").disabled = false;
    }
  }

  async function handleAddTeamMember(e) {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
    $("btn-submit-member").disabled = true;
    try {
      const res = await api("/api/team/members", {
        method: "POST",
        body: JSON.stringify(body),
      });
      e.target.reset();
      const note = res.confirmation_required
        ? " (confirmation email sent)"
        : " — ready to sign in immediately!";
      const name = res.member.full_name || res.member.email;
      const appUrl = location.origin;
      const apkUrl = `${appUrl}/api/download/apk`;
      state.lastCreatedInviteText = [
        `AutoKal Calling Account Ready for ${name}:`,
        `• Website: ${appUrl}`,
        `• Android Caller APK: ${apkUrl}`,
        `• Email: ${body.email}`,
        `• Password: ${body.password}`,
        `Steps: Sign in on both the browser & Android app with the same email/password, then set AutoKal as Default Phone App.`,
      ].join("\n");
      if ($("member-created-box")) {
        $("member-created-text").textContent = `Added ${name} (${res.member.role})${note}`;
        $("member-created-box").classList.remove("hidden");
      }
      toast(`Added ${name} as ${res.member.role}${note}`, "success");
      await Promise.all([loadTeam(), loadTeamAndDevicesView()]);
      if (!$("view-assign").classList.contains("hidden") && $("view-assign").classList.contains("active")) {
        loadAssignHub();
      }
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-submit-member").disabled = false;
    }
  }

  // ── Leads Table & Inspector ─────────────────────────────────────────────────

  function getSelectedLead() {
    return state.leads.find((l) => l.id === state.selectedLeadId) || null;
  }

  function replaceLeadInState(updated) {
    const idx = state.leads.findIndex((l) => l.id === updated.id);
    if (idx >= 0) state.leads[idx] = updated;
  }

  function isAdminUser() {
    return state.profile?.role === "admin";
  }

  function getCallerName(uid) {
    if (!uid) return "Unassigned";
    const m = state.team.find((t) => t.id === uid);
    return m ? m.full_name || m.email : uid.slice(0, 8);
  }

  function syncQueuePillsUI() {
    document.querySelectorAll("#queue-pills .q-pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.queue === state.queueFilter);
    });
  }

  function syncAdminScopeUI() {
    document.querySelectorAll("#admin-scope-pills .scope-pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.scope === state.adminScope);
    });
  }

  function getActivePhaseObj() {
    if (!state.activePhaseId) return null;
    return state.phases.find((p) => Number(p.id) === Number(state.activePhaseId)) || null;
  }

  function updateActiveFilterBadge() {
    const ids = [
      "filter-campaign", "filter-coaching", "filter-school", "filter-grade", "filter-group",
      "filter-num-status", "filter-call-status", "filter-prev-status",
    ];
    let count = 0;
    ids.forEach((id) => { if ($(id) && $(id).value) count++; });
    if ($("filter-dupes") && $("filter-dupes").checked) count++;
    const badge = $("active-filter-count");
    if (badge) {
      badge.textContent = String(count);
      badge.classList.toggle("hidden", count === 0);
    }
  }

  function currentFilterQuery() {
    const params = new URLSearchParams();
    const assigneeVal = isAdminUser()
      ? ($("filter-assignee").value || state.adminScope)
      : "";
    const map = {
      search: $("filter-search").value.trim(),
      phase_id: state.activePhaseId ? String(state.activePhaseId) : "",
      campaign_id: $("filter-campaign") ? $("filter-campaign").value : "",
      coaching_center: $("filter-coaching").value,
      school: $("filter-school").value,
      grade: $("filter-grade").value,
      group_name: $("filter-group").value,
      number_status: $("filter-num-status").value,
      call_status: $("filter-call-status").value,
      prev_status: (state.activePhaseId && $("filter-prev-status")) ? $("filter-prev-status").value : "",
      assigned_to: assigneeVal,
      queue_filter: state.queueFilter,
    };
    Object.entries(map).forEach(([k, v]) => {
      if (v) params.set(k, v);
    });
    if ($("filter-dupes").checked) params.set("duplicates_only", "true");
    updateActiveFilterBadge();
    return params;
  }

  async function loadQueueCounts() {
    try {
      const qs = new URLSearchParams();
      if (state.activePhaseId) qs.set("phase_id", String(state.activePhaseId));
      if (isAdminUser()) {
        const scope = $("filter-assignee").value || state.adminScope;
        if (scope) qs.set("assigned_to", scope);
      }
      const c = await api(`/api/leads/queue-counts?${qs.toString()}`);
      state.queueCounts = c;
      $("q-cnt-to-call").textContent = String(c.to_call || 0);
      $("q-cnt-callbacks").textContent = String(c.callbacks || 0);
      $("q-cnt-completed").textContent = String(c.completed || 0);
      $("q-cnt-fix").textContent = String(c.needs_fix || 0);
      $("q-cnt-all").textContent = String(c.all || 0);
      $("nav-count-leads").textContent = String(isAdminUser() ? (c.all || 0) : (c.to_call || 0));
      if ($("nav-count-followups")) $("nav-count-followups").textContent = String(c.callbacks || 0);
      if ($("nav-count-unassigned")) $("nav-count-unassigned").textContent = String(c.unassigned_total || 0);
      if ($("scope-cnt-unassigned")) $("scope-cnt-unassigned").textContent = String(c.unassigned_total || 0);

      if (!isAdminUser()) {
        const total = c.all || 0;
        const done = c.completed || 0;
        const pct = total ? Math.round((done / total) * 100) : 0;
        $("caller-progress-text").textContent = `${done}/${total} done • ${c.my_called_today || 0} today`;
        $("caller-progress-fill").style.width = `${pct}%`;
      }
    } catch (_) {}
  }

  async function loadFilters() {
    try {
      const f = await api("/api/leads/filters");
      state.campaigns = f.campaigns || [];
      state.cachedFilters = {
        schools: f.schools || [],
        grades: f.grades || [],
        coaching_centers: f.coaching_centers || [],
        groups: f.groups || [],
      };
      if ($("filter-campaign")) {
        const sel = $("filter-campaign");
        const cur = sel.value;
        sel.innerHTML =
          '<option value="">All Sheets / Batches</option>' +
          state.campaigns.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");
        sel.value = cur;
      }
      fillSelect($("filter-coaching"), f.coaching_centers, "All Coaching Centers");
      fillSelect($("filter-school"), f.schools, "All Schools");
      fillSelect($("filter-grade"), f.grades, "All Classes");
      fillSelect($("filter-group"), f.groups, "All Groups");
    } catch (_) {}
  }

  function fillSelect(sel, items, placeholder) {
    const current = sel.value;
    sel.innerHTML =
      `<option value="">${placeholder}</option>` +
      (items || []).map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("");
    sel.value = current;
  }

  async function loadLeads(forceFresh = false) {
    const params = currentFilterQuery();
    params.set("limit", String(PAGE_SIZE));
    params.set("offset", String(state.page * PAGE_SIZE));
    const cacheKey = params.toString();

    const applyLeadsRes = (leadsArr, totalNum, fromCache = false) => {
      state.leads = leadsArr || [];
      state.totalLeads = totalNum || 0;
      renderLeadsTable();
      updateBulkBar();

      const sel = getSelectedLead();
      if (sel) {
        populateInspector(sel);
      } else if (state.leads.length) {
        if (fromCache) {
          state.selectedLeadId = state.leads[0].id;
          populateInspector(state.leads[0]);
          updateHudForLead(state.leads[0]);
        } else {
          selectLead(state.leads[0].id);
        }
      } else {
        state.selectedLeadId = null;
        $("inspector-body").classList.add("hidden");
        $("inspector-empty").classList.remove("hidden");
        if ($("inspector-prev-handoff")) $("inspector-prev-handoff").classList.add("hidden");
        if ($("inspector-dnc-warning")) $("inspector-dnc-warning").classList.add("hidden");
        updateHudForLead(null);
      }
    };

    // Stale-While-Revalidate: show cached list in 0ms while silently fetching fresh rows
    const cached = !forceFresh ? memCache.leads.get(cacheKey) : null;
    if (cached && Date.now() - cached.ts < 60000) {
      applyLeadsRes(cached.leads, cached.total, true);
    } else if (!state.leads.length) {
      renderTableSkeleton();
    }

    try {
      const res = await api(`/api/leads?${cacheKey}`);
      const freshLeads = res.leads || [];
      const freshTotal = res.total || 0;
      memCache.leads.set(cacheKey, { ts: Date.now(), leads: freshLeads, total: freshTotal });
      if (memCache.leads.size > 25) {
        const firstKey = memCache.leads.keys().next().value;
        memCache.leads.delete(firstKey);
      }
      applyLeadsRes(freshLeads, freshTotal, false);
      if (state.page === 0 && state.queueFilter === "to_call" && !$("filter-search").value.trim()) {
        saveBootSnapshot({
          me: { user_id: state.profile?.id, email: state.profile?.email, profile: state.profile },
          health: { demo_csv_available: state.demoCsvAvailable },
          leads_page: { leads: freshLeads, total: freshTotal },
        });
      }
    } catch (err) {
      if (!cached) toast(err.message, "error");
    }
  }

  function renderLeadsTable() {
    const tbody = $("leads-tbody");
    const isAdmin = isAdminUser();
    const colSpan = isAdmin ? 9 : 8;
    if (!state.leads.length) {
      let emptyMsg;
      if (!isAdmin && state.queueFilter === "to_call" && (state.queueCounts.all || 0) === 0) {
        emptyMsg = "No calls assigned to you in this phase yet. Ask your Team Admin to assign leads from <strong>Assign Calls</strong> — they will appear here immediately.";
      } else if (!isAdmin && state.queueFilter === "to_call") {
        emptyMsg = "All caught up! Every valid number in this queue is handled. Switch to <strong>Done</strong> or pick another <strong>Call Phase</strong>.";
      } else if (isAdmin) {
        emptyMsg = "No leads match this view. Switch Call Phases, enroll numbers, or reset filters.";
      } else {
        emptyMsg = "No leads match your current filter.";
      }
      tbody.innerHTML = `<tr><td colspan="${colSpan}" class="empty-cell">${emptyMsg}</td></tr>`;
    } else {
      tbody.innerHTML = state.leads
        .map((lead, idx) => {
          const serialNo = state.page * PAGE_SIZE + idx + 1;
          const isSel = lead.id === state.selectedLeadId;
          const isChecked = state.checkedIds.has(lead.id);
          const isCalling = state.activeCall?.lead_id === lead.id;
          const sub = [lead.school, lead.grade, lead.group_name, lead.contact_type].filter(Boolean).join(" • ");
          const numWarn = lead.number_status !== "Valid" ? numStatusBadge(lead.number_status) : "";
          const dupPill = lead.duplicate_number ? '<span class="badge badge-dup">DUP</span>' : "";
          const phoneBadges = (numWarn || dupPill) ? `<div class="phone-sub-badges">${numWarn}${dupPill}</div>` : "";
          const canCall = lead.number_status === "Valid" && lead.number;
          const assigneeCell = isAdmin
            ? `<td><span class="assignee-chip ${lead.assigned_to ? "" : "unassigned"}">${escapeHtml(getCallerName(lead.assigned_to))}</span></td>`
            : "";

          // Build Status cell: show handed-on previous phase status + current phase status
          const activePh = getActivePhaseObj();
          const prevPhases = Array.isArray(lead.previous_phases) ? lead.previous_phases : [];
          const allPhHist = Array.isArray(lead.phase_history) ? lead.phase_history : [];
          let statusCellHtml = "";
          if (activePh) {
            const prevBadges = prevPhases
              .filter((p) => (p.call_status && p.call_status !== "Pending") || p.comment || p.attempts > 0)
              .map(
                (p) =>
                  `<span class="badge badge-prev-phase ${statusClass(p.call_status)}" title="${escapeHtml(p.phase_name)}: ${escapeHtml(p.call_status)}${p.comment ? " — " + escapeHtml(p.comment) : ""}">` +
                  `<span class="phase-tag-inline">P${p.phase_number}</span>${escapeHtml(p.call_status)}</span>`
              )
              .join("");
            const curBadge = `<span class="badge ${statusClass(lead.call_status)}"><span class="phase-tag-inline">P${activePh.phase_number}</span>${escapeHtml(lead.call_status)}</span>`;
            statusCellHtml = `<div class="status-stack">${prevBadges}${curBadge}</div>`;
          } else if (allPhHist.length > 1) {
            const meaningful = allPhHist.filter((p, i) => i === allPhHist.length - 1 || (p.call_status && p.call_status !== "Pending") || p.comment);
            statusCellHtml =
              '<div class="status-stack">' +
              meaningful
                .map(
                  (p, i) =>
                    `<span class="badge ${i < meaningful.length - 1 ? "badge-prev-phase " : ""}${statusClass(p.call_status)}">` +
                    `<span class="phase-tag-inline">P${p.phase_number}</span>${escapeHtml(p.call_status)}</span>`
                )
                .join("") +
              "</div>";
          } else {
            statusCellHtml = `<span class="badge ${statusClass(lead.call_status)}">${escapeHtml(lead.call_status)}</span>`;
          }

          // Build Notes cell: show current phase note AND any handed-on previous phase notes
          const prevNoteItems = (activePh ? prevPhases : allPhHist.filter((p) => p.comment && p.comment !== lead.comment))
            .filter((p) => p.comment && p.comment.trim());
          const curNote = (lead.comment || "").trim();
          const fullNoteTooltip = [
            ...prevNoteItems.map((p) => `P${p.phase_number}: ${p.comment}`),
            curNote ? (activePh ? `P${activePh.phase_number}: ${curNote}` : curNote) : "",
          ].filter(Boolean).join(" | ");
          let notesCellHtml = '<div class="comment-preview">—</div>';
          if (curNote || prevNoteItems.length) {
            const curHtml = curNote ? `<div class="note-cur-line">${escapeHtml(curNote)}</div>` : "";
            const prevHtml = prevNoteItems
              .map((p) => `<div class="note-prev-line"><strong>P${p.phase_number}:</strong> ${escapeHtml(p.comment)}</div>`)
              .join("");
            notesCellHtml = `<div class="notes-cell-stack" title="${escapeHtml(fullNoteTooltip)}">${curHtml}${prevHtml}</div>`;
          }

          return `
            <tr data-id="${lead.id}" class="${isSel ? "selected" : ""} ${isCalling ? "calling-row" : ""}">
              <td class="col-check">
                <input type="checkbox" class="row-check" data-id="${lead.id}" ${isChecked ? "checked" : ""} />
              </td>
              <td class="col-sl">${serialNo}</td>
              <td>
                <div class="lead-name">${escapeHtml(lead.name || "(No Name)")}</div>
                <div class="lead-sub">${escapeHtml(sub)}</div>
              </td>
              <td>
                <div class="phone-cell">${escapeHtml(lead.number || lead.number_raw || "—")}</div>
                ${phoneBadges}
              </td>
              ${assigneeCell}
              <td>${statusCellHtml}</td>
              <td class="col-num"><span class="att-chip">${lead.attempts || 0}×</span></td>
              <td>${notesCellHtml}</td>
              <td class="col-actions">
                <button class="btn btn-xs ${canCall ? "btn-primary" : "btn-ghost"}" data-quick-call="${lead.id}" ${canCall ? "" : "disabled"} title="Call via Android SIM">📞</button>
                ${isAdmin ? `<button class="btn btn-xs btn-ghost" data-quick-del="${lead.id}" title="Delete lead">🗑</button>` : ""}
              </td>
            </tr>
          `;
        })
        .join("");
    }

    const start = state.totalLeads ? state.page * PAGE_SIZE + 1 : 0;
    const end = Math.min(state.totalLeads, (state.page + 1) * PAGE_SIZE);
    const activePhase = getActivePhaseObj();
    const phaseSuffix = activePhase ? ` • ${activePhase.name}` : "";
    $("table-summary").textContent = `Showing ${start}–${end} of ${state.totalLeads} leads${phaseSuffix}`;
    $("page-label").textContent = `Page ${state.page + 1}`;
    $("btn-prev-page").disabled = state.page === 0;
    $("btn-next-page").disabled = end >= state.totalLeads;
  }

  function prefetchNextRowDetails(currentLeadId) {
    const idx = state.leads.findIndex((l) => l.id === currentLeadId);
    const next = idx >= 0 ? state.leads[idx + 1] : null;
    if (!next) return;
    setTimeout(() => {
      if (!memCache.journey.has(next.id)) {
        api(`/api/leads/${next.id}/phases`)
          .then((res) => memCache.journey.set(next.id, { ts: Date.now(), data: res }))
          .catch(() => {});
      }
      if (!memCache.history.has(next.id)) {
        api(`/api/calls/logs?lead_id=${next.id}&limit=15`)
          .then((res) => memCache.history.set(next.id, { ts: Date.now(), logs: res.logs || [] }))
          .catch(() => {});
      }
    }, 120);
  }

  function selectLead(leadId) {
    state.selectedLeadId = leadId;
    const lead = getSelectedLead();
    document.querySelectorAll("#leads-tbody tr").forEach((tr) => {
      tr.classList.toggle("selected", Number(tr.dataset.id) === leadId);
    });
    if (lead) {
      populateInspector(lead);
      updateHudForLead(lead);
      loadLeadCallHistory(leadId);
      loadLeadPhaseJourney(leadId);
      prefetchNextRowDetails(leadId);
    }
  }

  function renderActivePhaseScript() {
    const box = $("inspector-phase-script");
    if (!box) return;
    const ph = getActivePhaseObj();
    if (ph && ph.script_note && ph.script_note.trim()) {
      $("inspector-phase-script-title").textContent = `P${ph.phase_number} Script — ${ph.name}`;
      $("inspector-phase-script-body").textContent = ph.script_note;
      box.classList.remove("hidden");
    } else {
      box.classList.add("hidden");
    }
    const tag = $("inspector-active-phase-tag");
    const hint = $("notes-phase-hint");
    if (tag) {
      if (ph) {
        tag.textContent = `P${ph.phase_number}: ${ph.name}`;
        tag.classList.remove("hidden");
      } else {
        tag.classList.add("hidden");
      }
    }
    if (hint) {
      hint.textContent = ph ? `(saved to P${ph.phase_number})` : "";
    }
    // Show Previous Phase Status filter whenever inside a phase with earlier phases
    if ($("filter-prev-status")) {
      const showPrevFilter = Boolean(ph && state.phases.some((p) => Number(p.id) !== Number(ph.id) && p.phase_number <= ph.phase_number));
      $("filter-prev-status").classList.toggle("hidden", !showPrevFilter);
      if (!showPrevFilter) $("filter-prev-status").value = "";
    }
  }

  function renderPrevHandoffCard(prevList) {
    const box = $("inspector-prev-handoff");
    if (!box) return;
    const meaningful = (prevList || []).filter(
      (p) => (p.call_status && p.call_status !== "Pending") || (p.comment && p.comment.trim()) || (p.attempts || 0) > 0
    );
    if (!meaningful.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML =
      '<div class="prev-handoff-title">Previous Phase Hand-Off</div>' +
      meaningful
        .map(
          (p) => `
            <div class="prev-handoff-row">
              <div class="prev-handoff-row-head">
                <strong>P${p.phase_number} • ${escapeHtml(p.phase_name)}</strong>
                <span class="badge ${statusClass(p.call_status)}">${escapeHtml(p.call_status)}</span>
              </div>
              ${p.comment ? `<div class="prev-handoff-note">“${escapeHtml(p.comment)}”</div>` : ""}
            </div>
          `
        )
        .join("");
  }

  function populateInspector(lead) {
    $("inspector-empty").classList.add("hidden");
    $("inspector-body").classList.remove("hidden");
    renderActivePhaseScript();
    const initialPrev = (lead.previous_phases && lead.previous_phases.length)
      ? lead.previous_phases
      : (lead.phase_history || []);
    renderPrevHandoffCard(initialPrev);

    $("edit-name").value = lead.name || "";
    $("edit-contact-type").value = lead.contact_type || "";
    $("edit-number").value = lead.number || lead.number_raw || "";
    $("edit-coaching").value = lead.coaching_center || "";
    $("edit-school").value = lead.school || "";
    $("edit-grade").value = lead.grade || "";
    $("edit-group").value = lead.group_name || "";
    $("edit-comment").value = lead.comment || "";
    $("lead-attempts").textContent = String(lead.attempts || 0);
    if (isAdminUser() && $("edit-assignee")) {
      $("edit-assignee").value = lead.assigned_to || "";
    }

    // Auto-open contact details accordion only when phone needs fixing
    const acc = $("lead-details-accordion");
    if (acc) {
      acc.open = lead.number_status !== "Valid";
    }

    if (lead.next_followup_at) {
      const dt = new Date(lead.next_followup_at);
      const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      $("edit-followup").value = localIso;
    } else {
      $("edit-followup").value = "";
    }

    state.activeDisposition = SAVED_DISPOSITIONS.has(lead.call_status) ? lead.call_status : "";
    syncDispositionChips();
    updateNumberPreview();
  }

  async function loadLeadPhaseJourney(leadId) {
    const wrap = $("lead-phase-journey");
    const dncBox = $("inspector-dnc-warning");
    if (!wrap) return;

    const renderJourneyData = (res) => {
      const journey = res.journey || [];
      const flags = res.dnc_flags || [];

      if (dncBox) {
        if (flags.length) {
          dncBox.textContent = `⚠ Prior phase alert: marked ${flags.join(" / ")} in an earlier call phase.`;
          dncBox.classList.remove("hidden");
        } else {
          dncBox.classList.add("hidden");
        }
      }

      const curPh = getActivePhaseObj();
      if (curPh) {
        const prior = journey.filter(
          (j) =>
            Number(j.phase_id) !== Number(curPh.id) &&
            (j.phase_number < curPh.phase_number || (j.phase_number === curPh.phase_number && Number(j.phase_id) < Number(curPh.id)))
        );
        renderPrevHandoffCard(prior);
      } else {
        renderPrevHandoffCard(journey);
      }

      if (!journey.length) {
        wrap.innerHTML = '<div class="muted small">Not enrolled in any call phase yet.</div>';
        return;
      }
      wrap.innerHTML = journey
        .map((j) => {
          const isCur = state.activePhaseId && Number(j.phase_id) === Number(state.activePhaseId);
          return `
            <div class="journey-item" style="border-left-color:${escapeHtml(j.color || "#4f46e5")}">
              <div class="journey-head">
                <strong>P${j.phase_number} • ${escapeHtml(j.phase_name)}${isCur ? " (Current)" : ""}</strong>
                <span class="badge ${statusClass(j.call_status)}">${escapeHtml(j.call_status)}</span>
              </div>
              <div class="muted small">${j.attempts || 0} att.${j.last_called_at ? " • " + escapeHtml(new Date(j.last_called_at).toLocaleDateString()) : ""}</div>
              ${j.comment ? `<div class="journey-note">“${escapeHtml(j.comment)}”</div>` : ""}
            </div>
          `;
        })
        .join("");
    };

    const cached = memCache.journey.get(leadId);
    if (cached && Date.now() - cached.ts < 60000) {
      renderJourneyData(cached.data);
      return;
    }

    try {
      const res = await api(`/api/leads/${leadId}/phases`);
      memCache.journey.set(leadId, { ts: Date.now(), data: res });
      if (state.selectedLeadId === leadId) renderJourneyData(res);
    } catch (_) {
      wrap.innerHTML = '<div class="muted small">Unable to load phase history.</div>';
    }
  }

  function syncDispositionChips() {
    document.querySelectorAll("#disposition-chips .chip").forEach((chip) => {
      chip.classList.toggle("active", chip.dataset.status === state.activeDisposition);
    });
    const hasChoice = SAVED_DISPOSITIONS.has(state.activeDisposition);
    const reqTag = $("disposition-req-tag");
    if (reqTag) {
      if (hasChoice) {
        reqTag.textContent = state.activeDisposition === "Callback" ? "→ Callbacks" : "→ Done";
        reqTag.className = `badge ${state.activeDisposition === "Callback" ? "badge-manual" : "badge-valid"}`;
      } else {
        reqTag.textContent = "Required";
        reqTag.className = "badge badge-manual";
      }
    }
    if (hasChoice) {
      if ($("disposition-chips")) $("disposition-chips").classList.remove("needs-choice");
      if ($("disposition-error")) $("disposition-error").classList.add("hidden");
    }
  }

  function updateNumberPreview() {
    const p = previewNormalizeBD($("edit-number").value);
    const el = $("edit-number-preview");
    el.textContent = p.text;
    el.className = `inline-preview badge ${p.cls}`;
  }

  async function saveSelectedLead(advanceNext = false) {
    const lead = getSelectedLead();
    if (!lead) return;
    const followupVal = $("edit-followup").value;
    const enteredNumber = $("edit-number").value.trim();
    const isFixingBrokenNumber = lead.number_status !== "Valid" && enteredNumber !== (lead.number || lead.number_raw || "");
    const hasDisposition = SAVED_DISPOSITIONS.has(state.activeDisposition);

    if (!hasDisposition && !isFixingBrokenNumber) {
      const chipsEl = $("disposition-chips");
      if (chipsEl) {
        chipsEl.classList.remove("needs-choice");
        void chipsEl.offsetWidth;
        chipsEl.classList.add("needs-choice");
        chipsEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
      if ($("disposition-error")) $("disposition-error").classList.remove("hidden");
      toast("Select a call disposition response before saving!", "warn");
      return;
    }

    const finalStatus = hasDisposition ? state.activeDisposition : (lead.call_status || "Pending");
    const payload = {
      phase_id: state.activePhaseId || null,
      name: $("edit-name").value.trim(),
      contact_type: $("edit-contact-type").value,
      number: enteredNumber,
      number_raw: enteredNumber,
      coaching_center: $("edit-coaching").value.trim(),
      school: $("edit-school").value.trim(),
      grade: $("edit-grade").value.trim(),
      group_name: $("edit-group").value.trim(),
      comment: $("edit-comment").value.trim(),
      call_status: finalStatus,
      next_followup_at: followupVal ? new Date(followupVal).toISOString() : "",
    };
    if (isAdminUser() && $("edit-assignee")) {
      payload.assigned_to = $("edit-assignee").value || null;
    }
    try {
      const res = await api(`/api/leads/${lead.id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const updated = res.lead;
      const oldIdx = state.leads.findIndex((l) => l.id === lead.id);
      const movedToCallbacks = updated.call_status === "Callback" || Boolean(updated.next_followup_at);

      // Remove lead from active queue list if saving moved it out of the current queue view
      const leavesToCall = state.queueFilter === "to_call" && SAVED_DISPOSITIONS.has(updated.call_status);
      const leavesCallbacks = state.queueFilter === "callbacks" && !movedToCallbacks;
      const leavesNeedsFix = state.queueFilter === "needs_fix" && updated.number_status === "Valid";
      const removedFromList = leavesToCall || leavesCallbacks || leavesNeedsFix;

      if (removedFromList) {
        state.leads = state.leads.filter((l) => l.id !== lead.id);
        state.checkedIds.delete(lead.id);
        state.totalLeads = Math.max(0, state.totalLeads - 1);
      } else {
        replaceLeadInState(updated);
      }

      renderLeadsTable();
      updateBulkBar();
      loadQueueCounts();
      loadPhases();

      if (hasDisposition) {
        toast(
          movedToCallbacks ? `Saved (${updated.call_status}) → moved to Callbacks` : `Saved (${updated.call_status}) → moved to Done`,
          "success"
        );
      } else {
        toast("Lead number updated", "success");
      }

      if (removedFromList) {
        // Auto-select the next lead sliding into the same slot
        const nextLead = state.leads[Math.min(Math.max(0, oldIdx), state.leads.length - 1)] || null;
        if (nextLead) {
          selectLead(nextLead.id);
          if (advanceNext && state.autoDial && nextLead.number_status === "Valid" && nextLead.number) {
            await dialSelectedLead(nextLead);
          }
        } else {
          state.selectedLeadId = null;
          $("inspector-body").classList.add("hidden");
          $("inspector-empty").classList.remove("hidden");
          if ($("inspector-prev-handoff")) $("inspector-prev-handoff").classList.add("hidden");
          if ($("inspector-dnc-warning")) $("inspector-dnc-warning").classList.add("hidden");
          updateHudForLead(null);
          if (advanceNext) toast("Queue cleared on this page!", "info");
        }
        return;
      }

      populateInspector(updated);
      updateHudForLead(updated);
      loadLeadPhaseJourney(lead.id);

      if (advanceNext) {
        if (state.autoDial) {
          const nextCallable = selectNextCallableLead(false);
          if (nextCallable) {
            await dialSelectedLead(nextCallable);
          } else {
            toast("Reached end of callable leads on this page.", "info");
          }
        } else {
          const idx = state.leads.findIndex((l) => l.id === lead.id);
          if (idx >= 0 && idx + 1 < state.leads.length) {
            selectLead(state.leads[idx + 1].id);
          }
        }
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function deleteLeadById(leadId) {
    if (!confirm("Delete this lead permanently?")) return;
    try {
      await api(`/api/leads/${leadId}`, { method: "DELETE" });
      state.checkedIds.delete(leadId);
      toast("Lead deleted", "info");
      await Promise.all([loadQueueCounts(), loadLeads()]);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function loadLeadCallHistory(leadId, forceFresh = false) {
    const wrap = $("lead-call-history");
    const renderLogs = (logs) => {
      if (!logs.length) {
        wrap.innerHTML = '<div class="muted small">No calls logged yet.</div>';
        return;
      }
      wrap.innerHTML = logs
        .map((l) => {
          const when = new Date(l.started_at).toLocaleString();
          const ph = l.phase_id ? state.phases.find((p) => Number(p.id) === Number(l.phase_id)) : null;
          const phBadge = ph ? `<span class="badge badge-phase">P${ph.phase_number}</span> ` : "";
          const dispBadge = l.disposition ? ` <span class="badge ${statusClass(l.disposition)}">${escapeHtml(l.disposition)}</span>` : "";
          const noteLine = l.notes ? `<div class="muted small">“${escapeHtml(l.notes)}”</div>` : "";
          return `
            <div class="history-item">
              <div>
                ${phBadge}<strong>${escapeHtml(l.state.toUpperCase())}</strong> • SIM ${(l.sim_slot || 0) + 1}${dispBadge}
                <div class="muted small">${escapeHtml(when)}</div>
                ${noteLine}
              </div>
              <div class="phone-cell">${formatDuration(l.duration_seconds)}</div>
            </div>
          `;
        })
        .join("");
    };

    const cached = !forceFresh ? memCache.history.get(leadId) : null;
    if (cached && Date.now() - cached.ts < 60000) {
      renderLogs(cached.logs);
      return;
    }

    try {
      const res = await api(`/api/calls/logs?lead_id=${leadId}&limit=15`);
      const logs = res.logs || [];
      memCache.history.set(leadId, { ts: Date.now(), logs });
      if (state.selectedLeadId === leadId) renderLogs(logs);
    } catch (_) {
      wrap.innerHTML = '<div class="muted small">Unable to load call history.</div>';
    }
  }

  function updateBulkBar() {
    const count = state.checkedIds.size;
    $("bulk-count").textContent = String(count);
    $("bulk-bar").classList.toggle("hidden", count === 0 || !isAdminUser());
  }

  // ── CSV Import / Export & Add Lead ──────────────────────────────────────────

  async function handleAddLead(e) {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
    try {
      const res = await api("/api/leads", { method: "POST", body: JSON.stringify(body) });
      closeModals();
      e.target.reset();
      toast(`Added lead "${res.lead.name}"`, "success");
      await Promise.all([loadFilters(), loadQueueCounts(), loadLeads()]);
      selectLead(res.lead.id);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function handleImportCsv(e) {
    e.preventDefault();
    const file = $("csv-file-input").files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    const camp = $("csv-campaign-name").value.trim();
    const onlyCore = $("csv-only-core") ? $("csv-only-core").checked : true;
    const assignMode = isAdminUser() && $("csv-assign-mode") ? $("csv-assign-mode").value : "unassigned";
    const assignTo = assignMode === "single" && $("csv-assign-caller") ? $("csv-assign-caller").value : "";
    $("btn-submit-csv").disabled = true;
    try {
      const qs = new URLSearchParams();
      if (camp) qs.set("campaign_name", camp);
      qs.set("only_core_fields", onlyCore ? "true" : "false");
      if (isAdminUser()) {
        qs.set("assign_mode", assignMode);
        if (assignMode === "single" && assignTo) qs.set("assign_to", assignTo);
        const phaseChoice = $("csv-phase-select") ? $("csv-phase-select").value : "__AUTO__";
        if (phaseChoice === "__NONE__") {
          qs.set("auto_create_phase", "false");
        } else if (phaseChoice && phaseChoice !== "__AUTO__") {
          qs.set("phase_id", phaseChoice);
          qs.set("auto_create_phase", "false");
        } else {
          qs.set("auto_create_phase", "true");
        }
      }
      const res = await api(`/api/leads/import-csv?${qs.toString()}`, { method: "POST", body: fd });
      closeModals();
      e.target.reset();
      if ($("csv-only-core")) $("csv-only-core").checked = true;
      if ($("csv-assign-caller-wrap")) $("csv-assign-caller-wrap").classList.add("hidden");
      const sheetInfo = res.sheet_count > 1 ? ` across ${res.sheet_count} sheets` : "";
      const assignNote =
        assignMode === "even_split"
          ? " • Split evenly across callers!"
          : assignMode === "single" && assignTo
          ? ` • Assigned to ${getCallerName(assignTo)}`
          : isAdminUser()
          ? " • Ready in Assign Calls!"
          : "";
      toast(
        `Imported ${res.imported} leads${sheetInfo} (${res.valid} valid, ${res.manual_input_needed} manual)${assignNote}`,
        "success"
      );
      await Promise.all([loadFilters(), loadPhases(), loadQueueCounts(), loadLeads()]);
      if ($("view-assign").classList.contains("active")) loadAssignHub();
      if ($("view-phases").classList.contains("active")) renderPhasesView();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-submit-csv").disabled = false;
    }
  }

  async function importDemoCsv() {
    if (!confirm("Import Demo csv.csv (87 leads) into your live Supabase database?")) return;
    try {
      const res = await api("/api/leads/import-demo-csv", { method: "POST" });
      toast(
        `Imported ${res.imported} leads (${res.valid} valid, ${res.manual_input_needed} manual input, ${res.missing} missing)`,
        "success"
      );
      await Promise.all([loadFilters(), loadLeads()]);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function exportCsv() {
    try {
      const params = currentFilterQuery();
      const csvText = await api(`/api/leads/export-csv?${params.toString()}`);
      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `autokal_export_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast("CSV exported", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function exportXls(selectedOnly = false) {
    try {
      let params;
      if (selectedOnly) {
        const ids = Array.from(state.checkedIds);
        if (!ids.length) {
          toast("Select at least one lead to export", "warn");
          return;
        }
        params = new URLSearchParams({ lead_ids: ids.join(",") });
      } else {
        params = currentFilterQuery();
      }
      const blob = await api(`/api/leads/export-xls?${params.toString()}`, { responseType: "blob" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const suffix = selectedOnly ? "_selected" : "";
      a.download = `autokal_export${suffix}_${new Date().toISOString().slice(0, 10)}.xls`;
      a.click();
      URL.revokeObjectURL(url);
      toast(selectedOnly ? "Selected leads exported as XLS" : "XLS exported", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ── Bulk Actions & Team ─────────────────────────────────────────────────────

  async function bulkDelete() {
    const ids = Array.from(state.checkedIds);
    if (!ids.length) return;
    if (!confirm(`Permanently delete ${ids.length} selected leads?`)) return;
    try {
      await api("/api/leads/bulk-delete", {
        method: "POST",
        body: JSON.stringify({ lead_ids: ids }),
      });
      state.checkedIds.clear();
      $("check-all").checked = false;
      toast(`Deleted ${ids.length} leads`, "info");
      await Promise.all([loadQueueCounts(), loadLeads()]);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openBulkAssignModal() {
    const singleSel = $("assign-single-select");
    singleSel.innerHTML =
      '<option value="">Unassigned Pool</option>' +
      state.team
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)} (${m.role})</option>`)
        .join("");

    $("assign-rr-list").innerHTML = state.team
      .map(
        (m) => `
          <label class="list-card" style="cursor:pointer">
            <span><strong>${escapeHtml(m.full_name || m.email)}</strong> <span class="muted small">(${m.role})</span></span>
            <input type="checkbox" class="rr-user-check" value="${escapeHtml(m.id)}" checked style="width:auto" />
          </label>
        `
      )
      .join("");
    $("modal-bulk-assign").classList.remove("hidden");
  }

  async function confirmBulkAssign() {
    const ids = Array.from(state.checkedIds);
    const mode = $("assign-mode").value;
    let body;
    if (mode === "round_robin") {
      const rrIds = Array.from(document.querySelectorAll(".rr-user-check:checked")).map((el) => el.value);
      body = { lead_ids: ids, phase_id: state.activePhaseId || null, round_robin_user_ids: rrIds };
    } else {
      body = { lead_ids: ids, phase_id: state.activePhaseId || null, assigned_to: $("assign-single-select").value || null };
    }
    try {
      const res = await api("/api/leads/bulk-assign", { method: "POST", body: JSON.stringify(body) });
      closeModals();
      state.checkedIds.clear();
      $("check-all").checked = false;
      toast(`Assigned ${res.updated} leads`, "success");
      await Promise.all([loadPhases(), loadQueueCounts(), loadLeads()]);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function loadTeam() {
    try {
      const res = await api("/api/team");
      state.team = res.members || [];
      const assigneeSel = $("filter-assignee");
      const current = assigneeSel.value;
      assigneeSel.innerHTML =
        '<option value="">All Callers</option><option value="mine">Assigned to Me</option><option value="unassigned">Unassigned Pool</option>' +
        state.team
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)}</option>`)
          .join("");
      assigneeSel.value = current;

      if ($("edit-assignee")) {
        const curEdit = $("edit-assignee").value;
        $("edit-assignee").innerHTML =
          '<option value="">Unassigned Pool</option>' +
          state.team
            .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)} (${m.role})</option>`)
            .join("");
        $("edit-assignee").value = curEdit;
      }

      if ($("csv-assign-caller")) {
        $("csv-assign-caller").innerHTML = state.team
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)} (${m.role})</option>`)
          .join("");
      }

      if (state.leads.length) renderLeadsTable();
    } catch (_) {}
  }

  // ── Call Script Note Popup (Admin Push -> Live Team Reader) ─────────────────

  async function loadScripts() {
    try {
      const res = await api("/api/scripts");
      state.scripts = res.scripts || [];
      const newest = state.scripts[0];
      if (newest && newest.updated_at && state.lastSeenScriptStamp && newest.updated_at > state.lastSeenScriptStamp) {
        if ($("script-new-dot")) $("script-new-dot").classList.remove("hidden");
      }
      if ($("script-popup") && !$("script-popup").classList.contains("hidden")) {
        renderScriptPopup();
      }
    } catch (_) {}
  }

  function handleLiveScriptSync(latest) {
    if (!latest || !latest.updated_at) return;
    const stamp = `${latest.id}:${latest.updated_at}`;
    const currentTop = state.scripts[0];
    const currentStamp = currentTop ? `${currentTop.id}:${currentTop.updated_at}` : "";
    if (stamp !== currentStamp) {
      loadScripts().then(() => {
        if (state.lastSeenScriptStamp && latest.updated_at > state.lastSeenScriptStamp) {
          if ($("script-new-dot")) $("script-new-dot").classList.remove("hidden");
          if ($("script-popup") && $("script-popup").classList.contains("hidden")) {
            toast(`📝 New call script pushed: ${latest.title || "Call Script"}`, "info");
          }
        }
      });
    }
  }

  function buildScriptCatalog() {
    const items = [];
    const seenPhaseIds = new Set();
    for (const s of state.scripts || []) {
      const isGlobal = s.phase_id == null;
      const ph = !isGlobal ? state.phases.find((p) => Number(p.id) === Number(s.phase_id)) : null;
      if (!isGlobal) seenPhaseIds.add(Number(s.phase_id));
      items.push({
        key: isGlobal ? "global" : `phase:${s.phase_id}`,
        id: s.id,
        phase_id: s.phase_id,
        label: isGlobal ? `📌 ${s.title || "Team Script"}` : `P${ph ? ph.phase_number : s.phase_id} • ${s.title || ph?.name || "Phase Script"}`,
        scopeLabel: isGlobal ? "Global" : `P${ph ? ph.phase_number : s.phase_id}`,
        title: s.title || "Call Script",
        content: s.content || "",
        updated_at: s.updated_at || s.created_at || "",
      });
    }
    // Also surface any call_phases.script_note that doesn't have a dedicated script_notes row yet
    for (const p of state.phases || []) {
      if (p.script_note && p.script_note.trim() && !seenPhaseIds.has(Number(p.id))) {
        items.push({
          key: `phase:${p.id}`,
          id: null,
          phase_id: Number(p.id),
          label: `P${p.phase_number} • ${p.name}`,
          scopeLabel: `P${p.phase_number}`,
          title: `${p.name} Script`,
          content: p.script_note,
          updated_at: p.updated_at || "",
        });
      }
    }
    return items;
  }

  function renderScriptPopup() {
    const catalog = buildScriptCatalog();
    const tabsEl = $("script-popup-tabs");
    const contentEl = $("script-read-content");
    const headingEl = $("script-popup-heading");
    const scopeEl = $("script-scope-badge");
    const metaEl = $("script-updated-meta");

    // Populate Admin scope dropdown
    if ($("script-edit-scope")) {
      const sel = $("script-edit-scope");
      const cur = sel.value;
      const phOpts = (state.phases || [])
        .filter((p) => p.status !== "archived")
        .map((p) => `<option value="${p.id}">P${p.phase_number} — ${escapeHtml(p.name)}</option>`)
        .join("");
      sel.innerHTML = '<option value="">All Callers (Global Dashboard)</option>' + phOpts;
      sel.value = cur;
    }

    let active = catalog.find((c) => c.key === state.selectedScriptKey);
    if (!active && state.activePhaseId) {
      active = catalog.find((c) => c.key === `phase:${state.activePhaseId}`);
    }
    if (!active) active = catalog[0] || null;
    if (active) state.selectedScriptKey = active.key;

    if (tabsEl) {
      tabsEl.innerHTML = catalog.length > 1
        ? catalog
            .map(
              (item) =>
                `<button type="button" class="q-pill ${active && item.key === active.key ? "active" : ""}" data-script-key="${escapeHtml(item.key)}">${escapeHtml(item.label)}</button>`
            )
            .join("")
        : "";
    }

    if (active) {
      headingEl.textContent = active.title;
      scopeEl.textContent = active.scopeLabel;
      contentEl.textContent = active.content || "Empty script.";
      contentEl.style.fontSize = `${state.scriptFontSize}px`;
      metaEl.textContent = active.updated_at ? `Updated ${new Date(active.updated_at).toLocaleString()}` : "Ready";
    } else {
      headingEl.textContent = "Call Script";
      scopeEl.textContent = "Global";
      contentEl.textContent = isAdminUser()
        ? 'No call script pushed yet. Click "✎ Push / Edit" above to write a script for your team.'
        : "No call script has been pushed by your Admin yet.";
      contentEl.style.fontSize = `${state.scriptFontSize}px`;
      metaEl.textContent = "";
    }

    // Sync view mode
    $("script-read-view").classList.toggle("hidden", state.scriptEditMode);
    $("script-edit-form").classList.toggle("hidden", !state.scriptEditMode);
    if ($("btn-script-edit-toggle")) {
      $("btn-script-edit-toggle").textContent = state.scriptEditMode ? "👁 Read View" : "✎ Push / Edit";
    }
  }

  function openScriptPopup(startInEdit = false) {
    const popup = $("script-popup");
    if (!popup) return;
    state.scriptEditMode = Boolean(startInEdit && isAdminUser());

    // Default to current phase's script if available, otherwise global
    const catalog = buildScriptCatalog();
    if (state.activePhaseId && catalog.some((c) => c.key === `phase:${state.activePhaseId}`)) {
      state.selectedScriptKey = `phase:${state.activePhaseId}`;
    } else if (catalog.length) {
      state.selectedScriptKey = catalog[0].key;
    }

    // Mark latest script as seen
    const newest = state.scripts[0];
    if (newest && newest.updated_at) {
      state.lastSeenScriptStamp = newest.updated_at;
      localStorage.setItem("autokal_script_seen", newest.updated_at);
    }
    if ($("script-new-dot")) $("script-new-dot").classList.add("hidden");

    popup.classList.remove("hidden");
    renderScriptPopup();
    if (state.scriptEditMode) fillScriptEditorFromSelected();
  }

  function fillScriptEditorFromSelected() {
    const catalog = buildScriptCatalog();
    const active = catalog.find((c) => c.key === state.selectedScriptKey) || null;
    $("script-edit-title").value = active ? active.title : "Call Script";
    $("script-edit-scope").value = active && active.phase_id ? String(active.phase_id) : "";
    $("script-edit-content").value = active ? active.content : "";
    if ($("btn-script-delete")) {
      $("btn-script-delete").classList.toggle("hidden", !(active && active.id));
    }
  }

  async function handleScriptPushSubmit(e) {
    e.preventDefault();
    const title = $("script-edit-title").value.trim() || "Call Script";
    const scopeVal = $("script-edit-scope").value;
    const phaseId = scopeVal ? Number(scopeVal) : null;
    const content = $("script-edit-content").value.trim();
    if (!content) {
      toast("Write some script text before pushing", "warn");
      return;
    }
    $("btn-script-push").disabled = true;
    try {
      const res = await api("/api/scripts", {
        method: "POST",
        body: JSON.stringify({ title, content, phase_id: phaseId, is_pinned: true }),
      });
      state.selectedScriptKey = phaseId ? `phase:${phaseId}` : "global";
      state.scriptEditMode = false;
      if (res.script?.updated_at) {
        state.lastSeenScriptStamp = res.script.updated_at;
        localStorage.setItem("autokal_script_seen", res.script.updated_at);
      }
      await Promise.all([loadScripts(), loadPhases()]);
      renderScriptPopup();
      toast(`Script pushed live to ${phaseId ? "phase callers" : "all callers"}!`, "success");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-script-push").disabled = false;
    }
  }

  // ── Multi-Phase Calling Engine (Phases Switcher, View, Builder & Enrollment) ─

  async function loadPhases() {
    try {
      const includeArchived = $("phases-show-archived") ? $("phases-show-archived").checked : false;
      const res = await api(`/api/phases?include_archived=${includeArchived ? "true" : "false"}`);
      state.phases = res.phases || [];

      const isAdmin = isAdminUser();
      const myAssignedPhases = state.phases.filter((p) => p.status !== "archived" && (isAdmin || (p.total || 0) > 0));

      if (state.activePhaseId && !myAssignedPhases.some((p) => Number(p.id) === Number(state.activePhaseId))) {
        state.activePhaseId = null;
        localStorage.removeItem("autokal_phase_id");
      }

      // For non-admin callers, auto-select their active assigned phase so they land directly on their phase queue with Phase 1 hand-off visible!
      if (!isAdmin && !state.activePhaseId && myAssignedPhases.length) {
        const preferred = myAssignedPhases.find((p) => p.status === "active" && (p.to_call || 0) > 0)
          || myAssignedPhases.find((p) => p.status === "active")
          || myAssignedPhases[0];
        if (preferred) {
          state.activePhaseId = Number(preferred.id);
          localStorage.setItem("autokal_phase_id", String(state.activePhaseId));
        }
      }

      const activeCount = myAssignedPhases.filter((p) => p.status === "active").length;
      if ($("nav-count-phases")) $("nav-count-phases").textContent = String(activeCount || myAssignedPhases.length);

      renderDialerPhasePills();
      syncPhaseDropdowns();
      renderActivePhaseScript();

      if ($("view-phases") && $("view-phases").classList.contains("active")) {
        renderPhasesView();
      }
    } catch (_) {}
  }

  function renderDialerPhasePills() {
    const wrap = $("dialer-phase-pills");
    if (!wrap) return;
    const isAdmin = isAdminUser();
    const visiblePhases = state.phases.filter((p) => p.status !== "archived" && (isAdmin || (p.total || 0) > 0));
    const allBtn = `<button class="phase-pill ${!state.activePhaseId ? "active" : ""}" data-phase="" type="button">All Leads</button>`;
    const pills = visiblePhases
      .map((p) => {
        const active = Number(state.activePhaseId) === Number(p.id);
        return `
          <button class="phase-pill ${active ? "active" : ""}" data-phase="${p.id}" type="button" title="${escapeHtml(p.description || p.name)}">
            <span class="phase-dot" style="background:${escapeHtml(p.color || "#4f46e5")}"></span>
            <span>P${p.phase_number} • ${escapeHtml(p.name)}</span>
            <span class="p-cnt">${p.to_call || 0}</span>
          </button>
        `;
      })
      .join("");
    wrap.innerHTML = allBtn + pills;
  }

  function syncPhaseDropdowns() {
    const nonArchived = state.phases.filter((p) => p.status !== "archived");
    const opts = nonArchived
      .map((p) => `<option value="${p.id}">P${p.phase_number} — ${escapeHtml(p.name)} (${p.total || 0})</option>`)
      .join("");

    if ($("assign-phase-select")) {
      const sel = $("assign-phase-select");
      const cur = state.assignPhaseId ? String(state.assignPhaseId) : sel.value;
      sel.innerHTML = '<option value="">All Leads (Master Pool)</option>' + opts;
      sel.value = cur;
    }
    if ($("analytics-phase-select")) {
      const sel = $("analytics-phase-select");
      const cur = state.analyticsPhaseId ? String(state.analyticsPhaseId) : sel.value;
      sel.innerHTML = '<option value="">All Phases (Overall)</option>' + opts;
      sel.value = cur;
    }
    if ($("csv-phase-select")) {
      const sel = $("csv-phase-select");
      const cur = sel.value || "__AUTO__";
      sel.innerHTML =
        '<option value="__AUTO__">Auto-create new "Phase 1 — [Batch Name]" (Recommended)</option>' +
        opts +
        '<option value="__NONE__">Don\'t add to a phase yet</option>';
      sel.value = cur;
    }
  }

  function renderPhasesView() {
    const kpiGrid = $("phases-kpi-grid");
    const grid = $("phases-grid");
    if (!grid) return;
    const isAdmin = isAdminUser();
    const list = state.phases || [];

    const activeCount = list.filter((p) => p.status === "active").length;
    const totalEnrolled = list.reduce((a, p) => a + (p.total || 0), 0);
    const totalToCall = list.reduce((a, p) => a + (p.to_call || 0), 0);
    const totalInterested = list.reduce((a, p) => a + (p.interested || 0), 0);

    if (kpiGrid) {
      kpiGrid.innerHTML = [
        { label: "Active Phases", val: activeCount, sub: `${list.length} total phases` },
        { label: "Numbers Enrolled", val: totalEnrolled, sub: "across all call phases" },
        { label: "Ready To Call", val: totalToCall, sub: "valid pending / retry numbers" },
        { label: "Interested / Admitted", val: totalInterested, sub: "combined phase conversions" },
      ]
        .map(
          (k) => `
            <div class="kpi-card">
              <div class="kpi-label">${k.label}</div>
              <div class="kpi-val">${k.val}</div>
              <div class="kpi-sub">${k.sub}</div>
            </div>
          `
        )
        .join("");
    }

    if (!list.length) {
      grid.innerHTML = `<div class="panel full-span"><div class="muted">No call phases yet.${isAdmin ? " Click <strong>+ New Call Phase</strong> to create Phase 1 or Phase 2." : ""}</div></div>`;
      return;
    }

    grid.innerHTML = list
      .map((p) => {
        const stBadge =
          p.status === "active"
            ? '<span class="badge badge-valid">Active</span>'
            : p.status === "paused"
            ? '<span class="badge badge-manual">Paused</span>'
            : p.status === "completed"
            ? '<span class="badge badge-phase">Completed</span>'
            : '<span class="badge st-pending">Archived</span>';
        return `
          <div class="phase-card">
            <div class="phase-card-accent" style="background:${escapeHtml(p.color || "#4f46e5")}"></div>
            <div class="phase-card-head">
              <div>
                <div style="display:flex;align-items:center;gap:6px">
                  <span class="badge badge-phase">Phase ${p.phase_number}</span>
                  ${stBadge}
                </div>
                <div class="phase-card-title">${escapeHtml(p.name)}</div>
                ${p.description ? `<div class="muted small">${escapeHtml(p.description)}</div>` : ""}
              </div>
              <strong class="small" style="color:var(--accent-text)">${p.progress_pct || 0}%</strong>
            </div>

            <div class="bar-track"><div class="bar-fill" style="width:${p.progress_pct || 0}%;background:${escapeHtml(p.color || "#4f46e5")}"></div></div>

            <div class="workload-stats">
              <div class="w-stat"><div class="w-stat-val accent">${p.to_call || 0}</div><div class="w-stat-lbl">To Call</div></div>
              <div class="w-stat"><div class="w-stat-val">${p.total || 0}</div><div class="w-stat-lbl">Enrolled</div></div>
              <div class="w-stat"><div class="w-stat-val green">${p.interested || 0}</div><div class="w-stat-lbl">Interested</div></div>
              <div class="w-stat"><div class="w-stat-val">${p.unassigned || 0}</div><div class="w-stat-lbl">Unassigned</div></div>
            </div>

            ${p.script_note ? `<div class="phase-card-script"><strong>Script:</strong> ${escapeHtml(p.script_note)}</div>` : ""}

            <div class="phase-card-actions">
              <a class="btn btn-primary btn-xs" href="/dialer?phase=${p.id}" data-ph-open="${p.id}">▶ Open in Dialer</a>
              <a class="btn btn-outline btn-xs" href="/analytics?phase=${p.id}" data-ph-daily="${p.id}" title="View day-wise unique person progress for this phase">📅 Daily Tracker</a>
              ${
                isAdmin
                  ? `
                    <button class="btn btn-outline btn-xs" data-ph-enroll="${p.id}" type="button">+ Add Numbers</button>
                    <button class="btn btn-outline btn-xs" data-ph-next="${p.id}" type="button" title="Create Phase ${p.phase_number + 1} pulling Interested or Retry leads from this phase">⇄ Follow-Up Phase</button>
                    <a class="btn btn-ghost btn-xs" href="/assign?phase=${p.id}" data-ph-assign="${p.id}">📋 Assign</a>
                    <button class="btn btn-ghost btn-xs" data-ph-edit="${p.id}" type="button">✎ Edit</button>
                    <button class="btn btn-ghost btn-xs" data-ph-del="${p.id}" type="button" title="Delete phase">🗑</button>
                  `
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");
  }

  function openPhaseModal(phaseObj = null, nextFromPhase = null) {
    state.pendingFollowupSourcePhaseId = nextFromPhase ? Number(nextFromPhase.id) : null;
    $("phase-edit-id").value = phaseObj ? String(phaseObj.id) : "";
    $("modal-phase-title").textContent = phaseObj
      ? `Edit ${phaseObj.name}`
      : nextFromPhase
      ? `Create Phase ${nextFromPhase.phase_number + 1} (from ${nextFromPhase.name})`
      : "Create New Call Phase";

    $("phase-name").value = phaseObj
      ? phaseObj.name
      : nextFromPhase
      ? `Phase ${nextFromPhase.phase_number + 1} — Follow-Up (${nextFromPhase.name.replace(/^Phase \d+\s*[—-]\s*/i, "")})`
      : "";
    $("phase-number").value = String(
      phaseObj ? phaseObj.phase_number : nextFromPhase ? nextFromPhase.phase_number + 1 : 2
    );
    $("phase-status").value = phaseObj ? phaseObj.status : "active";
    $("phase-desc").value = phaseObj ? (phaseObj.description || "") : "";
    $("phase-script").value = phaseObj ? (phaseObj.script_note || "") : "";
    state.phaseModalColor = phaseObj ? (phaseObj.color || "#4f46e5") : nextFromPhase ? "#10b981" : "#4f46e5";

    document.querySelectorAll("#phase-color-swatches .color-swatch").forEach((sw) => {
      sw.classList.toggle("active", sw.dataset.color === state.phaseModalColor);
    });
    if ($("phase-create-enroll-hint")) {
      $("phase-create-enroll-hint").classList.toggle("hidden", Boolean(phaseObj));
    }
    $("btn-submit-phase").textContent = phaseObj ? "Save Changes" : "Create & Pick Numbers →";
    $("modal-phase").classList.remove("hidden");
    setTimeout(() => $("phase-name").focus(), 40);
  }

  async function handlePhaseSubmit(e) {
    e.preventDefault();
    const editId = $("phase-edit-id").value;
    const body = {
      name: $("phase-name").value.trim(),
      phase_number: Number($("phase-number").value || 1),
      status: $("phase-status").value,
      description: $("phase-desc").value.trim(),
      script_note: $("phase-script").value.trim(),
      color: state.phaseModalColor,
    };
    $("btn-submit-phase").disabled = true;
    try {
      if (editId) {
        await api(`/api/phases/${editId}`, { method: "PATCH", body: JSON.stringify(body) });
        closeModals();
        toast("Call phase updated", "success");
        await loadPhases();
      } else {
        const res = await api("/api/phases", { method: "POST", body: JSON.stringify(body) });
        const created = res.phase;
        const sourceId = state.pendingFollowupSourcePhaseId;
        state.pendingFollowupSourcePhaseId = null;
        closeModals();
        toast(`Created "${created.name}" — now pick numbers to enroll!`, "success");
        await loadPhases();
        openEnrollModal(created.id, { sourcePhaseId: sourceId, preset: sourceId ? "interested" : null });
      }
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-submit-phase").disabled = false;
    }
  }

  function openEnrollModal(targetPhaseId = null, opts = {}) {
    const selectedIds = Array.isArray(opts.leadIds) ? opts.leadIds : [];
    state.enrollSelectedLeadIds = selectedIds;
    state.enrollStatuses = new Set();

    const activePhases = state.phases.filter((p) => p.status !== "archived");
    if (!activePhases.length) {
      toast("Create a Call Phase first before enrolling numbers.", "warn");
      openPhaseModal();
      return;
    }

    const targetSel = $("enroll-target-phase");
    targetSel.innerHTML = activePhases
      .map((p) => `<option value="${p.id}">P${p.phase_number} — ${escapeHtml(p.name)} (${p.total || 0} enrolled)</option>`)
      .join("");
    if (targetPhaseId) targetSel.value = String(targetPhaseId);

    const srcSel = $("enroll-source-phase");
    srcSel.innerHTML =
      '<option value="">All Master Leads</option>' +
      activePhases
        .map((p) => `<option value="${p.id}">From P${p.phase_number} — ${escapeHtml(p.name)} (${p.total || 0})</option>`)
        .join("");
    srcSel.value = opts.sourcePhaseId ? String(opts.sourcePhaseId) : "";

    const campSel = $("enroll-campaign");
    campSel.innerHTML =
      '<option value="">All Sheets / Campaigns</option>' +
      state.campaigns.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");

    fillSelect($("enroll-school"), state.cachedFilters.schools, "All Schools");
    fillSelect($("enroll-grade"), state.cachedFilters.grades, "All Classes");

    $("enroll-single-caller").innerHTML = state.team
      .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)} (${m.role})</option>`)
      .join("");

    $("enroll-valid-only").checked = true;
    $("enroll-exclude-dnc").checked = true;
    $("enroll-assign-mode").value = opts.sourcePhaseId ? "keep" : "unassigned";
    $("enroll-single-caller-wrap").classList.add("hidden");

    const isDirect = selectedIds.length > 0;
    $("enroll-filter-section").classList.toggle("hidden", isDirect);
    $("enroll-selected-banner").classList.toggle("hidden", !isDirect);
    if (isDirect) {
      $("enroll-modal-title").textContent = `Add ${selectedIds.length} Selected Lead${selectedIds.length === 1 ? "" : "s"} to Phase`;
      $("enroll-selected-banner").textContent = `Ready to enroll ${selectedIds.length} selected lead${selectedIds.length === 1 ? "" : "s"} into the chosen Call Phase (duplicates already in the phase will be skipped automatically).`;
    } else {
      $("enroll-modal-title").textContent = "Add Numbers to Call Phase";
      applyEnrollPreset(opts.preset || "all");
    }

    $("modal-enroll-phase").classList.remove("hidden");
  }

  function applyEnrollPreset(preset) {
    state.enrollStatuses.clear();
    if (preset === "interested") {
      state.enrollStatuses.add("Interested");
      state.enrollStatuses.add("Callback");
    } else if (preset === "retry") {
      state.enrollStatuses.add("No Answer");
      state.enrollStatuses.add("Busy");
    } else if (preset === "pending") {
      state.enrollStatuses.add("Pending");
    }
    document.querySelectorAll("#enroll-presets .preset-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.preset === preset);
    });
    document.querySelectorAll("#enroll-status-chips .chip").forEach((c) => {
      c.classList.toggle("active", state.enrollStatuses.has(c.dataset.estatus));
    });
    refreshEnrollPreview();
  }

  function buildEnrollPayload() {
    const targetId = Number($("enroll-target-phase").value || 0);
    const srcVal = $("enroll-source-phase").value;
    const campVal = $("enroll-campaign").value;
    return {
      source_phase_id: srcVal ? Number(srcVal) : null,
      campaign_id: campVal ? Number(campVal) : null,
      school: $("enroll-school").value || "",
      grade: $("enroll-grade").value || "",
      call_statuses: Array.from(state.enrollStatuses),
      valid_only: $("enroll-valid-only").checked,
      exclude_dnc: $("enroll-exclude-dnc").checked,
      exclude_phase_id: targetId || null,
      lead_ids: state.enrollSelectedLeadIds || [],
    };
  }

  async function refreshEnrollPreview() {
    if (state.enrollSelectedLeadIds.length > 0) return;
    try {
      const res = await api("/api/phases/preview-enroll", {
        method: "POST",
        body: JSON.stringify(buildEnrollPayload()),
      });
      $("enroll-match-count").textContent = String(res.matching_count || 0);
      const parts = [];
      if (res.already_enrolled_excluded) {
        parts.push(`${res.already_enrolled_excluded} already in this phase skipped`);
      }
      if (res.top_schools && res.top_schools.length) {
        parts.push("Top: " + res.top_schools.slice(0, 3).map((s) => `${s.school} (${s.count})`).join(", "));
      }
      $("enroll-match-sub").textContent = parts.join(" • ");
    } catch (_) {}
  }

  async function confirmEnrollPhase() {
    const targetId = Number($("enroll-target-phase").value || 0);
    if (!targetId) {
      toast("Select a target Call Phase", "warn");
      return;
    }
    const assignMode = $("enroll-assign-mode").value;
    const payload = Object.assign({}, buildEnrollPayload(), {
      assign_mode: assignMode,
      target_user_id: assignMode === "single" ? ($("enroll-single-caller").value || null) : null,
    });
    $("btn-confirm-enroll").disabled = true;
    try {
      const res = await api(`/api/phases/${targetId}/enroll`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      closeModals();
      state.enrollSelectedLeadIds = [];
      state.checkedIds.clear();
      if ($("check-all")) $("check-all").checked = false;
      const skipMsg = res.already_enrolled_excluded ? ` (${res.already_enrolled_excluded} already enrolled skipped)` : "";
      toast(`Enrolled ${res.enrolled} numbers into Call Phase${skipMsg}`, "success");
      await loadPhases();
      if ($("view-dialer").classList.contains("active")) {
        await Promise.all([loadQueueCounts(), loadLeads()]);
      }
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-confirm-enroll").disabled = false;
    }
  }

  // ── Smart Call Assignment Hub (Admin) ───────────────────────────────────────

  function getAssignHubFilterPayload() {
    const campVal = $("assign-filter-campaign").value;
    return {
      phase_id: state.assignPhaseId || null,
      scope: state.assignSource,
      source_caller_id: state.assignSource === "caller" ? ($("assign-from-caller").value || null) : null,
      campaign_id: campVal ? Number(campVal) : null,
      school: $("assign-filter-school").value || "",
      grade: $("assign-filter-grade").value || "",
      coaching_center: $("assign-filter-coaching").value || "",
      valid_only: $("assign-valid-only").checked,
      pending_only: $("assign-pending-only").checked,
    };
  }

  async function refreshAssignPreview() {
    if (!isAdminUser()) return;
    try {
      const res = await api("/api/assignments/preview", {
        method: "POST",
        body: JSON.stringify(getAssignHubFilterPayload()),
      });
      state.assignMatchCount = res.matching_count || 0;
      $("assign-match-count").textContent = String(state.assignMatchCount);
      updateEvenSplitPreview();
      updateQuotaSummary();
    } catch (_) {}
  }

  function updateEvenSplitPreview() {
    const checks = Array.from(document.querySelectorAll(".hub-even-check:checked"));
    const maxVal = Number($("assign-even-max").value || 0);
    const pool = maxVal > 0 ? Math.min(state.assignMatchCount, maxVal) : state.assignMatchCount;
    const el = $("assign-even-preview");
    if (!checks.length || !pool) {
      el.textContent = checks.length ? "0 leads to split" : "Select callers below";
      return;
    }
    const base = Math.floor(pool / checks.length);
    const rem = pool % checks.length;
    el.textContent = rem ? `~${base}–${base + 1} each (${pool} total)` : `${base} each (${pool} total)`;
  }

  function updateQuotaSummary() {
    const inputs = Array.from(document.querySelectorAll(".hub-quota-input"));
    const sum = inputs.reduce((acc, el) => acc + Math.max(0, Number(el.value || 0)), 0);
    const left = state.assignMatchCount - sum;
    const summaryEl = $("assign-quota-summary");
    if (!summaryEl) return;
    if (left < 0) {
      summaryEl.innerHTML = `<strong style="color:var(--amber)">${sum} requested</strong> (only ${state.assignMatchCount} available — first ${state.assignMatchCount} will be assigned)`;
    } else {
      summaryEl.innerHTML = `<strong>${sum}</strong> of ${state.assignMatchCount} allocated (${left} left in pool)`;
    }
  }

  function renderAssignHubData(data) {
    if (!data) return;
    state.assignOverview = data;
    const s = data.summary || {};
    const callers = data.callers || [];
    const onlinePhones = callers.filter((c) => c.device_online).length;

    if ($("assign-phase-select")) {
      $("assign-phase-select").value = state.assignPhaseId ? String(state.assignPhaseId) : "";
    }

    if ($("nav-count-unassigned")) $("nav-count-unassigned").textContent = String(s.unassigned_total || 0);
    if ($("scope-cnt-unassigned")) $("scope-cnt-unassigned").textContent = String(s.unassigned_total || 0);

    $("assign-kpi-grid").innerHTML = [
      { label: "Unassigned Ready", val: s.unassigned_to_call || 0, sub: `${s.unassigned_total || 0} total unassigned` },
      { label: "Assigned Leads", val: s.assigned_total || 0, sub: `of ${s.total_leads || 0} total leads` },
      { label: "Team To-Call Queue", val: s.total_to_call || 0, sub: "valid pending / retry numbers" },
      { label: "Team Callers", val: callers.length, sub: `${onlinePhones} phone${onlinePhones === 1 ? "" : "s"} online now` },
    ]
      .map(
        (k) => `
          <div class="kpi-card">
            <div class="kpi-label">${k.label}</div>
            <div class="kpi-val">${k.val}</div>
            <div class="kpi-sub">${k.sub}</div>
          </div>
        `
      )
      .join("");

    // Populate filters while preserving selection
    const campSel = $("assign-filter-campaign");
    const curCamp = campSel.value;
    campSel.innerHTML =
      '<option value="">All Sheets / Campaigns</option>' +
      (data.campaigns || [])
        .map(
          (c) =>
            `<option value="${c.id}">${escapeHtml(c.name)} (${c.unassigned_to_call} unassigned / ${c.total} total)</option>`
        )
        .join("");
    campSel.value = curCamp;

    fillSelect($("assign-filter-school"), data.filters?.schools || [], "All Schools");
    fillSelect($("assign-filter-grade"), data.filters?.grades || [], "All Grades");
    fillSelect($("assign-filter-coaching"), data.filters?.coaching_centers || [], "All Coaching Centers");

    const fromSel = $("assign-from-caller");
    const curFrom = fromSel.value;
    fromSel.innerHTML = callers
      .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.full_name)} (${c.to_call} to call)</option>`)
      .join("");
    if (curFrom) fromSel.value = curFrom;

    const singleSel = $("assign-hub-single-caller");
    const curSingle = singleSel.value;
    singleSel.innerHTML =
      callers
        .map(
          (c) =>
            `<option value="${escapeHtml(c.id)}">${escapeHtml(c.full_name)} (${c.role}) — ${c.to_call} to call</option>`
        )
        .join("") + '<option value="__UNASSIGN__">↩ Return to Unassigned Pool</option>';
    if (curSingle) singleSel.value = curSingle;

    // Render Even Split caller checkboxes (pre-select active callers, or all if none have role=caller)
    const hasCallerRole = callers.some((c) => c.role === "caller" && c.is_active);
    $("assign-even-callers").innerHTML = callers
      .map((c) => {
        const checked = hasCallerRole ? (c.role === "caller" && c.is_active) : c.is_active;
        return `
          <label class="caller-pick-row ${checked ? "selected" : ""}">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <span class="dot ${c.device_online ? "online" : "offline"}"></span>
              <div>
                <strong>${escapeHtml(c.full_name)}</strong>
                <span class="role-chip" style="margin-left:4px">${escapeHtml(c.role)}</span>
                <div class="muted small">${c.to_call} pending • ${c.assigned_total} total</div>
              </div>
            </div>
            <input type="checkbox" class="hub-even-check" value="${escapeHtml(c.id)}" ${checked ? "checked" : ""} style="width:auto" />
          </label>
        `;
      })
      .join("");

    // Render Custom Quotas list
    $("assign-quota-list").innerHTML = callers
      .map(
        (c) => `
          <div class="caller-pick-row" style="cursor:default">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <span class="dot ${c.device_online ? "online" : "offline"}"></span>
              <div>
                <strong>${escapeHtml(c.full_name)}</strong>
                <div class="muted small">Now: ${c.to_call} pending</div>
              </div>
            </div>
            <div class="quota-controls">
              <button type="button" class="btn btn-ghost btn-xs" data-qadd="${escapeHtml(c.id)}" data-amt="10">+10</button>
              <button type="button" class="btn btn-ghost btn-xs" data-qadd="${escapeHtml(c.id)}" data-amt="25">+25</button>
              <button type="button" class="btn btn-ghost btn-xs" data-qadd="${escapeHtml(c.id)}" data-amt="50">+50</button>
              <input type="number" min="0" class="quota-input hub-quota-input" data-qid="${escapeHtml(c.id)}" value="0" />
            </div>
          </div>
        `
      )
      .join("");

    // Render Live Caller Workload Cards
    $("assign-workload-list").innerHTML = callers.length
      ? callers
          .map((c) => {
            const pct = c.assigned_total ? Math.round((c.completed / c.assigned_total) * 100) : 0;
            return `
              <div class="workload-card">
                <div class="workload-top">
                  <div style="display:flex;align-items:center;gap:8px;min-width:0">
                    <span class="dot ${c.device_online ? "online" : "offline"}"></span>
                    <div>
                      <strong>${escapeHtml(c.full_name)}</strong>
                      <span class="role-chip" style="margin-left:4px">${escapeHtml(c.role)}</span>
                      <div class="muted small">${c.device_online ? `📱 ${escapeHtml(c.device_name || "Phone")} Online` : "Phone offline"} • ${escapeHtml(c.email)}</div>
                    </div>
                  </div>
                  <span class="small muted">${pct}% done</span>
                </div>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
                <div class="workload-stats">
                  <div class="w-stat"><div class="w-stat-val accent">${c.to_call}</div><div class="w-stat-lbl">To Call</div></div>
                  <div class="w-stat"><div class="w-stat-val">${c.assigned_total}</div><div class="w-stat-lbl">Assigned</div></div>
                  <div class="w-stat"><div class="w-stat-val">${c.called}</div><div class="w-stat-lbl">Called</div></div>
                  <div class="w-stat"><div class="w-stat-val green">${c.interested}</div><div class="w-stat-lbl">Interested</div></div>
                </div>
                <div class="workload-actions">
                  <button class="btn btn-outline btn-xs" data-wl-view="${escapeHtml(c.id)}" type="button">👁 View Queue</button>
                  <button class="btn btn-outline btn-xs" data-wl-transfer="${escapeHtml(c.id)}" ${c.assigned_total ? "" : "disabled"} type="button">⇄ Transfer Pending</button>
                  <button class="btn btn-ghost btn-xs" data-wl-unassign="${escapeHtml(c.id)}" ${c.to_call ? "" : "disabled"} type="button">↩ Unassign Pending</button>
                </div>
              </div>
            `;
          })
          .join("")
      : '<div class="muted small">No team members yet. Click + Add Caller to invite your calling team.</div>';
  }

  async function loadAssignHub(forceFresh = false, cachedOnly = false) {
    if (!isAdminUser()) return;
    const cacheKey = `assign:${state.assignPhaseId || "all"}`;
    const cached = !forceFresh ? loadViewCache(cacheKey) : null;
    if (cached && cached.data) {
      renderAssignHubData(cached.data);
      if (cachedOnly) return;
      if (isCacheFresh(cached, 12000)) {
        refreshAssignPreview();
        return;
      }
    } else if (cachedOnly) {
      return;
    }

    try {
      const qs = state.assignPhaseId ? `?phase_id=${state.assignPhaseId}` : "";
      const data = await api(`/api/assignments/overview${qs}`);
      saveViewCache(cacheKey, data);
      renderAssignHubData(data);
      refreshAssignPreview();
    } catch (err) {
      if (!cached) toast(err.message, "error");
    }
  }

  async function executeSmartAssign(mode) {
    const base = getAssignHubFilterPayload();
    const payload = Object.assign({}, base, { mode });

    if (mode === "even_split") {
      const ids = Array.from(document.querySelectorAll(".hub-even-check:checked")).map((el) => el.value);
      if (!ids.length) {
        toast("Select at least one caller to distribute leads", "warn");
        return;
      }
      payload.caller_ids = ids;
      const maxVal = Number($("assign-even-max").value || 0);
      if (maxVal > 0) payload.max_count = maxVal;
    } else if (mode === "quotas") {
      const quotas = Array.from(document.querySelectorAll(".hub-quota-input"))
        .map((el) => ({ user_id: el.dataset.qid, count: Math.max(0, Number(el.value || 0)) }))
        .filter((q) => q.count > 0);
      if (!quotas.length) {
        toast("Enter a count > 0 for at least one caller (or click Fill Evenly)", "warn");
        return;
      }
      payload.quotas = quotas;
    } else if (mode === "single") {
      const target = $("assign-hub-single-caller").value;
      if (target === "__UNASSIGN__") {
        payload.mode = "unassign";
      } else {
        payload.target_user_id = target;
      }
      const maxVal = Number($("assign-single-max").value || 0);
      if (maxVal > 0) payload.max_count = maxVal;
    }

    try {
      const res = await api("/api/assignments/distribute", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (!res.assigned_total) {
        toast("No matching leads to assign with current filters.", "warn");
        return;
      }
      const summary = (res.breakdown || []).map((b) => `${b.name} (${b.count})`).join(", ");
      toast(`Assigned ${res.assigned_total} leads → ${summary}`, "success");
      $("assign-even-max").value = "";
      $("assign-single-max").value = "";
      await Promise.all([loadAssignHub(), loadQueueCounts(), loadLeads()]);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openReclaimModal(fromUserId) {
    const callers = state.assignOverview?.callers || state.team;
    const fromUser = callers.find((c) => c.id === fromUserId);
    state.reclaimFromUserId = fromUserId;
    $("reclaim-title").textContent = `Move Leads From ${fromUser?.full_name || "Caller"}`;
    $("reclaim-desc").textContent = `${fromUser?.to_call ?? 0} uncalled leads (${fromUser?.assigned_total ?? 0} total) currently assigned.`;
    $("reclaim-action").value = "transfer";
    $("reclaim-only-pending").checked = true;
    $("reclaim-target-wrap").classList.remove("hidden");
    const others = callers.filter((c) => c.id !== fromUserId);
    $("reclaim-target-select").innerHTML = others.length
      ? others.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.full_name || c.email)} (${c.to_call ?? 0} pending)</option>`).join("")
      : '<option value="">No other callers available</option>';
    $("modal-reclaim").classList.remove("hidden");
  }

  async function confirmReclaimLeads() {
    if (!state.reclaimFromUserId) return;
    const action = $("reclaim-action").value;
    const body = {
      phase_id: state.assignPhaseId || null,
      from_user_id: state.reclaimFromUserId,
      only_pending: $("reclaim-only-pending").checked,
      action,
      to_user_id: action === "transfer" ? $("reclaim-target-select").value || null : null,
    };
    try {
      const res = await api("/api/assignments/reclaim", {
        method: "POST",
        body: JSON.stringify(body),
      });
      closeModals();
      if (!res.moved) {
        toast("No matching leads to move.", "info");
        return;
      }
      const summary = (res.breakdown || []).map((b) => `${b.name} (${b.count})`).join(", ");
      toast(`Moved ${res.moved} leads → ${summary}`, "success");
      await Promise.all([loadAssignHub(), loadQueueCounts(), loadLeads()]);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ── Secondary Views: Follow-Ups, Analytics, Team & Devices (Instant SWR) ────

  function renderFollowupsData(leads) {
    const grid = $("followups-grid");
    if (!grid) return;
    const list = leads || [];
    $("nav-count-followups").textContent = String(list.length);
    if (!list.length) {
      grid.innerHTML = '<div class="muted">No follow-ups scheduled yet. Set a follow-up reminder in the lead inspector.</div>';
      return;
    }
    const now = Date.now();
    grid.innerHTML = list
      .map((l) => {
        const due = new Date(l.next_followup_at);
        const overdue = due.getTime() <= now;
        return `
          <div class="followup-card ${overdue ? "overdue" : ""}">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong>${escapeHtml(l.name || "(No Name)")}</strong>
              <span class="badge ${overdue ? "badge-invalid" : "badge-manual"}">${overdue ? "OVERDUE" : "UPCOMING"}</span>
            </div>
            <div class="phone-cell">${escapeHtml(l.number || l.number_raw)}</div>
            <div class="muted small">${escapeHtml([l.school, l.grade, l.contact_type].filter(Boolean).join(" • "))}</div>
            <div class="small">Due: <strong>${escapeHtml(due.toLocaleString())}</strong></div>
            <div class="muted small">${escapeHtml(l.comment || "No comment")}</div>
            <div style="display:flex;gap:8px;margin-top:4px">
              <button class="btn btn-primary btn-xs" data-fu-call="${l.id}" type="button">📞 Call Now</button>
              <button class="btn btn-outline btn-xs" data-fu-open="${l.id}" type="button">Open Lead</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function loadFollowupsView(forceFresh = false, cachedOnly = false) {
    const grid = $("followups-grid");
    const cacheKey = `followups:${state.activePhaseId || "all"}`;
    const cached = !forceFresh ? loadViewCache(cacheKey) : null;
    if (cached && Array.isArray(cached.data)) {
      renderFollowupsData(cached.data);
      if (cachedOnly || isCacheFresh(cached, 12000)) return;
    } else if (cachedOnly) {
      return;
    } else if (grid) {
      grid.innerHTML = '<div class="muted">Loading follow-ups…</div>';
    }

    try {
      const qs = new URLSearchParams({
        followups_only: "true",
        sort_by: "next_followup_at",
        sort_dir: "asc",
        limit: "1000",
      });
      if (state.activePhaseId) qs.set("phase_id", String(state.activePhaseId));
      const res = await api(`/api/leads?${qs.toString()}`);
      const leads = res.leads || [];
      saveViewCache(cacheKey, leads);
      renderFollowupsData(leads);
    } catch (err) {
      if (!cached && grid) grid.innerHTML = `<div class="alert-error">${escapeHtml(err.message)}</div>`;
    }
  }

  function formatDayLabel(isoDate, todayDate, compact = false) {
    if (!isoDate) return "—";
    if (isoDate === todayDate) return compact ? "Today" : `Today • ${isoDate.slice(5)}`;
    try {
      const [y, m, d] = isoDate.split("-").map(Number);
      const dt = new Date(y, m - 1, d);
      if (todayDate) {
        const [ty, tm, td] = todayDate.split("-").map(Number);
        const tdt = new Date(ty, tm - 1, td);
        const diffDays = Math.round((tdt - dt) / 86400000);
        if (diffDays === 1) return compact ? "Yest." : `Yesterday • ${isoDate.slice(5)}`;
      }
      if (compact) {
        return dt.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      }
      return dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    } catch {
      return isoDate;
    }
  }

  function renderDailyPhaseTracker(data) {
    const pillsWrap = $("daily-phase-pills");
    const summaryWrap = $("daily-tracker-summary");
    const chartWrap = $("daily-tracker-chart");
    const tableWrap = $("daily-tracker-table");
    if (!pillsWrap || !summaryWrap || !chartWrap || !tableWrap) return;

    const list = data?.daily_progress_by_phase || [];
    const todayDate = data?.today_date || new Date().toISOString().slice(0, 10);

    if (!list.length) {
      pillsWrap.innerHTML = "";
      summaryWrap.innerHTML = "";
      chartWrap.innerHTML = '<div class="muted small" style="margin:auto">No call phases yet.</div>';
      tableWrap.innerHTML = "";
      return;
    }

    // Choose active tracker phase: top filter -> user's selected pill -> most recently active phase -> latest phase
    let selectedId = state.analyticsPhaseId || state.analyticsDailyPhaseId;
    if (!list.some((p) => Number(p.phase_id) === Number(selectedId))) {
      const withDays = list.filter((p) => (p.days || []).length > 0);
      if (withDays.length) {
        withDays.sort((a, b) => String(b.days[0].date).localeCompare(String(a.days[0].date)) || b.phase_number - a.phase_number);
        selectedId = withDays[0].phase_id;
      } else {
        selectedId = list[list.length - 1].phase_id;
      }
    }
    state.analyticsDailyPhaseId = Number(selectedId);
    const activePhase = list.find((p) => Number(p.phase_id) === Number(selectedId)) || list[0];

    pillsWrap.innerHTML = list
      .map((p) => {
        const isSel = Number(p.phase_id) === Number(activePhase.phase_id);
        return `
          <button class="phase-pill ${isSel ? "active" : ""}" data-daily-phase="${p.phase_id}" type="button" title="${escapeHtml(p.name)} — ${p.total_unique_persons} unique persons reached">
            <span class="phase-dot" style="background:${escapeHtml(p.color || "#4f46e5")}"></span>
            <span>P${p.phase_number} • ${escapeHtml(p.name)}</span>
            <span class="p-cnt">${p.total_unique_persons}</span>
          </button>
        `;
      })
      .join("");

    const remaining = Math.max(0, (activePhase.enrolled || 0) - (activePhase.total_unique_persons || 0));
    summaryWrap.innerHTML = [
      {
        lbl: "Today (Unique Persons)",
        val: `${activePhase.today_unique_persons || 0}`,
        sub: activePhase.today_unique_persons ? "persons called today" : "no calls yet today",
      },
      {
        lbl: "Phase Coverage",
        val: `${activePhase.total_unique_persons || 0} / ${activePhase.enrolled || 0}`,
        sub: `${activePhase.coverage_pct || 0}% reached • ${remaining} left`,
      },
      {
        lbl: "Daily Average",
        val: `${activePhase.avg_per_day || 0}`,
        sub: `persons / active day (${activePhase.active_days || 0} days)`,
      },
      {
        lbl: "Deduplicated Attempts",
        val: `${activePhase.total_attempts || 0}`,
        sub: `total dials → ${activePhase.total_unique_persons || 0} unique persons`,
      },
    ]
      .map(
        (s) => `
          <div class="daily-stat-pill">
            <div class="daily-stat-lbl">${s.lbl}</div>
            <div class="daily-stat-val">${s.val}</div>
            <div class="daily-stat-sub">${s.sub}</div>
          </div>
        `
      )
      .join("");

    const daysDesc = activePhase.days || [];
    if (!daysDesc.length) {
      chartWrap.innerHTML = `<div class="muted small" style="margin:auto">No calling activity logged in <strong>${escapeHtml(activePhase.name)}</strong> yet.</div>`;
      tableWrap.innerHTML = "";
      return;
    }

    const daysChron = daysDesc.slice(0, 21).reverse();
    const maxUnique = Math.max(1, ...daysChron.map((d) => d.unique_persons || 0));
    const phaseColor = escapeHtml(activePhase.color || "var(--accent)");

    chartWrap.innerHTML = daysChron
      .map((d) => {
        const pct = Math.max(6, Math.round(((d.unique_persons || 0) / maxUnique) * 100));
        const isToday = d.date === todayDate;
        const tip = `${d.date}: ${d.unique_persons} unique persons (+${d.new_persons} new${d.repeat_persons ? `, ${d.repeat_persons} retry` : ""}) from ${d.raw_attempts} dial attempts • ${d.interested_persons} interested`;
        return `
          <div class="daily-bar-col ${isToday ? "is-today" : ""}" title="${escapeHtml(tip)}">
            <div class="daily-bar-count">${d.unique_persons}</div>
            <div class="daily-bar-track">
              <div class="daily-bar-fill" style="height:${pct}%;background:${phaseColor}"></div>
            </div>
            <div class="daily-bar-date">${escapeHtml(formatDayLabel(d.date, todayDate, true))}</div>
          </div>
        `;
      })
      .join("");

    tableWrap.innerHTML = `
      <table class="leads-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Persons Called</th>
            <th>New / Retry</th>
            <th>Connected</th>
            <th>Interested</th>
            <th>Phase Progress (Cumulative)</th>
            <th>Callers (Unique Persons)</th>
          </tr>
        </thead>
        <tbody>
          ${daysDesc
            .map((d) => {
              const attemptsNote =
                d.raw_attempts > d.unique_persons
                  ? `<div class="muted small">${d.raw_attempts} attempts</div>`
                  : "";
              const newRetryHtml = `
                <span class="badge badge-valid">+${d.new_persons} new</span>
                ${d.repeat_persons ? `<span class="badge badge-manual">${d.repeat_persons} retry</span>` : ""}
              `;
              const callersHtml = (d.callers || []).length
                ? `<div class="daily-caller-chips">${d.callers
                    .map((c) => `<span class="daily-caller-chip">${escapeHtml(c.name)}: <strong>${c.unique_persons}</strong></span>`)
                    .join("")}</div>`
                : '<span class="muted small">—</span>';
              return `
                <tr>
                  <td><strong>${escapeHtml(formatDayLabel(d.date, todayDate, false))}</strong></td>
                  <td>
                    <strong>${d.unique_persons}</strong> <span class="muted small">persons</span>
                    ${attemptsNote}
                  </td>
                  <td>${newRetryHtml}</td>
                  <td>
                    <strong>${d.connected_persons}</strong>
                    <div class="muted small">${formatDuration(d.talk_seconds || 0)}</div>
                  </td>
                  <td>${d.interested_persons ? `<span class="badge badge-valid">${d.interested_persons}</span>` : '<span class="muted">0</span>'}</td>
                  <td class="daily-prog-cell">
                    <div class="small"><strong>${d.cumulative_unique}</strong> / ${activePhase.enrolled} (${d.cumulative_pct}%)</div>
                    <div class="bar-track"><div class="bar-fill" style="width:${d.cumulative_pct}%;background:${phaseColor}"></div></div>
                  </td>
                  <td>${callersHtml}</td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  }

  function renderAnalyticsData(data) {
    if (!data || !data.kpis) return;
    state.lastAnalyticsData = data;
    const k = data.kpis;
    const conv = k.total_leads ? ((k.interested / k.total_leads) * 100).toFixed(1) : "0.0";
    $("nav-count-followups").textContent = String(k.due_followups || 0);

    const personsToday = k.persons_called_today ?? k.calls_today;
    const uniqueTotal = k.total_unique_persons_called ?? 0;
    $("kpi-grid").innerHTML = [
      { label: "Total Leads", val: k.total_leads, sub: `${k.valid_numbers} valid • ${k.manual_needed} manual` },
      { label: "Pending Calls", val: k.pending, sub: `${k.duplicates} duplicate numbers` },
      { label: "Persons Called Today", val: personsToday, sub: `${uniqueTotal} unique total • ${k.calls_today} attempts today` },
      { label: "Interested / Admitted", val: k.interested, sub: `${conv}% conversion (${k.admitted} admitted)` },
      { label: "Due Follow-Ups", val: k.due_followups, sub: `Talk time: ${formatDuration(k.total_talk_seconds)}` },
    ]
      .map(
        (item) => `
          <div class="kpi-card">
            <div class="kpi-label">${item.label}</div>
            <div class="kpi-val">${item.val}</div>
            <div class="kpi-sub">${item.sub}</div>
          </div>
        `
      )
      .join("");

    renderDailyPhaseTracker(data);

    const phasesData = data.by_phase || [];
    if ($("chart-phases")) {
      $("chart-phases").innerHTML = phasesData.length
        ? phasesData
            .map((p) => {
              const pct = p.total ? Math.round((p.completed / p.total) * 100) : 0;
              return `
                <div class="bar-row">
                  <div class="bar-label">
                    <span><span class="badge badge-phase">P${p.phase_number}</span> <strong>${escapeHtml(p.name)}</strong></span>
                    <strong>${p.completed}/${p.total} done (${pct}%) • ${p.interested} interested • ${p.admitted} admitted</strong>
                  </div>
                  <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${escapeHtml(p.color || "var(--accent)")}"></div></div>
                </div>
              `;
            })
            .join("")
        : '<div class="muted">No call phases yet.</div>';
    }

    const statusEntries = Object.entries(data.by_status || {}).sort((a, b) => b[1] - a[1]);
    const maxSt = Math.max(1, ...statusEntries.map((x) => x[1]));
    $("chart-status").innerHTML = statusEntries.length
      ? statusEntries
          .map(
            ([st, cnt]) => `
              <div class="bar-row">
                <div class="bar-label"><span>${escapeHtml(st)}</span><strong>${cnt}</strong></div>
                <div class="bar-track"><div class="bar-fill" style="width:${(cnt / maxSt) * 100}%"></div></div>
              </div>
            `
          )
          .join("")
      : '<div class="muted">No data yet.</div>';

    const schools = data.by_school || [];
    const maxSch = Math.max(1, ...schools.map((x) => x.total));
    $("chart-school").innerHTML = schools.length
      ? schools
          .slice(0, 10)
          .map(
            (s) => `
              <div class="bar-row">
                <div class="bar-label">
                  <span>${escapeHtml(s.school)}</span>
                  <strong>${s.called}/${s.total} called • ${s.interested} interested</strong>
                </div>
                <div class="bar-track"><div class="bar-fill" style="width:${(s.total / maxSch) * 100}%"></div></div>
              </div>
            `
          )
          .join("")
      : '<div class="muted">No data yet.</div>';

    const lb = data.leaderboard || [];
    $("leaderboard-wrap").innerHTML = lb.length
      ? `
        <table class="leads-table">
          <thead><tr><th>Caller</th><th>Assigned</th><th>Called</th><th>Attempts</th><th>Interested</th></tr></thead>
          <tbody>
            ${lb
              .map(
                (r) => `
                  <tr>
                    <td><strong>${escapeHtml(r.name)}</strong></td>
                    <td>${r.assigned}</td>
                    <td>${r.called}</td>
                    <td>${r.attempts}</td>
                    <td><span class="badge badge-valid">${r.interested}</span></td>
                  </tr>
                `
              )
              .join("")}
          </tbody>
        </table>
      `
      : '<div class="muted">No team activity yet.</div>';
  }

  async function loadAnalyticsView(forceFresh = false, cachedOnly = false) {
    const cacheKey = `analytics:${state.analyticsPhaseId || "all"}`;
    const cached = !forceFresh ? loadViewCache(cacheKey) : null;
    if (cached && cached.data) {
      renderAnalyticsData(cached.data);
      if (cachedOnly || isCacheFresh(cached, 12000)) return;
    } else if (cachedOnly) {
      return;
    }

    try {
      const tzOffset = new Date().getTimezoneOffset();
      const params = new URLSearchParams();
      if (state.analyticsPhaseId) params.set("phase_id", String(state.analyticsPhaseId));
      params.set("tz_offset", String(tzOffset));
      const data = await api(`/api/analytics/summary?${params.toString()}`);
      saveViewCache(cacheKey, data);
      renderAnalyticsData(data);
    } catch (err) {
      if (!cached) toast(err.message, "error");
    }
  }

  function renderTeamAndDevicesData(teamList, devicesList) {
    const devices = devicesList || [];
    const team = teamList || [];
    const isAdmin = state.profile?.role === "admin";
    $("devices-list").innerHTML = devices.length
      ? devices
          .map((d) => {
            const ownerLabel = isAdmin && d.user_id ? ` • ${getCallerName(d.user_id)}` : "";
            return `
              <div class="list-card">
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="dot ${d.effective_status}"></span>
                    <strong>${escapeHtml(d.device_name)}</strong>
                    <span class="badge ${d.is_default_dialer ? "badge-valid" : "badge-manual"}">${d.is_default_dialer ? "Default Caller" : "Fallback Mode"}</span>
                  </div>
                  <div class="muted small">${escapeHtml(d.android_model || "Android")}${escapeHtml(ownerLabel)} • Battery: ${d.battery_level ?? "—"}% • Last seen: ${new Date(d.last_seen_at).toLocaleTimeString()}</div>
                </div>
                <button class="btn btn-xs btn-danger-ghost" data-del-device="${escapeHtml(d.id)}" type="button">Unpair</button>
              </div>
            `;
          })
          .join("")
      : '<div class="muted small">No Android devices paired yet. Install AutoKal APK and sign in with your email.</div>';

    $("team-list").innerHTML = team
      .map(
        (m) => `
          <div class="list-card">
            <div>
              <strong>${escapeHtml(m.full_name || m.email)}</strong>
              <div class="muted small">${escapeHtml(m.email)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span class="role-chip">${escapeHtml(m.role)}</span>
              ${
                isAdmin && m.id !== state.profile?.id
                  ? `<button class="btn btn-xs btn-outline" data-toggle-role="${escapeHtml(m.id)}" data-role="${m.role === "admin" ? "caller" : "admin"}" type="button">Make ${m.role === "admin" ? "Caller" : "Admin"}</button>
                     <button class="btn btn-xs btn-danger-ghost" data-remove-member="${escapeHtml(m.id)}" data-member-label="${escapeHtml(m.full_name || m.email)}" data-member-email="${escapeHtml(m.email || "")}" type="button" title="Remove account permanently">🗑 Remove</button>`
                  : ""
              }
            </div>
          </div>
        `
      )
      .join("");
  }

  async function loadTeamAndDevicesView(forceFresh = false, cachedOnly = false) {
    const cacheKey = "team_devices";
    const cached = !forceFresh ? loadViewCache(cacheKey) : null;
    if (cached && cached.data) {
      renderTeamAndDevicesData(cached.data.team, cached.data.devices);
      if (cachedOnly || isCacheFresh(cached, 12000)) return;
    } else if (state.team.length || state.devices.length) {
      // Zero-ms fallback from bootstrap state!
      renderTeamAndDevicesData(state.team, state.devices);
      if (cachedOnly) return;
    } else if (cachedOnly) {
      return;
    }

    try {
      const isAdmin = state.profile?.role === "admin";
      const [_, devRes] = await Promise.all([
        loadTeam(),
        api(`/api/devices?mine_only=${isAdmin ? "false" : "true"}`),
      ]);
      const devices = devRes.devices || [];
      saveViewCache(cacheKey, { team: state.team, devices });
      renderTeamAndDevicesData(state.team, devices);
    } catch (err) {
      if (!cached) toast(err.message, "error");
    }
  }

  // Silently pre-warm secondary tabs in the background so every click or new tab opens in <20ms
  const _prefetchInFlight = new Set();
  async function prefetchTabData(tabName) {
    if (!state.token || _prefetchInFlight.has(tabName)) return;
    if (tabName === "assign" && !isAdminUser()) return;
    const keyMap = {
      analytics: `analytics:${state.analyticsPhaseId || "all"}`,
      followups: `followups:${state.activePhaseId || "all"}`,
      assign: `assign:${state.assignPhaseId || "all"}`,
      team: "team_devices",
    };
    const ck = keyMap[tabName];
    if (!ck) return;
    const existing = loadViewCache(ck);
    if (isCacheFresh(existing, 25000)) return;

    _prefetchInFlight.add(tabName);
    try {
      if (tabName === "analytics") {
        const params = new URLSearchParams({ tz_offset: String(new Date().getTimezoneOffset()) });
        if (state.analyticsPhaseId) params.set("phase_id", String(state.analyticsPhaseId));
        const data = await api(`/api/analytics/summary?${params.toString()}`);
        saveViewCache(ck, data);
      } else if (tabName === "followups") {
        const qs = new URLSearchParams({
          followups_only: "true",
          sort_by: "next_followup_at",
          sort_dir: "asc",
          limit: "1000",
        });
        if (state.activePhaseId) qs.set("phase_id", String(state.activePhaseId));
        const res = await api(`/api/leads?${qs.toString()}`);
        saveViewCache(ck, res.leads || []);
      } else if (tabName === "assign") {
        const qs = state.assignPhaseId ? `?phase_id=${state.assignPhaseId}` : "";
        const data = await api(`/api/assignments/overview${qs}`);
        saveViewCache(ck, data);
      } else if (tabName === "team") {
        const isAdmin = state.profile?.role === "admin";
        const devRes = await api(`/api/devices?mine_only=${isAdmin ? "false" : "true"}`);
        saveViewCache(ck, { team: state.team, devices: devRes.devices || [] });
      }
    } catch (_) {
    } finally {
      _prefetchInFlight.delete(tabName);
    }
  }

  function prefetchSecondaryViews() {
    if (!state.token) return;
    const tabs = isAdminUser()
      ? ["analytics", "followups", "assign", "team"]
      : ["analytics", "followups", "team"];
    tabs.forEach((t, idx) => {
      if (t !== state.currentView) {
        setTimeout(() => prefetchTabData(t), idx * 250);
      }
    });
  }

  // ── Navigation, Multi-Page URLs & Modals ────────────────────────────────────

  const VIEW_ROUTES = {
    dialer: "/dialer",
    phases: "/phases",
    assign: "/assign",
    followups: "/followups",
    analytics: "/analytics",
    team: "/team",
  };

  const VIEW_TITLES = {
    dialer: "Dialer & Leads — AutoKal",
    phases: "Call Phases — AutoKal",
    assign: "Assign Calls — AutoKal",
    followups: "Follow-Ups — AutoKal",
    analytics: "Live Analytics — AutoKal",
    team: "Team & Devices — AutoKal",
  };

  function parseRouteFromLocation() {
    const cleanPath = (window.location.pathname || "/").replace(/\/+$/, "") || "/";
    const params = new URLSearchParams(window.location.search || "");
    const phaseRaw = params.get("phase");
    const phaseId = phaseRaw && Number(phaseRaw) > 0 ? Number(phaseRaw) : null;
    let view = "dialer";
    for (const [k, path] of Object.entries(VIEW_ROUTES)) {
      if (cleanPath === path) {
        view = k;
        break;
      }
    }
    return { view, phaseId };
  }

  function isNewTabGesture(e) {
    return Boolean(e && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0));
  }

  function switchView(viewName, opts = {}) {
    let target = VIEW_ROUTES[viewName] ? viewName : "dialer";
    if (target === "assign" && state.profile && !isAdminUser()) {
      target = "dialer";
    }
    state.currentView = target;

    document.querySelectorAll(".nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === target);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${target}`);
    });

    const title = VIEW_TITLES[target] || "AutoKal — Multi-Phase Outbound Caller";
    document.title = title;

    if (opts.pushUrl !== false) {
      const basePath = VIEW_ROUTES[target] || "/dialer";
      const nextUrl = opts.phaseId ? `${basePath}?phase=${opts.phaseId}` : basePath;
      const curUrl = `${window.location.pathname}${window.location.search}`;
      if (curUrl !== nextUrl) {
        try {
          window.history.pushState({ view: target, phaseId: opts.phaseId || null }, "", nextUrl);
        } catch (_) {}
      }
    }

    if (opts.skipLoad) return;
    const cachedOnly = Boolean(opts.cachedOnly);
    if (target === "phases") {
      // Paint immediately in 0ms from already-loaded phases, then refresh silently
      renderPhasesView();
      if (!cachedOnly) loadPhases().then(renderPhasesView);
    }
    if (target === "assign") loadAssignHub(false, cachedOnly);
    if (target === "followups") loadFollowupsView(false, cachedOnly);
    if (target === "analytics") loadAnalyticsView(false, cachedOnly);
    if (target === "team") loadTeamAndDevicesView(false, cachedOnly);
  }

  function closeModals() {
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
  }

  // ── Event Wiring ────────────────────────────────────────────────────────────

  function initEvents() {
    $("tab-login").onclick = () => setAuthMode("login");
    $("tab-signup").onclick = () => setAuthMode("signup");
    $("auth-form").onsubmit = handleAuthSubmit;

    $("btn-logout").onclick = async () => {
      try { await api("/api/auth/logout", { method: "POST" }); } catch (_) {}
      clearSession();
      showAuth();
    };

    $("btn-theme").onclick = () => {
      const root = document.documentElement;
      const next = root.dataset.theme === "dark" ? "light" : "dark";
      root.classList.add("theme-transitioning");
      root.dataset.theme = next;
      localStorage.setItem("autokal_theme", next);
      setTimeout(() => root.classList.remove("theme-transitioning"), 420);
    };
    const savedTheme = localStorage.getItem("autokal_theme") || "light";
    document.documentElement.dataset.theme = savedTheme;

    // Collapsible Sidebar Rail Toggle (persisted for any screen ratio)
    const sidebarEl = $("app-sidebar");
    const savedSidebar = localStorage.getItem("autokal_sidebar");
    if (sidebarEl && savedSidebar === "collapsed") {
      sidebarEl.classList.add("collapsed");
    } else if (sidebarEl && savedSidebar === "expanded") {
      sidebarEl.classList.add("user-expanded");
    }
    if ($("btn-sidebar-toggle") && sidebarEl) {
      $("btn-sidebar-toggle").onclick = () => {
        const isAutoCompact = window.innerWidth <= 1140 && window.innerWidth > 900 && !sidebarEl.classList.contains("user-expanded");
        if (sidebarEl.classList.contains("collapsed") || isAutoCompact) {
          sidebarEl.classList.remove("collapsed");
          sidebarEl.classList.add("user-expanded");
          localStorage.setItem("autokal_sidebar", "expanded");
        } else {
          sidebarEl.classList.add("collapsed");
          sidebarEl.classList.remove("user-expanded");
          localStorage.setItem("autokal_sidebar", "collapsed");
        }
      };
    }

    // Draggable Split Resizer for Dynamic Screen Ratios
    const savedInspectorW = localStorage.getItem("autokal_inspector_w");
    if (savedInspectorW && Number(savedInspectorW) >= 280 && Number(savedInspectorW) <= 680) {
      document.documentElement.style.setProperty("--inspector-w", `${Number(savedInspectorW)}px`);
    }
    const resizer = $("dialer-resizer");
    if (resizer) {
      let dragging = false;
      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        dragging = true;
        resizer.classList.add("dragging");
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
      });
      window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const maxW = Math.min(620, Math.floor(window.innerWidth * 0.52));
        const nextW = Math.max(290, Math.min(maxW, Math.round(window.innerWidth - e.clientX - 14)));
        document.documentElement.style.setProperty("--inspector-w", `${nextW}px`);
        localStorage.setItem("autokal_inspector_w", String(nextW));
      });
      window.addEventListener("mouseup", () => {
        if (!dragging) return;
        dragging = false;
        resizer.classList.remove("dragging");
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      });
      resizer.addEventListener("dblclick", () => {
        document.documentElement.style.removeProperty("--inspector-w");
        localStorage.removeItem("autokal_inspector_w");
      });
    }

    // Portrait / Narrow Screen Pane Switcher (Leads List <-> Call & Wrap-Up)
    function setMobilePane(pane) {
      const split = $("dialer-split");
      if (!split) return;
      split.classList.toggle("pane-leads", pane === "leads");
      split.classList.toggle("pane-inspector", pane === "inspector");
      document.querySelectorAll("#mobile-pane-tabs .mobile-pane-tab").forEach((b) => {
        b.classList.toggle("active", b.dataset.pane === pane);
      });
    }
    if ($("mobile-pane-tabs")) {
      $("mobile-pane-tabs").onclick = (e) => {
        const btn = e.target.closest(".mobile-pane-tab");
        if (btn) setMobilePane(btn.dataset.pane);
      };
    }
    // Auto-switch to Inspector pane when tapping quick-call on narrow/portrait screens
    $("leads-tbody").addEventListener("click", (e) => {
      if (e.target.closest("[data-quick-call]") && (window.innerWidth <= 900 || window.innerWidth / window.innerHeight <= 0.8)) {
        setMobilePane("inspector");
      }
    });

    // Script Note Popup Events + Drag Support
    const toggleScriptPopup = () => {
      const pop = $("script-popup");
      if (!pop) return;
      if (pop.classList.contains("hidden")) openScriptPopup(false);
      else pop.classList.add("hidden");
    };
    if ($("btn-script-note")) $("btn-script-note").onclick = toggleScriptPopup;
    if ($("btn-hud-script")) $("btn-hud-script").onclick = toggleScriptPopup;
    if ($("btn-script-close")) $("btn-script-close").onclick = () => $("script-popup").classList.add("hidden");

    if ($("btn-script-edit-toggle")) {
      $("btn-script-edit-toggle").onclick = () => {
        state.scriptEditMode = !state.scriptEditMode;
        if (state.scriptEditMode) fillScriptEditorFromSelected();
        renderScriptPopup();
      };
    }
    if ($("btn-script-cancel-edit")) {
      $("btn-script-cancel-edit").onclick = () => {
        state.scriptEditMode = false;
        renderScriptPopup();
      };
    }
    if ($("script-edit-scope")) {
      $("script-edit-scope").onchange = () => {
        const val = $("script-edit-scope").value;
        const key = val ? `phase:${val}` : "global";
        const found = buildScriptCatalog().find((c) => c.key === key);
        if (found) {
          $("script-edit-title").value = found.title;
          $("script-edit-content").value = found.content;
        }
        if ($("btn-script-delete")) $("btn-script-delete").classList.toggle("hidden", !(found && found.id));
      };
    }
    if ($("script-edit-form")) $("script-edit-form").onsubmit = handleScriptPushSubmit;
    if ($("btn-script-delete")) {
      $("btn-script-delete").onclick = async () => {
        const found = buildScriptCatalog().find((c) => c.key === state.selectedScriptKey);
        if (!found || !found.id) return;
        if (!confirm(`Delete script "${found.title}"?`)) return;
        try {
          await api(`/api/scripts/${found.id}`, { method: "DELETE" });
          state.scriptEditMode = false;
          toast("Script note deleted", "info");
          await loadScripts();
          renderScriptPopup();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    }
    if ($("script-popup-tabs")) {
      $("script-popup-tabs").onclick = (e) => {
        const btn = e.target.closest("[data-script-key]");
        if (!btn) return;
        state.selectedScriptKey = btn.dataset.scriptKey;
        if (state.scriptEditMode) fillScriptEditorFromSelected();
        renderScriptPopup();
      };
    }
    if ($("btn-script-copy")) {
      $("btn-script-copy").onclick = async () => {
        try {
          await navigator.clipboard.writeText($("script-read-content").textContent || "");
          toast("Script copied to clipboard", "success");
        } catch (_) {
          toast("Could not copy script", "warn");
        }
      };
    }
    if ($("btn-script-font-inc")) {
      $("btn-script-font-inc").onclick = () => {
        state.scriptFontSize = Math.min(22, state.scriptFontSize + 1);
        localStorage.setItem("autokal_script_font", String(state.scriptFontSize));
        $("script-read-content").style.fontSize = `${state.scriptFontSize}px`;
      };
    }
    if ($("btn-script-font-dec")) {
      $("btn-script-font-dec").onclick = () => {
        state.scriptFontSize = Math.max(12, state.scriptFontSize - 1);
        localStorage.setItem("autokal_script_font", String(state.scriptFontSize));
        $("script-read-content").style.fontSize = `${state.scriptFontSize}px`;
      };
    }
    // Make floating script popup draggable by header on desktop
    const spHead = $("script-popup-head");
    const spBox = $("script-popup");
    if (spHead && spBox) {
      let dragOn = false;
      let startX = 0, startY = 0, origLeft = 0, origTop = 0;
      spHead.addEventListener("mousedown", (e) => {
        if (e.target.closest("button")) return;
        if (window.innerWidth <= 900) return;
        dragOn = true;
        const rect = spBox.getBoundingClientRect();
        origLeft = rect.left;
        origTop = rect.top;
        startX = e.clientX;
        startY = e.clientY;
        spBox.style.right = "auto";
        spBox.style.left = `${origLeft}px`;
        spBox.style.top = `${origTop}px`;
        document.body.style.userSelect = "none";
      });
      window.addEventListener("mousemove", (e) => {
        if (!dragOn) return;
        const nextL = Math.max(8, Math.min(window.innerWidth - 160, origLeft + (e.clientX - startX)));
        const nextT = Math.max(8, Math.min(window.innerHeight - 80, origTop + (e.clientY - startY)));
        spBox.style.left = `${nextL}px`;
        spBox.style.top = `${nextT}px`;
      });
      window.addEventListener("mouseup", () => {
        if (!dragOn) return;
        dragOn = false;
        document.body.style.userSelect = "";
      });
    }

    // Sheet Tools Dropdown Menu
    if ($("btn-sheet-tools") && $("sheet-tools-menu")) {
      $("btn-sheet-tools").onclick = (e) => {
        e.stopPropagation();
        $("sheet-tools-menu").classList.toggle("hidden");
      };
      document.addEventListener("click", (e) => {
        if (!e.target.closest("#sheet-tools-wrap")) {
          $("sheet-tools-menu").classList.add("hidden");
        }
      });
      $("sheet-tools-menu").addEventListener("click", () => {
        $("sheet-tools-menu").classList.add("hidden");
      });
    }

    // Dialer Phase Switcher Pills
    if ($("dialer-phase-pills")) {
      $("dialer-phase-pills").onclick = (e) => {
        const btn = e.target.closest(".phase-pill");
        if (!btn) return;
        const val = btn.dataset.phase;
        state.activePhaseId = val ? Number(val) : null;
        if (state.activePhaseId) localStorage.setItem("autokal_phase_id", String(state.activePhaseId));
        else localStorage.removeItem("autokal_phase_id");
        state.page = 0;
        renderDialerPhasePills();
        renderActivePhaseScript();
        Promise.all([loadQueueCounts(), loadLeads()]);
      };
    }

    // Call Phases View & Modals Events
    if ($("btn-dialer-new-phase")) $("btn-dialer-new-phase").onclick = () => openPhaseModal();
    if ($("btn-create-phase")) $("btn-create-phase").onclick = () => openPhaseModal();
    if ($("btn-refresh-phases")) $("btn-refresh-phases").onclick = () => loadPhases().then(renderPhasesView);
    if ($("phases-show-archived")) $("phases-show-archived").onchange = () => loadPhases().then(renderPhasesView);
    if ($("form-phase")) $("form-phase").onsubmit = handlePhaseSubmit;
    if ($("phase-color-swatches")) {
      $("phase-color-swatches").onclick = (e) => {
        const sw = e.target.closest(".color-swatch");
        if (!sw) return;
        state.phaseModalColor = sw.dataset.color;
        document.querySelectorAll("#phase-color-swatches .color-swatch").forEach((b) => {
          b.classList.toggle("active", b === sw);
        });
      };
    }

    if ($("phases-grid")) {
      $("phases-grid").onclick = async (e) => {
        const openBtn = e.target.closest("[data-ph-open]");
        if (openBtn) {
          if (isNewTabGesture(e)) return;
          e.preventDefault();
          const pid = Number(openBtn.dataset.phOpen);
          state.activePhaseId = pid;
          localStorage.setItem("autokal_phase_id", String(state.activePhaseId));
          state.page = 0;
          renderDialerPhasePills();
          renderActivePhaseScript();
          switchView("dialer", { phaseId: pid });
          await Promise.all([loadQueueCounts(), loadLeads()]);
          return;
        }
        const dailyBtn = e.target.closest("[data-ph-daily]");
        if (dailyBtn) {
          if (isNewTabGesture(e)) return;
          e.preventDefault();
          const pid = Number(dailyBtn.dataset.phDaily);
          state.analyticsPhaseId = pid;
          state.analyticsDailyPhaseId = pid;
          if ($("analytics-phase-select")) $("analytics-phase-select").value = String(pid);
          switchView("analytics", { phaseId: pid });
          return;
        }
        const enrollBtn = e.target.closest("[data-ph-enroll]");
        if (enrollBtn) {
          openEnrollModal(Number(enrollBtn.dataset.phEnroll));
          return;
        }
        const nextBtn = e.target.closest("[data-ph-next]");
        if (nextBtn) {
          const src = state.phases.find((p) => Number(p.id) === Number(nextBtn.dataset.phNext));
          openPhaseModal(null, src || null);
          return;
        }
        const assignBtn = e.target.closest("[data-ph-assign]");
        if (assignBtn) {
          if (isNewTabGesture(e)) return;
          e.preventDefault();
          const pid = Number(assignBtn.dataset.phAssign);
          state.assignPhaseId = pid;
          switchView("assign", { phaseId: pid });
          return;
        }
        const editBtn = e.target.closest("[data-ph-edit]");
        if (editBtn) {
          const obj = state.phases.find((p) => Number(p.id) === Number(editBtn.dataset.phEdit));
          if (obj) openPhaseModal(obj);
          return;
        }
        const delBtn = e.target.closest("[data-ph-del]");
        if (delBtn) {
          const pid = Number(delBtn.dataset.phDel);
          const obj = state.phases.find((p) => Number(p.id) === pid);
          if (!confirm(`Delete call phase "${obj?.name || pid}"? Master leads and call history will NOT be deleted.`)) return;
          try {
            await api(`/api/phases/${pid}`, { method: "DELETE" });
            if (state.activePhaseId === pid) {
              state.activePhaseId = null;
              localStorage.removeItem("autokal_phase_id");
            }
            toast("Call phase deleted", "info");
            await loadPhases();
            renderPhasesView();
          } catch (err) {
            toast(err.message, "error");
          }
        }
      };
    }

    // Enroll Modal Events
    if ($("enroll-presets")) {
      $("enroll-presets").onclick = (e) => {
        const btn = e.target.closest(".preset-btn");
        if (btn) applyEnrollPreset(btn.dataset.preset);
      };
    }
    if ($("enroll-status-chips")) {
      $("enroll-status-chips").onclick = (e) => {
        const chip = e.target.closest(".chip");
        if (!chip) return;
        const st = chip.dataset.estatus;
        if (state.enrollStatuses.has(st)) state.enrollStatuses.delete(st);
        else state.enrollStatuses.add(st);
        chip.classList.toggle("active", state.enrollStatuses.has(st));
        document.querySelectorAll("#enroll-presets .preset-btn").forEach((b) => b.classList.remove("active"));
        refreshEnrollPreview();
      };
    }
    [
      "enroll-target-phase", "enroll-source-phase", "enroll-campaign",
      "enroll-school", "enroll-grade", "enroll-valid-only", "enroll-exclude-dnc",
    ].forEach((id) => {
      if ($(id)) $(id).onchange = refreshEnrollPreview;
    });
    if ($("enroll-assign-mode")) {
      $("enroll-assign-mode").onchange = (e) => {
        $("enroll-single-caller-wrap").classList.toggle("hidden", e.target.value !== "single");
      };
    }
    if ($("btn-confirm-enroll")) $("btn-confirm-enroll").onclick = confirmEnrollPhase;
    if ($("btn-bulk-add-phase")) {
      $("btn-bulk-add-phase").onclick = () => {
        const ids = Array.from(state.checkedIds);
        if (!ids.length) return;
        openEnrollModal(state.activePhaseId || null, { leadIds: ids });
      };
    }
    if ($("btn-lead-add-phase")) {
      $("btn-lead-add-phase").onclick = () => {
        if (!state.selectedLeadId) return;
        openEnrollModal(null, { leadIds: [state.selectedLeadId] });
      };
    }

    // Assign Hub & Analytics Phase Selectors
    if ($("assign-phase-select")) {
      $("assign-phase-select").onchange = (e) => {
        state.assignPhaseId = e.target.value ? Number(e.target.value) : null;
        loadAssignHub();
      };
    }
    if ($("analytics-phase-select")) {
      $("analytics-phase-select").onchange = (e) => {
        state.analyticsPhaseId = e.target.value ? Number(e.target.value) : null;
        if (state.analyticsPhaseId) state.analyticsDailyPhaseId = state.analyticsPhaseId;
        loadAnalyticsView();
      };
    }
    if ($("daily-phase-pills")) {
      $("daily-phase-pills").onclick = (e) => {
        const pill = e.target.closest("[data-daily-phase]");
        if (!pill) return;
        state.analyticsDailyPhaseId = Number(pill.dataset.dailyPhase);
        if (state.analyticsPhaseId && Number(state.analyticsPhaseId) !== state.analyticsDailyPhaseId) {
          state.analyticsPhaseId = state.analyticsDailyPhaseId;
          if ($("analytics-phase-select")) $("analytics-phase-select").value = String(state.analyticsPhaseId);
          loadAnalyticsView();
          return;
        }
        if (state.lastAnalyticsData) renderDailyPhaseTracker(state.lastAnalyticsData);
      };
    }

    document.querySelectorAll(".nav-item").forEach((link) => {
      link.addEventListener("mouseenter", () => {
        if (link.dataset.view) prefetchTabData(link.dataset.view);
      });
      link.addEventListener("click", (e) => {
        if (isNewTabGesture(e)) return;
        e.preventDefault();
        switchView(link.dataset.view);
      });
    });

    window.addEventListener("popstate", () => {
      if ($("app-shell").classList.contains("hidden")) return;
      const route = parseRouteFromLocation();
      if (route.phaseId) {
        if (route.view === "analytics") {
          state.analyticsPhaseId = route.phaseId;
          state.analyticsDailyPhaseId = route.phaseId;
          if ($("analytics-phase-select")) $("analytics-phase-select").value = String(route.phaseId);
        } else if (route.view === "assign") {
          state.assignPhaseId = route.phaseId;
        } else {
          state.activePhaseId = route.phaseId;
          localStorage.setItem("autokal_phase_id", String(route.phaseId));
          renderDialerPhasePills();
        }
      }
      switchView(route.view, { pushUrl: false });
    });

    $("device-select").onchange = () => {
      state.selectedDeviceId = $("device-select").value;
      localStorage.setItem("autokal_device", state.selectedDeviceId);
      renderDevices(state.devices);
    };
    $("sim-select").onchange = onSimChange;
    $("btn-ping-device").onclick = pingDevice;

    $("btn-autodial-toggle").onclick = toggleAutoDial;
    $("btn-dial-now").onclick = () => {
      cancelAutoDialCountdown();
      const next = selectNextCallableLead(false);
      if (next) dialSelectedLead(next);
    };
    $("btn-pause-countdown").onclick = cancelAutoDialCountdown;

    $("btn-call-now").onclick = () => dialSelectedLead();
    $("btn-end-call").onclick = () => sendCallControl("END_CALL");
    $("btn-mute").onclick = () => sendCallControl("TOGGLE_MUTE");
    $("btn-speaker").onclick = () => sendCallControl("TOGGLE_SPEAKER");
    if ($("btn-incoming-answer")) $("btn-incoming-answer").onclick = () => sendCallControl("ANSWER_CALL", { speaker: false });
    if ($("btn-incoming-speaker")) $("btn-incoming-speaker").onclick = () => sendCallControl("ANSWER_CALL", { speaker: true });
    if ($("btn-incoming-decline")) $("btn-incoming-decline").onclick = () => sendCallControl("REJECT_CALL");

    // Queue Pills, Admin Scope Pills & Start Calling
    if ($("btn-toggle-filters")) {
      $("btn-toggle-filters").onclick = () => {
        state.filtersOpen = !state.filtersOpen;
        $("filters-bar").classList.toggle("hidden", !state.filtersOpen);
        $("btn-toggle-filters").classList.toggle("active", state.filtersOpen);
      };
    }
    if ($("btn-quick-assign-tab")) {
      $("btn-quick-assign-tab").addEventListener("click", (e) => {
        if (isNewTabGesture(e)) return;
        e.preventDefault();
        switchView("assign");
      });
    }
    if ($("queue-pills")) {
      $("queue-pills").onclick = (e) => {
        const btn = e.target.closest(".q-pill");
        if (!btn) return;
        state.queueFilter = btn.dataset.queue;
        state.page = 0;
        syncQueuePillsUI();
        loadLeads();
      };
    }
    if ($("admin-scope-pills")) {
      $("admin-scope-pills").onclick = (e) => {
        const btn = e.target.closest(".scope-pill");
        if (!btn) return;
        state.adminScope = btn.dataset.scope;
        $("filter-assignee").value = state.adminScope;
        state.page = 0;
        syncAdminScopeUI();
        Promise.all([loadQueueCounts(), loadLeads()]);
      };
    }
    if ($("btn-start-queue")) {
      $("btn-start-queue").onclick = async () => {
        if (!state.autoDial) toggleAutoDial();
        if (state.queueFilter !== "to_call") {
          state.queueFilter = "to_call";
          state.page = 0;
          syncQueuePillsUI();
          await loadLeads();
        }
        const firstCallable = state.leads.find((l) => l.number_status === "Valid" && l.number);
        if (!firstCallable) {
          toast("No callable leads in your To Call queue right now.", "warn");
          return;
        }
        selectLead(firstCallable.id);
        await dialSelectedLead(firstCallable);
      };
    }

    // Filters
    let searchDebounce = null;
    $("filter-search").oninput = () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => { state.page = 0; loadLeads(); }, 260);
    };
    [
      "filter-campaign", "filter-coaching", "filter-school", "filter-grade", "filter-group",
      "filter-num-status", "filter-call-status", "filter-prev-status", "filter-assignee", "filter-dupes",
    ].forEach((id) => {
      if (!$(id)) return;
      $(id).onchange = () => {
        if (id === "filter-assignee") {
          const v = $("filter-assignee").value;
          state.adminScope = ["", "mine", "unassigned"].includes(v) ? v : "";
          syncAdminScopeUI();
          loadQueueCounts();
        }
        state.page = 0;
        loadLeads();
      };
    });

    $("btn-clear-filters").onclick = () => {
      $("filter-search").value = "";
      [
        "filter-campaign", "filter-coaching", "filter-school", "filter-grade", "filter-group",
        "filter-num-status", "filter-call-status", "filter-prev-status", "filter-assignee",
      ].forEach((id) => { if ($(id)) $(id).value = ""; });
      $("filter-dupes").checked = false;
      state.adminScope = "";
      syncAdminScopeUI();
      state.page = 0;
      Promise.all([loadQueueCounts(), loadLeads()]);
    };

    $("btn-refresh").onclick = () => {
      clearClientCaches(false);
      Promise.all([loadFilters(), loadPhases(), loadQueueCounts(), loadLeads(true)]);
    };
    $("btn-prev-page").onclick = () => { if (state.page > 0) { state.page--; loadLeads(); } };
    $("btn-next-page").onclick = () => { state.page++; loadLeads(); };

    // Table clicks
    $("leads-tbody").onclick = (e) => {
      const callBtn = e.target.closest("[data-quick-call]");
      if (callBtn) {
        const id = Number(callBtn.dataset.quickCall);
        selectLead(id);
        dialSelectedLead(state.leads.find((l) => l.id === id));
        return;
      }
      const delBtn = e.target.closest("[data-quick-del]");
      if (delBtn) {
        deleteLeadById(Number(delBtn.dataset.quickDel));
        return;
      }
      const chk = e.target.closest(".row-check");
      if (chk) {
        const id = Number(chk.dataset.id);
        if (chk.checked) state.checkedIds.add(id);
        else state.checkedIds.delete(id);
        updateBulkBar();
        return;
      }
      const tr = e.target.closest("tr[data-id]");
      if (tr) selectLead(Number(tr.dataset.id));
    };

    $("check-all").onchange = (e) => {
      if (e.target.checked) state.leads.forEach((l) => state.checkedIds.add(l.id));
      else state.leads.forEach((l) => state.checkedIds.delete(l.id));
      renderLeadsTable();
      updateBulkBar();
    };

    $("btn-bulk-clear").onclick = () => {
      state.checkedIds.clear();
      $("check-all").checked = false;
      renderLeadsTable();
      updateBulkBar();
    };
    $("btn-bulk-delete").onclick = bulkDelete;
    $("btn-bulk-assign").onclick = openBulkAssignModal;
    $("btn-bulk-export-xls").onclick = () => exportXls(true);
    $("assign-mode").onchange = (e) => {
      const rr = e.target.value === "round_robin";
      $("assign-single-wrap").classList.toggle("hidden", rr);
      $("assign-rr-wrap").classList.toggle("hidden", !rr);
    };
    $("btn-confirm-assign").onclick = confirmBulkAssign;

    // Inspector
    $("disposition-chips").onclick = (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      state.activeDisposition = chip.dataset.status;
      syncDispositionChips();
    };
    $("edit-number").oninput = updateNumberPreview;
    $("inspector-form").onsubmit = (e) => { e.preventDefault(); saveSelectedLead(false); };
    $("btn-save-next").onclick = () => saveSelectedLead(true);
    $("btn-delete-lead").onclick = () => { if (state.selectedLeadId) deleteLeadById(state.selectedLeadId); };

    document.querySelectorAll("[data-quick-followup]").forEach((btn) => {
      btn.onclick = () => {
        const mode = btn.dataset.quickFollowup;
        if (mode === "clear") {
          $("edit-followup").value = "";
          return;
        }
        const d = new Date();
        if (mode === "1h") d.setHours(d.getHours() + 1);
        if (mode === "tomorrow") { d.setDate(d.getDate() + 1); d.setHours(10, 0, 0, 0); }
        $("edit-followup").value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        if (!SAVED_DISPOSITIONS.has(state.activeDisposition)) {
          state.activeDisposition = "Callback";
          syncDispositionChips();
        }
      };
    });

    // Modals, Manual Call, Team & CSV
    $("btn-manual-call").onclick = () => {
      $("modal-manual-call").classList.remove("hidden");
      updateManualNumberPreview();
      setTimeout(() => $("manual-phone-input").focus(), 40);
    };
    $("manual-phone-input").oninput = updateManualNumberPreview;
    $("manual-dialpad").onclick = (e) => {
      const btn = e.target.closest(".dial-key");
      if (!btn) return;
      const d = btn.dataset.digit;
      const input = $("manual-phone-input");
      if (d === "BACK") input.value = input.value.slice(0, -1);
      else input.value += d;
      updateManualNumberPreview();
      input.focus();
    };
    $("form-manual-call").onsubmit = handleManualCallSubmit;

    if ($("btn-add-member")) {
      $("btn-add-member").onclick = () => {
        if ($("member-created-box")) $("member-created-box").classList.add("hidden");
        $("modal-add-member").classList.remove("hidden");
      };
    }
    if ($("btn-assign-add-member")) {
      $("btn-assign-add-member").onclick = () => {
        if ($("member-created-box")) $("member-created-box").classList.add("hidden");
        $("modal-add-member").classList.remove("hidden");
      };
    }
    if ($("btn-copy-member-invite")) {
      $("btn-copy-member-invite").onclick = async () => {
        try {
          await navigator.clipboard.writeText(state.lastCreatedInviteText || "");
          toast("Copied login & APK setup instructions to clipboard!", "success");
        } catch (_) {
          toast("Could not access clipboard — please copy manually.", "warn");
        }
      };
    }
    $("form-add-member").onsubmit = handleAddTeamMember;

    if ($("csv-assign-mode")) {
      $("csv-assign-mode").onchange = (e) => {
        $("csv-assign-caller-wrap").classList.toggle("hidden", e.target.value !== "single");
      };
    }

    // Smart Call Assignment Hub events
    if ($("btn-refresh-assign")) $("btn-refresh-assign").onclick = () => loadAssignHub(true);
    if ($("btn-assign-import")) $("btn-assign-import").onclick = () => $("modal-import-csv").classList.remove("hidden");
    if ($("assign-source-pills")) {
      $("assign-source-pills").onclick = (e) => {
        const btn = e.target.closest(".scope-pill");
        if (!btn) return;
        state.assignSource = btn.dataset.asrc;
        document.querySelectorAll("#assign-source-pills .scope-pill").forEach((b) => {
          b.classList.toggle("active", b.dataset.asrc === state.assignSource);
        });
        $("assign-from-caller-wrap").classList.toggle("hidden", state.assignSource !== "caller");
        refreshAssignPreview();
      };
    }
    [
      "assign-from-caller", "assign-filter-campaign", "assign-filter-school",
      "assign-filter-grade", "assign-filter-coaching", "assign-valid-only", "assign-pending-only",
    ].forEach((id) => {
      if ($(id)) $(id).onchange = refreshAssignPreview;
    });
    if ($("btn-assign-reset-filters")) {
      $("btn-assign-reset-filters").onclick = () => {
        state.assignSource = "unassigned";
        document.querySelectorAll("#assign-source-pills .scope-pill").forEach((b) => {
          b.classList.toggle("active", b.dataset.asrc === "unassigned");
        });
        $("assign-from-caller-wrap").classList.add("hidden");
        ["assign-filter-campaign", "assign-filter-school", "assign-filter-grade", "assign-filter-coaching"].forEach((id) => {
          if ($(id)) $(id).value = "";
        });
        $("assign-valid-only").checked = true;
        $("assign-pending-only").checked = true;
        refreshAssignPreview();
      };
    }
    if ($("assign-hub-modes")) {
      $("assign-hub-modes").onclick = (e) => {
        const btn = e.target.closest(".mode-tab");
        if (!btn) return;
        state.assignMode = btn.dataset.amode;
        document.querySelectorAll("#assign-hub-modes .mode-tab").forEach((b) => {
          b.classList.toggle("active", b.dataset.amode === state.assignMode);
        });
        $("amode-even").classList.toggle("hidden", state.assignMode !== "even_split");
        $("amode-quotas").classList.toggle("hidden", state.assignMode !== "quotas");
        $("amode-single").classList.toggle("hidden", state.assignMode !== "single");
      };
    }
    if ($("assign-even-max")) $("assign-even-max").oninput = updateEvenSplitPreview;
    if ($("assign-even-callers")) {
      $("assign-even-callers").onchange = (e) => {
        const chk = e.target.closest(".hub-even-check");
        if (chk) chk.closest(".caller-pick-row")?.classList.toggle("selected", chk.checked);
        updateEvenSplitPreview();
      };
    }
    if ($("assign-quota-list")) {
      $("assign-quota-list").oninput = updateQuotaSummary;
      $("assign-quota-list").onclick = (e) => {
        const btn = e.target.closest("[data-qadd]");
        if (!btn) return;
        const input = $("assign-quota-list").querySelector(`.hub-quota-input[data-qid="${btn.dataset.qadd}"]`);
        if (input) {
          input.value = String(Math.max(0, Number(input.value || 0)) + Number(btn.dataset.amt || 0));
          updateQuotaSummary();
        }
      };
    }
    if ($("btn-quota-fill-even")) {
      $("btn-quota-fill-even").onclick = () => {
        const inputs = Array.from(document.querySelectorAll(".hub-quota-input"));
        if (!inputs.length) return;
        const callers = state.assignOverview?.callers || [];
        const callerRoleIds = new Set(callers.filter((c) => c.role === "caller" && c.is_active).map((c) => c.id));
        const targets = callerRoleIds.size ? inputs.filter((el) => callerRoleIds.has(el.dataset.qid)) : inputs;
        inputs.forEach((el) => (el.value = "0"));
        const base = Math.floor(state.assignMatchCount / targets.length);
        const rem = state.assignMatchCount % targets.length;
        targets.forEach((el, idx) => (el.value = String(base + (idx < rem ? 1 : 0))));
        updateQuotaSummary();
      };
    }
    if ($("btn-quota-clear")) {
      $("btn-quota-clear").onclick = () => {
        document.querySelectorAll(".hub-quota-input").forEach((el) => (el.value = "0"));
        updateQuotaSummary();
      };
    }
    if ($("btn-run-even")) $("btn-run-even").onclick = () => executeSmartAssign("even_split");
    if ($("btn-run-quotas")) $("btn-run-quotas").onclick = () => executeSmartAssign("quotas");
    if ($("btn-run-single")) $("btn-run-single").onclick = () => executeSmartAssign("single");

    if ($("assign-workload-list")) {
      $("assign-workload-list").onclick = async (e) => {
        const viewBtn = e.target.closest("[data-wl-view]");
        if (viewBtn) {
          const uid = viewBtn.dataset.wlView;
          if (state.assignPhaseId) {
            state.activePhaseId = state.assignPhaseId;
            localStorage.setItem("autokal_phase_id", String(state.activePhaseId));
            renderDialerPhasePills();
            renderActivePhaseScript();
          }
          $("filter-assignee").value = uid;
          state.adminScope = "";
          syncAdminScopeUI();
          state.queueFilter = "to_call";
          syncQueuePillsUI();
          state.page = 0;
          switchView("dialer");
          await Promise.all([loadQueueCounts(), loadLeads()]);
          return;
        }
        const trBtn = e.target.closest("[data-wl-transfer]");
        if (trBtn) {
          openReclaimModal(trBtn.dataset.wlTransfer);
          return;
        }
        const unBtn = e.target.closest("[data-wl-unassign]");
        if (unBtn) {
          const uid = unBtn.dataset.wlUnassign;
          if (!confirm(`Return all uncalled / pending leads from ${getCallerName(uid)} back to the Unassigned Pool?`)) return;
          try {
            const res = await api("/api/assignments/reclaim", {
              method: "POST",
              body: JSON.stringify({
                phase_id: state.assignPhaseId || null,
                from_user_id: uid,
                only_pending: true,
                action: "unassign",
              }),
            });
            toast(`Returned ${res.moved} pending leads to Unassigned Pool`, "success");
            await Promise.all([loadAssignHub(), loadPhases(), loadQueueCounts(), loadLeads()]);
          } catch (err) {
            toast(err.message, "error");
          }
        }
      };
    }
    if ($("reclaim-action")) {
      $("reclaim-action").onchange = (e) => {
        $("reclaim-target-wrap").classList.toggle("hidden", e.target.value !== "transfer");
      };
    }
    if ($("btn-confirm-reclaim")) $("btn-confirm-reclaim").onclick = confirmReclaimLeads;

    $("btn-add-lead").onclick = () => $("modal-add-lead").classList.remove("hidden");
    $("btn-import-csv").onclick = () => $("modal-import-csv").classList.remove("hidden");
    $("btn-import-demo").onclick = importDemoCsv;
    $("btn-export-csv").onclick = exportCsv;
    $("btn-export-xls").onclick = () => exportXls(false);
    $("form-add-lead").onsubmit = handleAddLead;
    $("form-import-csv").onsubmit = handleImportCsv;
    document.querySelectorAll("[data-close-modal]").forEach((b) => (b.onclick = closeModals));

    // Secondary view actions
    $("btn-refresh-followups").onclick = () => loadFollowupsView(true);
    $("btn-refresh-analytics").onclick = () => loadAnalyticsView(true);
    $("btn-refresh-team").onclick = () => loadTeamAndDevicesView(true);

    $("followups-grid").onclick = (e) => {
      const callBtn = e.target.closest("[data-fu-call]");
      const openBtn = e.target.closest("[data-fu-open]");
      if (callBtn || openBtn) {
        const id = Number((callBtn || openBtn).dataset.fuCall || (callBtn || openBtn).dataset.fuOpen);
        switchView("dialer");
        selectLead(id);
        if (callBtn) dialSelectedLead(state.leads.find((l) => l.id === id));
      }
    };

    $("devices-list").onclick = async (e) => {
      const btn = e.target.closest("[data-del-device]");
      if (!btn) return;
      if (!confirm("Unpair this Android device?")) return;
      try {
        await api(`/api/devices/${btn.dataset.delDevice}`, { method: "DELETE" });
        toast("Device unpaired", "info");
        loadTeamAndDevicesView();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    $("team-list").onclick = async (e) => {
      const rmBtn = e.target.closest("[data-remove-member]");
      if (rmBtn) {
        const uid = rmBtn.dataset.removeMember;
        const label = rmBtn.dataset.memberLabel || "this account";
        const email = rmBtn.dataset.memberEmail ? ` (${rmBtn.dataset.memberEmail})` : "";
        const ok = confirm(
          `Remove account "${label}"${email} permanently?\n\n• Their login and paired Android devices will be removed.\n• Any assigned leads will safely return to the Unassigned Pool.`
        );
        if (!ok) return;
        rmBtn.disabled = true;
        try {
          const res = await api(`/api/team/${uid}`, { method: "DELETE" });
          const returned = (res.unassigned_phase_leads || 0) + (res.unassigned_leads || 0);
          toast(
            returned > 0
              ? `Removed ${label} — ${returned} assigned leads returned to Unassigned Pool`
              : `Removed account ${label}`,
            "info"
          );
          await Promise.all([loadTeamAndDevicesView(), loadQueueCounts(), loadPhases()]);
        } catch (err) {
          toast(err.message, "error");
          rmBtn.disabled = false;
        }
        return;
      }
      const btn = e.target.closest("[data-toggle-role]");
      if (!btn) return;
      try {
        await api(`/api/team/${btn.dataset.toggleRole}`, {
          method: "PATCH",
          body: JSON.stringify({ role: btn.dataset.role }),
        });
        toast("Role updated", "success");
        loadTeamAndDevicesView();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if ($("app-shell").classList.contains("hidden")) return;
      const activeEl = document.activeElement;
      const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl?.tagName) || Boolean(activeEl?.isContentEditable);
      const modalOpen = Boolean(document.querySelector(".modal-backdrop:not(.hidden)"));
      const dialerActive = $("view-dialer").classList.contains("active");

      if (e.key === "F2") {
        e.preventDefault();
        dialSelectedLead();
      } else if (e.key === "Tab" && !modalOpen && state.activeCall && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        sendCallControl("END_CALL");
      } else if ((e.code === "Space" || e.key === " ") && !inInput && !modalOpen && dialerActive && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        if (activeEl?.tagName === "BUTTON") activeEl.blur();
        saveSelectedLead(true);
      } else if (e.key === "Escape") {
        closeModals();
      } else if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        saveSelectedLead(true);
      } else if (!inInput && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        const idx = state.leads.findIndex((l) => l.id === state.selectedLeadId);
        const nextIdx = e.key === "ArrowDown" ? Math.min(state.leads.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (state.leads[nextIdx]) selectLead(state.leads[nextIdx].id);
      }
    });
  }

  // Keep session seamlessly synced across browser tabs & after sleep/wake
  window.addEventListener("storage", (e) => {
    if (e.key === "autokal_token") {
      const nextTok = e.newValue || "";
      if (!nextTok && state.token) {
        clearSession();
        showAuth();
      } else if (nextTok && nextTok !== state.token) {
        state.token = nextTok;
        state.refreshToken = localStorage.getItem("autokal_refresh") || state.refreshToken;
        scheduleProactiveRefresh();
      }
    } else if (e.key === "autokal_refresh" && e.newValue) {
      state.refreshToken = e.newValue;
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.refreshToken && !isTokenFresh(state.token, 10 * 60 * 1000)) {
      tryRefreshSession(state.token, true);
    }
  });

  window.addEventListener("online", () => {
    if (state.refreshToken && !isTokenFresh(state.token, 10 * 60 * 1000)) {
      tryRefreshSession(state.token, true);
    }
  });

  // Register Service Worker for instant app-shell caching (HTML/CSS/JS)
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }

  // Boot
  initEvents();
  if (state.token || state.refreshToken) enterApp();
  else showAuth();
})();
