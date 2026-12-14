/* AutoKal Windows Desktop Frontend Controller */
(() => {
  "use strict";

  const PAGE_SIZE = 100;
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

  async function api(path, options = {}, retryRefresh = true) {
    const headers = Object.assign({}, options.headers || {});
    if (state.token && !headers.Authorization) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(path, { ...options, headers });
    if (resp.status === 401 && retryRefresh && state.refreshToken) {
      const refreshed = await tryRefreshSession();
      if (refreshed) return api(path, options, false);
      clearSession();
      showAuth();
      throw new Error("Session expired. Please sign in again.");
    }
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const data = await resp.json();
        detail = data.detail || data.message || detail;
      } catch (_) {}
      throw new Error(detail);
    }
    const ct = resp.headers.get("content-type") || "";
    if (ct.includes("application/json")) return resp.json();
    return resp.text();
  }

  async function tryRefreshSession() {
    try {
      const resp = await fetch("/api/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: state.refreshToken }),
      });
      if (!resp.ok) return false;
      const data = await resp.json();
      saveSession(data.access_token, data.refresh_token, data.user, data.profile);
      return true;
    } catch (_) {
      return false;
    }
  }

  function saveSession(token, refresh, user, profile) {
    state.token = token || "";
    state.refreshToken = refresh || "";
    state.user = user || null;
    state.profile = profile || null;
    localStorage.setItem("autokal_token", state.token);
    localStorage.setItem("autokal_refresh", state.refreshToken);
  }

  function clearSession() {
    state.token = "";
    state.refreshToken = "";
    state.user = null;
    state.profile = null;
    localStorage.removeItem("autokal_token");
    localStorage.removeItem("autokal_refresh");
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

  async function enterApp() {
    try {
      const me = await api("/api/auth/me");
      state.profile = me.profile;
      $("user-name").textContent = me.profile?.full_name || me.email;
      $("user-role").textContent = me.profile?.role || "caller";
      const isAdmin = me.profile?.role === "admin";
      $("filter-assignee").classList.toggle("hidden", !isAdmin);
      $("btn-bulk-assign").classList.toggle("hidden", !isAdmin);
      if ($("btn-add-member")) $("btn-add-member").classList.toggle("hidden", !isAdmin);

      $("auth-screen").classList.add("hidden");
      $("app-shell").classList.remove("hidden");

      await Promise.all([loadTeam(), loadFilters(), loadDevices(), loadLeads()]);
      connectWebSocket();
    } catch (err) {
      clearSession();
      showAuth();
    }
  }

  // ── Live Sync (WebSocket locally, automatic HTTP fallback on Vercel) ────────

  function startHttpSyncPolling() {
    if (state.httpSyncTimer) return;
    const poll = async () => {
      if (!state.token) return;
      try {
        const msg = await api("/api/sync");
        $("ws-indicator").className = "status-pill online";
        $("ws-label").textContent = "Live Sync";
        renderDevices(msg.devices || []);
        handleLiveCallSync(msg.latest_call || null, msg.incoming_lead || null);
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
        }
      } catch (_) {}
    };

    ws.onclose = () => {
      if (!opened) {
        // WS unsupported on this host — seamlessly fall back to HTTP live sync
        startHttpSyncPolling();
        return;
      }
      $("ws-indicator").className = "status-pill offline";
      $("ws-label").textContent = "Reconnecting…";
      clearTimeout(state.wsReconnectTimer);
      if (state.token) {
        state.wsReconnectTimer = setTimeout(connectWebSocket, 3000);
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
      $("btn-end-call").textContent = state.endingRequestedAt ? "✖ Force Reset Call" : "✖ End Call (Esc)";
      startCallTimer(callLog.answered_at || callLog.started_at);
    } else {
      state.endingRequestedAt = 0;
      stopCallTimer();
      hud.className = "call-hud state-idle";
      badge.textContent = callLog?.state === "disconnected" ? "CALL ENDED" : "READY";
      $("hud-timer").textContent = callLog?.duration_seconds ? formatDuration(callLog.duration_seconds) : "00:00";
      $("btn-call-now").classList.remove("hidden");
      $("btn-end-call").classList.add("hidden");
      $("btn-end-call").textContent = "✖ End Call (Esc)";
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
            ? "Call ended. Select disposition & click Save, Next & Call (Ctrl+↵)."
            : "Call ended. Select disposition & save.",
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
      ? "Save, Next & Call (Ctrl+↵)"
      : "Save & Next (Ctrl+↵)";
    cancelAutoDialCountdown();
    if (state.autoDial) {
      toast("Auto-Call ON — clicking Save & Next (Ctrl+↵) will automatically call the next valid lead.", "success");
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
      closeModals();
      e.target.reset();
      const note = res.confirmation_required
        ? " (confirmation email sent)"
        : " — ready to sign in immediately!";
      toast(`Added ${res.member.full_name || res.member.email} as ${res.member.role}${note}`, "success");
      await loadTeamAndDevicesView();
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

  function currentFilterQuery() {
    const params = new URLSearchParams();
    const map = {
      search: $("filter-search").value.trim(),
      coaching_center: $("filter-coaching").value,
      school: $("filter-school").value,
      grade: $("filter-grade").value,
      group_name: $("filter-group").value,
      number_status: $("filter-num-status").value,
      call_status: $("filter-call-status").value,
      assigned_to: $("filter-assignee").value,
    };
    Object.entries(map).forEach(([k, v]) => {
      if (v) params.set(k, v);
    });
    if ($("filter-dupes").checked) params.set("duplicates_only", "true");
    return params;
  }

  async function loadFilters() {
    try {
      const f = await api("/api/leads/filters");
      fillSelect($("filter-coaching"), f.coaching_centers, "All Coaching Centers");
      fillSelect($("filter-school"), f.schools, "All Schools");
      fillSelect($("filter-grade"), f.grades, "All Grades");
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

  async function loadLeads() {
    const params = currentFilterQuery();
    params.set("limit", String(PAGE_SIZE));
    params.set("offset", String(state.page * PAGE_SIZE));
    try {
      const res = await api(`/api/leads?${params.toString()}`);
      state.leads = res.leads || [];
      state.totalLeads = res.total || 0;
      $("nav-count-leads").textContent = String(state.totalLeads);
      renderLeadsTable();
      updateBulkBar();

      const sel = getSelectedLead();
      if (sel) {
        populateInspector(sel);
      } else if (state.leads.length) {
        selectLead(state.leads[0].id);
      } else {
        state.selectedLeadId = null;
        $("inspector-body").classList.add("hidden");
        $("inspector-empty").classList.remove("hidden");
        updateHudForLead(null);
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderLeadsTable() {
    const tbody = $("leads-tbody");
    if (!state.leads.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">No leads match your filters. Click <strong>★ Demo CSV</strong> or <strong>⬆ Import CSV</strong> to load leads.</td></tr>`;
    } else {
      tbody.innerHTML = state.leads
        .map((lead) => {
          const isSel = lead.id === state.selectedLeadId;
          const isChecked = state.checkedIds.has(lead.id);
          const isCalling = state.activeCall?.lead_id === lead.id;
          const sub = [lead.school, lead.grade, lead.group_name, lead.contact_type].filter(Boolean).join(" • ");
          const dupPill = lead.duplicate_number ? '<span class="badge badge-dup">DUP</span>' : "";
          const canCall = lead.number_status === "Valid" && lead.number;
          return `
            <tr data-id="${lead.id}" class="${isSel ? "selected" : ""} ${isCalling ? "calling-row" : ""}">
              <td class="col-check" onclick="event.stopPropagation()">
                <input type="checkbox" class="row-check" data-id="${lead.id}" ${isChecked ? "checked" : ""} />
              </td>
              <td class="col-sl">${lead.sl ?? lead.id}</td>
              <td>
                <div class="lead-name">${escapeHtml(lead.name || "(No Name)")}</div>
                <div class="lead-sub">${escapeHtml(sub)}</div>
              </td>
              <td class="phone-cell">${escapeHtml(lead.number || lead.number_raw || "—")}</td>
              <td>${numStatusBadge(lead.number_status)}${dupPill}</td>
              <td><span class="badge ${statusClass(lead.call_status)}">${escapeHtml(lead.call_status)}</span></td>
              <td class="col-num">${lead.attempts || 0}</td>
              <td><div class="comment-preview" title="${escapeHtml(lead.comment)}">${escapeHtml(lead.comment || "—")}</div></td>
              <td class="col-actions" onclick="event.stopPropagation()">
                <button class="btn btn-xs ${canCall ? "btn-primary" : "btn-ghost"}" data-quick-call="${lead.id}" ${canCall ? "" : "disabled"} title="Call via Android SIM">📞</button>
                <button class="btn btn-xs btn-ghost" data-quick-del="${lead.id}" title="Delete lead">🗑</button>
              </td>
            </tr>
          `;
        })
        .join("");
    }

    const start = state.totalLeads ? state.page * PAGE_SIZE + 1 : 0;
    const end = Math.min(state.totalLeads, (state.page + 1) * PAGE_SIZE);
    $("table-summary").textContent = `Showing ${start}–${end} of ${state.totalLeads} leads`;
    $("page-label").textContent = `Page ${state.page + 1}`;
    $("btn-prev-page").disabled = state.page === 0;
    $("btn-next-page").disabled = end >= state.totalLeads;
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
    }
  }

  function populateInspector(lead) {
    $("inspector-empty").classList.add("hidden");
    $("inspector-body").classList.remove("hidden");

    $("edit-name").value = lead.name || "";
    $("edit-contact-type").value = lead.contact_type || "";
    $("edit-number").value = lead.number || lead.number_raw || "";
    $("edit-coaching").value = lead.coaching_center || "";
    $("edit-school").value = lead.school || "";
    $("edit-grade").value = lead.grade || "";
    $("edit-group").value = lead.group_name || "";
    $("edit-comment").value = lead.comment || "";
    $("lead-attempts").textContent = String(lead.attempts || 0);

    if (lead.next_followup_at) {
      const dt = new Date(lead.next_followup_at);
      const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      $("edit-followup").value = localIso;
    } else {
      $("edit-followup").value = "";
    }

    state.activeDisposition = lead.call_status || "Pending";
    syncDispositionChips();
    updateNumberPreview();
  }

  function syncDispositionChips() {
    document.querySelectorAll("#disposition-chips .chip").forEach((chip) => {
      chip.classList.toggle("active", chip.dataset.status === state.activeDisposition);
    });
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
    const payload = {
      name: $("edit-name").value.trim(),
      contact_type: $("edit-contact-type").value,
      number: $("edit-number").value.trim(),
      number_raw: $("edit-number").value.trim(),
      coaching_center: $("edit-coaching").value.trim(),
      school: $("edit-school").value.trim(),
      grade: $("edit-grade").value.trim(),
      group_name: $("edit-group").value.trim(),
      comment: $("edit-comment").value.trim(),
      call_status: state.activeDisposition,
      next_followup_at: followupVal ? new Date(followupVal).toISOString() : "",
    };
    try {
      const res = await api(`/api/leads/${lead.id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      replaceLeadInState(res.lead);
      renderLeadsTable();
      populateInspector(res.lead);
      updateHudForLead(res.lead);
      toast("Lead updated", "success");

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
      await loadLeads();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function loadLeadCallHistory(leadId) {
    const wrap = $("lead-call-history");
    try {
      const res = await api(`/api/calls/logs?lead_id=${leadId}&limit=15`);
      const logs = res.logs || [];
      if (!logs.length) {
        wrap.innerHTML = '<div class="muted small">No calls logged yet.</div>';
        return;
      }
      wrap.innerHTML = logs
        .map((l) => {
          const when = new Date(l.started_at).toLocaleString();
          return `
            <div class="history-item">
              <div>
                <strong>${escapeHtml(l.state.toUpperCase())}</strong> • SIM ${(l.sim_slot || 0) + 1}
                <div class="muted small">${escapeHtml(when)}</div>
              </div>
              <div class="phone-cell">${formatDuration(l.duration_seconds)}</div>
            </div>
          `;
        })
        .join("");
    } catch (_) {
      wrap.innerHTML = '<div class="muted small">Unable to load call history.</div>';
    }
  }

  function updateBulkBar() {
    const count = state.checkedIds.size;
    $("bulk-count").textContent = String(count);
    $("bulk-bar").classList.toggle("hidden", count === 0);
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
      await Promise.all([loadFilters(), loadLeads()]);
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
    $("btn-submit-csv").disabled = true;
    try {
      const qs = new URLSearchParams();
      if (camp) qs.set("campaign_name", camp);
      qs.set("only_core_fields", onlyCore ? "true" : "false");
      const res = await api(`/api/leads/import-csv?${qs.toString()}`, { method: "POST", body: fd });
      closeModals();
      e.target.reset();
      if ($("csv-only-core")) $("csv-only-core").checked = true;
      const sheetInfo = res.sheet_count > 1 ? ` across ${res.sheet_count} sheets` : "";
      toast(
        `Imported ${res.imported} leads${sheetInfo} (${res.valid} valid, ${res.manual_input_needed} manual, ${res.duplicates} dupes)`,
        "success"
      );
      await Promise.all([loadFilters(), loadLeads()]);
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
      await loadLeads();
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
      body = { lead_ids: ids, round_robin_user_ids: rrIds };
    } else {
      body = { lead_ids: ids, assigned_to: $("assign-single-select").value || null };
    }
    try {
      const res = await api("/api/leads/bulk-assign", { method: "POST", body: JSON.stringify(body) });
      closeModals();
      state.checkedIds.clear();
      $("check-all").checked = false;
      toast(`Assigned ${res.updated} leads`, "success");
      await loadLeads();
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
        '<option value="">All Callers</option><option value="unassigned">Unassigned</option>' +
        state.team
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.full_name || m.email)}</option>`)
          .join("");
      assigneeSel.value = current;
    } catch (_) {}
  }

  // ── Secondary Views: Follow-Ups, Analytics, Team & Devices ──────────────────

  async function loadFollowupsView() {
    const grid = $("followups-grid");
    grid.innerHTML = '<div class="muted">Loading follow-ups…</div>';
    try {
      const res = await api("/api/leads?followups_only=true&sort_by=next_followup_at&sort_dir=asc&limit=200");
      const leads = res.leads || [];
      $("nav-count-followups").textContent = String(leads.length);
      if (!leads.length) {
        grid.innerHTML = '<div class="muted">No follow-ups scheduled yet. Set a follow-up reminder in the lead inspector.</div>';
        return;
      }
      const now = Date.now();
      grid.innerHTML = leads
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
    } catch (err) {
      grid.innerHTML = `<div class="alert-error">${escapeHtml(err.message)}</div>`;
    }
  }

  async function loadAnalyticsView() {
    try {
      const data = await api("/api/analytics/summary");
      const k = data.kpis;
      const conv = k.total_leads ? ((k.interested / k.total_leads) * 100).toFixed(1) : "0.0";
      $("nav-count-followups").textContent = String(k.due_followups || 0);

      $("kpi-grid").innerHTML = [
        { label: "Total Leads", val: k.total_leads, sub: `${k.valid_numbers} valid • ${k.manual_needed} manual` },
        { label: "Pending Calls", val: k.pending, sub: `${k.duplicates} duplicate numbers` },
        { label: "Calls Today", val: k.calls_today, sub: `${k.total_calls} total logged` },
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
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function loadTeamAndDevicesView() {
    await Promise.all([loadTeam(), loadDevices()]);
    const devRes = await api(`/api/devices?mine_only=${state.profile?.role === "admin" ? "false" : "true"}`);
    const devices = devRes.devices || [];
    $("devices-list").innerHTML = devices.length
      ? devices
          .map(
            (d) => `
              <div class="list-card">
                <div>
                  <div style="display:flex;align-items:center;gap:8px">
                    <span class="dot ${d.effective_status}"></span>
                    <strong>${escapeHtml(d.device_name)}</strong>
                    <span class="badge ${d.is_default_dialer ? "badge-valid" : "badge-manual"}">${d.is_default_dialer ? "Default Caller" : "Fallback Mode"}</span>
                  </div>
                  <div class="muted small">${escapeHtml(d.android_model || "Android")} • Battery: ${d.battery_level ?? "—"}% • Last seen: ${new Date(d.last_seen_at).toLocaleTimeString()}</div>
                </div>
                <button class="btn btn-xs btn-danger-ghost" data-del-device="${escapeHtml(d.id)}" type="button">Unpair</button>
              </div>
            `
          )
          .join("")
      : '<div class="muted small">No Android devices paired yet. Install AutoKal APK and sign in with your email.</div>';

    const isAdmin = state.profile?.role === "admin";
    $("team-list").innerHTML = state.team
      .map(
        (m) => `
          <div class="list-card">
            <div>
              <strong>${escapeHtml(m.full_name || m.email)}</strong>
              <div class="muted small">${escapeHtml(m.email)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px">
              <span class="role-chip">${escapeHtml(m.role)}</span>
              ${
                isAdmin && m.id !== state.profile?.id
                  ? `<button class="btn btn-xs btn-outline" data-toggle-role="${escapeHtml(m.id)}" data-role="${m.role === "admin" ? "caller" : "admin"}" type="button">Make ${m.role === "admin" ? "Caller" : "Admin"}</button>`
                  : ""
              }
            </div>
          </div>
        `
      )
      .join("");
  }

  // ── Navigation & Modals ─────────────────────────────────────────────────────

  function switchView(viewName) {
    document.querySelectorAll(".nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });
    if (viewName === "followups") loadFollowupsView();
    if (viewName === "analytics") loadAnalyticsView();
    if (viewName === "team") loadTeamAndDevicesView();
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
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      localStorage.setItem("autokal_theme", next);
    };
    const savedTheme = localStorage.getItem("autokal_theme");
    if (savedTheme) document.documentElement.dataset.theme = savedTheme;

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.view);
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

    // Filters
    let searchDebounce = null;
    $("filter-search").oninput = () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => { state.page = 0; loadLeads(); }, 260);
    };
    [
      "filter-coaching", "filter-school", "filter-grade", "filter-group",
      "filter-num-status", "filter-call-status", "filter-assignee", "filter-dupes",
    ].forEach((id) => {
      $(id).onchange = () => { state.page = 0; loadLeads(); };
    });

    $("btn-clear-filters").onclick = () => {
      $("filter-search").value = "";
      [
        "filter-coaching", "filter-school", "filter-grade", "filter-group",
        "filter-num-status", "filter-call-status", "filter-assignee",
      ].forEach((id) => ($(id).value = ""));
      $("filter-dupes").checked = false;
      state.page = 0;
      loadLeads();
    };

    $("btn-refresh").onclick = () => Promise.all([loadFilters(), loadLeads()]);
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
      $("btn-add-member").onclick = () => $("modal-add-member").classList.remove("hidden");
    }
    $("form-add-member").onsubmit = handleAddTeamMember;

    $("btn-add-lead").onclick = () => $("modal-add-lead").classList.remove("hidden");
    $("btn-import-csv").onclick = () => $("modal-import-csv").classList.remove("hidden");
    $("btn-import-demo").onclick = importDemoCsv;
    $("btn-export-csv").onclick = exportCsv;
    $("form-add-lead").onsubmit = handleAddLead;
    $("form-import-csv").onsubmit = handleImportCsv;
    document.querySelectorAll("[data-close-modal]").forEach((b) => (b.onclick = closeModals));

    // Secondary view actions
    $("btn-refresh-followups").onclick = loadFollowupsView;
    $("btn-refresh-analytics").onclick = loadAnalyticsView;
    $("btn-refresh-team").onclick = loadTeamAndDevicesView;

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
      const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
      if (e.key === "F2") {
        e.preventDefault();
        dialSelectedLead();
      } else if (e.key === "Escape") {
        if (state.activeCall) {
          e.preventDefault();
          sendCallControl("END_CALL");
        } else {
          closeModals();
        }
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

  // Boot
  initEvents();
  if (state.token) enterApp();
  else showAuth();
})();
