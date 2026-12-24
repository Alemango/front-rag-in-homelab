(() => {
  const LS_URL = "cerebro_supabase_url";
  const LS_ANON = "cerebro_supabase_anon";
  const LS_MODEL = "cerebro_gemini_model";
  const DEFAULT_MODEL = "gemini-3.8-flash";
  const MODEL_LABELS = {
    "gemini-3.1-flash-lite": "Gemini 3.1 Flash Lite",
    "gemini-3.5-flash-lite": "Gemini 3.5 Flash Lite",
    "gemini-3.6-flash": "Gemini 3.6 Flash",
    "gemini-3.8-flash": "Gemini 3.8 Flash",
    "gemini-4-hydrogen": "Gemini 4 Hydrogen",
    "gemini-helium": "Gemini Helium",
  };
  const SUMMARY_COMMAND_MARKER = "__CEREBRO_SESSION_SUMMARY__";
  const DEFAULT_IMAGE_ONLY_PROMPT = "Analiza la(s) imagen(es) adjunta(s).";
  const ATTACHMENTS_BUCKET = "chat-attachments";
  const MAX_IMAGES_PER_MESSAGE = 4;
  const MAX_IMAGE_DIM = 1600;
  const PNG_PASSTHROUGH_BYTES = 1200 * 1024;
  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  const MIME_EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
  };
  const MODEL_ENVELOPE_RE = /^\[\[model:([a-zA-Z0-9._-]+)\]\]\s*\n?/;

  let sb = null;
  let currentUser = null;
  let currentSessionId = null;
  let allSessions = [];
  let currentMessages = [];
  let pendingSummaryDownloadId = null;
  let sessionView = "active";
  let currentMode = "summary";
  let currentSqlMode = "off";
  let currentModel = DEFAULT_MODEL;
  let messagesChannel = null;
  let bridgeNodesChannel = null;
  let bridgePollTimer = null;
  let activeSqlCallsByMessage = {};
  let onlineBridgeDbs = [];
  let pendingAttachments = [];
  const signedUrlCache = new Map();
  let mfaFactorId = null;
  let mfaChallengeId = null;

  const $ = (id) => document.getElementById(id);

  function getConfig() {
    const cfg = window.APP_CONFIG || {};
    const url = (cfg.SUPABASE_URL || localStorage.getItem(LS_URL) || "").trim();
    const anon = (cfg.SUPABASE_ANON_KEY || localStorage.getItem(LS_ANON) || "").trim();
    return { url, anon };
  }

  function showAuthError(msg) {
    const box = $("auth-error");
    if (!msg) {
      box.classList.add("hidden");
      box.textContent = "";
      return;
    }
    box.textContent = msg;
    box.classList.remove("hidden");
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderMarkdownSafe(mdText) {
    const raw = String(mdText || "");
    if (window.marked && window.DOMPurify) {
      window.marked.setOptions({
        gfm: true,
        breaks: true,
      });
      const parsed = window.marked.parse(raw);
      return window.DOMPurify.sanitize(parsed, { USE_PROFILES: { html: true } });
    }
    return `<pre>${escapeHtml(raw)}</pre>`;
  }

  function downloadMarkdown(filename, content) {
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function slugifyFilename(text) {
    const normalized = String(text || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);
    return normalized || "conversacion";
  }

  function buildSummaryFilename(session, isoDate = null) {
    const slug = slugifyFilename(session ? session.title : "conversacion");
    const dateObj = isoDate ? new Date(isoDate) : new Date();
    const safeDate = Number.isNaN(dateObj.getTime()) ? new Date() : dateObj;
    const datePart = safeDate.toISOString().slice(0, 10);
    return `${slug}-summary-${datePart}.md`;
  }

  function parsePromptEnvelope(rawPrompt) {
    const text = String(rawPrompt || "").trim();
    const match = MODEL_ENVELOPE_RE.exec(text);
    if (!match) {
      return { model: null, cleanPrompt: text };
    }
    const candidate = match[1].trim().toLowerCase();
    const cleanPrompt = text.slice(match[0].length).trim();
    return {
      model: Object.prototype.hasOwnProperty.call(MODEL_LABELS, candidate) ? candidate : null,
      cleanPrompt,
    };
  }

  function wrapPromptWithModel(cleanPrompt) {
    return `[[model:${currentModel}]]\n${cleanPrompt}`;
  }

  function formatBytes(bytes) {
    const num = Number(bytes || 0);
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(0)} KB`;
    return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  }

  function makeAttachmentId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function loadImageElement(file) {
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        resolve(img);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(objUrl);
        reject(err);
      };
      img.src = objUrl;
    });
  }

  function canvasToBlob(canvas, mimeType, quality) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    });
  }

  async function compressImageFile(file) {
    const origType = (file.type || "").toLowerCase();
    if (origType === "image/gif") {
      if (file.size > MAX_IMAGE_BYTES) {
        throw new Error(`El GIF "${file.name}" supera el límite de 5 MB.`);
      }
      return {
        blob: file,
        mimeType: origType,
        size: file.size,
        name: file.name || "imagen.gif",
      };
    }

    const img = await loadImageElement(file);
    const maxSide = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height);

    // Keep sharp PNG screenshots as-is when already within dimensions and reasonable size.
    if (
      origType === "image/png" &&
      maxSide <= MAX_IMAGE_DIM &&
      file.size <= PNG_PASSTHROUGH_BYTES
    ) {
      return {
        blob: file,
        mimeType: "image/png",
        size: file.size,
        name: file.name || "captura.png",
      };
    }

    if (maxSide <= MAX_IMAGE_DIM && file.size <= PNG_PASSTHROUGH_BYTES && ALLOWED_IMAGE_TYPES.has(origType)) {
      return {
        blob: file,
        mimeType: origType,
        size: file.size,
        name: file.name || `imagen.${MIME_EXTENSIONS[origType] || "png"}`,
      };
    }

    const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : 1;
    const width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, width, height);

    let targetMime = "image/webp";
    let blob = await canvasToBlob(canvas, targetMime, 0.85);
    if (!blob || blob.type !== "image/webp") {
      targetMime = "image/jpeg";
      blob = await canvasToBlob(canvas, targetMime, 0.85);
    }
    if (blob && blob.size > MAX_IMAGE_BYTES) {
      blob = await canvasToBlob(canvas, "image/jpeg", 0.72);
      targetMime = "image/jpeg";
    }
    if (!blob || blob.size > MAX_IMAGE_BYTES) {
      throw new Error(`No se pudo comprimir "${file.name}" por debajo de 5 MB.`);
    }

    const baseName = (file.name || "imagen").replace(/\.[^.]+$/, "") || "imagen";
    return {
      blob,
      mimeType: targetMime,
      size: blob.size,
      name: `${baseName}.${MIME_EXTENSIONS[targetMime] || "webp"}`,
    };
  }

  function renderPendingAttachments() {
    const strip = $("attachments-preview");
    if (!strip) return;
    if (!pendingAttachments.length) {
      strip.innerHTML = "";
      strip.classList.add("hidden");
      return;
    }
    strip.classList.remove("hidden");
    strip.innerHTML = "";

    for (const att of pendingAttachments) {
      const chip = document.createElement("div");
      chip.className = "attachment-chip";

      const img = document.createElement("img");
      img.src = att.previewUrl;
      img.alt = att.name;

      const meta = document.createElement("div");
      meta.className = "attachment-chip-meta";
      const nameSpan = document.createElement("span");
      nameSpan.className = "attachment-chip-name";
      nameSpan.textContent = att.name;
      nameSpan.title = att.name;
      const sizeSpan = document.createElement("span");
      sizeSpan.className = "attachment-chip-size";
      sizeSpan.textContent = formatBytes(att.size);
      meta.appendChild(nameSpan);
      meta.appendChild(sizeSpan);

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "attachment-chip-remove";
      rmBtn.title = "Quitar imagen";
      rmBtn.textContent = "×";
      rmBtn.onclick = () => removePendingAttachment(att.id);

      chip.appendChild(img);
      chip.appendChild(meta);
      chip.appendChild(rmBtn);
      strip.appendChild(chip);
    }
  }

  function removePendingAttachment(attId) {
    const idx = pendingAttachments.findIndex((a) => a.id === attId);
    if (idx === -1) return;
    URL.revokeObjectURL(pendingAttachments[idx].previewUrl);
    pendingAttachments.splice(idx, 1);
    renderPendingAttachments();
  }

  function clearPendingAttachments() {
    for (const att of pendingAttachments) {
      URL.revokeObjectURL(att.previewUrl);
    }
    pendingAttachments = [];
    renderPendingAttachments();
  }

  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.type && f.type.startsWith("image/"));
    if (!files.length) return;

    for (const file of files) {
      if (pendingAttachments.length >= MAX_IMAGES_PER_MESSAGE) {
        alert(`Máximo ${MAX_IMAGES_PER_MESSAGE} imágenes por mensaje.`);
        break;
      }
      if (!ALLOWED_IMAGE_TYPES.has((file.type || "").toLowerCase())) {
        alert(`Formato no soportado (${file.type || "desconocido"}). Usa PNG, JPG, WEBP o GIF.`);
        continue;
      }
      try {
        const processed = await compressImageFile(file);
        pendingAttachments.push({
          id: makeAttachmentId(),
          blob: processed.blob,
          name: processed.name,
          mimeType: processed.mimeType,
          size: processed.size,
          previewUrl: URL.createObjectURL(processed.blob),
        });
      } catch (err) {
        alert(err && err.message ? err.message : "No se pudo procesar la imagen.");
      }
    }
    renderPendingAttachments();
  }

  async function getSignedAttachmentUrl(path) {
    if (!sb || !path) return null;
    const cached = signedUrlCache.get(path);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.url;
    }
    const { data, error } = await sb.storage
      .from(ATTACHMENTS_BUCKET)
      .createSignedUrl(path, 3600);
    if (error || !data || !data.signedUrl) {
      return null;
    }
    signedUrlCache.set(path, {
      url: data.signedUrl,
      expiresAt: Date.now() + 50 * 60 * 1000,
    });
    return data.signedUrl;
  }

  function openLightbox(src, altText) {
    const modal = $("img-lightbox");
    const img = $("lightbox-img");
    if (!modal || !img || !src) return;
    img.src = src;
    img.alt = altText || "Imagen adjunta";
    modal.classList.remove("hidden");
  }

  function closeLightbox() {
    const modal = $("img-lightbox");
    const img = $("lightbox-img");
    if (!modal || !img) return;
    modal.classList.add("hidden");
    img.src = "";
  }

  function renderUserAttachments(container, rawAttachments) {
    const attachments = Array.isArray(rawAttachments) ? rawAttachments : [];
    if (!attachments.length) return;

    const wrap = document.createElement("div");
    wrap.className = "user-attachments";

    for (const att of attachments) {
      if (!att || typeof att !== "object") continue;
      const label = att.name || "imagen";
      if (att.purged === true || !att.path) {
        const pill = document.createElement("span");
        pill.className = "msg-attachment-purged";
        pill.textContent = `📎 ${label} (purgada)`;
        wrap.appendChild(pill);
        continue;
      }

      const placeholder = document.createElement("span");
      placeholder.className = "msg-attachment-placeholder";
      placeholder.textContent = `Cargando ${label}...`;
      wrap.appendChild(placeholder);

      getSignedAttachmentUrl(att.path).then((url) => {
        if (!url) {
          placeholder.className = "msg-attachment-purged";
          placeholder.textContent = `📎 ${label} (no disponible)`;
          return;
        }
        const img = document.createElement("img");
        img.className = "msg-attachment-thumb";
        img.src = url;
        img.alt = label;
        img.title = `${label} — clic para ampliar`;
        img.loading = "lazy";
        img.onclick = () => openLightbox(url, label);
        placeholder.replaceWith(img);
      });
    }

    if (wrap.childNodes.length) {
      container.appendChild(wrap);
    }
  }

  function initModelSelector() {
    const select = $("model-select");
    if (!select) return;
    const saved = (localStorage.getItem(LS_MODEL) || "").trim().toLowerCase();
    currentModel = Object.prototype.hasOwnProperty.call(MODEL_LABELS, saved)
      ? saved
      : DEFAULT_MODEL;
    select.value = currentModel;
  }

  function setRealtimeStatus(state, label) {
    const dot = $("rt-dot");
    dot.classList.remove("online", "error");
    if (state === "online") dot.classList.add("online");
    if (state === "error") dot.classList.add("error");
    $("rt-label").textContent = label;
  }

  async function initClient() {
    const { url, anon } = getConfig();
    if (!url || !anon) {
      $("supabase-config-box").open = true;
      return false;
    }
    $("cfg-url").value = url;
    $("cfg-anon").value = anon;
    sb = window.supabase.createClient(url, anon);
    return true;
  }

  async function checkSessionAndEnter() {
    if (!sb) return;
    const { data } = await sb.auth.getSession();
    if (!data.session) {
      $("auth-view").classList.remove("hidden");
      $("app-view").classList.add("hidden");
      return;
    }
    const { data: aalData } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalData && aalData.nextLevel === "aal2" && aalData.currentLevel !== "aal2") {
      await startMfaChallenge();
      return;
    }
    currentUser = data.session.user;
    $("user-email").textContent = currentUser.email || currentUser.id;
    $("auth-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    await loadBridgeNodes();
    subscribeToBridgeNodes();
    await loadSessions();
  }

  function updateVpnBadge(dbs) {
    const pill = $("vpn-bridge-badge");
    const dot = $("vpn-dot");
    const label = $("vpn-label");
    if (!pill || !dot || !label) return;

    onlineBridgeDbs = Array.isArray(dbs) ? dbs : [];
    if (onlineBridgeDbs.length > 0) {
      pill.classList.remove("offline");
      pill.classList.add("online");
      dot.classList.add("online");
      const aliases = onlineBridgeDbs.map((d) => d.alias).join(", ");
      label.textContent = `VPN SQL: Online (${aliases})`;
      pill.title = onlineBridgeDbs
        .map((d) => `${d.alias} [${d.engine}]: ${d.description || ""}`)
        .join("\n");
    } else {
      pill.classList.remove("online");
      pill.classList.add("offline");
      dot.classList.remove("online");
      label.textContent = "VPN SQL: Offline";
      pill.title = "Ningún script puente VPN activo en los últimos 60s";
    }
  }

  async function loadBridgeNodes() {
    if (!sb || !currentUser) return;
    const cutoff = new Date(Date.now() - 60 * 1000).toISOString();
    const { data, error } = await sb
      .from("bridge_nodes")
      .select("node_id,available_dbs,last_seen_at")
      .gte("last_seen_at", cutoff)
      .order("last_seen_at", { ascending: false });

    if (error) {
      // Safe fallback before migration_v1_2_sql_bridge.sql is applied
      updateVpnBadge([]);
      return;
    }

    const seen = new Set();
    const dbs = [];
    for (const row of data || []) {
      const list = Array.isArray(row.available_dbs) ? row.available_dbs : [];
      for (const item of list) {
        if (item && item.alias && !seen.has(item.alias)) {
          seen.add(item.alias);
          dbs.push(item);
        }
      }
    }
    updateVpnBadge(dbs);
  }

  function subscribeToBridgeNodes() {
    if (!sb) return;
    if (bridgeNodesChannel) {
      sb.removeChannel(bridgeNodesChannel);
      bridgeNodesChannel = null;
    }
    if (bridgePollTimer) {
      clearInterval(bridgePollTimer);
    }
    bridgeNodesChannel = sb
      .channel("vpn-bridge-nodes")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "bridge_nodes" },
        () => {
          loadBridgeNodes();
        }
      )
      .subscribe();
    bridgePollTimer = setInterval(loadBridgeNodes, 25000);
  }

  async function loadActiveSqlCalls() {
    if (!sb || !currentSessionId) {
      activeSqlCallsByMessage = {};
      return;
    }
    const { data, error } = await sb
      .from("sql_tool_calls")
      .select("id,message_id,db_alias,tool_name,reason,sql_query,max_rows,status,created_at")
      .eq("session_id", currentSessionId)
      .in("status", ["awaiting_approval", "pending", "running"])
      .order("created_at", { ascending: true });

    if (error) {
      activeSqlCallsByMessage = {};
      return;
    }
    const grouped = {};
    for (const row of data || []) {
      const mid = row.message_id || "__standalone__";
      if (!grouped[mid]) grouped[mid] = [];
      grouped[mid].push(row);
    }
    activeSqlCallsByMessage = grouped;
  }

  async function decideSqlCall(callId, approve) {
    if (!sb) return;
    const payload = approve
      ? { status: "pending" }
      : { status: "rejected", error: "Consulta rechazada manualmente desde el Front Web" };
    const { error } = await sb
      .from("sql_tool_calls")
      .update(payload)
      .eq("id", callId)
      .eq("status", "awaiting_approval");
    if (error) {
      alert(`No se pudo actualizar la decisión SQL: ${error.message}`);
      return;
    }
    await loadMessages();
  }

  async function startMfaChallenge() {
    const { data: factors, error } = await sb.auth.mfa.listFactors();
    if (error || !factors.totp.length) {
      showAuthError("Se requiere 2FA, pero no hay factor TOTP configurado.");
      return;
    }
    mfaFactorId = factors.totp[0].id;
    const { data: challenge, error: chErr } = await sb.auth.mfa.challenge({ factorId: mfaFactorId });
    if (chErr) {
      showAuthError(chErr.message);
      return;
    }
    mfaChallengeId = challenge.id;
    $("login-form").classList.add("hidden");
    $("mfa-form").classList.remove("hidden");
  }

  function getCurrentSession() {
    return allSessions.find((s) => s.id === currentSessionId) || null;
  }

  function getSummaryState() {
    let hasCompletedTurns = false;
    let summaryInFlight = false;
    for (const m of currentMessages) {
      const { cleanPrompt } = parsePromptEnvelope(m.prompt);
      if (cleanPrompt === SUMMARY_COMMAND_MARKER) {
        if (m.status === "pending" || m.status === "processing") {
          summaryInFlight = true;
        }
      } else if (m.status === "completed") {
        hasCompletedTurns = true;
      }
    }
    return { hasCompletedTurns, summaryInFlight };
  }

  function updateSummaryButtonState() {
    const summaryBtn = $("summary-session-btn");
    if (!summaryBtn) return;
    const session = getCurrentSession();
    const { hasCompletedTurns, summaryInFlight } = getSummaryState();

    if (!session || !hasCompletedTurns) {
      summaryBtn.disabled = true;
      summaryBtn.textContent = "Summary .md";
      return;
    }
    if (summaryInFlight) {
      summaryBtn.disabled = true;
      summaryBtn.textContent = "Generando summary...";
      return;
    }
    summaryBtn.disabled = false;
    summaryBtn.textContent = "Summary .md";
  }

  function updateHeaderSessionControls(session) {
    const renameBtn = $("rename-session-btn");
    const archiveBtn = $("archive-session-btn");
    const deleteBtn = $("clear-session-btn");
    const badge = $("session-archived-badge");

    if (!session) {
      $("session-title").textContent = "Sin conversación seleccionada";
      badge.classList.add("hidden");
      renameBtn.disabled = true;
      archiveBtn.disabled = true;
      deleteBtn.disabled = true;
      updateSummaryButtonState();
      return;
    }

    $("session-title").textContent = session.title || "Nueva conversación";
    renameBtn.disabled = false;
    archiveBtn.disabled = false;
    deleteBtn.disabled = false;

    if (session.is_archived) {
      badge.classList.remove("hidden");
      archiveBtn.textContent = "Desarchivar";
    } else {
      badge.classList.add("hidden");
      archiveBtn.textContent = "Archivar";
    }
    updateSummaryButtonState();
  }

  function renderSessionsList() {
    const list = $("sessions-list");
    list.innerHTML = "";

    const archivedCount = allSessions.filter((s) => s.is_archived).length;
    $("archived-count").textContent = String(archivedCount);

    const visible = allSessions.filter((s) =>
      sessionView === "archived" ? Boolean(s.is_archived) : !s.is_archived
    );

    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "muted small";
      empty.style.padding = "8px 6px";
      empty.textContent =
        sessionView === "archived"
          ? "No hay conversaciones archivadas."
          : "No hay conversaciones activas. Crea una nueva arriba.";
      list.appendChild(empty);
      return;
    }

    for (const s of visible) {
      const row = document.createElement("div");
      row.className = `session-row ${s.id === currentSessionId ? "active" : ""}`;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "session-item";
      btn.textContent = s.title || "Conversación";
      btn.title = s.title || "Conversación";
      btn.onclick = () => selectSession(s);

      const actions = document.createElement("div");
      actions.className = "session-actions";

      const renameBtn = document.createElement("button");
      renameBtn.type = "button";
      renameBtn.className = "icon-btn";
      renameBtn.title = "Cambiar nombre";
      renameBtn.textContent = "✏️";
      renameBtn.onclick = (e) => {
        e.stopPropagation();
        renameSession(s);
      };

      const archBtn = document.createElement("button");
      archBtn.type = "button";
      archBtn.className = "icon-btn";
      archBtn.title = s.is_archived ? "Desarchivar" : "Archivar";
      archBtn.textContent = s.is_archived ? "📤" : "📦";
      archBtn.onclick = (e) => {
        e.stopPropagation();
        toggleArchiveSession(s);
      };

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn danger";
      delBtn.title = "Eliminar";
      delBtn.textContent = "🗑️";
      delBtn.onclick = (e) => {
        e.stopPropagation();
        softDeleteSession(s);
      };

      actions.appendChild(renameBtn);
      actions.appendChild(archBtn);
      actions.appendChild(delBtn);

      row.appendChild(btn);
      row.appendChild(actions);
      list.appendChild(row);
    }
  }

  async function loadSessions() {
    const { data, error } = await sb
      .from("sessions")
      .select("*")
      .is("deleted_at", null)
      .order("updated_at", { ascending: false });
    if (error) {
      console.error(error);
      return;
    }
    allSessions = data || [];
    if (!allSessions.length) {
      await createSession("Consulta inicial");
      return;
    }

    const visible = allSessions.filter((s) =>
      sessionView === "archived" ? Boolean(s.is_archived) : !s.is_archived
    );

    if (!currentSessionId || !allSessions.some((s) => s.id === currentSessionId)) {
      currentSessionId = visible[0] ? visible[0].id : null;
    }

    renderSessionsList();
    const active = getCurrentSession();
    if (active) {
      await selectSession(active, false);
    } else {
      updateHeaderSessionControls(null);
      renderMessages([]);
    }
  }

  async function createSession(title = "Nueva conversación") {
    const { data, error } = await sb
      .from("sessions")
      .insert({ user_id: currentUser.id, title })
      .select()
      .single();
    if (error) {
      alert(`Error creando sesión: ${error.message}`);
      return null;
    }
    sessionView = "active";
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === "active");
    });
    currentSessionId = data.id;
    await loadSessions();
    return data;
  }

  async function renameSession(session) {
    if (!session) return;
    const nuevo = prompt("Nuevo nombre de la conversación:", session.title || "");
    if (nuevo === null) return;
    const limpio = nuevo.trim();
    if (!limpio) return;

    const { error } = await sb
      .from("sessions")
      .update({ title: limpio, updated_at: new Date().toISOString() })
      .eq("id", session.id);
    if (error) {
      alert(`No se pudo renombrar: ${error.message}`);
      return;
    }
    await loadSessions();
  }

  async function toggleArchiveSession(session) {
    if (!session) return;
    const nextArchived = !session.is_archived;
    const { error } = await sb
      .from("sessions")
      .update({ is_archived: nextArchived, updated_at: new Date().toISOString() })
      .eq("id", session.id);
    if (error) {
      alert(`No se pudo actualizar el archivo: ${error.message}`);
      return;
    }
    if (currentSessionId === session.id) {
      const remainingSameView = allSessions.find(
        (s) => s.id !== session.id && Boolean(s.is_archived) === (sessionView === "archived")
      );
      currentSessionId = remainingSameView ? remainingSameView.id : null;
    }
    await loadSessions();
  }

  async function softDeleteSession(session) {
    if (!session) return;
    if (!confirm(`¿Eliminar "${session.title || "esta conversación"}"?`)) return;
    const { error } = await sb
      .from("sessions")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", session.id);
    if (error) {
      alert(`No se pudo eliminar: ${error.message}`);
      return;
    }
    if (currentSessionId === session.id) {
      currentSessionId = null;
    }
    await loadSessions();
  }

  async function selectSession(session, reloadList = true) {
    if (currentSessionId !== session.id) {
      pendingSummaryDownloadId = null;
      currentMessages = [];
    }
    currentSessionId = session.id;
    updateHeaderSessionControls(session);
    if (reloadList) {
      renderSessionsList();
    }
    await loadMessages();
    subscribeToMessages(session.id);
  }

  async function loadMessages() {
    if (!currentSessionId) return;
    await loadActiveSqlCalls();
    const { data, error } = await sb
      .from("messages")
      .select("*")
      .eq("session_id", currentSessionId)
      .order("created_at", { ascending: true });
    if (error) {
      console.error(error);
      return;
    }
    renderMessages(data || []);
  }

  function renderMessages(rows) {
    currentMessages = Array.isArray(rows) ? rows : [];
    updateSummaryButtonState();

    if (pendingSummaryDownloadId) {
      const readySummary = currentMessages.find(
        (r) => r.id === pendingSummaryDownloadId && r.status === "completed"
      );
      if (readySummary) {
        pendingSummaryDownloadId = null;
        downloadMarkdown(
          buildSummaryFilename(
            getCurrentSession(),
            readySummary.completed_at || readySummary.created_at
          ),
          readySummary.response || ""
        );
      } else {
        const failedSummary = currentMessages.find(
          (r) => r.id === pendingSummaryDownloadId && r.status === "failed"
        );
        if (failedSummary) {
          pendingSummaryDownloadId = null;
        }
      }
    }

    const box = $("messages-list");
    if (!currentMessages.length) {
      box.innerHTML = `
        <div class="empty-state">
          <h3>Listo para consultar tu base RAG</h3>
          <p class="muted">Por defecto las respuestas salen <strong>sintetizadas</strong>; debajo de cada respuesta puedes pedir <strong>más detalles</strong>, ver los chunks exactos o descargar un <code>.md</code>.</p>
        </div>`;
      return;
    }

    box.innerHTML = "";
    for (const row of currentMessages) {
      const { model: requestedModel, cleanPrompt } = parsePromptEnvelope(row.prompt);
      const isSummaryRow = cleanPrompt === SUMMARY_COMMAND_MARKER;
      const modelLabel = requestedModel ? MODEL_LABELS[requestedModel] || requestedModel : null;
      const turn = document.createElement("div");
      turn.className = "turn";

      if (!isSummaryRow) {
        const userBubble = document.createElement("div");
        userBubble.className = "bubble-user";
        renderUserAttachments(userBubble, row.attachments);
        if (cleanPrompt) {
          const textDiv = document.createElement("div");
          textDiv.textContent = cleanPrompt;
          userBubble.appendChild(textDiv);
        }
        turn.appendChild(userBubble);
      }

      const botBubble = document.createElement("div");
      botBubble.className = isSummaryRow
        ? "bubble-assistant summary-turn-card"
        : "bubble-assistant";

      if (isSummaryRow) {
        const cardHeader = document.createElement("div");
        cardHeader.className = "summary-card-header";
        const pill = document.createElement("span");
        pill.className = "summary-pill";
        pill.textContent = "Summary de conversación (.md)";
        cardHeader.appendChild(pill);
        if (modelLabel) {
          const mTag = document.createElement("span");
          mTag.className = "model-tag";
          mTag.textContent = modelLabel;
          cardHeader.appendChild(mTag);
        }
        botBubble.appendChild(cardHeader);
      }

      if (row.status === "pending" || row.status === "processing") {
        const liveStep = String(row.progress_step || "").trim();
        const statusText = isSummaryRow
          ? row.status === "pending"
            ? "En cola (preparando summary de la conversación)..."
            : "Homelab sintetizando conversación en Markdown..."
          : row.status === "pending"
            ? "En cola (esperando Orquestador)..."
            : liveStep || "Consultando RAG y generando respuesta...";
        const statusSpan = document.createElement("span");
        statusSpan.className = `badge-status ${row.status}`;
        statusSpan.textContent = statusText;
        botBubble.appendChild(statusSpan);

        const activeCalls = activeSqlCallsByMessage[row.id] || [];
        for (const call of activeCalls) {
          const card = document.createElement("div");
          const isApproval = call.status === "awaiting_approval";
          card.className = `sql-approval-card ${isApproval ? "" : "running"}`;

          const header = document.createElement("div");
          header.className = "sql-approval-header";
          const titleStrong = document.createElement("strong");
          titleStrong.textContent = isApproval
            ? `Aprobación SQL requerida · Base: ${call.db_alias}`
            : `Ejecutando en VPN · Base: ${call.db_alias}`;
          header.appendChild(titleStrong);

          if (call.reason) {
            const reasonSpan = document.createElement("span");
            reasonSpan.className = "muted small";
            reasonSpan.textContent = call.reason;
            header.appendChild(reasonSpan);
          }
          card.appendChild(header);

          const pre = document.createElement("pre");
          pre.textContent = call.sql_query || "";
          card.appendChild(pre);

          if (isApproval) {
            const actions = document.createElement("div");
            actions.className = "sql-approval-actions";

            const approveBtn = document.createElement("button");
            approveBtn.type = "button";
            approveBtn.className = "btn primary small";
            approveBtn.textContent = "Aprobar y ejecutar en VPN";
            approveBtn.onclick = () => decideSqlCall(call.id, true);

            const rejectBtn = document.createElement("button");
            rejectBtn.type = "button";
            rejectBtn.className = "btn ghost small danger-text";
            rejectBtn.textContent = "Rechazar query";
            rejectBtn.onclick = () => decideSqlCall(call.id, false);

            actions.appendChild(approveBtn);
            actions.appendChild(rejectBtn);
            card.appendChild(actions);
          }
          botBubble.appendChild(card);
        }
      } else if (row.status === "failed") {
        const errSpan = document.createElement("span");
        errSpan.className = "badge-status failed";
        errSpan.textContent = "Error";
        const errP = document.createElement("p");
        errP.textContent = row.error || "Fallo inesperado";
        botBubble.appendChild(errSpan);
        botBubble.appendChild(errP);
        const lastStep = String(row.progress_step || "").trim();
        if (lastStep) {
          const stepP = document.createElement("p");
          stepP.className = "muted small";
          stepP.textContent = `Último paso: ${lastStep}`;
          botBubble.appendChild(stepP);
        }
      } else {
        const mdBody = document.createElement("div");
        mdBody.className = "md-body";
        mdBody.innerHTML = renderMarkdownSafe(row.response);
        botBubble.appendChild(mdBody);

        const meta = document.createElement("div");
        meta.className = "msg-meta";

        if (!isSummaryRow && row.detail_mode === "summary") {
          const detailBtn = document.createElement("button");
          detailBtn.className = "btn secondary small";
          detailBtn.textContent = "Pedir más detalles";
          detailBtn.onclick = () =>
            sendPrompt(
              `Amplía con más detalle técnico, reglas de negocio y citas exactas tu respuesta anterior sobre: "${cleanPrompt.slice(0, 140)}"`,
              "detailed"
            );
          meta.appendChild(detailBtn);
        }

        const copyBtn = document.createElement("button");
        copyBtn.className = "btn ghost small";
        copyBtn.textContent = "Copiar MD";
        copyBtn.onclick = async () => {
          await navigator.clipboard.writeText(row.response || "");
          copyBtn.textContent = "Copiado";
          setTimeout(() => { copyBtn.textContent = "Copiar MD"; }, 1200);
        };
        meta.appendChild(copyBtn);

        const dlBtn = document.createElement("button");
        dlBtn.className = isSummaryRow ? "btn secondary small" : "btn ghost small";
        dlBtn.textContent = isSummaryRow ? "Descargar summary .md" : "Descargar .md";
        dlBtn.onclick = () => {
          const filename = isSummaryRow
            ? buildSummaryFilename(getCurrentSession(), row.completed_at || row.created_at)
            : `respuesta-${row.id.slice(0, 8)}.md`;
          downloadMarkdown(filename, row.response || "");
        };
        meta.appendChild(dlBtn);

        if (!isSummaryRow && row.sql_mode && row.sql_mode !== "off") {
          const sqlTag = document.createElement("span");
          sqlTag.className = "sql-mode-tag";
          sqlTag.textContent = row.sql_mode === "approve" ? "RAG + SQL Aprobado" : "RAG + SQL Auto";
          meta.appendChild(sqlTag);
        }

        if (!isSummaryRow && modelLabel) {
          const mTag = document.createElement("span");
          mTag.className = "model-tag";
          mTag.textContent = modelLabel;
          meta.appendChild(mTag);
        }

        botBubble.appendChild(meta);

        const sqlTrace = Array.isArray(row.sql_trace) ? row.sql_trace : [];
        if (sqlTrace.length) {
          const sqlDetails = document.createElement("details");
          sqlDetails.className = "sources-box sql-trace-box";
          const sqlSummary = document.createElement("summary");
          sqlSummary.textContent = `Consultas SQL ejecutadas vía VPN (${sqlTrace.length} · datos crudos purgados de la nube)`;
          sqlDetails.appendChild(sqlSummary);

          sqlTrace.forEach((step, idx) => {
            const card = document.createElement("div");
            card.className = "source-card";
            const header = document.createElement("strong");
            const rowsInfo = step.status === "completed"
              ? `${step.row_count ?? 0} filas · ${step.duration_ms ?? 0} ms${step.truncated ? " · truncado" : ""}`
              : `${step.status || "estado"}${step.error ? `: ${step.error}` : ""}`;
            header.textContent = `#${idx + 1} · ${step.db_alias || "db"} (${rowsInfo})${step.reason ? ` — ${step.reason}` : ""}`;
            const pre = document.createElement("pre");
            pre.textContent = step.sql_query || "";
            card.appendChild(header);
            card.appendChild(pre);
            sqlDetails.appendChild(card);
          });
          botBubble.appendChild(sqlDetails);
        }

        const sources = Array.isArray(row.sources) ? row.sources : [];
        if (sources.length) {
          const details = document.createElement("details");
          details.className = "sources-box";
          const summary = document.createElement("summary");
          summary.textContent = `Fuentes consultadas (${sources.length} fragmentos)`;
          details.appendChild(summary);

          for (const src of sources) {
            const card = document.createElement("div");
            card.className = "source-card";
            const simText = src.similitud != null ? ` · Similitud: ${Number(src.similitud).toFixed(2)}` : "";
            const locText = Number(src.indice_chunk) < 0 ? "Archivo original" : `Chunk ${src.indice_chunk}`;
            const header = document.createElement("strong");
            header.textContent = `${src.archivo} (${locText}${simText})`;
            const pre = document.createElement("pre");
            pre.textContent = src.extracto || "";
            card.appendChild(header);
            card.appendChild(pre);
            details.appendChild(card);
          }
          botBubble.appendChild(details);
        }
      }

      turn.appendChild(botBubble);
      box.appendChild(turn);
    }
    box.scrollTop = box.scrollHeight;
  }

  function subscribeToMessages(sessionId) {
    if (messagesChannel) {
      sb.removeChannel(messagesChannel);
      messagesChannel = null;
    }
    setRealtimeStatus("connecting", "Conectando...");
    messagesChannel = sb
      .channel(`messages-${sessionId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "messages",
          filter: `session_id=eq.${sessionId}`,
        },
        () => {
          loadMessages();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "sql_tool_calls",
          filter: `session_id=eq.${sessionId}`,
        },
        () => {
          loadMessages();
        }
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setRealtimeStatus("online", "Realtime activo");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setRealtimeStatus("error", "Reconectando...");
        }
      });
  }

  async function uploadPendingAttachments(items) {
    const uploadedMeta = [];
    const uploadedPaths = [];
    for (const att of items) {
      const ext = MIME_EXTENSIONS[att.mimeType] || "png";
      const storagePath = `${currentUser.id}/${makeAttachmentId()}.${ext}`;
      const { error } = await sb.storage
        .from(ATTACHMENTS_BUCKET)
        .upload(storagePath, att.blob, {
          contentType: att.mimeType,
          upsert: false,
        });
      if (error) {
        if (uploadedPaths.length) {
          await sb.storage.from(ATTACHMENTS_BUCKET).remove(uploadedPaths);
        }
        throw new Error(
          `No se pudo subir "${att.name}": ${error.message}` +
            `\n\nVerifica haber ejecutado homelab/supabase/migration_v1_3_image_attachments.sql en Supabase.`
        );
      }
      uploadedPaths.push(storagePath);
      uploadedMeta.push({
        path: storagePath,
        name: att.name,
        mime_type: att.mimeType,
        size: att.size,
      });
    }
    return { uploadedMeta, uploadedPaths };
  }

  async function sendPrompt(promptText, modeOverride = null) {
    const typed = String(promptText || "").trim();
    const attachmentsToSend = modeOverride ? [] : pendingAttachments.slice();
    if (!typed && !attachmentsToSend.length) return;
    const clean = typed || DEFAULT_IMAGE_ONLY_PROMPT;

    if (!currentSessionId) {
      const autoTitle = clean.length > 42 ? `${clean.slice(0, 42)}...` : clean;
      const created = await createSession(autoTitle);
      if (!created) return;
    }
    const mode = modeOverride || currentMode;

    $("send-btn").disabled = true;
    let uploadedMeta = [];
    let uploadedPaths = [];
    if (attachmentsToSend.length) {
      try {
        const res = await uploadPendingAttachments(attachmentsToSend);
        uploadedMeta = res.uploadedMeta;
        uploadedPaths = res.uploadedPaths;
      } catch (uploadErr) {
        $("send-btn").disabled = false;
        alert(uploadErr && uploadErr.message ? uploadErr.message : String(uploadErr));
        return;
      }
    }

    const insertPayload = {
      session_id: currentSessionId,
      user_id: currentUser.id,
      prompt: wrapPromptWithModel(clean),
      detail_mode: mode,
      status: "pending",
    };
    if (currentSqlMode !== "off") {
      insertPayload.sql_mode = currentSqlMode;
    }
    if (uploadedMeta.length) {
      insertPayload.attachments = uploadedMeta;
    }
    const { error } = await sb.from("messages").insert(insertPayload);
    $("send-btn").disabled = false;

    if (error) {
      if (uploadedPaths.length) {
        await sb.storage.from(ATTACHMENTS_BUCKET).remove(uploadedPaths);
      }
      const msg = error.message || "";
      const sqlHint =
        currentSqlMode !== "off" && /sql_mode/i.test(msg)
          ? "\n\nEjecuta primero homelab/supabase/migration_v1_2_sql_bridge.sql en Supabase SQL Editor."
          : "";
      const attachHint =
        uploadedMeta.length && /attachments/i.test(msg)
          ? "\n\nEjecuta primero homelab/supabase/migration_v1_3_image_attachments.sql en Supabase SQL Editor."
          : "";
      alert(`No se pudo enviar el prompt: ${msg}${sqlHint}${attachHint}`);
      return;
    }
    $("prompt-input").value = "";
    if (attachmentsToSend.length) {
      clearPendingAttachments();
    }
    await loadMessages();
  }

  async function requestSessionSummary() {
    if (!currentSessionId) return;
    const { hasCompletedTurns, summaryInFlight } = getSummaryState();
    if (!hasCompletedTurns || summaryInFlight) return;

    const btn = $("summary-session-btn");
    btn.disabled = true;
    btn.textContent = "Generando summary...";

    const { data, error } = await sb
      .from("messages")
      .insert({
        session_id: currentSessionId,
        user_id: currentUser.id,
        prompt: wrapPromptWithModel(SUMMARY_COMMAND_MARKER),
        detail_mode: "detailed",
        status: "pending",
      })
      .select("id")
      .single();

    if (error) {
      updateSummaryButtonState();
      alert(`No se pudo solicitar el summary: ${error.message}`);
      return;
    }

    pendingSummaryDownloadId = data ? data.id : null;
    await loadMessages();
  }

  // Event wiring
  $("config-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    localStorage.setItem(LS_URL, $("cfg-url").value.trim());
    localStorage.setItem(LS_ANON, $("cfg-anon").value.trim());
    showAuthError("");
    if (await initClient()) await checkSessionAndEnter();
  });

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showAuthError("");
    if (!(await initClient())) {
      showAuthError("Configura primero la URL y Anon Key de Supabase.");
      return;
    }
    const { error } = await sb.auth.signInWithPassword({
      email: $("login-email").value.trim(),
      password: $("login-password").value,
    });
    if (error) {
      showAuthError(error.message);
      return;
    }
    await checkSessionAndEnter();
  });

  $("mfa-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showAuthError("");
    const { error } = await sb.auth.mfa.verify({
      factorId: mfaFactorId,
      challengeId: mfaChallengeId,
      code: $("mfa-code").value.trim(),
    });
    if (error) {
      showAuthError(error.message);
      return;
    }
    $("mfa-form").classList.add("hidden");
    $("login-form").classList.remove("hidden");
    await checkSessionAndEnter();
  });

  $("logout-btn").addEventListener("click", async () => {
    if (sb) await sb.auth.signOut();
    location.reload();
  });

  $("new-session-btn").addEventListener("click", () => {
    const title = prompt("Nombre de la conversación:", "Nueva consulta");
    if (title !== null) createSession(title.trim() || "Nueva conversación");
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      sessionView = btn.dataset.view;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.view === sessionView);
      });
      const firstInView = allSessions.find((s) =>
        sessionView === "archived" ? Boolean(s.is_archived) : !s.is_archived
      );
      if (firstInView) {
        await selectSession(firstInView, true);
      } else {
        renderSessionsList();
      }
    });
  });

  $("summary-session-btn").addEventListener("click", requestSessionSummary);
  $("rename-session-btn").addEventListener("click", () => renameSession(getCurrentSession()));
  $("archive-session-btn").addEventListener("click", () => toggleArchiveSession(getCurrentSession()));
  $("clear-session-btn").addEventListener("click", () => softDeleteSession(getCurrentSession()));

  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentMode = btn.dataset.mode;
    });
  });

  document.querySelectorAll(".sql-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".sql-mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentSqlMode = btn.dataset.sqlMode || "off";
    });
  });

  $("model-select").addEventListener("change", (e) => {
    const val = String(e.target.value || "").trim().toLowerCase();
    currentModel = Object.prototype.hasOwnProperty.call(MODEL_LABELS, val) ? val : DEFAULT_MODEL;
    localStorage.setItem(LS_MODEL, currentModel);
  });

  $("prompt-form").addEventListener("submit", (e) => {
    e.preventDefault();
    sendPrompt($("prompt-input").value);
  });

  $("attach-btn").addEventListener("click", () => {
    $("image-input").click();
  });

  $("image-input").addEventListener("change", async (e) => {
    const input = e.target;
    if (input.files && input.files.length) {
      await addImageFiles(input.files);
    }
    input.value = "";
  });

  $("prompt-input").addEventListener("paste", async (e) => {
    const items = e.clipboardData ? Array.from(e.clipboardData.items || []) : [];
    const imageFiles = items
      .filter((item) => item.kind === "file" && item.type && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (imageFiles.length) {
      e.preventDefault();
      await addImageFiles(imageFiles);
    }
  });

  const composerEl = $("prompt-form");
  composerEl.addEventListener("dragover", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
      composerEl.classList.add("drag-over");
    }
  });
  composerEl.addEventListener("dragleave", (e) => {
    if (!composerEl.contains(e.relatedTarget)) {
      composerEl.classList.remove("drag-over");
    }
  });
  composerEl.addEventListener("drop", async (e) => {
    composerEl.classList.remove("drag-over");
    const files = e.dataTransfer ? Array.from(e.dataTransfer.files || []) : [];
    const images = files.filter((f) => f.type && f.type.startsWith("image/"));
    if (images.length) {
      e.preventDefault();
      await addImageFiles(images);
    }
  });

  $("lightbox-close-btn").addEventListener("click", closeLightbox);
  $("img-lightbox").addEventListener("click", (e) => {
    if (e.target === $("img-lightbox")) closeLightbox();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeLightbox();
  });

  $("prompt-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendPrompt($("prompt-input").value);
    }
  });

  window.addEventListener("focus", () => {
    if (currentSessionId && sb) loadMessages();
  });

  (async () => {
    initModelSelector();
    if (await initClient()) await checkSessionAndEnter();
  })();
})();
