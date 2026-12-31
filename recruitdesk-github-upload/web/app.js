(() => {
  const docContent = document.getElementById("docContent");
  const jdText = document.getElementById("jdText");
  const jdLinesEl = document.getElementById("jdLines");
  const drawerEl = document.getElementById("reviewDrawer");
  const drawerBodyEl = document.getElementById("drawerBody");
  const drawerTitleEl = document.getElementById("drawerTitle");
  const allReviewedPill = document.getElementById("allReviewedPill");
  const matchDeltaBadge = document.getElementById("matchDeltaBadge");
  const toggleDrawerBtn = document.getElementById("toggleDrawerBtn");
  const jumpStatus = document.getElementById("jumpStatus");
  const aiStatus = document.getElementById("aiStatus");
  const step3Meta = document.getElementById("step3Meta");
  const modeBadgeEl = document.getElementById("modeBadge");
  const envBadgesEl = document.getElementById("envBadges");
  const workspaceUserNote = document.getElementById("workspaceUserNote");
  const tenureInfo = document.getElementById("tenureInfo");
  const topMatchPill = document.getElementById("topMatchPill");
  const topGapsPill = document.getElementById("topGapsPill");
  const promptBannerEl = document.getElementById("diagnosisPromptBanner");

  const APP_CONFIG = window.RECRUITDESK_CONFIG || {};
  const API_BASE = String(APP_CONFIG.API_BASE_URL || "").replace(/\/$/, "");
  const SUPABASE_URL = String(APP_CONFIG.SUPABASE_URL || "").trim();
  const SUPABASE_ANON_KEY = String(APP_CONFIG.SUPABASE_ANON_KEY || "").trim();
  const supabaseEnabled = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY && window.supabase?.createClient);
  const supabaseClient = supabaseEnabled ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

  const state = {
    runId: null,
    passNumber: 0,             // 0 = Idle (Ready to Start)
    passMode: "full",
    prevMatchPct: 0,
    matchPct: 0,
    remainingGaps: 0,
    hasCurrentDiagnosis: false,
    activeDiagnosisKey: null,  // hash(resumeText + "::" + jdText) of last explicit run
    indexedLines: [],
    gaps: [],
    patches: [],
    appliedChanges: new Map(), // line text -> "new" | "minor" (for Show Applied Highlights preview)
    appliedPatches: [],        // ordered approved patch history for in-place .DOCX XML patching
    docId: null,               // sidecar Document Vault ID (aliased as layoutId)
    layoutId: null,
    nodeMap: null,             // sidecar lineNumber -> { kind, refId, section }
    layoutSnapshot: null,
    centerCleanView: false,
    activeFilter: "all",       // all | new | minor | unapproved
    pendingPolish: null,
    lineToReqIds: new Map(),
    lineCycleIdx: new Map(),
    editingPatchId: null,
    debounceTimer: null,
    autoIterating: false,
    activeAbortController: null,
    progressTimerId: null,
    progressHiddenToCorner: false,
    progressStartMs: 0,
    lastRunOptions: null,
    suppressDiagModal: sessionStorage.getItem("recruitdesk_hide_diag_modal") === "true",
    authToken: localStorage.getItem("recruitdesk_supabase_jwt") || "",
    authUser: null,
  };

  function resolveApiUrl(path) {
    if (/^https?:\/\//i.test(path)) return path;
    return `${API_BASE}${path}`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function apiFetch(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.authToken) {
      headers.Authorization = `Bearer ${state.authToken}`;
    }
    if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(resolveApiUrl(path), { ...options, headers });
    const contentType = resp.headers.get("content-type") || "";
    const payload = contentType.includes("application/json") ? await resp.json() : await resp.text();
    return { ok: resp.ok, status: resp.status, data: payload };
  }

  function getDocBlocks() {
    return [...docContent.querySelectorAll("p, li, h1, h2, h3, h4")].filter(
      (node) => node.textContent.trim().length > 0
    );
  }

  function getResumeLines() {
    return getDocBlocks().map((b) => b.textContent.trim());
  }

  function getResumePlainText() {
    return getResumeLines().join("\n");
  }

  const ALLOWED_RICH_TAGS = new Set([
    "H1", "H2", "H3", "H4", "P", "UL", "OL", "LI",
    "STRONG", "B", "EM", "I", "U", "BR", "HR", "SPAN",
    "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "DIV",
  ]);

  function sanitizeRichHtml(rawHtml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(rawHtml || ""), "text/html");
    const walk = (node) => {
      [...node.childNodes].forEach((child) => {
        if (child.nodeType === 1) {
          if (!ALLOWED_RICH_TAGS.has(child.tagName)) {
            if (child.tagName === "SCRIPT" || child.tagName === "STYLE") {
              child.remove();
              return;
            }
            const frag = document.createDocumentFragment();
            while (child.firstChild) frag.appendChild(child.firstChild);
            child.replaceWith(frag);
            walk(node);
            return;
          }
          [...child.attributes].forEach((attr) => {
            const name = attr.name.toLowerCase();
            if ((child.tagName === "TD" || child.tagName === "TH") && (name === "colspan" || name === "rowspan")) {
              return;
            }
            child.removeAttribute(attr.name);
          });
          walk(child);
        }
      });
    };
    walk(doc.body);
    return doc.body.innerHTML;
  }

  function getHtmlSnapshot() {
    const clone = docContent.cloneNode(true);
    clone.querySelectorAll(".line-new, .line-minor, .line-gap, .line-missing, .line-match, .line-flash, .line-dimmed").forEach((n) => {
      n.classList.remove("line-new", "line-minor", "line-gap", "line-missing", "line-match", "line-flash", "line-dimmed");
      if (!n.className.trim()) n.removeAttribute("class");
    });
    clone.querySelectorAll("*").forEach((n) => {
      [...n.attributes].forEach((attr) => {
        if (attr.name.startsWith("data-")) n.removeAttribute(attr.name);
      });
    });
    clone.querySelectorAll(".page-divider").forEach((n) => n.remove());
    return sanitizeRichHtml(clone.innerHTML);
  }

  // Preserves original lineNumber / nodeRef indices during UI rendering & highlight toggling
  function assignLineIdsToDom() {
    const blocks = getDocBlocks();
    let seq = 0;
    blocks.forEach((b) => {
      if (b.dataset.inserted === "true") return;
      seq++;
      if (!b.dataset.lineId) b.dataset.lineId = `L${String(seq).padStart(3, "0")}`;
      if (!b.dataset.nodeId) b.dataset.nodeId = `N${String(seq).padStart(3, "0")}`;
      if (!b.dataset.lineNumber) b.dataset.lineNumber = String(seq);
      if (!b.dataset.lineIndex) b.dataset.lineIndex = String(seq - 1);
    });
    return blocks;
  }

  function renderResumeLines(lines, layoutSnapshot = null) {
    docContent.innerHTML = "";
    const blocks = layoutSnapshot?.blocks || [];

    if (blocks.length > 0) {
      let lastPage = 1;
      blocks.forEach((b, i) => {
        if (layoutSnapshot.source_type === "pdf" && b.page_number && b.page_number > lastPage) {
          lastPage = b.page_number;
          docContent.appendChild(el("div", "page-divider", `Page ${b.page_number}`));
        }
        let tag = "p";
        if (i === 0 || b.kind === "heading") tag = i === 0 ? "h1" : "h2";
        else if (b.kind === "list_item") tag = "li";

        const node = el(tag, "", b.text);
        node.dataset.lineId = `L${String(i + 1).padStart(3, "0")}`;
        node.dataset.nodeId = b.node_id || `N${String(i + 1).padStart(3, "0")}`;
        node.dataset.section = b.section || "";
        node.dataset.lineNumber = String(i + 1);
        docContent.appendChild(node);
      });
      return;
    }

    lines.forEach((lineObj, i) => {
      const text = typeof lineObj === "string" ? lineObj : lineObj.text;
      const section = typeof lineObj === "object" ? lineObj.section : "";
      const isHeading = typeof lineObj === "object" ? lineObj.is_heading : false;

      let tag = "p";
      if (i === 0) tag = "h1";
      else if (isHeading && section !== "header") tag = "h2";

      const node = el(tag, "", text);
      node.dataset.lineId = `L${String(i + 1).padStart(3, "0")}`;
      node.dataset.nodeId = `N${String(i + 1).padStart(3, "0")}`;
      node.dataset.section = section || "";
      node.dataset.lineNumber = String(i + 1);
      docContent.appendChild(node);
    });
  }

  function getPatchKind(patch) {
    const raw = patch.change_type || patch.kind || (patch.action === "insert_after" ? "new" : "minor");
    return raw === "new" || raw === "insert" ? "new" : "minor";
  }

  function computeDiagnosisKey(resumeText, jdVal) {
    const input = `${String(resumeText || "").trim()}::${String(jdVal || "").trim()}`;
    let hash = 2166136261;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `dk_${(hash >>> 0).toString(16)}`;
  }

  function getCurrentDiagnosisKey() {
    return computeDiagnosisKey(getResumePlainText(), jdText.value);
  }

  function isDiagnosisFresh() {
    return Boolean(state.hasCurrentDiagnosis && state.activeDiagnosisKey === getCurrentDiagnosisKey());
  }

  function setPromptBanner(text, mode = "") {
    if (!promptBannerEl) return;
    promptBannerEl.textContent = text;
    promptBannerEl.className = `prompt-banner${mode ? ` ${mode}` : ""}`;
    promptBannerEl.hidden = !text;
  }

  function updateDiagnosisGateUI(customMessage) {
    const fresh = isDiagnosisFresh();
    const stale = state.hasCurrentDiagnosis && !fresh;

    ["runNewGapsBtn", "runMinorEditsBtn", "nextPassBtn", "autoIterateRunBtn", "forceRerunBtn"].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = !fresh;
    });

    if (stale) {
      topGapsPill.className = "metric-pill stale";
      topGapsPill.textContent = "Stale JD / Resume Changed";
      setPromptBanner("Stale JD / Resume Changed — Click Start Diagnosis before approving or running follow-up passes.", "stale");
      step3Meta.textContent = "Stale JD / Resume Changed — Click Start Diagnosis";
    } else if (!state.hasCurrentDiagnosis) {
      topGapsPill.className = "metric-pill warn";
      topGapsPill.textContent = "Idle (Ready to Start)";
      setPromptBanner(
        customMessage || "Idle (Ready to Start) — Load or paste Resume & JD, then click Start Diagnosis.",
        customMessage ? "ready" : ""
      );
    } else {
      topGapsPill.className = "metric-pill warn";
      topGapsPill.textContent = `Remaining Gaps: ${state.remainingGaps}`;
      setPromptBanner("", "");
    }
  }

  function resetDiagnosisState(bannerMessage) {
    state.runId = null;
    state.passNumber = 0;
    state.prevMatchPct = 0;
    state.matchPct = 0;
    state.remainingGaps = 0;
    state.hasCurrentDiagnosis = false;
    state.activeDiagnosisKey = null;
    state.indexedLines = [];
    state.gaps = [];
    state.patches = [];
    state.editingPatchId = null;
    clearHighlights();
    jdLinesEl.innerHTML = "";
    jdLinesEl.appendChild(el("div", "small-note", bannerMessage || "Click Start Diagnosis to begin Pass 1."));
    step3Meta.textContent = "Idle (Ready to Start)";
    aiStatus.textContent = "Ready — Click Start Diagnosis";
    updateStepperAndMetrics();
    renderDrawer();
    setDrawerMinimized(true);
    updateDiagnosisGateUI(bannerMessage);
  }

  function updateStepperAndMetrics() {
    document.querySelectorAll("#passStepper .pass-step").forEach((stepEl) => {
      const num = parseInt(stepEl.dataset.pass, 10);
      stepEl.classList.remove("active", "done");
      if (state.passNumber === 0) return;
      if (num < state.passNumber || state.matchPct >= 100) {
        stepEl.classList.add("done");
      } else if (num === state.passNumber) {
        stepEl.classList.add("active");
      }
    });

    topMatchPill.textContent = `Match: ${state.matchPct}%`;
    document.getElementById("matchPct").textContent = `${state.matchPct}%`;
    document.getElementById("matchFill").style.width = `${state.matchPct}%`;

    const delta = state.matchPct - state.prevMatchPct;
    const deltaText = delta > 0 ? ` (+${delta}%)` : delta < 0 ? ` (${delta}%)` : "";
    matchDeltaBadge.textContent = state.passNumber === 0 ? "Idle (Ready to Start)" : `Match: ${state.matchPct}%${deltaText}`;
    updateDiagnosisGateUI();
  }

  function clearHighlights() {
    docContent.querySelectorAll(".line-new, .line-minor, .line-gap, .line-missing, .line-match, .line-flash, .line-dimmed").forEach((n) => {
      n.classList.remove("line-new", "line-minor", "line-gap", "line-missing", "line-match", "line-flash", "line-dimmed");
      delete n.dataset.changeKind;
      delete n.dataset.patchStatus;
    });
    state.lineToReqIds.clear();
  }

  function applyFilterVisuals() {
    const filter = state.activeFilter;
    getDocBlocks().forEach((b) => {
      if (filter === "all") {
        b.classList.remove("line-dimmed");
        return;
      }
      const kind = b.dataset.changeKind || "";
      const pStatus = b.dataset.patchStatus || "";
      const show =
        (filter === "new" && kind === "new") ||
        (filter === "minor" && kind === "minor") ||
        (filter === "unapproved" && pStatus === "pending");
      b.classList.toggle("line-dimmed", !show);
    });
  }

  function flashSync(reqId, lineEl, message) {
    docContent.querySelectorAll(".line-flash").forEach((n) => n.classList.remove("line-flash"));
    jdLinesEl.querySelectorAll(".flash").forEach((n) => n.classList.remove("flash"));

    if (reqId) {
      const card = jdLinesEl.querySelector(`.jd-card[data-req-id="${CSS.escape(reqId)}"]`);
      if (card) {
        card.classList.add("flash");
        card.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
    if (lineEl) {
      lineEl.classList.add("line-flash");
      lineEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    jumpStatus.textContent = message || "";
  }

  function renderGapsAndSync() {
    clearHighlights();
    const blocks = assignLineIdsToDom();
    const byLineNumber = new Map(blocks.map((b, i) => [i + 1, b]));
    jdLinesEl.innerHTML = "";

    // Mark lines from patches first (standardized light red = NEW, light yellow = TWEAK/YEAR)
    state.patches.forEach((p) => {
      const targetNum = p.target_line || p.line_number;
      const targetEl = byLineNumber.get(targetNum);
      if (!targetEl) return;
      const kind = getPatchKind(p);
      if (kind === "new") {
        targetEl.classList.remove("line-minor", "line-match");
        targetEl.classList.add("line-new");
        targetEl.dataset.changeKind = "new";
      } else if (!targetEl.classList.contains("line-new")) {
        targetEl.classList.remove("line-match");
        targetEl.classList.add("line-minor");
        targetEl.dataset.changeKind = "minor";
      }
      if (p.status === "pending") targetEl.dataset.patchStatus = "pending";
    });

    if (!state.gaps.length) {
      jdLinesEl.appendChild(el("div", "small-note", "Paste or drop a JD and run alignment to see gap sync."));
      applyFilterVisuals();
      return;
    }

    state.gaps.forEach((gap) => {
      const targetNum = gap.target_line_number || gap.target_line;
      const targetEl = targetNum ? byLineNumber.get(targetNum) : null;
      if (targetEl) {
        const list = state.lineToReqIds.get(targetEl.dataset.lineId) || [];
        list.push(gap.req_id);
        state.lineToReqIds.set(targetEl.dataset.lineId, list);

        if (gap.status === "matched" && !targetEl.dataset.changeKind) {
          targetEl.classList.add("line-match");
        } else if (gap.status === "missing" && !targetEl.dataset.changeKind) {
          targetEl.classList.add("line-new");
          targetEl.dataset.changeKind = "new";
        } else if (gap.status === "gap" && !targetEl.dataset.changeKind) {
          targetEl.classList.add("line-minor");
          targetEl.dataset.changeKind = "minor";
        }
      }

      const card = el("div", `jd-card ${gap.status}`);
      card.dataset.reqId = gap.req_id;
      const tag = el("div", "jd-tag", gap.tag || gap.status);
      const body = el("div", "", gap.req_text || gap.jd_requirement);
      const note = el("div", "small-note", gap.reason || "");
      note.style.marginTop = "2px";

      card.append(tag, body, note);
      card.addEventListener("click", () => {
        flashSync(gap.req_id, targetEl, `${gap.tag || gap.status}${targetNum ? ` · Line ${targetNum}` : ""}`);
      });
      jdLinesEl.appendChild(card);
    });

    applyFilterVisuals();
  }

  function renderHighlightedAfter(beforeText, afterText, kind) {
    const container = el("span");
    const beforeWords = new Set(String(beforeText || "").toLowerCase().split(/\s+/).filter(Boolean));
    const cls = kind === "new" ? "tok-added" : "tok-changed";
    String(afterText || "").split(/(\s+)/).forEach((token) => {
      if (!token.trim()) {
        container.appendChild(document.createTextNode(token));
      } else if (!beforeWords.has(token.toLowerCase())) {
        container.appendChild(el("span", cls, token));
      } else {
        container.appendChild(document.createTextNode(token));
      }
    });
    return container;
  }

  function applyPatchToDom(patch) {
    const blocks = assignLineIdsToDom();
    const targetNum = patch.target_line || patch.line_number || 1;
    const target = blocks[targetNum - 1] || blocks[blocks.length - 1];
    const proposedText = patch.after_text ?? patch.proposed_text ?? patch.after ?? "";
    const origText = patch.before_text ?? patch.original_text ?? patch.before ?? "";
    const action = patch.action || "replace";
    const kind = getPatchKind(patch);

    if (target) {
      if (action === "insert_after") {
        const newTag = target.tagName.toLowerCase() === "li" ? "li" : "p";
        const inserted = el(newTag, kind === "new" ? "line-new" : "line-minor", proposedText);
        inserted.dataset.changeKind = kind;
        inserted.dataset.inserted = "true";
        target.insertAdjacentElement("afterend", inserted);
        state.appliedChanges.set(proposedText.trim(), kind);
        flashSync(patch.req_id, inserted, `Inserted after Line ${targetNum}`);
      } else if (action === "append" && !proposedText.toLowerCase().startsWith(origText.toLowerCase().slice(0, 12))) {
        const base = target.textContent.trim().replace(/[.;]+$/, "");
        const nextText = `${base}, ${proposedText}`;
        target.textContent = nextText;
        target.dataset.changeKind = kind;
        state.appliedChanges.set(nextText.trim(), kind);
        flashSync(patch.req_id, target, `Appended to Line ${targetNum}`);
      } else {
        target.textContent = proposedText;
        target.dataset.changeKind = kind;
        state.appliedChanges.set(proposedText.trim(), kind);
        flashSync(patch.req_id, target, `Updated Line ${targetNum}`);
      }
    }
    state.appliedPatches.push({
      docId: patch.docId || state.docId,
      nodeRef: patch.nodeRef || (state.nodeMap && state.nodeMap[targetNum]) || null,
      node_id: patch.node_id || (target && target.dataset.nodeId) || `N${String(targetNum).padStart(3, "0")}`,
      target_line: targetNum,
      action,
      before_text: origText,
      after_text: proposedText,
      change_type: kind,
    });
    patch.status = "applied";
  }

  function openDiagnosisModal({ statusLabel, badgeClass, reason, beforePct, afterPct, patches, remainingGaps }) {
    if (state.suppressDiagModal) return;
    const modal = document.getElementById("diagnosisModal");
    const badge = document.getElementById("diagStatusBadge");
    badge.textContent = statusLabel;
    badge.className = `badge ${badgeClass}`;

    document.getElementById("diagReasonText").textContent = reason || "";
    document.getElementById("diagMatchDelta").textContent = `${beforePct}% → ${afterPct}%`;
    const newCount = (patches || []).filter((p) => getPatchKind(p) === "new").length;
    const minorCount = (patches || []).filter((p) => getPatchKind(p) === "minor").length;
    document.getElementById("diagNewCount").textContent = String(newCount);
    document.getElementById("diagMinorCount").textContent = String(minorCount);
    document.getElementById("diagGapsCount").textContent = String(remainingGaps ?? 0);
    document.getElementById("suppressDiagModalChk").checked = state.suppressDiagModal;

    modal.hidden = false;
    document.getElementById("diagnosisDialogCard").focus();
  }

  function closeDiagnosisModal() {
    document.getElementById("diagnosisModal").hidden = true;
  }

  function setProgStep(num, status, label) {
    const row = document.getElementById(`progStep${num}`);
    const badge = document.getElementById(`progStep${num}Badge`);
    if (!row || !badge) return;
    row.className = `prog-row${status === "pending" ? "" : ` is-${status}`}`;
    badge.textContent = label || (status.charAt(0).toUpperCase() + status.slice(1));
    badge.className = `badge ${
      status === "done" ? "ok" : status === "running" || status === "fallback" ? "warn" : status === "error" ? "danger" : ""
    }`;
  }

  function stopProgressTimer() {
    if (state.progressTimerId) {
      clearInterval(state.progressTimerId);
      state.progressTimerId = null;
    }
  }

  function openProgressModal(passNumber, passMode) {
    state.progressHiddenToCorner = false;
    state.progressStartMs = Date.now();
    document.getElementById("progPassBadge").textContent = `Pass ${passNumber} of 4`;
    document.getElementById("progHeadline").textContent = "Step 1/3 — Indexing Resume";
    document.getElementById("progDetail").textContent = `Mode: ${passMode.replace("_", " ")} · Starting server-side analysis…`;
    document.getElementById("progTimer").textContent = "0s";
    const bar = document.getElementById("progBarFill");
    bar.className = "prog-bar-fill running";
    bar.style.width = "14%";

    setProgStep(1, "running", "Running");
    setProgStep(2, "pending", "Pending");
    setProgStep(3, "pending", "Pending");

    document.getElementById("progErrorBox").hidden = true;
    document.getElementById("progRetryBtn").hidden = true;
    document.getElementById("progCloseErrBtn").hidden = true;
    document.getElementById("progCancelBtn").hidden = false;
    document.getElementById("progHideBtn").hidden = false;

    document.getElementById("diagnosisProgressModal").hidden = false;
    document.getElementById("diagnosisProgressCard").focus();

    stopProgressTimer();
    state.progressTimerId = setInterval(() => {
      const secs = Math.floor((Date.now() - state.progressStartMs) / 1000);
      document.getElementById("progTimer").textContent = `${secs}s`;
    }, 500);
  }

  function showProgressError(stepNum, message) {
    stopProgressTimer();
    setProgStep(stepNum, "error", "Error");
    const bar = document.getElementById("progBarFill");
    bar.className = "prog-bar-fill error";
    document.getElementById("progHeadline").textContent = `Step ${stepNum}/3 Failed`;
    document.getElementById("progDetail").textContent = "Review error details below or retry.";
    const box = document.getElementById("progErrorBox");
    box.textContent = message;
    box.hidden = false;
    document.getElementById("progRetryBtn").hidden = false;
    document.getElementById("progCloseErrBtn").hidden = false;
    document.getElementById("progCancelBtn").hidden = true;
    document.getElementById("diagnosisProgressModal").hidden = false;
  }

  function closeProgressModal() {
    stopProgressTimer();
    document.getElementById("diagnosisProgressModal").hidden = true;
  }

  function setDrawerMinimized(minimized) {
    drawerEl.classList.toggle("minimized", minimized);
    toggleDrawerBtn.textContent = minimized ? "▲" : "_";
  }

  function renderDrawer() {
    const pendingCount = state.patches.filter((p) => p.status === "pending").length;
    drawerTitleEl.textContent = `Changes & Approvals (${pendingCount} pending)`;
    allReviewedPill.hidden = !(state.patches.length > 0 && pendingCount === 0);

    const filter = state.activeFilter;
    const visiblePatches = state.patches.filter((p) => {
      const kind = getPatchKind(p);
      if (filter === "new") return kind === "new";
      if (filter === "minor") return kind === "minor";
      if (filter === "unapproved") return p.status === "pending";
      return true;
    });

    drawerBodyEl.innerHTML = "";
    if (!visiblePatches.length) {
      drawerBodyEl.appendChild(
        el(
          "div",
          "small-note",
          state.patches.length
            ? "No patches match the selected highlight filter."
            : "No pending patches. Click Add Missing / New Gaps or Tweak Existing Lines to run a pass."
        )
      );
      return;
    }

    visiblePatches.forEach((patch) => {
      const kind = getPatchKind(patch);
      const targetLineNum = patch.target_line || patch.line_number || 1;
      const beforeText = patch.before_text ?? patch.original_text ?? patch.before ?? "";
      const afterText = patch.after_text ?? patch.proposed_text ?? patch.after ?? "";
      const warningText = patch.warning || (patch.warnings?.length ? patch.warnings.join(" ") : null);
      const isReviewed = patch.status === "applied" || patch.status === "rejected";

      const card = el("div", `diff-card is-${kind}${isReviewed ? " reviewed" : ""}`);

      const head = el("div", "diff-card-head");
      const headLeft = el("div", "badge-row");
      headLeft.appendChild(el("span", `badge ${kind === "new" ? "new-tag" : "minor-tag"}`, kind === "new" ? "NEW" : "TWEAK / YEAR"));
      headLeft.appendChild(el("span", "badge", `Line ${targetLineNum} · ${(patch.action || "replace").replace("_", " ")}`));
      if (patch.status === "applied") headLeft.appendChild(el("span", "badge ok", "Approved ✓"));
      if (patch.status === "rejected") headLeft.appendChild(el("span", "badge", "Rejected"));
      head.appendChild(headLeft);

      const ruleLine = el("div", "small-note", `${patch.jd_requirement ? `JD: ${patch.jd_requirement} — ` : ""}${patch.reason || ""}`);

      const grid = el("div", "diff-grid");
      const beforePane = el("div", "diff-pane");
      beforePane.append(el("strong", "", patch.action === "insert_after" ? "Anchor Line" : "Before"), document.createTextNode(beforeText));

      const afterPane = el("div", `diff-pane after-${kind}`);
      afterPane.appendChild(el("strong", "", patch.action === "insert_after" ? "Insert New Line" : "After"));

      if (state.editingPatchId === patch.id) {
        const editArea = el("textarea", "inline-edit-area");
        editArea.value = afterText;
        editArea.addEventListener("input", () => {
          patch.after_text = editArea.value;
          patch.proposed_text = editArea.value;
          patch.after = editArea.value;
        });
        afterPane.appendChild(editArea);
      } else {
        afterPane.appendChild(renderHighlightedAfter(beforeText, afterText, kind));
      }

      grid.append(beforePane, afterPane);
      card.append(head, ruleLine, grid);

      if (warningText) {
        card.appendChild(el("div", "badge warn", warningText));
      }

      if (!isReviewed) {
        const actions = el("div", "diff-actions");
        const approveBtn = el("button", "btn btn-sage btn-xs", "Approve");
        approveBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (!isDiagnosisFresh()) {
            aiStatus.textContent = "Stale JD / Resume Changed — Click Start Diagnosis before approving patches.";
            updateDiagnosisGateUI();
            return;
          }
          state.editingPatchId = null;
          applyPatchToDom(patch);
          // Re-anchor active key after legitimate in-run approval so subsequent edits stay fresh
          state.activeDiagnosisKey = getCurrentDiagnosisKey();
          renderGapsAndSync();
          renderDrawer();
          if (state.patches.every((p) => p.status !== "pending")) {
            setDrawerMinimized(true);
          }
        });

        const rejectBtn = el("button", "btn btn-xs", "Reject");
        rejectBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.editingPatchId = null;
          patch.status = "rejected";
          renderGapsAndSync();
          renderDrawer();
          if (state.patches.every((p) => p.status !== "pending")) {
            setDrawerMinimized(true);
          }
        });

        const editBtn = el("button", "btn btn-xs", state.editingPatchId === patch.id ? "Done Editing" : "Edit Inline");
        editBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.editingPatchId = state.editingPatchId === patch.id ? null : patch.id;
          renderDrawer();
        });

        actions.append(approveBtn, rejectBtn, editBtn);
        card.appendChild(actions);
      }

      card.addEventListener("click", () => {
        const blocks = assignLineIdsToDom();
        flashSync(patch.req_id, blocks[targetLineNum - 1], `Line ${targetLineNum}`);
      });

      drawerBodyEl.appendChild(card);
    });
  }

  // Clicking a resume line cycles through linked JD cards
  docContent.addEventListener("click", (e) => {
    const line = e.target.closest("p, li, h1, h2, h3, h4");
    if (!line || !line.dataset.lineId) return;
    const reqIds = state.lineToReqIds.get(line.dataset.lineId);
    if (!reqIds || !reqIds.length) return;

    const current = state.lineCycleIdx.get(line.dataset.lineId) || 0;
    const reqId = reqIds[current % reqIds.length];
    state.lineCycleIdx.set(line.dataset.lineId, current + 1);
    flashSync(reqId, line, reqIds.length > 1 ? `Linked JD (${(current % reqIds.length) + 1}/${reqIds.length})` : "Linked JD rule");
  });

  async function runAlignment({ passMode = "full", forceRefresh = false, advancePass = false, silentModal = false, isExplicitStart = false } = {}) {
    const lines = getResumeLines();
    const jd = jdText.value.trim();

    if (!lines.length) {
      aiStatus.textContent = "Upload or enter a resume first.";
      return null;
    }

    if (state.activeAbortController) {
      state.activeAbortController.abort();
      state.activeAbortController = null;
    }

    if (isExplicitStart || passMode === "full") {
      state.passNumber = 1;
    } else if (advancePass) {
      state.passNumber = Math.min(4, (state.passNumber || 1) + 1);
    } else if (state.passNumber === 0) {
      state.passNumber = 1;
    }

    const beforePct = state.matchPct;
    state.passMode = passMode;
    state.lastRunOptions = { passMode, forceRefresh, advancePass, silentModal, isExplicitStart };
    updateStepperAndMetrics();

    if (!jd) {
      state.gaps = [];
      state.patches = [];
      state.matchPct = 0;
      state.remainingGaps = 0;
      updateStepperAndMetrics();
      renderGapsAndSync();
      renderDrawer();
      aiStatus.textContent = "Add a Job Description first, then click Start Diagnosis.";
      setPromptBanner("Add a Job Description first, then click Start Diagnosis.", "ready");
      return null;
    }

    const abortController = new AbortController();
    state.activeAbortController = abortController;
    const signal = abortController.signal;
    let currentStepNum = 1;

    openProgressModal(state.passNumber, passMode);

    try {
      if (!state.runId || passMode === "full") {
        currentStepNum = 1;
        aiStatus.textContent = "Step 1/3: Indexing resume…";
        const idxRes = await apiFetch("/api/ai/index-resume", {
          method: "POST",
          signal,
          body: JSON.stringify({ lines, htmlSnapshot: getHtmlSnapshot() }),
        });
        if (!idxRes.ok) throw new Error(idxRes.data.error || "Step 1 failed.");
        state.runId = idxRes.data.run_id;
        state.indexedLines = idxRes.data.lines || [];
        tenureInfo.textContent = idxRes.data.merged_tenure_years
          ? `Merged tenure: ${idxRes.data.merged_tenure_years} yrs`
          : "";

        const s1Step = idxRes.data.token_usage?.steps?.slice(-1)[0];
        const s1Fallback = idxRes.data.engine !== "gemini" || Boolean(s1Step?.fallback_used);
        setProgStep(1, s1Fallback ? "fallback" : "done", s1Fallback ? "Fallback" : "Done");
        if (s1Fallback && s1Step?.model) {
          document.getElementById("progDetail").textContent = `Fallback model used: ${s1Step.model}`;
        }
      } else {
        setProgStep(1, "done", "Cached");
      }

      currentStepNum = 2;
      document.getElementById("progBarFill").style.width = "48%";
      document.getElementById("progHeadline").textContent = "Step 2/3 — Parsing JD";
      document.getElementById("progDetail").textContent = "Extracting required skills, years, and certifications…";
      setProgStep(2, "running", "Running");
      aiStatus.textContent = "Step 2/3: Parsing JD…";

      const jdRes = await apiFetch("/api/ai/parse-jd", {
        method: "POST",
        signal,
        body: JSON.stringify({ run_id: state.runId, jd_text: jd }),
      });
      if (!jdRes.ok) throw new Error(jdRes.data.error || "Step 2 failed.");

      const s2Step = jdRes.data.token_usage?.steps?.slice(-1)[0];
      const s2Fallback = jdRes.data.engine !== "gemini" || Boolean(s2Step?.fallback_used);
      setProgStep(2, s2Fallback ? "fallback" : "done", s2Fallback ? "Fallback" : "Done");
      if (s2Fallback && s2Step?.model) {
        document.getElementById("progDetail").textContent = `Step 2 fallback model used: ${s2Step.model}`;
      }

      currentStepNum = 3;
      document.getElementById("progBarFill").style.width = "78%";
      document.getElementById("progHeadline").textContent = "Step 3/3 — Reconciling Gaps";
      document.getElementById("progDetail").textContent = `Building ${passMode.replace("_", " ")} draft patches for review…`;
      setProgStep(3, "running", "Running");
      aiStatus.textContent = `Pass ${state.passNumber} (${passMode.replace("_", " ")}): Generating diffs…`;

      const recRes = await apiFetch("/api/ai/reconcile-gap", {
        method: "POST",
        signal,
        body: JSON.stringify({
          run_id: state.runId,
          docId: state.docId,
          nodeMap: state.nodeMap,
          htmlSnapshot: getHtmlSnapshot(),
          forceRefresh,
          passMode,
          passNumber: state.passNumber,
          currentResumeLines: lines,
        }),
      });
      if (!recRes.ok) throw new Error(recRes.data.error || "Step 3 failed.");

      const s3Status = recRes.data.step3_status || "Fallback";
      const s3Last = recRes.data.token_usage?.steps?.slice(-1)[0];
      const s3UsedFallback = s3Status === "Fallback" || Boolean(s3Last?.fallback_used);
      document.getElementById("progBarFill").style.width = "100%";
      setProgStep(3, s3UsedFallback ? "fallback" : "done", s3UsedFallback ? "Fallback" : "Done");

      state.prevMatchPct = beforePct;
      state.runId = recRes.data.run_id;
      state.gaps = recRes.data.gaps || [];
      state.patches = recRes.data.patches || [];
      state.matchPct = recRes.data.match_percent ?? recRes.data.match_pct ?? 0;
      state.remainingGaps = recRes.data.remaining_gaps ?? state.gaps.filter((g) => g.status !== "matched").length;
      state.hasCurrentDiagnosis = true;
      state.activeDiagnosisKey = getCurrentDiagnosisKey();

      step3Meta.textContent = `Step 3: ${s3Status} · Pass ${state.passNumber} (${passMode})${recRes.data.step3_error ? ` · ${recRes.data.step3_error}` : ""}`;
      aiStatus.textContent = `Pass ${state.passNumber}: ${state.matchPct}% match · ${state.patches.length} patch(es) (${s3Status})`;

      updateStepperAndMetrics();
      renderGapsAndSync();
      renderDrawer();
      if (state.patches.length > 0) {
        setDrawerMinimized(false);
      }

      closeProgressModal();
      if (!silentModal) {
        const isFallback = s3Status === "Fallback";
        openDiagnosisModal({
          statusLabel: s3Status === "OK" ? "Completed" : isFallback ? "Fallback Used" : s3Status,
          badgeClass: s3Status === "OK" ? "ok" : "warn",
          reason:
            recRes.data.step3_error ||
            (s3Last?.fallback_used && s3Last?.model ? `Fallback model used: ${s3Last.model}` : "") ||
            `Pass ${state.passNumber} (${passMode.replace("_", " ")}) analyzed ${state.gaps.length} JD requirements.`,
          beforePct,
          afterPct: state.matchPct,
          patches: state.patches,
          remainingGaps: state.remainingGaps,
        });
      }
      return recRes.data;
    } catch (err) {
      if (err.name === "AbortError") {
        closeProgressModal();
        aiStatus.textContent = "Diagnosis cancelled.";
        setPromptBanner("Diagnosis cancelled — Click Start Diagnosis to run again.", "ready");
        return null;
      }
      step3Meta.textContent = `Step ${currentStepNum}: Error: ${err.message}`;
      aiStatus.textContent = `Error: ${err.message}`;
      showProgressError(currentStepNum, err.message);
      return null;
    } finally {
      if (state.activeAbortController === abortController) {
        state.activeAbortController = null;
      }
      stopProgressTimer();
    }
  }

  async function nextPassApproveAndRecheck() {
    let appliedAny = false;
    state.patches.forEach((p) => {
      if (p.status === "pending") {
        applyPatchToDom(p);
        appliedAny = true;
      }
    });
    if (appliedAny) renderDrawer();
    const nextMode = state.passNumber === 1 ? "new_gaps" : "minor_edits";
    return await runAlignment({ passMode: nextMode, forceRefresh: true, advancePass: true });
  }

  async function runAutoIterate() {
    if (state.autoIterating) return;
    state.autoIterating = true;
    const btn = document.getElementById("autoIterateRunBtn");
    btn.disabled = true;
    try {
      for (let i = state.passNumber; i <= 4; i++) {
        if (state.matchPct >= 100) break;
        const mode = i === 1 ? "full" : i === 2 ? "new_gaps" : "minor_edits";
        const res = await runAlignment({ passMode: mode, forceRefresh: true, advancePass: i > 1 });
        if (!res || !res.patches?.length) break;
        if (state.matchPct >= 100) break;
        res.patches.forEach((p) => {
          if (p.status === "pending") applyPatchToDom(p);
        });
        renderDrawer();
      }
      await runAlignment({ passMode: "full", forceRefresh: true, advancePass: false });
      aiStatus.textContent = `Auto-iterate finished at ${state.matchPct}% match (${state.remainingGaps} gap(s) left).`;
    } finally {
      state.autoIterating = false;
      btn.disabled = false;
    }
  }

  function renderPreviewModal(showHighlights = false) {
    const previewDoc = document.getElementById("previewDoc");
    previewDoc.innerHTML = "";
    previewDoc.classList.toggle("show-highlights", showHighlights);

    // Clone rich DOM (preserves <b>, <i>, <u>, <ul>/<ol>, <table>, punctuation)
    const richClone = docContent.cloneNode(true);
    let newCount = 0;
    let minorCount = 0;
    richClone.querySelectorAll("p, li, h1, h2, h3, h4, tr").forEach((b) => {
      const text = b.textContent.trim();
      const kind = state.appliedChanges.get(text) || b.dataset.changeKind;
      b.classList.remove("line-new", "line-minor", "line-gap", "line-missing", "line-match", "line-flash", "line-dimmed");
      if (kind === "new") {
        b.classList.add("pv-new");
        newCount++;
      } else if (kind === "minor") {
        b.classList.add("pv-minor");
        minorCount++;
      }
      [...b.attributes].forEach((attr) => {
        if (attr.name.startsWith("data-")) b.removeAttribute(attr.name);
      });
    });
    previewDoc.innerHTML = richClone.innerHTML;

    const blocks = getDocBlocks();
    document.getElementById("previewStats").textContent =
      `${blocks.length} blocks · Match: ${state.matchPct}% · Applied tags: ${newCount} new, ${minorCount} minor`;
    document.getElementById("previewCleanBtn").classList.toggle("btn-sage", !showHighlights);
    document.getElementById("previewHighlightsBtn").classList.toggle("btn-sage", showHighlights);
    document.getElementById("previewModal").hidden = false;
  }

  async function polishSelectedLine() {
    const sel = window.getSelection();
    const anchorNode = sel?.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel?.anchorNode;
    const lineEl = anchorNode?.closest?.("p, li, h1, h2, h3, h4");
    if (!lineEl || !docContent.contains(lineEl)) {
      aiStatus.textContent = "Click inside a Resume line first.";
      return;
    }
    if (!state.runId) {
      await runAlignment({ passMode: "full" });
      if (!state.runId) return;
    }
    const lineId = lineEl.dataset.lineId;
    try {
      aiStatus.textContent = `Polishing ${lineId}…`;
      const res = await apiFetch("/api/ai/polish-line", {
        method: "POST",
        body: JSON.stringify({
          run_id: state.runId,
          line_id: lineId,
          line_text: lineEl.textContent.trim(),
          jd_context: jdText.value.slice(0, 1200),
        }),
      });
      if (!res.ok) throw new Error(res.data.error || "Polish failed.");

      state.pendingPolish = { lineEl, after: res.data.after, warning: res.data.warning };
      document.getElementById("polishMeta").textContent =
        `Line ${res.data.line_id} · Window: ${res.data.start_year ?? "—"}–${res.data.end_year ?? "present"} · Engine: ${res.data.engine}`;
      document.getElementById("polishBefore").textContent = res.data.before;
      document.getElementById("polishAfter").textContent = res.data.after;

      const warnContainer = document.getElementById("polishWarnings");
      warnContainer.innerHTML = "";
      if (res.data.timeline_safe) {
        warnContainer.appendChild(el("span", "badge ok", "No Timeline Flags ✓"));
      } else {
        (res.data.warnings || [res.data.warning]).filter(Boolean).forEach((w) => warnContainer.appendChild(el("span", "badge warn", w)));
      }
      document.getElementById("applyPolishBtn").disabled = false;
      document.getElementById("polishModal").hidden = false;
      aiStatus.textContent = "Review polished line.";
    } catch (err) {
      aiStatus.textContent = `Error: ${err.message}`;
    }
  }

  async function refreshWorkspaceStatus() {
    try {
      const res = await apiFetch("/api/wallet");
      if (!res.ok) {
        workspaceUserNote.textContent = res.data.error || "Sign in required.";
        return;
      }
      modeBadgeEl.textContent = res.data.billing_disabled || res.data.trial_mode ? "Trial / Dev Mode" : "Billing Active";
      modeBadgeEl.className = `badge ${res.data.billing_disabled || res.data.trial_mode ? "ok" : "warn"}`;
      workspaceUserNote.textContent = `${res.data.email} · ${res.data.role}`;
      envBadgesEl.innerHTML = "";
      envBadgesEl.appendChild(el("span", `badge ${res.data.db_mode === "postgres" ? "ok" : "warn"}`, `DB: ${res.data.db_mode}`));
      envBadgesEl.appendChild(el("span", `badge ${res.data.auth_mode === "supabase" ? "ok" : "warn"}`, res.data.auth_mode === "supabase" ? "Auth: Supabase" : "Auth: Dev"));
      envBadgesEl.appendChild(
        el("span", `badge ${res.data.gemini_configured ? "ok" : "warn"}`, res.data.gemini_configured ? `Gemini: ${res.data.gemini_model_primary}` : "Gemini: Fallback")
      );
    } catch (err) {
      workspaceUserNote.textContent = `Status error: ${err.message}`;
    }
  }

  async function commitExport(format) {
    const editedResumeLines = getResumeLines();
    const editedResumeText = editedResumeLines.join("\n");
    const htmlSnapshot = getHtmlSnapshot();
    const exportId = crypto.randomUUID();
    try {
      aiStatus.textContent = `Preparing clean ${format.toUpperCase()} export…`;
      const res = await apiFetch("/api/exports/commit", {
        method: "POST",
        body: JSON.stringify({
          export_id: exportId,
          run_id: state.runId,
          docId: state.docId,
          layout_id: state.layoutId,
          format,
          htmlSnapshot,
          editedResumeText,
          editedResumeLines,
          appliedPatches: state.appliedPatches,
          plain_text: editedResumeText,
        }),
      });
      if (!res.ok) {
        aiStatus.textContent = `Export failed: ${res.data.error || res.status}`;
        return;
      }
      aiStatus.textContent = `${format.toUpperCase()} downloaded — ${res.data.layout_note || "clean final"}`;
      const a = document.createElement("a");
      a.href = resolveApiUrl(res.data.download_url);
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      aiStatus.textContent = `Export error: ${err.message}`;
    }
  }

  async function uploadAndParseFile(file, target) {
    const formData = new FormData();
    formData.append("file", file);
    try {
      aiStatus.textContent = `Parsing ${file.name}…`;
      const res = await apiFetch("/api/ai/parse-file", { method: "POST", body: formData });
      if (!res.ok) throw new Error(res.data.error || "File parsing failed.");
      if (target === "resume") {
        state.appliedChanges.clear();
        state.appliedPatches = [];
        state.docId = res.data.docId || res.data.layout_id || null;
        state.layoutId = state.docId;
        state.nodeMap = res.data.nodeMap || null;
        state.layoutSnapshot = res.data.layoutSnapshot || null;

        // Word-Faithful Mammoth HTML upload into CSS-countered #docContent (keeps <b>, <i>, <u>, <ul>, <table>)
        let richHtmlLoaded = false;
        if (file.name.toLowerCase().endsWith(".docx") && window.mammoth?.convertToHtml) {
          try {
            const buf = await file.arrayBuffer();
            const conv = await window.mammoth.convertToHtml({ arrayBuffer: buf });
            if (conv?.value) {
              docContent.innerHTML = sanitizeRichHtml(conv.value);
              assignLineIdsToDom();
              richHtmlLoaded = true;
            }
          } catch {
            richHtmlLoaded = false;
          }
        }
        if (!richHtmlLoaded && state.layoutSnapshot?.html_preview) {
          docContent.innerHTML = sanitizeRichHtml(state.layoutSnapshot.html_preview);
          assignLineIdsToDom();
          richHtmlLoaded = true;
        }
        if (!richHtmlLoaded) {
          renderResumeLines(res.data.lines || [], state.layoutSnapshot);
        }

        // Explicit Start Diagnosis gate: do NOT auto-run diagnosis on resume upload
        resetDiagnosisState("New resume loaded. Paste/upload JD and click Start Diagnosis.");
      } else {
        jdText.value = (res.data.lines || []).join("\n");
        updateDiagnosisGateUI("JD loaded. Click Start Diagnosis to analyze.");
      }
    } catch (err) {
      aiStatus.textContent = `Upload error: ${err.message}`;
    }
  }

  function wireDropZone(zoneId, inputId, target) {
    const zone = document.getElementById(zoneId);
    const input = document.getElementById(inputId);
    zone.addEventListener("click", () => input.click());
    input.addEventListener("change", (e) => {
      const f = e.target.files?.[0];
      if (f) uploadAndParseFile(f, target);
      input.value = "";
    });
    ["dragenter", "dragover"].forEach((evt) => {
      zone.addEventListener(evt, (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.add("drag-active"); });
    });
    ["dragleave", "drop"].forEach((evt) => {
      zone.addEventListener(evt, (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.remove("drag-active"); });
    });
    zone.addEventListener("drop", (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (f) uploadAndParseFile(f, target);
    });
  }

  // Drag-to-resize VS Code bottom drawer
  (() => {
    const handle = document.getElementById("drawerResizeHandle");
    let dragging = false;
    let startY = 0;
    let startH = 0;
    handle.addEventListener("mousedown", (e) => {
      dragging = true;
      startY = e.clientY;
      startH = drawerEl.getBoundingClientRect().height;
      document.body.style.userSelect = "none";
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const nextH = Math.max(80, Math.min(window.innerHeight * 0.55, startH + (startY - e.clientY)));
      drawerEl.classList.remove("minimized");
      drawerEl.style.height = `${nextH}px`;
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
      document.body.style.userSelect = "";
    });
  })();

  function loadSample() {
    state.appliedChanges.clear();
    state.appliedPatches = [];
    state.docId = null;
    state.layoutId = null;
    state.nodeMap = null;
    state.layoutSnapshot = null;
    docContent.innerHTML = "";
    [
      { tag: "h1", text: "Ananya Nair" },
      { tag: "p", text: "Operations & Project Manager · Austin, TX · ananya@email.com" },
      { tag: "h2", text: "Executive Summary" },
      { tag: "p", text: "Results-driven manager with 6 years of experience in team management and enterprise delivery." },
      { tag: "h2", text: "Experience" },
      { tag: "p", text: "Senior Project Manager, Northstar Labs (Jan 2022 - Present)" },
      { tag: "li", text: "SQL reporting, Excel dashboards, and KPI tracking across 4 delivery squads" },
      { tag: "p", text: "Project Coordinator, Meridian Ops (Jan 2020 - Dec 2023)" },
      { tag: "li", text: "Stakeholder management, Agile Scrum, and Jira workflows" },
    ].forEach((l) => docContent.appendChild(el(l.tag, "", l.text)));

    jdText.value =
      "10+ years of experience in management and enterprise delivery.\nStrong SQL reporting and KPI dashboard skills.\nExperience with Workday implementation and SOC2 compliance.";
    resetDiagnosisState("Sample loaded. Click Start Diagnosis to begin Pass 1.");
  }

  // Event bindings
  wireDropZone("resumeDropZone", "resumeFile", "resume");
  wireDropZone("jdDropZone", "jdFile", "jd");

  document.getElementById("startDiagnosisBtn").addEventListener("click", () => runAlignment({ passMode: "full", forceRefresh: true, isExplicitStart: true }));
  document.getElementById("runNewGapsBtn").addEventListener("click", () => runAlignment({ passMode: "new_gaps", forceRefresh: true }));
  document.getElementById("runMinorEditsBtn").addEventListener("click", () => runAlignment({ passMode: "minor_edits", forceRefresh: true }));
  document.getElementById("nextPassBtn").addEventListener("click", () => {
    if (document.getElementById("autoIterateToggle").checked) runAutoIterate();
    else nextPassApproveAndRecheck();
  });
  document.getElementById("autoIterateRunBtn").addEventListener("click", runAutoIterate);
  document.getElementById("runFullBtn").addEventListener("click", () => runAlignment({ passMode: "full", forceRefresh: false, isExplicitStart: true }));
  document.getElementById("forceRerunBtn").addEventListener("click", () => runAlignment({ passMode: state.passMode || "full", forceRefresh: true }));
  document.getElementById("previewResumeBtn").addEventListener("click", () => renderPreviewModal(false));
  document.getElementById("previewCleanBtn").addEventListener("click", () => renderPreviewModal(false));
  document.getElementById("previewHighlightsBtn").addEventListener("click", () => renderPreviewModal(true));
  document.getElementById("closePreviewBtn").addEventListener("click", () => { document.getElementById("previewModal").hidden = true; });
  document.getElementById("polishLineBtn").addEventListener("click", polishSelectedLine);
  document.getElementById("sampleBtn").addEventListener("click", loadSample);

  document.getElementById("pasteJdBtn").addEventListener("click", async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) {
        jdText.value = t.trim();
        updateDiagnosisGateUI("JD pasted. Click Start Diagnosis to analyze.");
      }
    } catch { jdText.focus(); }
  });

  document.getElementById("clearJdBtn").addEventListener("click", () => {
    jdText.value = "";
    resetDiagnosisState("JD cleared. Paste/upload a JD and click Start Diagnosis.");
  });

  jdText.addEventListener("input", () => {
    // Do NOT auto-trigger diagnosis — only update staleness guard
    updateDiagnosisGateUI();
  });

  docContent.addEventListener("input", () => {
    updateDiagnosisGateUI();
  });

  document.querySelectorAll("[data-filter]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.activeFilter = chip.dataset.filter;
      document.querySelectorAll("[data-filter]").forEach((c) => c.classList.toggle("active", c === chip));
      applyFilterVisuals();
      renderDrawer();
    });
  });

  // Drawer bulk actions & toggle
  document.getElementById("approveAllNewBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!isDiagnosisFresh()) {
      aiStatus.textContent = "Stale JD / Resume Changed — Click Start Diagnosis before approving patches.";
      updateDiagnosisGateUI();
      return;
    }
    state.patches.forEach((p) => { if (p.status === "pending" && getPatchKind(p) === "new") applyPatchToDom(p); });
    state.activeDiagnosisKey = getCurrentDiagnosisKey();
    renderGapsAndSync();
    renderDrawer();
    if (state.patches.every((p) => p.status !== "pending")) setDrawerMinimized(true);
  });
  document.getElementById("approveAllMinorBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!isDiagnosisFresh()) {
      aiStatus.textContent = "Stale JD / Resume Changed — Click Start Diagnosis before approving patches.";
      updateDiagnosisGateUI();
      return;
    }
    state.patches.forEach((p) => { if (p.status === "pending" && getPatchKind(p) === "minor") applyPatchToDom(p); });
    state.activeDiagnosisKey = getCurrentDiagnosisKey();
    renderGapsAndSync();
    renderDrawer();
    if (state.patches.every((p) => p.status !== "pending")) setDrawerMinimized(true);
  });
  document.getElementById("rejectAllBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    state.patches.forEach((p) => { if (p.status === "pending") p.status = "rejected"; });
    renderGapsAndSync();
    renderDrawer();
    setDrawerMinimized(true);
  });
  document.getElementById("toggleDrawerBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    setDrawerMinimized(!drawerEl.classList.contains("minimized"));
  });
  document.getElementById("drawerHeader").addEventListener("click", () => {
    if (drawerEl.classList.contains("minimized")) setDrawerMinimized(false);
  });

  document.querySelectorAll("[data-export-format]").forEach((btn) => {
    btn.addEventListener("click", () => commitExport(btn.dataset.exportFormat));
  });

  document.querySelectorAll("[data-exec]").forEach((btn) => {
    btn.addEventListener("click", () => document.execCommand(btn.dataset.exec));
  });

  document.getElementById("closePolishBtn").addEventListener("click", () => {
    document.getElementById("polishModal").hidden = true;
    state.pendingPolish = null;
  });
  document.getElementById("rejectPolishBtn").addEventListener("click", () => {
    document.getElementById("polishModal").hidden = true;
    state.pendingPolish = null;
  });
  document.getElementById("applyPolishBtn").addEventListener("click", () => {
    if (state.pendingPolish?.lineEl) {
      const next = state.pendingPolish.after;
      state.pendingPolish.lineEl.textContent = next;
      state.pendingPolish.lineEl.dataset.changeKind = "minor";
      state.appliedChanges.set(next.trim(), "minor");
      aiStatus.textContent = "Polished line applied ✓";
    }
    document.getElementById("polishModal").hidden = true;
    state.pendingPolish = null;
  });

  // Center editor Clean Final vs Highlighted Diffs toggle
  document.getElementById("centerViewToggleBtn").addEventListener("click", (e) => {
    state.centerCleanView = !state.centerCleanView;
    docContent.classList.toggle("clean-view", state.centerCleanView);
    e.target.textContent = state.centerCleanView ? "Highlighted Diffs" : "Clean Final";
    e.target.classList.toggle("btn-sage", state.centerCleanView);
  });

  // Diagnosis progress modal controls
  document.getElementById("progHideBtn").addEventListener("click", () => {
    state.progressHiddenToCorner = true;
    document.getElementById("diagnosisProgressModal").hidden = true;
    aiStatus.textContent = `Running in background… (Pass ${state.passNumber})`;
  });
  document.getElementById("progCancelBtn").addEventListener("click", () => {
    if (state.activeAbortController) {
      state.activeAbortController.abort();
    }
  });
  document.getElementById("progRetryBtn").addEventListener("click", () => {
    const opts = state.lastRunOptions || { passMode: "full", forceRefresh: true, isExplicitStart: true };
    runAlignment(opts);
  });
  document.getElementById("progCloseErrBtn").addEventListener("click", closeProgressModal);

  // Diagnosis modal controls (buttons, Esc, backdrop click, session suppression)
  document.getElementById("closeDiagXBtn").addEventListener("click", closeDiagnosisModal);
  document.getElementById("diagCloseBtn").addEventListener("click", closeDiagnosisModal);
  document.getElementById("diagReviewBtn").addEventListener("click", () => {
    closeDiagnosisModal();
    setDrawerMinimized(false);
  });
  document.getElementById("diagNextPassBtn").addEventListener("click", () => {
    closeDiagnosisModal();
    nextPassApproveAndRecheck();
  });
  document.getElementById("diagPreviewBtn").addEventListener("click", () => {
    closeDiagnosisModal();
    renderPreviewModal(false);
  });
  document.getElementById("suppressDiagModalChk").addEventListener("change", (e) => {
    state.suppressDiagModal = Boolean(e.target.checked);
    sessionStorage.setItem("recruitdesk_hide_diag_modal", String(state.suppressDiagModal));
  });
  document.getElementById("diagnosisModal").addEventListener("click", (e) => {
    if (e.target.id === "diagnosisModal") closeDiagnosisModal();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !document.getElementById("diagnosisModal").hidden) {
      closeDiagnosisModal();
    }
  });

  function renderUserProfile(user) {
    const row = document.getElementById("userProfileRow");
    const avatar = document.getElementById("userAvatar");
    const emailEl = document.getElementById("workspaceUserEmail");
    if (!user || !row) {
      if (row) row.hidden = true;
      return;
    }
    row.hidden = false;
    emailEl.textContent = user.email || "Signed-in user";
    const pic = user.user_metadata?.avatar_url || user.user_metadata?.picture || "";
    if (pic && avatar) {
      avatar.src = pic;
      avatar.hidden = false;
    } else if (avatar) {
      avatar.hidden = true;
    }
  }

  async function initAuthGate() {
    const gate = document.getElementById("authGateModal");
    const gateStatus = document.getElementById("authGateStatus");
    const googleBtn = document.getElementById("googleSignInBtn");
    const signOutBtn = document.getElementById("signOutBtn");

    if (signOutBtn) {
      signOutBtn.addEventListener("click", async () => {
        if (supabaseClient) await supabaseClient.auth.signOut();
        state.authToken = "";
        state.authUser = null;
        localStorage.removeItem("recruitdesk_supabase_jwt");
        renderUserProfile(null);
        if (supabaseEnabled && gate) gate.hidden = false;
      });
    }

    if (!supabaseEnabled) {
      // Local dev bypass mode: keep auth gate hidden
      if (gate) gate.hidden = true;
      return true;
    }

    if (googleBtn) {
      googleBtn.addEventListener("click", async () => {
        gateStatus.textContent = "Redirecting to Google…";
        const { error } = await supabaseClient.auth.signInWithOAuth({
          provider: "google",
          options: { redirectTo: window.location.origin },
        });
        if (error) gateStatus.textContent = `Sign-in error: ${error.message}`;
      });
    }

    supabaseClient.auth.onAuthStateChange((_event, session) => {
      if (session?.access_token) {
        state.authToken = session.access_token;
        state.authUser = session.user || null;
        localStorage.setItem("recruitdesk_supabase_jwt", session.access_token);
        renderUserProfile(state.authUser);
        if (gate) gate.hidden = true;
        refreshWorkspaceStatus();
      } else {
        state.authToken = "";
        state.authUser = null;
        localStorage.removeItem("recruitdesk_supabase_jwt");
        renderUserProfile(null);
        if (gate) gate.hidden = false;
      }
    });

    const { data } = await supabaseClient.auth.getSession();
    const session = data?.session;
    if (session?.access_token) {
      state.authToken = session.access_token;
      state.authUser = session.user || null;
      localStorage.setItem("recruitdesk_supabase_jwt", session.access_token);
      renderUserProfile(state.authUser);
      if (gate) gate.hidden = true;
      return true;
    }

    if (gate) gate.hidden = false;
    return false;
  }

  // Boot
  (async () => {
    const ready = await initAuthGate();
    if (ready) {
      await refreshWorkspaceStatus();
    }
    loadSample();
  })();
})();
