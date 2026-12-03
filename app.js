(() => {
  const LS_URL = "cerebro_supabase_url";
  const LS_ANON = "cerebro_supabase_anon";

  let sb = null;
  let currentUser = null;
  let currentSessionId = null;
  let allSessions = [];
  let sessionView = "active";
  let currentMode = "summary";
  let messagesChannel = null;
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
    await loadSessions();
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
    const box = $("messages-list");
    if (!rows.length) {
      box.innerHTML = `
        <div class="empty-state">
          <h3>Listo para consultar tu base RAG</h3>
          <p class="muted">Por defecto las respuestas salen <strong>sintetizadas</strong>; debajo de cada respuesta puedes pedir <strong>más detalles</strong>, ver los chunks exactos o descargar un <code>.md</code>.</p>
        </div>`;
      return;
    }

    box.innerHTML = "";
    for (const row of rows) {
      const turn = document.createElement("div");
      turn.className = "turn";

      const userBubble = document.createElement("div");
      userBubble.className = "bubble-user";
      userBubble.textContent = row.prompt;
      turn.appendChild(userBubble);

      const botBubble = document.createElement("div");
      botBubble.className = "bubble-assistant";

      if (row.status === "pending" || row.status === "processing") {
        botBubble.innerHTML = `<span class="badge-status ${row.status}">${
          row.status === "pending" ? "En cola (esperando Homelab)..." : "Homelab consultando RAG y generando respuesta..."
        }</span>`;
      } else if (row.status === "failed") {
        botBubble.innerHTML = `<span class="badge-status failed">Error</span><p>${escapeHtml(row.error || "Fallo inesperado")}</p>`;
      } else {
        const mdBody = document.createElement("div");
        mdBody.className = "md-body";
        mdBody.innerHTML = renderMarkdownSafe(row.response);
        botBubble.appendChild(mdBody);

        const meta = document.createElement("div");
        meta.className = "msg-meta";

        if (row.detail_mode === "summary") {
          const detailBtn = document.createElement("button");
          detailBtn.className = "btn secondary small";
          detailBtn.textContent = "Pedir más detalles";
          detailBtn.onclick = () =>
            sendPrompt(
              `Amplía con más detalle técnico, reglas de negocio y citas exactas tu respuesta anterior sobre: "${row.prompt.slice(0, 140)}"`,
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
        dlBtn.className = "btn ghost small";
        dlBtn.textContent = "Descargar .md";
        dlBtn.onclick = () => downloadMarkdown(`respuesta-${row.id.slice(0, 8)}.md`, row.response || "");
        meta.appendChild(dlBtn);

        botBubble.appendChild(meta);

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
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setRealtimeStatus("online", "Realtime activo");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setRealtimeStatus("error", "Reconectando...");
        }
      });
  }

  async function sendPrompt(promptText, modeOverride = null) {
    const clean = promptText.trim();
    if (!clean) return;
    if (!currentSessionId) {
      const autoTitle = clean.length > 42 ? `${clean.slice(0, 42)}...` : clean;
      const created = await createSession(autoTitle);
      if (!created) return;
    }
    const mode = modeOverride || currentMode;

    $("send-btn").disabled = true;
    const { error } = await sb.from("messages").insert({
      session_id: currentSessionId,
      user_id: currentUser.id,
      prompt: clean,
      detail_mode: mode,
      status: "pending",
    });
    $("send-btn").disabled = false;

    if (error) {
      alert(`No se pudo enviar el prompt: ${error.message}`);
      return;
    }
    $("prompt-input").value = "";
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

  $("prompt-form").addEventListener("submit", (e) => {
    e.preventDefault();
    sendPrompt($("prompt-input").value);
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
    if (await initClient()) await checkSessionAndEnter();
  })();
})();
