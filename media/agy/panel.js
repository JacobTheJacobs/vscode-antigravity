"use strict";
/* Antigravity chat webview. Streams `agy -p` output from the host into the live
 * assistant bubble. State is intentionally tiny: one in-flight turn, one live
 * bubble to append into. */

(function () {
  const vscode = acquireVsCodeApi();
  /* Diagrams and math load on first use from media/vendor, under this page's
     nonce: nothing from the network, nothing loaded for answers without them. */
  const PAGE_NONCE = (document.currentScript && document.currentScript.nonce) || "";
  const VENDOR = (document.body && document.body.dataset.vendor) || "";
  const mermaidCache = new Map();
  // History list state lives up here: closePicker() can run before the list code below.
  let sessionTimer = 0;
  let sessionSeq = 0;        // id of the newest history request
  let sessionsLive = false;  // false once the list is dismissed: late replies stay closed
  let katexLoad = null;
  let mermaidLoad = null;
  let mermaidSeq = 0;
  const log = document.getElementById("log");
  const form = document.getElementById("composer");
  const input = document.getElementById("input");
  const send = document.getElementById("send");
  // Connection state lives in the empty state, not a top bar: when it is fine
  // there is nothing to say, and when it is not the reader is already looking
  // at the middle of an empty panel.
  let connState = "connecting";   // "connecting" | "ok" | "bad"
  let connDetail = "";
  let connNotFound = false;   // agy is missing, not merely unresponsive
  let extVersion = "";
  let extAuthor = "";

  let live = null; // the assistant .bubble currently streaming
  let liveRaw = "";   // raw markdown accumulated for the live bubble
  let renderTimer = null;
  let busy = false;
  let connected = false;
  let elapsedTimer = null;
  let replayId = "";
  let replayStartIndex = 0;
  let loadedSessions = [];


  function doConnect() {
    // Connecting must also clear a stuck turn, or the composer stays disabled.
    stopElapsed();
    if (thinkingTurn) { thinkingTurn.remove(); thinkingTurn = null; }
    if (live) live.classList.remove("streaming");
    live = null;
    setBusy(false);
    connState = "connecting";
    if (!log.querySelector(".turn")) showEmpty();
    vscode.postMessage({ type: "connect" });
  }

  const LOADING_PHRASES = [
    "Thinking",
    "Pondering solution",
    "Analyzing codebase",
    "Synthesizing response",
    "Reticulating splines",
    "Consulting neural pathways",
    "Formulating plan",
    "Brewing context",
    "Inspecting workspace",
    "Deciphering intent",
    "Resolving dependencies",
    "Warming up reasoning engine",
    "Evaluating logic",
    "Gathering context",
    "Crunching numbers",
    "Connecting nodes",
    "Optimizing approach",
    "Drafting response",
    "Checking references",
    "Assembling output"
  ];
  let phraseTimer = null;

  /* A prompt in a large repo can take 20s+. Static dots read as "frozen", so
     count the seconds and cycle Claude Code style action verbs to prove it's alive. */
  function startElapsed(el) {
    stopElapsed();
    const started = Date.now();
    let phraseIdx = 0;
    elapsedTimer = setInterval(() => {
      const s = Math.round((Date.now() - started) / 1000);
      const label = el.querySelector(".elapsed");
      if (label) label.textContent = s >= 1 ? ` ${s}s` : "";
    }, 1000);

    phraseTimer = setInterval(() => {
      const phraseEl = el.querySelector(".thinking-phrase");
      if (phraseEl) {
        phraseIdx = (phraseIdx + 1) % LOADING_PHRASES.length;
        phraseEl.classList.add("fade");
        setTimeout(() => {
          phraseEl.textContent = LOADING_PHRASES[phraseIdx];
          phraseEl.classList.remove("fade");
        }, 150);
      }
    }, 2500);
  }

  const activeToolTimers = new Map();

  function startToolTimer(row) {
    if (activeToolTimers.has(row)) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const s = ((Date.now() - started) / 1000).toFixed(1);
      const meta = row.querySelector(".toolmeta");
      if (meta && row.dataset.state === "active") {
        meta.textContent = "running… " + s + "s";
      }
    }, 200);
    activeToolTimers.set(row, timer);
  }

  function stopToolTimer(row) {
    const timer = activeToolTimers.get(row);
    if (timer) {
      clearInterval(timer);
      activeToolTimers.delete(row);
    }
  }

  function stopAllToolTimers() {
    for (const timer of activeToolTimers.values()) {
      clearInterval(timer);
    }
    activeToolTimers.clear();
  }

  function stopThinkingTimers() {
    if (elapsedTimer) clearInterval(elapsedTimer);
    if (phraseTimer) clearInterval(phraseTimer);
    elapsedTimer = null;
    phraseTimer = null;
  }

  function stopElapsed() {
    stopThinkingTimers();
    stopAllToolTimers();
  }

  showEmpty();


  function showEmpty() {
    let extra = "";
    if (connState === "connecting") {
      extra = '<div class="empty-conn">Connecting to Antigravity…</div>';
    } else if (connState === "installing") {
      extra = '<div class="empty-conn">' + esc(connDetail || "Installing Antigravity CLI in terminal…") + "</div>" +
        '<div class="empty-actions">' +
        '<button class="empty-connect ghost" type="button" data-act="locate">Select existing agy</button>' +
        '<button class="empty-link" type="button" data-act="connect">Check installation</button>' +
        '</div>';
    } else if (connState === "bad") {
      extra =
        '<div class="empty-conn bad">' + esc(connDetail || "agy did not respond") + "</div>" +
        (connNotFound
          ? '<div class="empty-actions">' +
            '<button class="empty-install" type="button" data-act="install">Install Antigravity CLI</button>' +
            '<button class="empty-connect ghost" type="button" data-act="locate">Select existing agy</button>' +
            '<button class="empty-link" type="button" data-act="connect">Check again</button>' +
            '</div>'
          : '<button class="empty-connect" type="button" data-act="connect">Reconnect</button>');
    }
    log.innerHTML =
      '<div class="empty"><b>Antigravity</b><br>' +
      "Chat with Gemini through the agy CLI. Ask anything about your code." +
      extra +
      (extVersion || extAuthor
        ? '<div class="empty-ver">' +
          (extVersion ? "v" + esc(extVersion) : "") +
          (extVersion && extAuthor ? " · " : "") +
          (extAuthor
            ? '<a href="#" class="empty-repo" data-act="repo">' + esc(extAuthor) + "</a>"
            : "") +
          "</div>"
        : "") +
      (connState === "ok"
        ? '<a href="#" class="empty-star" data-act="star">★ Star on GitHub if it helps</a>'
        : "") +
      "</div>";
  }

  function clearEmpty() {
    const e = log.querySelector(".empty");
    if (e) e.remove();
  }

  const jumpLatest = document.getElementById("jumpLatest");
  const BOTTOM_THRESHOLD_PX = 72;
  let followTail = true;
  let scrollFrame = 0;

  function isNearBottom() {
    return (log.scrollHeight - log.scrollTop - log.clientHeight) <= BOTTOM_THRESHOLD_PX;
  }

  function paintJumpLatest() {
    if (!jumpLatest) return;
    const shouldShow = !followTail && log.scrollHeight > log.clientHeight;
    jumpLatest.hidden = !shouldShow;
  }

  function stopFollowingTail() {
    followTail = false;
    if (scrollFrame) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
    }
    paintJumpLatest();
  }

  function scrollToLatest(force = false) {
    if (!force && !followTail) {
      paintJumpLatest();
      return;
    }

    if (scrollFrame) {
      cancelAnimationFrame(scrollFrame);
    }

    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      log.scrollTop = log.scrollHeight;
      followTail = true;
      paintJumpLatest();
    });
  }

  log.addEventListener("wheel", stopFollowingTail, { passive: true });
  log.addEventListener("touchstart", stopFollowingTail, { passive: true });
  log.addEventListener("pointerdown", (event) => {
    if (event.target === log) {
      stopFollowingTail();
    }
  });

  log.addEventListener("scroll", () => {
    if (isNearBottom()) {
      followTail = true;
    } else if (!scrollFrame) {
      followTail = false;
    }
    paintJumpLatest();
  }, { passive: true });

  if (jumpLatest) {
    jumpLatest.addEventListener("click", () => {
      followTail = true;
      scrollToLatest(true);
      input.focus();
    });
  }

  const LONG_PROMPT_CHAR_LIMIT = 1200;
  const LONG_PROMPT_LINE_LIMIT = 10;
  const PROMPT_PREVIEW_CHAR_LIMIT = 700;
  const PROMPT_PREVIEW_LINE_LIMIT = 6;

  const promptData = new WeakMap();

  function promptStats(text) {
    return {
      characters: text.length,
      lines: text.split(/\r?\n/).length
    };
  }

  function isLongPrompt(text) {
    const stats = promptStats(text);
    return stats.characters > LONG_PROMPT_CHAR_LIMIT || stats.lines > LONG_PROMPT_LINE_LIMIT;
  }

  function createPromptPreview(text) {
    const lines = text.split(/\r?\n/);
    let preview = lines.slice(0, PROMPT_PREVIEW_LINE_LIMIT).join("\n");
    if (preview.length > PROMPT_PREVIEW_CHAR_LIMIT) {
      preview = preview.slice(0, PROMPT_PREVIEW_CHAR_LIMIT);
    }
    return preview.trimEnd();
  }

  function formatPromptSize(text) {
    const stats = promptStats(text);
    return stats.characters.toLocaleString() + " characters · " + stats.lines.toLocaleString() + (stats.lines === 1 ? " line" : " lines");
  }

  function renderUserPrompt(bubble, text) {
    if (!isLongPrompt(text)) {
      bubble.textContent = text;
      return;
    }

    const turn = bubble.parentElement;
    const preview = createPromptPreview(text);

    promptData.set(bubble, {
      full: text,
      preview: preview
    });

    bubble.classList.add("user-prompt", "collapsed");
    bubble.textContent = preview + "…";

    const footer = document.createElement("div");
    footer.className = "prompt-footer";

    const stats = document.createElement("span");
    stats.className = "prompt-stats";
    stats.textContent = "Long prompt · " + formatPromptSize(text);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "prompt-toggle";
    toggle.textContent = "Show full prompt";
    toggle.setAttribute("aria-expanded", "false");

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "prompt-copy";
    copy.textContent = "Copy";

    toggle.addEventListener("click", () => {
      const data = promptData.get(bubble);
      if (!data) return;

      const expanded = toggle.getAttribute("aria-expanded") === "true";

      if (expanded) {
        bubble.textContent = data.preview + "…";
        bubble.classList.add("collapsed");
        toggle.textContent = "Show full prompt";
        toggle.setAttribute("aria-expanded", "false");
        paintJumpLatest();
      } else {
        bubble.textContent = data.full;
        bubble.classList.remove("collapsed");
        toggle.textContent = "Collapse prompt";
        toggle.setAttribute("aria-expanded", "true");
      }
    });

    copy.addEventListener("click", async () => {
      const data = promptData.get(bubble);
      if (!data) return;

      await navigator.clipboard.writeText(data.full);

      copy.textContent = "Copied";
      setTimeout(() => {
        copy.textContent = "Copy";
      }, 1200);
    });

    footer.append(stats, toggle, copy);
    if (turn) turn.appendChild(footer);
  }

  function loadVendorScript(rel) {
    return new Promise((resolve, reject) => {
      if (!VENDOR) { reject(new Error("no vendor path")); return; }
      const el = document.createElement("script");
      if (PAGE_NONCE) el.nonce = PAGE_NONCE;
      el.src = VENDOR + rel;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error("could not load " + rel));
      document.head.appendChild(el);
    });
  }

  function ensureKatex() {
    if (!katexLoad) {
      katexLoad = new Promise((resolve) => {
        if (VENDOR) {
          const css = document.createElement("link");
          css.rel = "stylesheet";
          css.href = VENDOR + "katex/katex.min.css";
          document.head.appendChild(css);
        }
        resolve();
      }).then(() => (window.katex ? null : loadVendorScript("katex/katex.min.js"))).then(() => window.katex);
    }
    return katexLoad;
  }

  function themeColor(name, fallback) {
    const v = getComputedStyle(document.body).getPropertyValue(name).trim();
    return v || fallback;
  }

  function ensureMermaid() {
    if (!mermaidLoad) {
      mermaidLoad = (window.mermaid ? Promise.resolve() : loadVendorScript("mermaid/mermaid.min.js")).then(() => {
        const m = window.mermaid;
        const light = document.body.classList.contains("vscode-light") ||
          document.body.classList.contains("vscode-high-contrast-light");
        const fg = themeColor("--vscode-foreground", light ? "#1f1f1f" : "#cccccc");
        const node = themeColor("--vscode-editorWidget-background", light ? "#f3f3f3" : "#252526");
        const line = themeColor("--vscode-descriptionForeground", light ? "#6a6a6a" : "#9d9d9d");
        const border = themeColor("--vscode-widget-border", light ? "#d4d4d4" : "#3c3c3c");
        const font = themeColor("--vscode-font-family", "sans-serif");
        const accent = themeColor("--vscode-focusBorder", light ? "#3b6fd4" : "#7aa2f7");
        m.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme: "base",
          fontFamily: font,
          themeVariables: {
            darkMode: !light, background: "transparent", fontFamily: font, fontSize: "13px",
            primaryColor: node, primaryTextColor: fg, primaryBorderColor: accent,
            mainBkg: node, nodeBorder: accent, lineColor: line, textColor: fg, titleColor: fg,
            secondaryColor: node, tertiaryColor: node, clusterBkg: node, clusterBorder: border,
            edgeLabelBackground: node, actorBkg: node, actorBorder: accent, noteBkgColor: node, noteBorderColor: border,
          },
          flowchart: { useMaxWidth: true },
          sequence: { useMaxWidth: true, wrap: true },
        });
        return m;
      });
    }
    return mermaidLoad;
  }

  function showDiagram(block, svg) {
    if (block.dataset.state === "done") return;
    const out = block.querySelector(".md-mermaid-out");
    if (svg && out) {
      out.innerHTML = svg;
      block.dataset.state = "done";
    } else {
      // Not a diagram Mermaid can draw: the source stays as a code block.
      block.dataset.state = "failed";
    }
  }

  /* Typeset math and draw closed mermaid fences inside one rendered answer. */
  function enhanceRich(root) {
    if (!root || !root.querySelectorAll) return;
    const maths = [...root.querySelectorAll(".md-math:not([data-done])")];
    if (maths.length) {
      ensureKatex().then((K) => {
        for (const el of maths) {
          if (el.dataset.done) continue;
          try {
            K.render(el.dataset.tex || "", el, {
              displayMode: el.dataset.display === "1", throwOnError: false, output: "htmlAndMathml", strict: "ignore",
            });
            el.dataset.done = "1";
          } catch (_) {
            el.dataset.done = "error";
          }
        }
      }).catch(() => { /* stays as TeX text */ });
    }
    for (const block of root.querySelectorAll('.md-mermaid[data-state="pending"]')) {
      const codeEl = block.querySelector(".md-mermaid-src code");
      const src = codeEl ? codeEl.textContent : "";
      if (mermaidCache.has(src)) { showDiagram(block, mermaidCache.get(src)); continue; }
      block.dataset.state = "loading";
      ensureMermaid()
        .then((m) => m.render("agy-mmd-" + (++mermaidSeq), src))
        .then((res) => (res && res.svg) || null, () => null)
        .then((svg) => {
          mermaidCache.set(src, svg);
          showDiagram(block, svg);
          // The live bubble may have re-rendered while this drew: fill its copy too.
          for (const other of document.querySelectorAll('.md-mermaid[data-state="pending"], .md-mermaid[data-state="loading"]')) {
            const c = other.querySelector(".md-mermaid-src code");
            if (c && c.textContent === src) showDiagram(other, svg);
          }
        });
    }
  }

  function renderMarkdownInto(el, text) {
    el.innerHTML = window.AgyMarkdown.render(text);
    enhanceRich(el);
  }

  document.addEventListener("click", (e) => {
    const t = e.target.closest && e.target.closest("[data-mermaid-toggle]");
    if (!t) return;
    const block = t.closest(".md-mermaid");
    if (!block) return;
    const on = block.classList.toggle("show-src");
    t.textContent = on ? "Hide source" : "Show source";
  });

  function addTurn(role, text) {
    clearEmpty();
    const turn = document.createElement("div");
    turn.className = "turn " + role;
    const label = document.createElement("div");
    label.className = "role";
    label.textContent = role === "user"
      ? new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : role === "error" ? "Error" : "Antigravity";
    const bubble = document.createElement("div");
    bubble.className = "bubble";

    turn.appendChild(label);
    turn.appendChild(bubble);
    log.appendChild(turn);

    if (role === "user" && text != null && document.getElementById("titleBtn") && document.getElementById("titleBtn").hidden) {
      setTitle(String(text).split("\n")[0].slice(0, 80));
    }
    if (text != null) {
      turn.dataset.raw = String(text);
      if (role === "user") {
        renderUserPrompt(bubble, String(text));
      } else {
        bubble.textContent = String(text);
      }
    }

    scrollToLatest(role === "user");
    return bubble;
  }

  /* When thinking ends, leave a quiet "Thought for Ns" row in the thread, the
     way Claude Code does, instead of erasing that time. Under a second is
     noise, so that is simply removed. */
  function retireThinking(turn) {
    if (!turn) return;
    const s = Math.round((Date.now() - Number(turn.dataset.started || Date.now())) / 1000);
    if (s < 1 || !turn.isConnected) { turn.remove(); return; }
    delete turn.dataset.thinking;
    turn.className = "turn thought";
    turn.innerHTML = '<div class="role">Antigravity</div><div class="thought-row">Thought for ' + s + "s</div>";
  }

  function thinking() {
    clearEmpty();
    const turn = document.createElement("div");
    turn.className = "turn assistant";
    turn.dataset.thinking = "1";
    turn.dataset.started = String(Date.now());
    turn.innerHTML =
      '<div class="role">Antigravity</div>' +
      '<div class="thinking"><span class="thinking-phrase">Thinking</span><span class="dots"><span></span><span></span><span></span></span>' +
      '<span class="elapsed"></span></div>';
    log.appendChild(turn);
    scrollToLatest();
    startElapsed(turn);
    return turn;
  }

  log.addEventListener("click", (e) => {
    const moreBtn = e.target.closest('[data-act="load-older"]');
    if (moreBtn) {
      if (moreBtn.disabled || !replayId || replayStartIndex <= 0) return;
      moreBtn.disabled = true;
      moreBtn.textContent = "Loading older messages…";
      vscode.postMessage({ type: "loadMoreHistory", id: replayId, beforeIndex: replayStartIndex });
      return;
    }
    if (e.target.closest('[data-act="connect"]')) { doConnect(); return; }
    if (e.target.closest('[data-act="install"]')) {
      vscode.postMessage({ type: "installAgy" });
      return;
    }
    if (e.target.closest('[data-act="locate"]')) {
      vscode.postMessage({ type: "locateAgy" });
      return;
    }
    if (e.target.closest('[data-act="repo"]')) {
      e.preventDefault();
      vscode.postMessage({ type: "openRepo" });
      return;
    }
    if (e.target.closest('[data-act="star"]')) {
      e.preventDefault();
      vscode.postMessage({ type: "openRepo" });
      return;
    }
    const fileLink = e.target.closest(".md-file-link");
    if (fileLink) {
      e.preventDefault();
      const p = fileLink.dataset.path || fileLink.getAttribute("title");
      if (p) vscode.postMessage({ type: "openFile", path: p });
      return;
    }
    const btn = e.target.closest("[data-copy]");
    if (!btn) return;
    const code = btn.closest(".md-code").querySelector("code");
    navigator.clipboard.writeText(code ? code.textContent : "");
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = "Copy"; }, 1200);
  });

  /* 16px icons. Inline SVG rather than a codicon font: the webview has no
     stylesheet from the host, and a missing glyph renders as a blank box. */
  const ICON_COPY =
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.6" fill="none" ' +
    'stroke="currentColor" stroke-width="1.3"/>' +
    '<path d="M10.8 3.2H3.9a1.6 1.6 0 0 0-1.6 1.6v6.9" fill="none" ' +
    'stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
  const ICON_CHECK =
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<path d="M3.4 8.6l3 3 6.2-7.2" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_UPLOAD =
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
    '<path d="M8 11V3.4M5.2 6.2L8 3.4l2.8 2.8M2.8 11.4v1.2a1.4 1.4 0 0 0 1.4 1.4h7.6' +
    'a1.4 1.4 0 0 0 1.4-1.4v-1.2" fill="none" stroke="currentColor" ' +
    'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_FOLDER =
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
    '<path d="M2.2 12.4V4.2a1 1 0 0 1 1-1h2.9l1.4 1.7h4.3a1 1 0 0 1 1 1v6.5' +
    'a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" ' +
    'stroke-width="1.3" stroke-linejoin="round"/></svg>';
  const ICON_FILE =
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
    '<path d="M9 2.4H4.6a1 1 0 0 0-1 1v9.2a1 1 0 0 0 1 1h6.8a1 1 0 0 0 1-1V5.8z" ' +
    'fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
    '<path d="M9 2.4v3.4h3.4" fill="none" stroke="currentColor" stroke-width="1.3" ' +
    'stroke-linejoin="round"/></svg>';
  const ICON_UP =
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
    '<path d="M8 12.6V4.2M4.6 7.6L8 4.2l3.4 3.4" fill="none" stroke="currentColor" ' +
    'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  /* A copy control under a finished answer, the way Claude Code offers one. */
  function addCopyAction(bubble, raw) {
    const turn = bubble.parentElement;
    if (!turn || turn.querySelector(".turn-actions")) return;
    const bar = document.createElement("div");
    bar.className = "turn-actions";
    const btn = document.createElement("button");
    // Icon, not the word: it sits under every answer, and a labelled button
    // there reads as part of the reply instead of as chrome.
    btn.className = "turn-action icon";
    btn.type = "button";
    btn.title = "Copy message";
    btn.setAttribute("aria-label", "Copy message");
    btn.innerHTML = ICON_COPY;
    btn.addEventListener("click", () => {
      navigator.clipboard.writeText(raw);
      btn.innerHTML = ICON_CHECK;
      btn.classList.add("done");
      setTimeout(() => { btn.innerHTML = ICON_COPY; btn.classList.remove("done"); }, 1200);
    });
    bar.appendChild(btn);
    turn.appendChild(bar);
  }

  /* Accept / Edit / Reject under a plan, the way Claude Code gates one. */
  function addPlanActions(bubble, raw) {
    const turn = bubble.parentElement;
    if (!turn || turn.querySelector(".plan-actions")) return;
    const bar = document.createElement("div");
    bar.className = "plan-actions";
    const mk = (label, cls, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "plan-btn " + cls;
      b.textContent = label;
      b.addEventListener("click", fn);
      bar.appendChild(b);
    };
    mk("Accept & build", "accept", () => {
      currentMode = "accept-edits";
      paintMode();
      vscode.postMessage({ type: "setMode", mode: "accept-edits" });
      bar.remove();
      input.value = "Go ahead and implement the plan above.";
      submit();
    });
    mk("Edit plan", "edit", () => {
      input.value = raw; autosize(); input.focus(); bar.remove();
    });
    mk("Reject", "reject", () => { bar.remove(); });
    turn.appendChild(bar);
  }

  /* One row per real tool execution, from agy's stream-json step events. These
     are reported by the CLI — nothing here is inferred. */
  function toolRow(step) {
    let row = toolRows[step.index];
    if (!row) {
      clearEmpty();
      row = document.createElement("div");
      row.className = "turn tool";
      row.innerHTML =
        '<div class="role"><span class="toolname"></span>' +
        '<span class="toolmeta"></span></div>';
      log.appendChild(row);
      toolRows[step.index] = row;
    }
    const state = String(step.state || "").toLowerCase();
    row.dataset.state = state;
    row.querySelector(".toolname").textContent = step.name;
    const meta = row.querySelector(".toolmeta");

    if (state === "active") {
      meta.textContent = "running…";
      startToolTimer(row);
    } else {
      stopToolTimer(row);
      meta.textContent =
        state === "error" || state === "failed" ? "failed"
        : (typeof step.seconds === "number" ? step.seconds.toFixed(2) + "s" : "done");
    }
    scrollToLatest();
  }

  /* agy writes generated pictures to disk and only mentions the path, so the
     host resolves what the answer points at and sends it back here. Rendering
     it inline is the difference between "I made an image" and seeing it. */
  function showMedia(items) {
    if (!items || !items.length) return;
    const turns = log.querySelectorAll(".turn.assistant");
    const turn = turns[turns.length - 1];
    if (!turn || turn.querySelector(".media")) return;
    const box = document.createElement("div");
    box.className = "media";
    box.innerHTML = items.map((m) =>
      '<figure class="mediaitem" title="' + esc(m.path || m.name) + '">' +
      (m.kind === "video"
        ? '<video src="' + esc(m.src) + '" controls preload="metadata"></video>'
        : '<img src="' + esc(m.src) + '" alt="' + esc(m.name) + '" loading="lazy">') +
      '<figcaption>' + esc(m.name) + "</figcaption></figure>"
    ).join("");
    turn.appendChild(box);
    scrollToLatest();
  }

  function paintUsage() {
    const el = document.getElementById("usage");
    if (!el) return;
    if (!lastUsage) { el.hidden = true; return; }
    const u = lastUsage;
    el.hidden = false;
    // in / out / thinking, with the total as the title — the numbers agy
    // actually reports, not an estimate.
    // In/out only. The thinking count is real but it is the third number on a
    // row that also holds three chips, so it lives in the tooltip.
    el.textContent = kilo(u.input_tokens || 0) + " in · " + kilo(u.output_tokens || 0) + " out";
    el.title = "total " + (u.total_tokens || 0).toLocaleString() + " tokens" +
      (u.cache_read_tokens ? " · " + u.cache_read_tokens.toLocaleString() + " more input read from cache" : "") +
      (u.thinking_tokens ? " · " + u.thinking_tokens.toLocaleString() + " thinking" : "");
  }

  function scroll() {
    log.scrollTop = log.scrollHeight;
  }

  const IDLE_PLACEHOLDER = input.getAttribute("placeholder") || "Ask Antigravity…";

  function setBusy(on) {
    busy = on;
    // The button holds an SVG arrow — setting textContent would erase it. The
    // stop state is CSS only (.stop hides the arrow and draws a square).
    send.classList.toggle("stop", on);
    send.title = on ? "Stop current turn (Esc)" : "Send";
    send.setAttribute("aria-label", on ? "Stop current turn" : "Send message");
    input.placeholder = on
      ? (queued.length ? "Queued (" + queued.length + " waiting)  •  Esc to stop" : "Queue a follow-up…  •  Esc to stop")
      : IDLE_PLACEHOLDER;
    input.disabled = false; // stay typeable; Enter queues mid-turn
  }

  let pendingContext = [];

  function pathBasename(p) {
    return String(p || '').split(/[\\/]/).pop() || p;
  }

  function mergeCodeContext(item) {
    if (!item) return;
    const ranges = item.ranges || [];
    if (!ranges.length) {
      // Files and folders carry no ranges; add each once.
      if (!pendingContext.some((c) => c.uri === item.uri && !(c.ranges || []).length)) {
        pendingContext.push({ ...item, ranges: [] });
      }
      return;
    }
    const existing = pendingContext.find(
      (c) => c.uri === item.uri && c.documentVersion === item.documentVersion && (c.ranges || []).length
    );

    if (!existing) {
      pendingContext.push({
        ...item,
        ranges: [...item.ranges].sort((a, b) => a.startLine - b.startLine)
      });
      return;
    }

    for (const r of item.ranges) {
      const duplicate = existing.ranges.some(
        (curr) => curr.startLine === r.startLine && curr.endLine === r.endLine
      );
      if (!duplicate) {
        existing.ranges.push(r);
      }
    }

    existing.ranges.sort((a, b) => a.startLine - b.startLine);
  }

  function submit() {
    const text = input.value.trim();

    // "/compact keep the API notes" carries an argument; other commands run
    // only when typed bare, so "/goal ship it" still reaches agy as text.
    const cmd = /^(\/[a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text);
    if (cmd && (!cmd[2] || ARG_COMMANDS.has(cmd[1].toLowerCase()))) {
      runSlash(cmd[1].toLowerCase(), (cmd[2] || "").trim());
      return;
    }

    if (!text && !pending.length && !pendingContext.length) return;

    if (busy) {
      const last = queued[queued.length - 1];
      if (last && last.text === text) {
        // Same text again: keep one entry but not lose what was attached.
        last.attachments = [...(last.attachments || []), ...pending];
        last.contextItems = [...(last.contextItems || []), ...pendingContext];
      } else {
        queued.push({
          id: Date.now(),
          text,
          attachments: [...pending],
          contextItems: [...pendingContext],
        });
      }
      paintQueue();
      pending = [];
      pendingContext = [];
      paintContextShelf();
      input.value = "";
      autosize();
      setBusy(true);
      return;
    }

    closePicker();
    const contextItems = [...pendingContext];
    const refs = pending.map((a) => "@" + a.path).concat(
      contextItems.filter((c) => !(c.ranges || []).length).map((c) => "@" + c.relativePath)
    );

    let sentText = text;
    const hasSelections = contextItems.some((c) => (c.ranges || []).length);

    if (hasSelections) {
      let contextXml = "\n\n<code_context>\n";
      for (const ctx of contextItems) {
        for (const r of ctx.ranges) {
          const dirtyTag = ctx.isDirty ? ' dirty="true"' : '';
          contextXml += `<selection file="${esc(ctx.relativePath)}" lines="${r.startLine}-${r.endLine}" language="${esc(ctx.languageId)}"${dirtyTag}>\n${r.text}\n</selection>\n`;
        }
      }
      contextXml += "</code_context>";
      sentText = (text ? text : "Explain the attached code context.") + contextXml;
    } else if (!text && contextItems.length) {
      sentText = "Explain the attached code context.";
    }

    const displayText = text || "Explain the attached code context.";
    const bubble = addTurn("user", displayText);

    if (contextItems.length > 0) {
      const turnCtx = document.createElement("div");
      turnCtx.className = "turn-context";
      let ctxHtml = '<div class="turn-context-label">Attached context</div>';
      for (const c of contextItems) {
        const lineStr = c.ranges.map(function(r) { return 'L' + r.startLine + '–' + r.endLine; }).join(', ');
        const rangeDisplay = lineStr ? ' · ' + lineStr : '';
        ctxHtml += (
          '<div class="turn-context-file" data-open-file="' + esc(c.relativePath) + '">' +
          '<span class="ctx-icon">📄</span>' +
          '<span class="ctx-name">' + esc(c.relativePath) + '</span>' +
          '<span class="ctx-range">' + esc(rangeDisplay) + '</span>' +
          '</div>'
        );
      }
      turnCtx.innerHTML = ctxHtml;
      bubble.parentElement.appendChild(turnCtx);
    }

    if (pending.length) {
      const strip = document.createElement("div");
      strip.className = "turnimgs";
      strip.innerHTML = pending.map((a) =>
        a.src ? '<img src="' + esc(a.src) + '" alt="' + esc(a.name) + '">' : ""
      ).join("");
      bubble.parentElement.appendChild(strip);
    }

    const sent = refs.length ? sentText + " " + refs.join(" ") : sentText;
    pending = [];
    pendingContext = [];
    paintContextShelf();
    input.value = "";
    autosize();

    toolRows = {};
    thinkingTurn = thinking();
    setBusy(true);
    vscode.postMessage({ type: "send", text: sent });
  }

  let thinkingTurn = null;
  /* Pending attachments: {path, src, name}. */
  let pending = [];
  /* Data URLs for images pasted but not yet confirmed by the host */
  let pendingPreview = [];
  /* Queued follow-up objects: { id, text, attachments, contextItems } */
  let queued = [];
  /* Tool rows keyed by agy's step_index */
  let toolRows = {};
  let lastUsage = null;
  /* The newest model call of this chat, and the model it ran on. One call's
     input is the context size; a turn's total adds up several calls. */
  let lastCall = null, lastCallModel = null;
  let quota = [];

  function paintQueue() {
    const el = document.getElementById("queue");
    if (!el) return;
    el.hidden = queued.length === 0;
    if (queued.length === 0) { el.innerHTML = ""; return; }

    el.innerHTML =
      '<div class="qhdr"><span>Queued follow-ups (' + queued.length + ')</span>' +
      '<button class="qclear" type="button" data-act="clear-queue">Clear all</button></div>' +
      queued.map((item, i) =>
        '<div class="queueitem">' +
        '<span class="qnum">#' + (i + 1) + '</span>' +
        '<span class="qtext" title="' + esc(item.text) + '">' + esc(item.text) + '</span>' +
        '<div class="qactions">' +
        '<button class="qx edit" type="button" data-act="edit-queue" data-idx="' + i + '" title="Edit prompt">Edit</button>' +
        '<button class="qx del" type="button" data-act="unqueue" data-idx="' + i + '" title="Remove">&times;</button>' +
        '</div></div>'
      ).join("");
  }

  function drainQueueToInput() {
    if (!queued.length) return;
    const texts = queued.map((q) => q.text).filter(Boolean);
    const rest = texts.join("\n\n");
    input.value = input.value.trim() ? input.value.trim() + "\n\n" + rest : rest;
    for (const q of queued) {
      pending = pending.concat(q.attachments || []);
      for (const c of q.contextItems || []) mergeCodeContext(c);
    }
    queued = [];
    paintQueue();
    paintContextShelf();
    autosize();
  }

  function sendNextQueued() {
    if (!queued.length || busy) return;
    const next = queued.shift();
    paintQueue();
    // Whatever is staged now belongs to the next message, not this queued one.
    const draft = { text: input.value, pending, pendingContext };
    pending = next.attachments || [];
    pendingContext = next.contextItems || [];
    input.value = next.text;
    submit();
    pending = draft.pending;
    pendingContext = draft.pendingContext;
    input.value = draft.text;
    paintContextShelf();
    autosize();
  }

  const MAX_VISIBLE_CONTEXT = 3;
  let contextShelfExpanded = false;

  function formatFileSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function contextMeta(item) {
    const kind = item.kind || (item.ranges && item.ranges.length ? 'selection' : 'file');
    if (kind === 'folder') return 'Folder' + (item.fileCount ? ' · ' + item.fileCount + ' files' : '');
    if (kind === 'file' && (!item.ranges || !item.ranges.length)) return 'File' + (item.sizeBytes ? ' · ' + formatFileSize(item.sizeBytes) : '');

    const ranges = item.ranges || [];
    if (ranges.length === 0) return 'File';
    if (ranges.length === 1) {
      const r = ranges[0];
      const lines = r.endLine - r.startLine + 1;
      return 'Selection · L' + r.startLine + '–' + r.endLine + ' · ' + lines + (lines === 1 ? ' line' : ' lines');
    }
    const lineStr = ranges.map(function(r) { return 'L' + r.startLine + '–' + r.endLine; }).join(', ');
    return lineStr + ' · ' + ranges.length + ' selections';
  }

  function contextItemHTML(item, idx) {
    const name = pathBasename(item.relativePath || '');
    const meta = contextMeta(item);
    const kind = item.kind || 'selection';
    const dirtyDot = item.isDirty ? ' <span class="dirty-dot" title="Unsaved edits">● Unsaved</span>' : '';
    const icon = kind === 'folder' ? '📁' : kind === 'image' ? '🖼' : '📄';

    return (
      '<div class="context-item" data-context-idx="' + idx + '" tabindex="0">' +
        '<span class="context-icon" aria-hidden="true">' + icon + '</span>' +
        '<button class="context-details" type="button" aria-expanded="false" aria-label="Preview ' + esc(name) + '" data-preview-ctx="' + idx + '">' +
          '<span class="context-title">' + esc(name) + '</span>' +
          '<span class="context-meta">' + meta + dirtyDot + '</span>' +
        '</button>' +
        '<button class="context-open" type="button" title="Open in editor" aria-label="Open ' + esc(name) + ' in editor" data-open-file="' + esc(item.relativePath || '') + '">👁</button>' +
        '<button class="context-remove" type="button" title="Remove context" aria-label="Remove ' + esc(name) + ' from context" data-drop-context="' + idx + '">×</button>' +
      '</div>'
    );
  }

  function paintContextShelf() {
    const shelf = document.getElementById("contextShelf");
    if (!shelf) return;

    const allItems = pendingContext.length + pending.length;
    shelf.hidden = allItems === 0;
    if (allItems === 0) { shelf.innerHTML = ''; return; }

    let html = '';

    // Context items (code selections, files, folders)
    const visibleLimit = contextShelfExpanded ? pendingContext.length : Math.min(pendingContext.length, MAX_VISIBLE_CONTEXT);
    for (let i = 0; i < visibleLimit; i++) {
      html += contextItemHTML(pendingContext[i], i);
    }

    // Overflow button
    const hidden = pendingContext.length - visibleLimit;
    if (hidden > 0) {
      html += '<button class="context-overflow" type="button" data-act="expand-shelf">+ ' + hidden + ' more context ' + (hidden === 1 ? 'item' : 'items') + '</button>';
    }

    // Image attachments
    for (let i = 0; i < pending.length; i++) {
      const a = pending[i];
      html += (
        '<div class="context-item context-item-image" tabindex="0">' +
          (a.src ? '<img class="context-thumb" src="' + esc(a.src) + '" alt="">' : '<span class="context-icon">🖼</span>') +
          '<button class="context-details" type="button">' +
            '<span class="context-title">' + esc(a.name) + '</span>' +
            '<span class="context-meta">Image</span>' +
          '</button>' +
          '<button class="context-remove" type="button" title="Remove" data-drop="' + i + '">×</button>' +
        '</div>'
      );
    }

    shelf.innerHTML = html;
  }

  document.addEventListener("click", (e) => {
    const switchBtn = e.target.closest('[data-act="switch-model"]');
    if (switchBtn) {
      const value = switchBtn.dataset.model || "";
      currentModel = value;
      vscode.postMessage({ type: "setModel", model: value, models: models });
      updateModelButtonBadge();
      renderFallbackBanner();
      return;
    }
    if (e.target.closest('[data-act="choose-model"]')) {
      openModelPicker();
      return;
    }
    const clearBtn = e.target.closest('[data-act="clear-queue"]');
    if (clearBtn) {
      queued = [];
      paintQueue();
      if (busy) setBusy(true);
      return;
    }
    const editBtn = e.target.closest('[data-act="edit-queue"]');
    if (editBtn) {
      const idx = parseInt(editBtn.dataset.idx, 10);
      const item = queued.splice(idx, 1)[0];
      if (item) {
        input.value = item.text;
        if (item.attachments) pending = item.attachments;
        if (item.contextItems) pendingContext = item.contextItems;
        paintContextShelf();
        autosize();
        input.focus();
      }
      paintQueue();
      if (busy) setBusy(true);
      return;
    }
    const unq = e.target.closest('[data-act="unqueue"]');
    if (unq) {
      const idx = parseInt(unq.dataset.idx, 10);
      queued.splice(idx, 1);
      paintQueue();
      if (busy) setBusy(true);
      return;
    }
    const dropCtx = e.target.closest("[data-drop-context]");
    if (dropCtx) {
      pendingContext.splice(parseInt(dropCtx.dataset.dropContext, 10), 1);
      contextShelfExpanded = false;
      paintContextShelf();
      return;
    }
    const expandShelf = e.target.closest('[data-act="expand-shelf"]');
    if (expandShelf) {
      contextShelfExpanded = true;
      paintContextShelf();
      return;
    }
    const previewBtn = e.target.closest('[data-preview-ctx]');
    if (previewBtn) {
      const idx = parseInt(previewBtn.dataset.previewCtx, 10);
      const item = pendingContext[idx];
      if (!item) return;
      const expanded = previewBtn.getAttribute('aria-expanded') === 'true';
      const card = previewBtn.closest('.context-item');
      if (expanded) {
        const prev = card.querySelector('.context-preview');
        const acts = card.querySelector('.context-preview-actions');
        if (prev) prev.remove();
        if (acts) acts.remove();
        previewBtn.setAttribute('aria-expanded', 'false');
      } else {
        const code = (item.ranges || []).map(function(r) { return r.text; }).join('\n…\n');
        if (!code) { vscode.postMessage({ type: 'openFile', path: item.relativePath }); return; }
        const pre = document.createElement('pre');
        pre.className = 'context-preview';
        pre.textContent = code;
        card.appendChild(pre);
        const acts = document.createElement('div');
        acts.className = 'context-preview-actions';
        acts.innerHTML = '<button type="button" data-open-file="' + esc(item.relativePath) + '">Open in editor</button><button type="button" data-drop-context="' + idx + '">Remove</button>';
        card.appendChild(acts);
        previewBtn.setAttribute('aria-expanded', 'true');
      }
      return;
    }
    const openFile = e.target.closest("[data-open-file]");
    if (openFile) {
      vscode.postMessage({ type: "openFile", path: openFile.dataset.openFile });
      return;
    }
    const x = e.target.closest("[data-drop]");
    if (!x) return;
    pending.splice(parseInt(x.dataset.drop, 10), 1);
    paintContextShelf();
  });

  document.addEventListener("keydown", function(e) {
    const focused = document.activeElement;
    if (!focused || !focused.closest('.context-item')) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const card = focused.closest('.context-item');
      const idx = card ? parseInt(card.dataset.contextIdx, 10) : -1;
      if (idx >= 0 && idx < pendingContext.length) {
        e.preventDefault();
        pendingContext.splice(idx, 1);
        contextShelfExpanded = false;
        paintContextShelf();
        input.focus();
      }
    }
  });

  /* The button is the stop control mid-turn. Enter queues; only pressing the
     button itself cancels, so a queued follow-up can never abort the run by
     accident. */
  send.addEventListener("click", (e) => {
    if (!busy) return;
    e.preventDefault();
    vscode.postMessage({ type: "stop" });
  });

  /* Ctrl+V of an image: the clipboard hands over bytes, but agy takes a path,
     so the host writes the bytes to disk and returns one. */
  input.addEventListener("paste", (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    let handled = false;
    for (const it of items) {
      if (it.kind !== "file" || !/^image\//.test(it.type)) continue;
      const file = it.getAsFile();
      if (!file) continue;
      handled = true;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        // Hold the data URL locally for the thumbnail. Round-tripping a
        // webview file URI back from the host was one more thing to get
        // wrong, and it rendered as a broken image; the bytes are already
        // here and `img-src data:` is already allowed by the CSP.
        pendingPreview.push(dataUrl);
        vscode.postMessage({
          type: "pasteImage",
          data: dataUrl,
          ext: (it.type.split("/")[1] || "png").replace("+xml", ""),
        });
      };
      reader.readAsDataURL(file);
    }
    // Only swallow the event for images; pasting text must still paste text.
    if (handled) e.preventDefault();
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      // submit() decides what Enter means — a slash command runs even while a
      // turn is streaming, so the busy check belongs in there, not here.
      submit();
    }
  });

  /* Shift+Tab cycles Auto -> Plan -> Accept edits, the way Claude Code does.
     Tab alone is left to the editor so focus traversal still works. */
  const MODE_CYCLE = ["", "plan", "accept-edits"];
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || !e.shiftKey) return;
    e.preventDefault();
    const next = MODE_CYCLE[(MODE_CYCLE.indexOf(currentMode) + 1) % MODE_CYCLE.length];
    currentMode = next;
    paintMode();
    vscode.postMessage({ type: "setMode", mode: next });
  });

  // Escape closes an open menu, which every menu in VS Code and Claude Code
  // does. Without it the only way out was clicking the chip again.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    sessionsLive = false;  // a history list still on its way stays closed
    const open = (picker && !picker.hidden) || (pickerTop && !pickerTop.hidden);
    if (open) {
      closePicker();
      input.focus();
      return;
    }
    // Esc cancels the turn, the way Claude Code and every terminal agent does.
    // Clicking a 26px circle was the only way to stop, which is why "how do I
    // stop it" was a question at all.
    if (busy) {
      e.preventDefault();
      vscode.postMessage({ type: "stop" });
    }
  });

  input.addEventListener("input", autosize);
  function autosize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + "px";
  }

  window.addEventListener("message", (event) => {
    const msg = event.data || {};
    switch (msg.type) {
      case "installing": {
        connState = "installing";
        connDetail = msg.text || "Installing Antigravity CLI in terminal…";
        if (!log.querySelector(".turn")) showEmpty();
        break;
      }
      case "installDetected": {
        connState = "connecting";
        connDetail = "Antigravity CLI installed! Connecting…";
        if (!log.querySelector(".turn")) showEmpty();
        break;
      }
      case "installPending": {
        connState = "bad";
        connNotFound = true;
        connDetail = msg.text || "Installation has not been detected yet. Check the terminal for details.";
        if (!log.querySelector(".turn")) showEmpty();
        break;
      }
      case "toolsNotice": {
        // A statement of what is on, not an error. It sits in the empty state's
        // place on first open and is gone the moment a turn starts.
        clearEmpty();
        const n = document.createElement("div");
        n.className = "tools-notice";
        n.textContent = msg.text || "";
        log.appendChild(n);
        scrollToLatest();
        break;
      }
      case "note": {
        // A panel command's answer (/export, /rename, /changelog…). Not a turn:
        // nothing was sent to agy.
        clearEmpty();
        const n = document.createElement("div");
        n.className = "tools-notice note";
        if (msg.markdown) renderMarkdownInto(n, msg.text || "");
        else n.textContent = msg.text || "";
        log.appendChild(n);
        scrollToLatest();
        break;
      }
      case "compacted": {
        const d = document.createElement("div");
        d.className = "compact-divider";
        d.textContent = "Conversation compacted · the next message continues from this summary";
        log.appendChild(d);
        lastUsage = lastCall = null;
        paintUsage();
        scrollToLatest();
        break;
      }
      case "toolsDenied": {
        const b = addTurn("error", msg.text || "A tool was denied.");
        const fix = document.createElement("button");
        fix.className = "chipbtn";
        fix.type = "button";
        fix.textContent = "Enable tool access";
        fix.style.marginTop = "8px";
        fix.addEventListener("click", () => {
          currentTools = true;
          vscode.postMessage({ type: "setTools", on: true });
          fix.textContent = "Enabled — ask again";
          fix.disabled = true;
        });
        b.parentElement.appendChild(fix);
        break;
      }
      case "replay": {
        const formatOlderLabel = (n) => "Load older messages (" + n.toLocaleString() + " earlier)";
        const buildReplayTurn = (t) => {
          const text = String((t && t.text) || "");
          if (t && t.role === "user") {
            const turn = document.createElement("div");
            turn.className = "turn user replayed";
            const label = document.createElement("div");
            label.className = "role";
            label.textContent = "";
            const bubble = document.createElement("div");
            bubble.className = "bubble";
            turn.dataset.raw = text;
            turn.append(label, bubble);
            renderUserPrompt(bubble, text);
            return turn;
          }
          if (t && t.role === "assistant") {
            const turn = document.createElement("div");
            turn.className = "turn assistant replayed";
            const label = document.createElement("div");
            label.className = "role";
            label.textContent = "Antigravity";
            const bubble = document.createElement("div");
            bubble.className = "bubble";
            renderMarkdownInto(bubble, text);
            turn.dataset.raw = text;
            turn.append(label, bubble);
            addCopyAction(bubble, text);
            return turn;
          }
          if (t && t.role === "error") {
            const turn = document.createElement("div");
            turn.className = "turn error replayed";
            const label = document.createElement("div");
            label.className = "role";
            label.textContent = "Error";
            const bubble = document.createElement("div");
            bubble.className = "bubble";
            bubble.textContent = text;
            turn.dataset.raw = text;
            turn.append(label, bubble);
            return turn;
          }
          const row = document.createElement("div");
          row.className = "turn tool replayed";
          row.dataset.state = "done";
          row.innerHTML = '<div class="role"><span class="toolname"></span></div>';
          row.querySelector(".toolname").textContent = text;
          return row;
        };

        const turns = msg.turns || [];
        if (msg.prepend) {
          if (msg.id && replayId && msg.id !== replayId) break;
          const prevHeight = log.scrollHeight;
          const prevTop = log.scrollTop;
          const frag = document.createDocumentFragment();
          for (const t of turns) frag.appendChild(buildReplayTurn(t));
          const moreBtn = log.querySelector(".replay-more");
          const head = log.querySelector(".replay-head");
          const anchor = moreBtn ? moreBtn.nextSibling : (head ? head.nextSibling : log.firstChild);
          log.insertBefore(frag, anchor);
          replayStartIndex = typeof msg.startIndex === "number" ? msg.startIndex : 0;
          if (msg.hasMore && replayStartIndex > 0) {
            if (moreBtn) {
              moreBtn.disabled = false;
              moreBtn.textContent = formatOlderLabel(replayStartIndex);
            }
          } else if (moreBtn) {
            moreBtn.remove();
          }
          log.scrollTop = prevTop + (log.scrollHeight - prevHeight);
          break;
        }

        clearEmpty();
        replayId = msg.id || "";
        replayStartIndex = typeof msg.startIndex === "number" ? msg.startIndex : 0;
        log.querySelectorAll(".replay-more, .replay-note").forEach((el) => el.remove());

        let head = log.querySelector(".replay-head");
        if (!head) {
          head = document.createElement("div");
          head.className = "replay-head";
          head.textContent = "Earlier in this conversation";
          log.appendChild(head);
        }
        if (msg.hasMore && replayStartIndex > 0) {
          const moreBtn = document.createElement("button");
          moreBtn.type = "button";
          moreBtn.className = "replay-more";
          moreBtn.dataset.act = "load-older";
          moreBtn.textContent = formatOlderLabel(replayStartIndex);
          log.appendChild(moreBtn);
        }
        const frag = document.createDocumentFragment();
        for (const t of turns) frag.appendChild(buildReplayTurn(t));
        log.appendChild(frag);
        // Only say what is missing when something IS missing. A full replay
        // needs no apology.
        if (!msg.full) {
          const note = document.createElement("div");
          note.className = "replay-note";
          note.textContent = msg.origin === "panel"
            // We started it, but before the panel kept its own replies. Do not
            // call it a terminal conversation — that is what confused people.
            ? "Replies from before this update were not saved, so only the " +
              "prompts and tool calls are shown here. New turns are kept in " +
              "full — keep going."
            : "This one was run in the terminal, so agy's transcript has its " +
              "prompts and tool calls but not its replies. It still has the " +
              "full history; keep asking.";
          log.appendChild(note);
        }
        scrollToLatest();
        break;
      }
      case "media":
        showMedia(msg.items);
        break;
      case "tree":
        showTree(msg.dir || "", msg.entries || []);
        break;
      case "version":
        extVersion = msg.version || "";
        extAuthor = msg.author || "";
        if (!log.querySelector(".turn")) showEmpty();
        break;
      case "status":
        if (msg.connecting) {
          connState = "connecting";
        } else if (msg.connected) {
          connected = true;
          connState = "ok";
          connDetail = "";
        } else {
          connected = false;
          connState = "bad";
          connNotFound = !!msg.notFound;
          connDetail = msg.detail || "agy did not respond";
        }
        // Repaint only while the panel is empty — never disturb a transcript.
        if (!log.querySelector(".turn")) showEmpty();
        break;
      case "models":
        // A message without a `models` field carries only availability or a new
        // selection. Overwriting the list on those emptied the menu.
        if (Array.isArray(msg.models)) {
          models = msg.models;
          modelLabels = msg.modelLabels || {};
          modelsReason = msg.reason || "";
        }
        currentModel = msg.current || "";
        if (msg.availability) {
          for (const [k, v] of Object.entries(msg.availability)) {
            availabilityByModel.set(k, v);
          }
          startQuotaCountdown();
        }
        applyQuotaReset();
        if (msg.show !== false && document.activeElement === modelBtn) { /* no-op */ }
        if (msg.open) {
          const dismissed = modelsDismissed;
          modelsAwaited = modelsDismissed = false;
          if (!dismissed) openPicker("Model", modelRows(), "model");
        }
        break;
      case "modes":
        currentMode = msg.mode || "";
        currentEffort = msg.effort || "";
        currentSandbox = !!msg.sandbox;
        currentTools = !!msg.tools;
        extraFolders = msg.folders || 0;
        if (msg.orchestrator && typeof msg.orchestrator === "object") {
          orchState = {
            supported: !!msg.orchestrator.supported,
            planner: msg.orchestrator.planner || "",
            executor: msg.orchestrator.executor || "",
            cliPlanner: msg.orchestrator.cliPlanner || "",
            cliExecutor: msg.orchestrator.cliExecutor || "",
          };
        }
        paintMode();
        paintEffort();
        // The chip owns ONE decision: how agy executes. Effort, sandbox and
        // context each get their own slash command, so this menu is a short
        // list of mutually exclusive choices rather than a settings drawer.
        if (msg.open === "mode") {
          openPicker("Agent mode", [
            { act: "mode", value: "", name: "Auto", icon: modeIcon(""),
              meta: "agy decides when to ask — its own default", on: currentMode === "" },
            { act: "mode", value: "plan", name: "Plan", icon: modeIcon("plan"),
              meta: "explore and propose a plan, never write", on: currentMode === "plan" },
            { act: "mode", value: "accept-edits", name: "Accept edits", icon: modeIcon("accept-edits"),
              meta: "apply file edits without asking first", on: currentMode === "accept-edits" },
          ], "mode", "⇧⇥ to switch");
        } else if (msg.open === "effort" || msg.open === "sandbox") {
          // One surface. Whether you arrive from the chip or from "/", the
          // control you want is a row you adjust in place.
          openExecution();
        } else if (picker && !picker.hidden && picker.dataset.kind === "model") {
          openPicker("Model", modelRows(), "model");
        } else if (picker && !picker.hidden && picker.dataset.kind === "effort") {
          openExecution();
        }
        break;
      case "files":
        if (picker) picker.dataset.kind = "files";
        openPicker("Add context", (msg.files || []).map((f) => ({
          act: "file", value: f.rel, name: f.name, meta: f.rel,
        })), "files");
        break;
      case "mcp":
        openPicker("MCP servers", (msg.servers || []).map((m) => ({
          act: "noop", value: "", name: m.name, meta: m.detail,
        })), "mcp");
        break;
      case "skills":
        openPicker("Skills", (msg.skills || []).map((s) => ({
          act: "noop", value: "", name: s.name, meta: s.description,
        })));
        break;
      case "agents":
        openPicker("Custom agents", (msg.agents || []).map((a) => ({
          act: "noop", value: "", name: a, meta: "",
        })));
        break;
      case "folders":
        openPicker("Workspace folders in scope", (msg.folders || []).map((f, i) => ({
          act: "noop", value: "",
          name: f.split(/[\\/]/).filter(Boolean).pop() || f,
          // The first is the working directory; the rest ride on --add-dir.
          meta: i === 0 ? "cwd" : "--add-dir",
        })));
        break;
      case "sessions": {
        const incoming = msg.sessions || [];
        if (msg.offset > 0) {
          const seen = new Set(loadedSessions.map((s) => s.id));
          for (const s of incoming) {
            if (!seen.has(s.id)) {
              seen.add(s.id);
              loadedSessions.push(s);
            }
          }
        } else {
          loadedSessions = incoming.slice();
        }
        sessionMeta = { current: msg.current || "", hasMore: !!msg.hasMore, total: msg.total };
        // agy keeps no folder per conversation and its store is never written
        // to, so the folder tabs and Delete show only if a host offers them.
        sessionCaps = { scope: msg.scope != null, remove: !!msg.canDelete };
        // Replies to our own asks carry its id: skip an older one, or one
        // that lands after the list was closed.
        if (msg.requestId != null && (Number(msg.requestId) !== sessionSeq || !sessionsLive)) break;
        paintSessions();
        break;
      }
      case "slashCatalog":
        if (msg.commands && msg.commands.length) {
          cachedCommands = msg.commands;
        }
        break;
      case "slash":
        if (msg.requestId != null && Number(msg.requestId) !== slashRequestId) {
          break;
        }
        // Only the unfiltered catalog is worth keeping. Caching the answer to
        // "/mo" left every later menu with just the commands matching it.
        if (msg.commands && msg.commands.length && /^\/?$/.test(String(msg.query || "").trim())) {
          cachedCommands = msg.commands;
        }
        // An answer to a menu that has since closed must not reopen it.
        if (msg.requestId != null && (picker.hidden || picker.dataset.kind !== "slash")) break;
        openPicker("Commands", renderSlashRows(msg.commands || []), "slash");
        break;
      case "prefill":
        if (msg.text) {
          input.value = (input.value.trim() ? input.value.replace(/\s+$/, "") + "\n\n" : "") + String(msg.text);
          autosize();
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
        break;
      case "title":
        setTitle(msg.title || "");
        break;
      case "addCodeContext":
        if (msg.item) {
          mergeCodeContext(msg.item);
          paintContextShelf();
          input.focus();
        }
        break;
      case "pasted":
        pending.push({
          path: msg.path,
          src: msg.src || pendingPreview.shift() || "",
          name: msg.name,
        });
        paintContextShelf();
        input.focus();
        break;
      case "pasteFailed":
        addTurn("error", "Could not attach the pasted image: " + (msg.reason || "unknown"));
        break;
      case "attached":
        // Insert references, not bytes: agy reads the files itself via @path.
        input.value = (input.value.trim() + " " + (msg.refs || []).join(" ")).trim() + " ";
        input.focus();
        autosize();
        break;
      case "resumed":
        setTitle(msg.title || "");
        replayId = msg.id || "";
        replayStartIndex = 0;
        queued = [];
        paintQueue();
        toolRows = {};
        lastUsage = lastCall = null;
        paintUsage();
        log.innerHTML = "";
        showEmpty();
        setBusy(false);
        break;
      case "externalPrompt":
        addTurn("user", msg.text || "");
        thinkingTurn = thinking();
        setBusy(true);
        break;
      case "tool":
        toolRow(msg);
        {
          const isToolActive = String(msg.state || "").toLowerCase() === "active";
          if (isToolActive) {
            // Not stopElapsed(): that also cleared the tool timer toolRow just started.
            if (thinkingTurn) { stopThinkingTimers(); retireThinking(thinkingTurn); thinkingTurn = null; }
          } else {
            if (busy && !live && !thinkingTurn) {
              thinkingTurn = thinking();
            } else if (thinkingTurn) {
              log.appendChild(thinkingTurn);
              scrollToLatest();
            }
          }
        }
        break;
      case "usage":
        lastUsage = msg.usage;
        if (!msg.final && inputOf(msg.usage).all) { lastCall = msg.usage; lastCallModel = modelKey(); }
        paintUsage();
        refreshUsageMenu();
        break;
      case "quota":
        quota = Array.isArray(msg.groups) ? msg.groups : [];
        applyQuotaReset();
        paintQuota();
        refreshUsageMenu();
        break;
      case "init":
        break;
      case "resultText":
        // Only used when the run produced no text_delta at all, so a normal
        // turn is never rendered twice.
        if (!liveRaw && msg.text) {
          if (thinkingTurn) { stopElapsed(); retireThinking(thinkingTurn); thinkingTurn = null; }
          const b = addTurn("assistant", "");
          renderMarkdownInto(b, msg.text);
          b.parentElement.dataset.raw = msg.text;
          addCopyAction(b, msg.text);
        }
        break;
      case "start":
        // First real signal; the dots are already up from submit().
        break;
      case "chunk":
        // An empty delta is not the start of an answer. Opening a bubble on one
        // tore down the thinking dots and left a blank turn sitting there while
        // agy was still working.
        if (!msg.text) break;
        if (!live) {
          stopElapsed();
          if (thinkingTurn) {
            retireThinking(thinkingTurn);
            thinkingTurn = null;
          }
          live = addTurn("assistant", "");
          live.classList.add("streaming");
          liveRaw = "";
        }
        liveRaw += msg.text;
        // Re-rendering the whole bubble per chunk is wasteful on long answers;
        // coalesce to ~10fps. The final render happens on "done" regardless.
        if (!renderTimer) {
          renderTimer = setTimeout(() => {
            renderTimer = null;
            if (live) { renderMarkdownInto(live, liveRaw); scrollToLatest(); }
          }, 90);
        }
        scrollToLatest();
        break;
      case "error":
        stopElapsed();
        if (thinkingTurn) {
          thinkingTurn.remove();
          thinkingTurn = null;
        }
        if (live) live.classList.remove("streaming");
        live = null;
        setBusy(false);
        drainQueueToInput();
        {
          const b = addTurn("error", msg.text || "Something went wrong.");
          if (msg.needsPermission) {
            const fix = document.createElement("button");
            fix.className = "chipbtn";
            fix.type = "button";
            fix.textContent = "Open agy settings";
            fix.style.marginTop = "6px";
            fix.addEventListener("click", () => vscode.postMessage({ type: "openPermissions" }));
            b.parentElement.appendChild(fix);
          }
        }
        break;
      case "done":
        if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
        if (live && liveRaw) {
          renderMarkdownInto(live, liveRaw);
          live.parentElement.dataset.raw = liveRaw;
          addCopyAction(live, liveRaw);
          if (currentMode === "plan" && !msg.stopped) {
            addPlanActions(live, liveRaw);
          }
        }
        liveRaw = "";
        stopElapsed();
        if (thinkingTurn) {
          thinkingTurn.remove();
          thinkingTurn = null;
        }
        if (live) live.classList.remove("streaming");
        live = null;
        setBusy(false);
        if (msg.stopped) {
          drainQueueToInput();
        } else {
          setTimeout(sendNextQueued, 0);
        }
        break;
    }
  });

  /* ---------- picker: models, history, slash commands ---------- */

  const SLASH_ICONS = {
    "/model": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M8 2l5 3v6l-5 3-5-3V5l5-3z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
    "/clear": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M3 4h10M6 4V2.5h4V4M5 4v9.5h6V4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    "/help": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM6.5 6a1.5 1.5 0 1 1 3 0c0 1-1.5 1.5-1.5 2.5M8 11.5h.01" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    "/skills": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M3 3h10v10H3z" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 6h4M6 9h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    "/mcp": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M2.5 4.5h11v7h-11zM5.5 8h5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
    "/add-dir": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M2.5 4.5h4l1.5 2h5.5v6h-11z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
    "/resume": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.5-3.5M3 4.5V8h3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    "/diff": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M6 3v10M10 3v10M3 6h10M3 10h10" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
    "/copy": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M11 3H4a1.5 1.5 0 0 0-1.5 1.5v7" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
  };

  const SLASH_ICON_KEY = {
    "/model": "model", "/effort": "effort", "/permissions": "shield", "/compact": "compact", "/clear": "clear",
    "/resume": "resume", "/name": "name", "/init": "init", "/rules": "rules", "/review": "review", "/status": "status",
    "/usage": "usage", "/export": "export", "/copy": "copy", "/skills": "skills", "/mcp": "mcp", "/settings": "settings", "/help": "help",
  };
  const DEFAULT_SLASH_COMMANDS = [
    { name: "/model", description: "Set the active model", target: "native" },
    { name: "/effort", description: "Reasoning effort", target: "native" },
    { name: "/compact", description: "Summarize the conversation and continue from the summary", target: "native" },
    { name: "/clear", description: "Clear conversation and start a new one", target: "native" },
    { name: "/resume", description: "Browse and resume past conversations", target: "native" },
    { name: "/init", description: "Create or improve AGENTS.md for this codebase", target: "native" },
    { name: "/memory", description: "Open AGENTS.md / GEMINI.md", target: "native" },
    { name: "/review", description: "Review uncommitted changes", target: "native" },
    { name: "/context", description: "Show token usage of the last turn", target: "native" },
    { name: "/export", description: "Save the conversation as Markdown", target: "native" },
    { name: "/copy", description: "Copy the last response to clipboard", target: "native" },
    { name: "/rename", description: "Rename the current conversation", target: "native" },
    { name: "/mcp", description: "MCP servers agy will connect to", target: "native" },
    { name: "/skills", description: "List installed skills", target: "native" },
    { name: "/agents", description: "List custom agents", target: "native" },
    { name: "/add-dir", description: "Show workspace folders in scope", target: "native" },
    { name: "/config", description: "Open Antigravity settings", target: "native" },
    { name: "/permissions", description: "Open agy permission settings", target: "native" },
    { name: "/changelog", description: "Show agy release notes", target: "native" },
    { name: "/sandbox", description: "Sandboxed terminal access", target: "native" },
    { name: "/help", description: "Show available commands", target: "native" },
    { name: "/diff", description: "View uncommitted changes and per-turn diffs", target: "session" },
    { name: "/planning", description: "Plan before executing — for complex tasks", target: "session" },
    { name: "/usage", description: "Show quota left, context size and cache use", target: "native" },
    { name: "/artifact", description: "View and review artifacts", target: "session" },
    { name: "/btw", description: "Ask a side question without interrupting", target: "session" },
    { name: "/credits", description: "Show remaining credits", target: "session" },
    { name: "/exit", description: "Exit the session", target: "session" },
    { name: "/fast", description: "Execute tasks directly — faster", target: "session" },
    { name: "/feedback", description: "Submit feedback", target: "session" },
    { name: "/fork", description: "Branch the conversation", target: "session" },
    { name: "/goal", description: "Run until specified goal is finished", target: "session" },
    { name: "/grill-me", description: "Interview me to align on a plan", target: "session" },
    { name: "/hooks", description: "Manage hook configurations", target: "session" },
    { name: "/keybindings", description: "Set custom keybindings", target: "session" },
    { name: "/logout", description: "Log out and clear saved credentials", target: "session" },
    { name: "/open", description: "Open a file or view edited files", target: "session" },
    { name: "/rewind", description: "Rewind to a previous message", target: "session" },
    { name: "/schedule", description: "Run an instruction on a schedule", target: "session" },
    { name: "/statusline", description: "Toggle or configure statusline", target: "session" },
    { name: "/tasks", description: "View background tasks", target: "session" },
    { name: "/title", description: "Toggle custom terminal window title", target: "session" }
  ];

  /* Commands that take text after the name, like Claude Code's /compact. */
  const ARG_COMMANDS = new Set(["/compact", "/review"]);
  let cachedCommands = [];

  function renderSlashRows(cmds) {
    return (cmds || []).map((c) => {
      const row = {
        act: "slash",
        value: c.name,
        name: c.name,
        icon: iconFor(SLASH_ICON_KEY[c.name]) || SLASH_ICONS[c.name] || '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><path d="M5 12l6-8M4 5h2M10 11h2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
        meta: c.description,
        tui: c.target === "session",
      };
      if (c.name === "/effort") {
        if (orchestratorControlsActive()) {
          row.act = "openEffort"; row.value = "";
          row.meta = orchestratorSummary() || "Configure Planner & Executor";
        } else {
          row.act = "noop"; row.control = effortSliderHtml(); row.controlKind = "effort";
          row.meta = effortText() || "Reasoning effort";
        }
      } else if (c.name === "/sandbox") {
        row.act = "noop"; row.control = toggleHtml("sandbox", currentSandbox);
        row.controlKind = "sandbox"; row.meta = "Sandboxed terminal access";
      }
      return row;
    });
  }

  function openSlashMenu() {
    const list = cachedCommands.length ? cachedCommands : DEFAULT_SLASH_COMMANDS;
    openPicker("Commands", renderSlashRows(list), "slash");
    vscode.postMessage({ type: "listSlash", query: "/" });
  }

  const picker = document.getElementById("picker");
  const pickerTop = document.getElementById("pickerTop");
  const modelBtn = document.getElementById("modelBtn");
  const historyBtn = document.getElementById("historyBtn");
  const newBtn = document.getElementById("newBtn");

  /* Click anywhere else and the menu goes away, which is what every menu in
     VS Code does. Escape worked and clicking the chip again worked, but a
     click on the transcript left it hanging over the answer.

     Bound in the CAPTURE phase so it runs before the pickers' own handlers.
     In the bubble phase a row click would close the menu and then be
     re-examined against a picker that had already been emptied. */
  document.addEventListener("click", (e) => {
    // Clicking away before the history list arrives cancels it too.
    if (!(e.target.closest && e.target.closest("#historyBtn, .picker"))) sessionsLive = false;
    const closed = (picker || {}).hidden !== false && (pickerTop || {}).hidden !== false;
    if (closed) return;
    // Inside a menu: it handles its own clicks.
    if (e.target.closest(".picker")) return;
    // On the control that opened it: that button toggles, and closing here
    // first would make it reopen immediately.
    if (e.target.closest(
      "#plusBtn, #slashBtn, #quotaBtn, #modelBtn, #modeBtn, #effortBtn, #historyBtn, #newBtn"
    )) { return; }
    closePicker();
  }, true);
  let models = [];
  /* agy's own display names, keyed by model id. Empty for older agy builds,
     which printed ids alone — describeModel() covers that case. */
  let modelLabels = {};
  /* Why the list is empty, in agy's words, when it is. */
  let modelsReason = "";
  let currentModel = "";
  const modeBtn = document.getElementById("modeBtn");
  let currentMode = "";
  let currentEffort = "";
  let currentSandbox = false;
  let currentTools = false;
  let extraFolders = 0;
  let orchState = { supported: false, planner: "", executor: "", cliPlanner: "", cliExecutor: "" };

  const MODE_LABEL = { "": "Auto", "plan": "Plan", "accept-edits": "Accept edits" };

  /* A glyph per mode, the way Claude Code marks its modes. Each says what the
     mode does: a bolt for "just go", a document for "plan first", brackets for
     "write the code". Inline SVG so no icon font has to load. */
  const MODE_ICON = {
    "": '<path d="M9 2 4 9h3.2L7 14l5-7H8.8L9 2z" fill="currentColor"/>',
    "plan":
      '<path d="M4.2 2.6h7.6v10.8H4.2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
      '<path d="M6 5.6h4M6 8h4M6 10.4h2.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
    "accept-edits":
      '<path d="M6 5.4 3.4 8 6 10.6M10 5.4 12.6 8 10 10.6" fill="none" stroke="currentColor" ' +
      'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  };

  function modeIcon(value) {
    return '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true">' +
      (MODE_ICON[value] || "") + "</svg>";
  }

  /* "model" as a label read like a placeholder bug. Empty means the CLI's own
     default, so say that; otherwise trim the vendor prefix that makes every
     name look identical in a narrow chip. */
  /* agy names its own models; use that name. The slug fallback is for agy
     builds that print ids alone. */
  function shortModel(m) {
    if (!m) return "Default";
    if (isOrchestratorModel(m)) return "Orchestrator";
    return familyLabel(m, splitModel(m).level);
  }

  function paintMode() {
    if (!modeBtn) return;
    const t = document.getElementById("modeText");
    if (t) t.textContent = MODE_LABEL[currentMode] || "Auto";
    modeBtn.classList.toggle("on", currentMode === "plan");
  }

  /* Reasoning effort was invisible until you went hunting through the command
     list, and the /effort row promised a slider you could not see. A chip makes
     the current value readable at a glance and opens the slider in one click,
     the same contract the model and mode chips already have. */
  function paintEffort() {
    // The model chip carries the level ("Gemini 3.1 Pro High"), as Claude's does.
    updateModelButtonBadge();
    const btn = document.getElementById("effortBtn");
    if (!btn) return;
    const t = document.getElementById("effortText");
    if (t) {
      t.textContent = effortText() || (orchestratorControlsActive() ? "Auto" : "Default");
    }
    if (isOrchestratorModel(currentModel)) {
      const pText = orchState.planner ? (modelLabels[orchState.planner] || orchState.planner) : (orchState.cliPlanner || "Auto");
      const eText = orchState.executor ? (modelLabels[orchState.executor] || orchState.executor) : (orchState.cliExecutor || "Auto");
      btn.title = "Orchestrator · Planner: " + pText + " · Executor: " + eText;
      const lvl = EFFORT_ORDER.indexOf(splitModel(roleEffectiveId("planner")).level);
      btn.dataset.level = String(lvl < 0 ? 0 : Math.min(3, lvl + 1));
      return;
    }
    btn.title = "";
    // The gauge fills to the level, so the setting reads without the word.
    const lvl = EFFORT_ORDER.indexOf(effortNow());
    btn.dataset.level = String(lvl < 0 ? 0 : Math.min(3, lvl + 1));
  }

  /* `agy models` answers about a second after the menu opens. Remember a menu
     closed in the meantime, or the late reply pops it open again. */
  let modelsAwaited = false, modelsDismissed = false;

  function closePicker() {
    if (modelsAwaited && picker && !picker.hidden) modelsDismissed = true;
    // A history reply that lands after the list was dismissed must not reopen it.
    clearTimeout(sessionTimer);
    sessionsLive = false;
    for (const el of [picker, pickerTop]) {
      if (el) { el.hidden = true; el.innerHTML = ""; }
    }
  }

  /* History and New sit in the top bar, so their menu drops from the top; the
     composer controls open upward from the composer. A menu that appears at
     the far end of the panel from the button you pressed reads as unrelated. */
  function anchorFor(kind) {
    return kind === "past" ? (pickerTop || picker) : picker;
  }

  /* Update a menu in place. Rebuilding it replaced the very elements that were
     animating, hovered or focused: switches snapped instead of sliding, and the
     quota countdown reset the menu every second. */
  function morph(from, to) {
    if (from.isEqualNode(to)) return;
    if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) { from.replaceWith(to); return; }
    if (from.nodeType !== 1) { from.nodeValue = to.nodeValue; return; }
    if (from.classList.contains("pressed")) return;   // a slider under the pointer
    if (from.nodeName === "SELECT" && from === document.activeElement) return;
    for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
    for (const a of [...to.attributes]) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
    const a = [...from.childNodes], b = [...to.childNodes];
    if (a.length !== b.length) { from.replaceChildren(...b); }
    else { a.forEach((n, i) => morph(n, b[i])); }
    if (from.nodeName === "SELECT") from.value = to.value;
  }

  function morphHtml(el, html) {
    const next = el.cloneNode(false);
    next.innerHTML = html;
    morph(el, next);
  }


  /* ---------- past conversations (Claude Code's session list) ----------
     A search box, This folder / All, then one 28px row per conversation:
     name, the folder it ran in when that is not this one, and the time.
     Rename and Delete appear on hover, where the time was. */
  let sessionQuery = "";
  let sessionScope = "folder";
  let sessionMeta = { current: "", hasMore: false, total: 0 };
  let sessionCaps = { scope: false, remove: false };
  const ICON_SEARCH = '<svg viewBox="0 0 16 16" class="sess-search-ico" aria-hidden="true"><circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.2 10.2 13.5 13.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
  const ICON_PENCIL = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.6 3.2l2.2 2.2-7.1 7.1-2.8.6.6-2.8z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.6 8.5h4.8l.6-8.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  /* "now", "5m", "6h", "1d", "3w", "2mo", "1y": Claude's short relative times. */
  function rel(ms) {
    const s = Math.round((Date.now() - Number(ms || 0)) / 1000);
    if (!isFinite(s) || s < 45) return "now";
    const m = Math.round(s / 60);
    if (m < 60) return m + "m";
    const h = Math.round(m / 60);
    if (h < 24) return h + "h";
    const d = Math.round(h / 24);
    if (d < 7) return d + "d";
    if (d < 30) return Math.round(d / 7) + "w";
    if (d < 365) return Math.max(1, Math.round(d / 30)) + "mo";
    return Math.round(d / 365) + "y";
  }

  const ICON_LOCAL = '<svg viewBox="0 0 16 16" class="sess-tab-ico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="8" rx="1"/><path d="M6 13.5h4M8 11v2.5"/></g></svg>';
  const ICON_ALL = '<svg viewBox="0 0 16 16" class="sess-tab-ico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.5h4l1.2 1.5h5.8v6h-11z"/><path d="M4.5 3.5h3.2l1 1.2"/></g></svg>';

  function requestSessions(offset) {
    sessionsLive = true;
    // A fresh list is numbered so a stale reply can be dropped; "Show older"
    // pages keep the plain request the pagination has always sent.
    const m = { type: "listSessions" };
    if (offset) m.offset = offset;
    else m.requestId = String(++sessionSeq);
    if (sessionQuery) m.query = sessionQuery;
    if (sessionScope === "all") m.scope = "all";
    vscode.postMessage(m);
  }

  function highlight(text, query) {
    const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    let html = esc(text);
    if (!words.length) return html;
    for (const w of words) {
      const re = new RegExp("(" + esc(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "gi");
      html = html.replace(/(<[^>]*>)|([^<]+)/g, (m, tag, txt) => tag ? tag : txt.replace(re, '<mark class="sess-hl">$1</mark>'));
    }
    return html;
  }

  function sessionRowsHtml() {
    if (!loadedSessions.length) {
      return '<div class="sess-empty">' + (sessionQuery
        ? "No conversations match \u201c" + esc(sessionQuery) + "\u201d."
        : "Nothing to show yet.") + "</div>";
    }
    let html = "";
    for (const s of loadedSessions) {
      const name = s.title || "Untitled conversation";
      html +=
        '<button type="button" class="pick sess' + (s.id === sessionMeta.current ? " on" : "") +
        '" data-act="session" data-value="' + esc(s.id) + '" title="' + esc(name + (s.folder ? " \u2014 " + s.folder : "") + " \u00b7 " + when(s.mtime)) + '">' +
        '<span class="name">' + highlight(name, sessionQuery) + "</span>" +
        '<span class="sess-right"><span class="meta">' + esc(rel(s.mtime)) + "</span>" +
        '<span class="sess-actions">' +
        '<span class="sess-act" role="button" tabindex="-1" data-sact="rename" data-id="' + esc(s.id) + '" title="Rename" aria-label="Rename">' + ICON_PENCIL + "</span>" +
        (sessionCaps.remove ? '<span class="sess-act" role="button" tabindex="-1" data-sact="delete" data-id="' + esc(s.id) + '" title="Delete" aria-label="Delete">' + ICON_TRASH + "</span>" : "") +
        "</span></span></button>";
    }
    if (sessionMeta.hasMore) {
      const remaining = typeof sessionMeta.total === "number" ? Math.max(0, sessionMeta.total - loadedSessions.length) : 0;
      html += '<button type="button" class="pick sess-more" data-act="moreSessions" data-value="' + loadedSessions.length + '">' +
        '<span class="name">Show older conversations\u2026</span><span class="meta">' + (remaining ? remaining + " more" : "") + "</span></button>";
    }
    return html;
  }

  function paintSessions() {
    const target = anchorFor("past");
    if (!target) return;
    const list = target.dataset.kind === "past" && !target.hidden ? target.querySelector(".sess-list") : null;
    if (list) {
      const top = list.scrollTop;
      list.innerHTML = sessionRowsHtml();
      list.scrollTop = top;
      return;
    }
    closePicker();
    target.dataset.kind = "past";
    target.innerHTML =
      '<div class="sess-head">' +
      '<div class="sess-scope" role="tablist"' + (sessionCaps.scope ? "" : " hidden") + '>' +
      '<button type="button" role="tab" class="sess-tab' + (sessionScope === "folder" ? " on" : "") + '" data-scope="folder">' + ICON_LOCAL + "This folder</button>" +
      '<button type="button" role="tab" class="sess-tab' + (sessionScope === "all" ? " on" : "") + '" data-scope="all">' + ICON_ALL + "All</button>" +
      "</div>" +
      '<label class="sess-search">' + ICON_SEARCH +
      '<input type="text" class="sess-query" placeholder="Search sessions\u2026" spellcheck="false" autocomplete="off" aria-label="Search sessions" value="' + esc(sessionQuery) + '"></label>' +
      "</div>" +
      '<div class="sess-list" role="listbox" aria-label="Past conversations">' + sessionRowsHtml() + "</div>";
    target.hidden = false;
    // Hang it under the history button, right edges lined up, like Claude's.
    const hb = document.getElementById("historyBtn");
    const bar = target.parentElement;
    if (hb && bar && bar.classList.contains("statusbar")) {
      const r = bar.getBoundingClientRect().right - hb.getBoundingClientRect().right;
      target.style.right = Math.max(6, Math.round(r)) + "px";
    }
    const q = target.querySelector(".sess-query");
    q.addEventListener("input", () => {
      clearTimeout(sessionTimer);
      sessionTimer = setTimeout(() => { sessionQuery = q.value.trim(); requestSessions(0); }, 150);
    });
    q.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const first = target.querySelector(".pick.sess");
        if (first) first.click();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const first = target.querySelector(".pick");
        if (first) first.focus();
      }
    });
  }

  function startRename(row, id) {
    const nameEl = row.querySelector(".name");
    if (!nameEl || row.querySelector(".sess-rename")) return;
    const old = nameEl.textContent;
    const box = document.createElement("input");
    box.className = "sess-rename";
    box.value = old;
    box.setAttribute("aria-label", "Conversation name");
    nameEl.replaceWith(box);
    row.classList.add("editing");
    box.focus();
    box.select();
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const t = box.value.replace(/\s+/g, " ").trim();
      const span = document.createElement("span");
      span.className = "name";
      span.textContent = save && t ? t : old;
      box.replaceWith(span);
      row.classList.remove("editing");
      if (save && t && t !== old) {
        const s = loadedSessions.find((x) => x.id === id);
        if (s) s.title = t;
        vscode.postMessage({ type: "renameSession", id, title: t });
      }
    };
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    box.addEventListener("blur", () => finish(true));
  }

  /* Runs before the generic row handler: actions, tabs and the rename box
     must not also resume the conversation they sit on. */
  function onSessionChrome(e) {
    const target = e.currentTarget;
    if (target.dataset.kind !== "past") return;
    if (e.target.closest(".sess-rename, .sess-search")) { e.stopPropagation(); return; }
    const tab = e.target.closest(".sess-tab");
    if (tab) {
      e.stopPropagation();
      if (tab.dataset.scope !== sessionScope) {
        sessionScope = tab.dataset.scope === "all" ? "all" : "folder";
        target.querySelectorAll(".sess-tab").forEach((t) => t.classList.toggle("on", t === tab));
        requestSessions(0);
      }
      return;
    }
    const act = e.target.closest(".sess-act");
    if (!act) return;
    e.stopPropagation();
    e.preventDefault();
    const id = act.dataset.id;
    if (act.dataset.sact === "rename") {
      startRename(act.closest(".pick"), id);
    } else if (act.dataset.sact === "delete") {
      const m = { type: "deleteSession", id };
      if (sessionQuery) m.query = sessionQuery;
      if (sessionScope === "all") m.scope = "all";
      vscode.postMessage(m);
    }
  }

  if (pickerTop) pickerTop.addEventListener("contextmenu", (e) => {
    const row = e.target.closest && e.target.closest(".pick.sess");
    if (!row) return;
    e.preventDefault();
    pickerTop.querySelectorAll(".pick.sess.show-actions").forEach((r) => r.classList.remove("show-actions"));
    row.classList.add("show-actions");
    row.focus();
  });

  /* ---------- header title ---------- */
  const titleBtn = document.getElementById("titleBtn");
  function setTitle(t) {
    if (!titleBtn) return;
    const text = String(t || "").replace(/\s+/g, " ").trim();
    titleBtn.querySelector(".title-inner").textContent = text;
    titleBtn.hidden = !text;
    titleBtn.title = text ? text + " \u2014 click to rename" : "";
  }
  if (titleBtn) titleBtn.addEventListener("click", () => vscode.postMessage({ type: "renameConversation" }));
  const termBtn = document.getElementById("termBtn");
  if (termBtn) termBtn.addEventListener("click", () => vscode.postMessage({ type: "openInTerminal" }));

  function openPicker(title, rows, kind, hint) {
    const k = kind || title.toLowerCase().split(" ")[0];
    const target = anchorFor(k);
    if (!target) return;
    if (k === "model") hint = switchCost();
    if ((k === "model" || k === "effort") && rows.length && !target.hidden && target.dataset.kind === k) {
      morphHtml(target, '<div class="picker-head">' + esc(title) +
        (hint ? '<span class="picker-hint">' + esc(hint) + "</span>" : "") + "</div>" + rowsHtml(rows));
      return;
    }
    closePicker();               // only one menu open at a time
    const picker = target;       // shadow: the rest of this function is generic
    picker.dataset.kind = k;
    if (!rows.length) {
      picker.innerHTML =
        '<div class="picker-head">' + esc(title) + "</div>" +
        '<div class="picker-head" style="text-transform:none">Nothing to show.</div>';
      picker.hidden = false;
      return;
    }
    picker.innerHTML =
      '<div class="picker-head">' + esc(title) +
      (hint ? '<span class="picker-hint">' + esc(hint) + "</span>" : "") + "</div>" +
      rowsHtml(rows);
    picker.hidden = false;
  }

  function rowHtml(r) {
    const tag = r.interactive ? "div" : "button";
    const typeAttr = r.interactive ? "" : ' type="button"';
    return (
      "<" + tag + ' class="pick' + (r.on ? " on" : "") + (r.cmd ? " cmd" : "") + (r.interactive ? " orch-row" : "") + '"' +
      typeAttr + ' data-act="' + esc(r.act) + '" data-value="' + esc(r.value) + '">' +
      // r.icon is our own SVG constant, never model or file data, so it is
      // the one field inserted without escaping.
      (r.icon || "") +
      '<span class="name">' + esc(r.name) + "</span>" +
      '<span class="meta">' + esc(r.meta || "") + "</span>" +
      (r.tui ? '<span class="tui">TUI only</span>' : "") +
      // r.control is our own markup too, and it sits at the right edge so
      // the row reads "what it is ... what it is set to".
      (r.control
        ? '<span class="rowcontrol" data-control="' + esc(r.controlKind || "") + '">' +
          r.control + "</span>"
        : "") +
      "</" + tag + ">"
    );
  }

  /* Rows may carry a `section`; a new one opens with a label, the way Claude
     Code groups its action menu. An empty section is a plain divider. */
  function rowsHtml(rows) {
    let sec;
    let html = "";
    for (const r of rows) {
      if (r.section != null && r.section !== sec) {
        sec = r.section;
        html += sec
          ? '<div class="picker-sec">' + esc(sec) + "</div>"
          : '<div class="picker-sep"></div>';
      }
      html += rowHtml(r);
    }
    return html;
  }

  /* Some choices are a position on a scale or an on/off, not a list. Rendering
     those as menu rows made the user read four lines to move one notch. */
  function openCustom(title, inner, kind, hint) {
    const target = anchorFor(kind);
    if (!target) return;
    closePicker();
    target.dataset.kind = kind;
    target.innerHTML =
      '<div class="picker-head">' + esc(title) +
      (hint ? '<span class="picker-hint">' + esc(hint) + "</span>" : "") + "</div>" +
      '<div class="picker-custom">' + inner + "</div>";
    target.hidden = false;
  }

  /* ---------- model families and effort ----------
     agy lists one id per effort level (gemini-3.1-pro-low, gemini-3.1-pro-high).
     Claude Code shows one row per model and an effort slider, so do the same:
     the family is the id minus its level, and the slider walks that family's
     levels by switching the id. Default takes --effort instead: when agy lists
     a single leveled model that is the default, so offer its levels; otherwise
     stay on Low/Medium/High, which every default so far has accepted. A model
     with one fixed level gets a slider it cannot move. */
  const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
  const EFFORT_LABEL = { "": "Default", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

  function splitModel(id) {
    const m = /^(.*)-(low|medium|high|xhigh|max)$/i.exec(id || "");
    return m ? { family: m[1], level: m[2].toLowerCase() } : { family: id || "", level: "" };
  }

  function familyLabel(id, level) {
    const label = modelLabels[id];
    if (label) {
      return level ? label.replace(/\s*\((low|medium|high|xhigh|max|extra high)\)\s*$/i, "") : label;
    }
    return describeModel(id).split(" · ")[0] || id;
  }

  /* [{ family, label, levels, ids: { level: id } }] in agy's own order. */
  function modelFamilies() {
    const out = [];
    const byKey = {};
    for (const id of models) {
      const { family, level } = splitModel(id);
      let f = byKey[family];
      if (!f) {
        f = byKey[family] = { family, label: familyLabel(id, level), levels: [], ids: {} };
        out.push(f);
      }
      if (level) { if (!f.ids[level]) f.levels.push(level); f.ids[level] = id; }
      else f.ids[""] = id;
    }
    for (const f of out) {
      f.levels.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    }
    return out;
  }

  function familyOf(id) {
    if (!id) return null;
    const key = splitModel(id).family;
    return modelFamilies().find((f) => f.family === key) || null;
  }

  /* Mirrors modelEncodesEffort on the host: these never get --effort. */
  function isOrchestratorModel(id) {
    const m = String(id || "").trim();
    return /(?:^|-)orchestrator(?:$|-)/i.test(m) || /^orchestrator(?:\s*\(|$)/i.test(m);
  }

  function modelOwnsEffort(id) {
    return isOrchestratorModel(id) || /-(low|medium|high|xhigh|max|thinking)$/i.test(id) || /^(claude|gpt)-/i.test(id);
  }

  function familyMode() {
    const f = familyOf(currentModel);
    return f && f.levels.length > 1 ? f : null;
  }

  function defaultSteps() {
    const leveled = modelFamilies().filter((f) => f.levels.length > 1);
    return [""].concat(leveled.length === 1 ? leveled[0].levels : ["low", "medium", "high"]);
  }

  /* The stops the slider walks, or null when the model fixes its own level. */
  function effortSteps() {
    if (familyMode()) return familyMode().levels;
    if (!currentModel || !modelOwnsEffort(currentModel)) return defaultSteps();
    return null;
  }

  function effortNow() {
    if (familyMode()) return splitModel(currentModel).level;
    if (!currentModel || !modelOwnsEffort(currentModel)) return currentEffort;
    return splitModel(currentModel).level;
  }

  /* "" when there is nothing worth saying (agy's default, or a fixed model). */
  function orchestratorControlsActive() {
    return isOrchestratorModel(currentModel) && !!orchState.supported;
  }

  function nonOrchestratorFamilies() {
    return modelFamilies().filter((f) => !isOrchestratorModel(f.family));
  }

  function resolveModelId(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    if (models.includes(raw)) return raw;
    const lower = raw.toLowerCase();
    for (const [id, label] of Object.entries(modelLabels)) {
      if (String(label || "").trim().toLowerCase() === lower) return id;
    }
    return "";
  }

  function roleEffectiveId(role) {
    const chosen = orchState[role];
    if (chosen) return chosen;
    const cliVal = role === "planner" ? orchState.cliPlanner : orchState.cliExecutor;
    return resolveModelId(cliVal);
  }

  function roleFamilyOf(role) {
    const eff = roleEffectiveId(role);
    if (!eff) return null;
    const key = splitModel(eff).family;
    return nonOrchestratorFamilies().find((f) => f.family === key) || null;
  }

  function roleEffortSteps(role) {
    const f = roleFamilyOf(role);
    return f && f.levels.length > 1 ? f.levels : null;
  }

  function roleEffortNow(role) {
    const eff = roleEffectiveId(role);
    return eff ? splitModel(eff).level : "";
  }

  function orchestratorEffortText() {
    const fmt = (id) => {
      if (!id) return "";
      const lvl = splitModel(id).level;
      return lvl ? (EFFORT_LABEL[lvl] || lvl) : "Fixed";
    };
    const p = fmt(orchState.planner);
    const e = fmt(orchState.executor);
    if (!p && !e) return "";
    return (p || "Auto") + "/" + (e || "Auto");
  }

  function orchestratorSummary() {
    const p = orchState.planner ? (modelLabels[orchState.planner] || shortModel(orchState.planner)) : (orchState.cliPlanner || "");
    const e = orchState.executor ? (modelLabels[orchState.executor] || shortModel(orchState.executor)) : (orchState.cliExecutor || "");
    if (!p && !e) return "Plan & execute";
    return (p || "Auto") + " → " + (e || "Auto");
  }

  function effortText() {
    if (isOrchestratorModel(currentModel)) return orchestratorEffortText();
    const v = effortNow();
    return v ? EFFORT_LABEL[v] || v : "";
  }

  /* Switching family keeps the effort you had, or the nearest level the new
     family has. Gemini 3.1 Pro has no Medium; from Medium you land on High. */
  function pickVariant(f) {
    if (!f.levels.length) return f.ids[""];
    const now = effortNow();
    const want = EFFORT_ORDER.includes(now) ? now : "medium";
    if (f.ids[want]) return f.ids[want];
    const wi = EFFORT_ORDER.indexOf(want);
    let best = f.levels[0];
    for (const l of f.levels) {
      const d = Math.abs(EFFORT_ORDER.indexOf(l) - wi);
      const bd = Math.abs(EFFORT_ORDER.indexOf(best) - wi);
      if (d < bd || (d === bd && EFFORT_ORDER.indexOf(l) > EFFORT_ORDER.indexOf(best))) best = l;
    }
    return f.ids[best];
  }

  function chooseModel(id) {
    currentModel = id;
    vscode.postMessage({ type: "setModel", model: id, models: models });
    paintEffort();
    renderFallbackBanner();
  }

  /* Spans, not buttons. These render INSIDE a .pick row, and a button nested
     in a button is invalid HTML the parser unnests — which would silently lift
     the control out of the row it belongs to. */
  /* A real track with a knob you drag, not buttons in a row. Stops are small
     marks on the track; the knob is the thing you aim at and the thing that
     tells you where you are. */
  function renderEffortSlider(kind, ariaLabel, steps, currentLevel, disabledTitle) {
    if (!steps) {
      return '<span class="slider disabled" aria-disabled="true" ' +
        'title="' + esc(disabledTitle || "This model sets its own reasoning level") + '" style="--pos:100%">' +
        '<span class="slider-track"></span><span class="slider-knob"></span></span>';
    }
    const i = Math.max(0, steps.indexOf(currentLevel));
    const last = Math.max(1, steps.length - 1);
    const pct = (n) => (n / last) * 100 + "%";
    return (
      '<span class="slider" data-slider="' + esc(kind) + '" role="slider" tabindex="0" ' +
      'aria-label="' + esc(ariaLabel) + '" aria-valuemin="0" aria-valuemax="' + (steps.length - 1) +
      '" aria-valuenow="' + i + '" aria-valuetext="' + esc(EFFORT_LABEL[steps[i]] || "") +
      '" style="--pos:' + pct(i) + '">' +
      '<span class="slider-track"></span><span class="slider-fill"></span>' +
      steps.map((v, n) =>
        '<span class="slider-dot" style="left:' + pct(n) + '" ' +
        'data-effort="' + esc(v) + '" title="' + esc(EFFORT_LABEL[v] || "") + '"></span>'
      ).join("") +
      '<span class="slider-knob"></span>' +
      "</span>"
    );
  }

  function effortSliderHtml() {
    return renderEffortSlider("effort", "Reasoning effort", effortSteps(), effortNow());
  }

  function sliderSteps(kind) {
    if (kind === "planner" || kind === "executor") return roleEffortSteps(kind);
    return effortSteps();
  }

  /* Move the knob without touching the host. A drag crosses several stops and
     each one would otherwise be a round trip; the value is committed on
     release instead. */
  function paintSlider(el, idx) {
    const kind = el.dataset.slider || "effort";
    const steps = sliderSteps(kind);
    if (!steps) return;
    const last = Math.max(1, steps.length - 1);
    el.style.setProperty("--pos", (idx / last) * 100 + "%");
    el.setAttribute("aria-valuenow", String(idx));
    el.setAttribute("aria-valuetext", EFFORT_LABEL[steps[idx]]);
    // The row names the value, the way Claude's menu does.
    const row = el.closest(".pick");
    const meta = row && row.querySelector(".meta");
    if (meta && row.querySelector("[data-control]")) {
      meta.textContent = EFFORT_LABEL[steps[idx]];
    }
  }

  function sliderIndex(el, clientX) {
    const steps = sliderSteps(el.dataset.slider || "effort") || [""];
    const r = el.getBoundingClientRect();
    const last = steps.length - 1;
    const t = Math.min(1, Math.max(0, (clientX - r.left) / (r.width || 1)));
    return Math.round(t * last);
  }

  function postOrchestratorState() {
    vscode.postMessage({
      type: "setOrchestrator",
      planner: orchState.planner,
      executor: orchState.executor,
      plannerLabel: orchState.planner ? (modelLabels[orchState.planner] || "") : "",
      executorLabel: orchState.executor ? (modelLabels[orchState.executor] || "") : "",
    });
  }

  function refreshOpenOrchPicker() {
    if (!picker || picker.hidden) return;
    if (picker.dataset.kind === "model") openPicker("Model", modelRows(), "model");
    else if (picker.dataset.kind === "effort") openExecution();
  }

  function pickRoleVariant(f, preferredLevel) {
    if (!f) return "";
    if (!f.levels.length) return f.ids[""] || "";
    const want = EFFORT_ORDER.includes(preferredLevel) ? preferredLevel : "high";
    if (f.ids[want]) return f.ids[want];
    const wi = EFFORT_ORDER.indexOf(want);
    let best = f.levels[0];
    for (const l of f.levels) {
      const d = Math.abs(EFFORT_ORDER.indexOf(l) - wi);
      const bd = Math.abs(EFFORT_ORDER.indexOf(best) - wi);
      if (d < bd || (d === bd && EFFORT_ORDER.indexOf(l) > EFFORT_ORDER.indexOf(best))) best = l;
    }
    return f.ids[best];
  }

  function chooseRoleFamily(role, familyKey) {
    if (!familyKey) {
      orchState[role] = "";
    } else {
      const f = nonOrchestratorFamilies().find((x) => x.family === familyKey);
      if (!f) return;
      const prevLevel = roleEffortNow(role) || "high";
      orchState[role] = pickRoleVariant(f, prevLevel);
    }
    postOrchestratorState();
    paintEffort();
    refreshOpenOrchPicker();
  }

  function commitRoleEffort(role, idx) {
    const f = roleFamilyOf(role);
    const steps = f && f.levels;
    if (!steps || !steps.length) return;
    const level = steps[Math.max(0, Math.min(steps.length - 1, idx))];
    const id = f.ids[level];
    if (!id) return;
    const wasAuto = !orchState[role];
    orchState[role] = id;
    postOrchestratorState();
    paintEffort();
    if (wasAuto) refreshOpenOrchPicker();
  }

  function commitEffort(idx) {
    const steps = effortSteps();
    if (!steps) return;
    const level = steps[Math.max(0, Math.min(steps.length - 1, idx))];
    const fam = familyMode();
    if (fam) {
      // Effort is part of the model id here: Gemini 3.1 Pro (High) is
      // gemini-3.1-pro-high. Moving the slider switches the variant.
      const id = fam.ids[level];
      if (id && id !== currentModel) chooseModel(id);
      return;
    }
    currentEffort = level;
    vscode.postMessage({ type: "setEffort", effort: currentEffort });
    paintEffort();
  }

  function commitSlider(sl, idx) {
    const kind = sl.dataset.slider || "effort";
    if (kind === "planner" || kind === "executor") {
      commitRoleEffort(kind, idx);
    } else {
      commitEffort(idx);
    }
  }

  document.addEventListener("pointerdown", (e) => {
    const sl = e.target.closest("[data-slider]");
    if (!sl || sl.classList.contains("disabled")) return;
    // Stop the row underneath from treating this as a click on itself.
    e.preventDefault();
    // Keep the drag when the pointer leaves the panel.
    try { sl.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
    sl.classList.add("pressed");
    let idx = sliderIndex(sl, e.clientX);
    paintSlider(sl, idx);               // a click glides to its stop
    const startX = e.clientX;
    const move = (ev) => {
      if (!sl.classList.contains("dragging") && Math.abs(ev.clientX - startX) < 3) return;
      sl.classList.add("dragging");
      idx = sliderIndex(sl, ev.clientX);
      paintSlider(sl, idx);
      // The knob follows the pointer; it settles on the stop at release.
      const r = sl.getBoundingClientRect();
      const t = Math.min(1, Math.max(0, (ev.clientX - r.left) / (r.width || 1)));
      sl.style.setProperty("--pos", t * 100 + "%");
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      sl.classList.remove("dragging", "pressed");
      paintSlider(sl, idx);
      commitSlider(sl, idx);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  });

  /* Arrow keys, because a slider that only responds to a mouse is not one. */
  document.addEventListener("keydown", (e) => {
    const sl = e.target.closest && e.target.closest("[data-slider]");
    if (!sl || sl.classList.contains("disabled")) return;
    const steps = sliderSteps(sl.dataset.slider || "effort");
    if (!steps) return;
    const last = steps.length - 1;
    let idx = parseInt(sl.getAttribute("aria-valuenow"), 10) || 0;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") { idx = Math.min(last, idx + 1); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { idx = Math.max(0, idx - 1); }
    else if (e.key === "Home") { idx = 0; }
    else if (e.key === "End") { idx = last; }
    else { return; }
    e.preventDefault();
    e.stopPropagation();      // Esc-to-stop lives on the same element chain
    paintSlider(sl, idx);
    commitSlider(sl, idx);
  });

  if (picker) {
    picker.addEventListener("change", (e) => {
      const sel = e.target.closest && e.target.closest("select.orch-select[data-role]");
      if (!sel) return;
      chooseRoleFamily(sel.dataset.role, sel.value);
    });
  }

  function toggleHtml(name, on) {
    return (
      '<span class="switch' + (on ? " on" : "") + '" role="switch" ' +
      'data-toggle="' + esc(name) + '" aria-checked="' + (on ? "true" : "false") +
      '"><span class="knob"></span></span>'
    );
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* No stored title means the conversation began outside this panel. Show when
     it happened rather than a hex id nobody can recognise. */
  /* Say only what distinguishes this row from its neighbours. Repeating
     "Today" down a list where everything is from today is noise; a date that
     omits the year is a lie once the list spans one. */
  function when(ms) {
    const d = new Date(ms), now = new Date();
    const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const days = Math.round((today - day) / 86400000);
    if (days === 0) return t;
    if (days === 1) return "Yesterday " + t;
    if (days < 7) return d.toLocaleDateString([], { weekday: "short" }) + " " + t;
    if (d.getFullYear() === now.getFullYear()) {
      return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + t;
    }
    return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  }

  function ago(ms) {
    const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.round(s / 60) + "m ago";
    if (s < 86400) return Math.round(s / 3600) + "h ago";
    return Math.round(s / 86400) + "d ago";
  }

  const effortBtn = document.getElementById("effortBtn");
  if (effortBtn) effortBtn.addEventListener("click", () => {
    if (picker && !picker.hidden && picker.dataset.kind === "effort") return closePicker();
    // Same round trip the /effort command makes, rather than opening from a
    // local copy that could be stale.
    vscode.postMessage({ type: "listModes", open: "effort" });
  });

  if (modeBtn) modeBtn.addEventListener("click", () => {
    if (picker && !picker.hidden && picker.dataset.kind === "mode") return closePicker();
    vscode.postMessage({ type: "listModes", open: "mode" });
  });

  function openModelPicker() {
    // `agy models` spawns a process (~1s). Painting only on its reply made the
    // chip feel dead, so open immediately from cache and let the reply refresh
    // it. First run shows an explicit loading row rather than nothing.
    openPicker("Model", models.length
      ? modelRows()
      : [{ act: "noop", value: "", name: "Loading models…", meta: "agy models" }]);
    modelsAwaited = true;
    modelsDismissed = false;
    vscode.postMessage({ type: "listModels", open: true });
  }

  /* Describe a model from its own slug — vendor, family, and the trailing
     reasoning-effort variant agy documents. Parsing what the name already
     says avoids inventing capability claims about models we cannot measure. */
  function describeModel(id) {
    const m = /^(.*?)-(high|medium|low|thinking)$/.exec(id);
    const base = m ? m[1] : id;
    const tier = m ? m[2] : "";
    let vendor = "";
    if (/^gemini-/.test(base)) vendor = "Gemini";
    else if (/^claude-/.test(base)) vendor = "Claude";
    else if (/^gpt-/.test(base)) vendor = "GPT";
    // Slug to a name: join a dash-written version (4-6 -> 4.6), title-case
    // words (flash -> Flash), uppercase acronyms and size letters (oss -> OSS,
    // 120b -> 120B).
    const ACR = { oss: "OSS" };
    const rest = base
      .replace(/^(gemini|claude|gpt)-/, "")
      .replace(/(\d)-(\d)/g, "$1.$2")
      .split("-")
      .map((w) => ACR[w] || (/\d/.test(w)
        ? w.toUpperCase()
        : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
    const tierText =
      tier === "thinking" ? "extended thinking"
      : tier ? tier + " reasoning effort" : "";
    return [vendor && vendor + " " + rest, tierText].filter(Boolean).join(" · ");
  }

  let availabilityByModel = new Map();
  let quotaCountdownTimer = null;

  function formatDuration(ms) {
    if (!ms || ms <= 0) return "0s";
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (d > 0) return d + "d " + (h % 24) + "h";
    if (h > 0) return h + "h " + (m % 60) + "m";
    if (m > 0) return m + "m " + (s % 60) + "s";
    return s + "s";
  }

  function startQuotaCountdown() {
    stopQuotaCountdown();
    quotaCountdownTimer = setInterval(() => {
      let reachedReset = false;
      const now = Date.now();
      for (const [m, avail] of availabilityByModel.entries()) {
        if (avail.resetAt && avail.resetAt <= now && (avail.status === "exhausted" || avail.status === "cooldown")) {
          avail.status = "unknown";
          avail.resetAt = undefined;
          reachedReset = true;
        }
      }

      // Only while a countdown is showing, and never mid-drag: rebuilding the
      // menu every second dropped the slider out from under the pointer.
      const counting = [...availabilityByModel.values()].some((a) =>
        a.resetAt && (a.status === "exhausted" || a.status === "cooldown"));
      if (counting && picker && !picker.hidden && picker.dataset.kind === "model" &&
          !picker.querySelector(".slider.pressed")) {
        openPicker("Model", modelRows(), "model");
      }

      updateModelButtonBadge();
      renderFallbackBanner();

      if (reachedReset) {
        vscode.postMessage({ type: "refreshModelAvailability", reason: "reset-time-reached" });
      }
    }, 1000);
  }

  function stopQuotaCountdown() {
    if (quotaCountdownTimer) {
      clearInterval(quotaCountdownTimer);
      quotaCountdownTimer = null;
    }
  }

  function updateModelButtonBadge() {
    paintQuota();
    if (!modelBtn) return;
    const avail = availabilityByModel.get(currentModel);
    const isExhausted = avail && (avail.status === "exhausted" || avail.status === "cooldown");
    modelBtn.textContent = shortModel(currentModel);
    const lvl = effortText();
    if (lvl) {
      const s = document.createElement("span");
      s.className = "lvl";
      s.textContent = " " + lvl;
      modelBtn.appendChild(s);
    }
    if (isExhausted) {
      const rem = avail.resetAt ? Math.max(0, avail.resetAt - Date.now()) : 0;
      const timeStr = rem > 0 ? formatDuration(rem) : "Exhausted";
      // The gauge beside the / button already says so when agy reports a quota.
      if (!quotaBtn || quotaBtn.hidden) {
        modelBtn.appendChild(document.createTextNode(" · Out of quota (" + timeStr + ")"));
      }
      modelBtn.classList.add("modelchip--exhausted");
    } else {
      modelBtn.classList.remove("modelchip--exhausted");
    }
  }

  function renderFallbackBanner() {
    let banner = document.getElementById("quotaBanner");
    const avail = availabilityByModel.get(currentModel);
    const isExhausted = avail && (avail.status === "exhausted" || avail.status === "cooldown");

    if (!isExhausted) {
      if (banner) banner.remove();
      return;
    }

    if (!banner) {
      banner = document.createElement("div");
      banner.id = "quotaBanner";
      banner.className = "quota-banner";
      const composerEl = document.getElementById("composer");
      if (composerEl && composerEl.parentElement) {
        composerEl.parentElement.insertBefore(banner, composerEl);
      }
    }

    const rem = avail.resetAt ? Math.max(0, avail.resetAt - Date.now()) : 0;
    const timeStr = rem > 0 ? formatDuration(rem) : "";

    // Effort variants of one model share its quota, so only another model helps.
    const family = splitModel(currentModel).family;
    const altModel = (models || []).find((m) => {
      if (splitModel(m).family === family) return false;
      const a = availabilityByModel.get(m);
      return !a || a.status === "available" || a.status === "low" || a.status === "unknown";
    });

    banner.innerHTML =
      '<div class="quota-banner-title"><b>' + esc(shortModel(currentModel)) + ' is out of capacity</b></div>' +
      '<div class="quota-banner-sub">' + (timeStr ? 'Available again in ' + esc(timeStr) : 'Quota exhausted') + '</div>' +
      '<div class="quota-banner-actions">' +
      (altModel
        ? '<button class="btn-switch-alt" type="button" data-act="switch-model" data-model="' + esc(altModel) + '">Switch to ' + esc(shortModel(altModel)) + '</button>'
        : '') +
      '<button class="btn-choose-alt" type="button" data-act="choose-model">Choose model</button>' +
      '</div>';
  }

  /* ---------- quota and cache ---------- */

  /* agy counts cached input apart from input_tokens, and its total adds both. */
  function inputOf(u) {
    const fresh = (u && u.input_tokens) || 0, cached = (u && u.cache_read_tokens) || 0;
    return { fresh: fresh, cached: cached, all: fresh + cached };
  }

  function modelKey() { return currentModel + "|" + (currentEffort || ""); }

  const kilo = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n));

  // Never round a sliver up to nothing left, or nearly full up to full.
  function percent(f) {
    if (f <= 0) return "0%";
    if (f >= 1) return "100%";
    return Math.min(99, Math.max(1, Math.round(f * 100))) + "%";
  }

  /* The group naming the current model in its description, else the only one. */
  function quotaGroup(model) {
    const name = model ? splitModel(model).family && shortModel(model).toLowerCase() : "";
    return (name && quota.find((g) => String(g.description).toLowerCase().includes(name))) ||
      (quota.length === 1 || !model ? quota[0] : null) || null;
  }

  /* The limit that runs out first is the one that stops you. */
  function tightest(group) {
    const b = group ? group.buckets.filter((x) => x.remaining != null) : [];
    return b.sort((x, y) => x.remaining - y.remaining || (y.resetAt || 0) - (x.resetAt || 0))[0] || null;
  }

  function resetIn(b) {
    const ms = b && b.resetAt ? b.resetAt - Date.now() : 0;
    return ms > 0 ? formatDuration(ms) : "";
  }

  function quotaShort() {
    const b = tightest(quotaGroup(currentModel));
    return b ? percent(b.remaining) + " left" : "";
  }

  /* A quota error rarely says when it ends, so the banner guessed. agy usage
     knows, and the banner and the gauge must not disagree. */
  function applyQuotaReset() {
    for (const [m, a] of availabilityByModel.entries()) {
      const b = tightest(quotaGroup(m === "default" ? "" : m));
      if (a.status === "exhausted" && b && b.remaining <= 0 && b.resetAt > Date.now()) a.resetAt = b.resetAt;
    }
    updateModelButtonBadge();
    renderFallbackBanner();
  }

  const quotaBtn = document.getElementById("quotaBtn");

  function paintQuota() {
    if (!quotaBtn) return;
    const b = tightest(quotaGroup(currentModel));
    quotaBtn.hidden = !b;
    if (!b) return;
    const wait = b.remaining <= 0 ? resetIn(b) : "";
    quotaBtn.dataset.level = b.remaining <= 0 ? "out" : b.remaining <= 0.2 ? "low" : "ok";
    document.getElementById("quotaRing").setAttribute("stroke-dasharray", b.remaining * 100 + " 100");
    document.getElementById("quotaText").innerHTML = percent(b.remaining) +
      (wait ? '<span class="wait"> · ' + wait + "</span>" : "");
    const reset = resetIn(b);
    quotaBtn.title = b.name + ": " + percent(b.remaining) + " left" + (reset ? ", resets in " + reset : "");
    quotaBtn.setAttribute("aria-label", "Usage. " + quotaBtn.title);
  }

  /* agy keeps a separate cache per model and effort level, so a switch in the
     middle of a chat sends the whole chat again as new input. */
  function switchCost() {
    const n = inputOf(lastCall).all;
    return n >= 8000 ? "switching now re-sends this chat (" + kilo(n) + " tokens)" : "";
  }

  function bar(label, value, fraction, level, sub) {
    return '<div class="ubar" data-level="' + level + '"><div class="ubar-top"><span>' + esc(label) +
      "</span><b>" + esc(value) + "</b></div>" +
      (fraction == null ? "" : '<div class="ubar-track"><i style="width:' + fraction * 100 + '%"></i></div>') +
      (sub ? '<div class="ubar-sub">' + esc(sub) + "</div>" : "") + "</div>";
  }

  function usageTip() {
    const n = inputOf(lastCall).all;
    if (n && lastCallModel !== modelKey()) {
      return "You changed the model or effort in this chat, so the next message re-sends all " +
        kilo(n) + " tokens instead of reading them from cache.";
    }
    if (n >= 50000) return "This chat is long. Compact it, or start a new one for a new task.";
    return "Quota lasts longer with one chat per task, lower effort for easy work, and no model switch mid-chat.";
  }

  function usageHtml() {
    let html = "";
    for (const g of quota) {
      html += '<div class="picker-sec">' + esc(g.name) + "</div>";
      for (const b of g.buckets) {
        const reset = resetIn(b);
        const left = b.remaining != null ? percent(b.remaining) + " left" : b.amount.toLocaleString() + " left";
        html += bar(b.name, left, b.remaining, b.remaining == null ? "ok" : b.remaining <= 0 ? "out" : b.remaining <= 0.2 ? "low" : "ok",
          reset && "Resets in " + reset + " · " + new Date(b.resetAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }));
      }
    }
    if (!quota.length) html += '<div class="ubar-sub">Quota is not available. It needs agy 1.5.22 or newer and a signed-in account.</div>';

    html += '<div class="picker-sec">This chat</div>';
    const call = inputOf(lastCall), turn = inputOf(lastUsage);
    if (!turn.all && !call.all) {
      html += '<div class="ubar-sub">Token use appears after the first answer.</div>';
    } else {
      if (call.all) html += bar("Context", kilo(call.all) + " tokens", null, "ok", "Sent again with every message");
      const t = turn.all ? turn : call;
      html += bar("Read from cache", percent(t.cached / t.all), t.cached / t.all, "ok",
        "Last turn: " + kilo(t.cached) + " of " + kilo(t.all) + " input tokens, " + kilo((lastUsage || lastCall).output_tokens || 0) + " output");
    }
    html += '<div class="usage-tip">' + esc(usageTip()) + "</div>";
    if (call.all) {
      html += '<div class="usage-actions">' +
        '<button class="pick btn-alt" type="button" data-act="slash" data-value="/compact">Compact</button>' +
        '<button class="pick btn-alt" type="button" data-act="slash" data-value="/new">New chat</button></div>';
    }
    return html;
  }

  function openUsage() {
    openCustom("Usage", usageHtml(), "usage");
    vscode.postMessage({ type: "readQuota" });
  }

  function refreshUsageMenu() {
    const el = picker && !picker.hidden && picker.dataset.kind === "usage" && picker.querySelector(".picker-custom");
    if (el) morphHtml(el, usageHtml());
  }

  if (quotaBtn) quotaBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (picker && !picker.hidden && picker.dataset.kind === "usage") { closePicker(); input.focus(); return; }
    openUsage();
  });

  /* Keep the countdown honest, and ask again once a limit has reset. */
  setInterval(() => {
    if (quota.some((g) => g.buckets.some((b) => b.resetAt && b.resetAt <= Date.now()))) {
      vscode.postMessage({ type: "readQuota" });
    }
    paintQuota();
    refreshUsageMenu();
  }, 60000);

  function quotaFor(id) {
    const avail = availabilityByModel.get(id) || { status: "unknown" };
    const rem = avail.resetAt ? Math.max(0, avail.resetAt - Date.now()) : 0;
    if (avail.status === "exhausted") return rem > 0 ? "Out of quota · resets " + formatDuration(rem) : "Out of quota";
    if (avail.status === "cooldown") return rem > 0 ? "Rate limited · " + formatDuration(rem) : "Rate limited";
    if (avail.status === "disabled") return "Disabled";
    if (avail.status === "low") {
      const pct = avail.remainingFraction != null ? Math.round(avail.remainingFraction * 100) : 12;
      return "Low quota · " + pct + "%";
    }
    return "";
  }

  /* Row icons: our own 16px line drawings in the codicon style. */
  const MENU_ICONS = {
    "model": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l5 3v6l-5 3-5-3V5l5-3z"/><path d="M3 5l5 3 5-3M8 8v6"/></g></svg>',
    "effort": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 11a5.5 5.5 0 0 1 11 0"/><path d="M8 11l2.6-3.2"/></g></svg>',
    "shield": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8l5 2v4c0 3-2.2 5.3-5 6.4-2.8-1.1-5-3.4-5-6.4v-4z"/></g></svg>',
    "lock": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></g></svg>',
    "tools": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 2.5a3 3 0 0 0-2.8 4L2.8 11a1.4 1.4 0 0 0 2 2l4.5-4.4a3 3 0 0 0 4-2.8l-1.8 1.8-2-.3-.3-2z"/></g></svg>',
    "clip": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 7.5l-4.6 4.6a2.6 2.6 0 0 1-3.7-3.7l5-5a1.7 1.7 0 0 1 2.5 2.4l-5 5a.8.8 0 0 1-1.2-1.1L9 5.2"/></g></svg>',
    "mention": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.4"/><path d="M10.4 8v.9a1.6 1.6 0 0 0 3.2 0V8a5.6 5.6 0 1 0-2.2 4.4"/></g></svg>',
    "clear": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h10M6 4V2.5h4V4M5 4v9.5h6V4"/></g></svg>',
    "compact": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3h10M3 13h10M8 5v6M5.8 6.8L8 5l2.2 1.8M5.8 9.2L8 11l2.2-1.8"/></g></svg>',
    "resume": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8a5 5 0 1 0 1.5-3.5M3 4.5V8h3.5"/></g></svg>',
    "name": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.6 3.2l2.2 2.2-7.1 7.1-2.8.6.6-2.8z"/></g></svg>',
    "status": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.8"/><path d="M8 7.2v3.6M8 5.2v.1"/></g></svg>',
    "usage": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5"/></g></svg>',
    "export": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10"/></g></svg>',
    "copy": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="5" width="8" height="8" rx="1.5"/><path d="M11 3H4a1.5 1.5 0 0 0-1.5 1.5v7"/></g></svg>',
    "review": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8s2.2-4.5 6-4.5S14 8 14 8s-2.2 4.5-6 4.5S2 8 2 8z"/><circle cx="8" cy="8" r="1.8"/></g></svg>',
    "rules": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h6l2.5 2.5v8.5H4z"/><path d="M6 7h4.5M6 9.5h4.5"/></g></svg>',
    "init": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5l1.3 3.2 3.2 1.3-3.2 1.3L8 11.5 6.7 8.3 3.5 7l3.2-1.3z"/><path d="M12.5 11v3M11 12.5h3"/></g></svg>',
    "skills": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/></g></svg>',
    "mcp": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11.5v2"/></g></svg>',
    "settings": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2"/><path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2"/></g></svg>',
    "agents": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="5.4" r="2.4"/><path d="M3.2 13.2c.5-2.6 2.4-4 4.8-4s4.3 1.4 4.8 4"/></g></svg>',
    "help": '<svg viewBox="0 0 16 16" class="pickico" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.8"/><path d="M6.5 6.4a1.6 1.6 0 1 1 2.4 1.4c-.6.4-.9.7-.9 1.4M8 11v.1"/></g></svg>',
  };
  const iconFor = (k) => MENU_ICONS[k] || "";

  function effortRow(section) {
    return {
      section: section,
      act: "noop", value: "", name: "Effort", icon: iconFor("effort"),
      meta: effortSteps() ? effortText() || "Default" : "set by model",
      control: effortSliderHtml(), controlKind: "effort",
    };
  }

  function roleSelectHtml(role, selectedFamily, fams) {
    const options = ['<option value=""' + (!selectedFamily ? " selected" : "") + ">Auto</option>"]
      .concat((fams || []).map((f) =>
        '<option value="' + esc(f.family) + '"' + (selectedFamily === f.family ? " selected" : "") + ">" +
        esc(f.label) + "</option>"
      ));
    return (
      '<select class="orch-select" data-role="' + esc(role) + '" aria-label="Orchestrator ' +
      esc(role) + ' model">' + options.join("") + "</select>"
    );
  }

  function orchestratorRows() {
    const fams = nonOrchestratorFamilies();
    const rows = [];
    const addRole = (role, title, sec) => {
      const selId = orchState[role] || "";
      const cliVal = role === "planner" ? orchState.cliPlanner : orchState.cliExecutor;
      const effId = roleEffectiveId(role);
      const selFam = selId ? splitModel(selId).family : "";
      const steps = roleEffortSteps(role);
      const curLvl = steps ? roleEffortNow(role) : "";
      rows.push({
        section: sec,
        interactive: true,
        act: "noop",
        value: "",
        name: title,
        meta: !selId ? (cliVal ? "CLI: " + cliVal : "CLI default") : "",
        control: roleSelectHtml(role, selFam, fams),
        controlKind: role + "Model",
      });
      rows.push({
        section: sec,
        act: "noop",
        value: "",
        name: title + " effort",
        meta: steps ? (EFFORT_LABEL[curLvl] || curLvl || "Default") : (selId ? "set by model" : (effId ? "fixed" : "CLI default")),
        control: renderEffortSlider(role, title + " reasoning effort", steps, curLvl, "Select a multi-level model to adjust effort"),
        controlKind: role + "Effort",
      });
    };
    addRole("planner", "Planner", "Orchestrator");
    addRole("executor", "Executor", "Orchestrator");
    return rows;
  }

  /* One row per model, the effort slider underneath — Claude Code's /model. */
  function modelRows() {
    if (!models.length) {
      // The reason comes from agy or from the spawn that failed. Guessing
      // between "no agy" and "no output" told the user neither.
      return [{ act: "noop", value: "", name: "No models available",
                meta: modelsReason || "`agy models` returned nothing" }];
    }
    const cur = familyOf(currentModel);
    const orchIds = models.filter((id) => isOrchestratorModel(id));
    const rows = nonOrchestratorFamilies().map((f) => {
      const levels = f.levels.length > 1
        ? f.levels.map((l) => EFFORT_LABEL[l]).join(" · ")
        : f.levels.length ? EFFORT_LABEL[f.levels[0]] : "";
      return {
        act: "family",
        value: f.family,
        name: f.label,
        meta: [quotaFor(pickVariant(f)), levels].filter(Boolean)[0] || "",
        on: !!cur && cur.family === f.family,
      };
    });
    if (orchIds.length) {
      const orchTarget = isOrchestratorModel(currentModel) && orchIds.includes(currentModel)
        ? currentModel
        : orchIds[0];
      rows.push({
        act: "model",
        value: orchTarget,
        name: "Orchestrator",
        meta: [quotaFor(orchTarget), orchestratorSummary()].filter(Boolean)[0] || "",
        on: isOrchestratorModel(currentModel),
      });
    }
    rows.push({ act: "model", value: "", name: "Default", meta: "agy's own default", on: !currentModel });
    if (orchestratorControlsActive()) {
      rows.push(...orchestratorRows());
    } else {
      rows.push(effortRow(""));
    }
    return rows;
  }

  if (modelBtn) modelBtn.addEventListener("click", () => {
    if (picker && !picker.hidden && picker.dataset.kind === "model") return closePicker();
    openModelPicker();
  });
  if (historyBtn) historyBtn.addEventListener("click", () => {
    if (pickerTop && !pickerTop.hidden) return closePicker();
    sessionQuery = "";
    requestSessions(0);
  });
  /* Render one directory as a picker. Folders descend, files insert @rel —
     the same reference form agy already accepts from @-mentions. */
  function showTree(dir, entries) {
    const rows = [];
    if (dir) {
      rows.push({
        act: "browse",
        value: dir.split("/").slice(0, -1).join("/"),
        name: "..",
        meta: "up",
        icon: ICON_UP,
      });
    }
    entries.forEach((e) => {
      rows.push({
        act: e.dir ? "browse" : "file",
        value: e.rel,
        name: e.name,
        meta: e.dir ? "" : "attach",
        icon: e.dir ? ICON_FOLDER : ICON_FILE,
      });
    });
    openPicker(dir ? "/" + dir : "Workspace", rows, "tree",
      // Say when a folder is empty. With only the ".." row it looked identical
      // to a folder still loading, or to one whose contents had been filtered.
      entries.length ? (dir ? "" : "folders and files") : "empty");
  }

  const plusBtn = document.getElementById("plusBtn");
  if (plusBtn) plusBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (picker && !picker.hidden && (picker.dataset.kind === "plus" || picker.dataset.kind === "add")) {
      return closePicker();
    }
    closePicker();
    openPicker("Add context", [
      { act: "upload", value: "", name: "Upload a file…", meta: "from disk", icon: ICON_UPLOAD },
      { act: "browse", value: "", name: "Browse workspace", meta: "files and folders", icon: ICON_FOLDER },
    ], "plus");
  });

  /* Effort and sandbox as rows with their controls on them, the way a settings
     menu shows a slider next to the thing it sets. */
  function openExecution() {
    const rows = orchestratorControlsActive() ? orchestratorRows() : [effortRow()];
    rows.push(
      { act: "noop", value: "", name: "Sandbox", meta: "restrict terminal access",
        section: orchestratorControlsActive() ? "Execution" : undefined,
        control: toggleHtml("sandbox", currentSandbox), controlKind: "sandbox" },
      { act: "noop", value: "", name: "Tool access",
        meta: "let agy read files and run commands without asking",
        section: orchestratorControlsActive() ? "Execution" : undefined,
        control: toggleHtml("tools", currentTools), controlKind: "tools" }
    );
    openPicker("Execution", rows, "effort");
  }

  let slashRequestId = 0;

  function filterLocalSlashCommands(list, query) {
    const q = String(query || "").trim().toLowerCase().replace(/^\//, "");
    if (!q) return list;
    return list.filter((cmd) => {
      const name = String(cmd.name || "").toLowerCase().replace(/^\//, "");
      const desc = String(cmd.description || "").toLowerCase();
      return name.includes(q) || desc.includes(q);
    });
  }

  function requestSlashCommands(query) {
    const q = query || "/";
    const requestId = ++slashRequestId;

    const list = cachedCommands.length ? cachedCommands : DEFAULT_SLASH_COMMANDS;
    const filtered = filterLocalSlashCommands(list, q);
    openPicker("Commands", renderSlashRows(filtered), "slash");

    vscode.postMessage({
      type: "listSlash",
      query: q,
      requestId: requestId,
    });

    setTimeout(() => {
      if (requestId !== slashRequestId || !picker || picker.hidden || picker.dataset.kind !== "slash") {
        return;
      }
      if (!cachedCommands.length && picker.textContent.includes("Loading")) {
        openPicker(
          "Commands",
          [{ act: "noop", value: "", name: "Could not load commands", meta: "Reload the extension and try again" }],
          "slash"
        );
      }
    }, 2000);
  }

  /* ---------- action menu (the "/" button) ----------
     Claude Code's menu: a filter on top, then Context, Model and the slash
     commands, each a row you click or a control you set in place. */
  function actionRows() {
    const S_CTX = "Context", S_MODEL = "Model", S_CUSTOM = "Customize", S_CMD = "Slash commands";
    const rows = [
      { section: S_CTX, act: "upload", value: "", name: "Attach file…", icon: iconFor("clip") },
      { section: S_CTX, act: "browse", value: "", name: "Mention file from this project…", icon: iconFor("mention") },
      { section: S_CTX, act: "slash", value: "/clear", name: "Clear conversation", icon: iconFor("clear") },
      { section: S_CTX, act: "slash", value: "/compact", name: "Compact conversation", icon: iconFor("compact") },
      { section: S_CTX, act: "slash", value: "/resume", name: "Resume conversation…", icon: iconFor("resume") },
      { section: S_CTX, act: "slash", value: "/rename", name: "Rename conversation…", icon: iconFor("name") },
      { section: S_CTX, act: "slash", value: "/usage", name: "Usage and quota…", icon: iconFor("usage"), meta: quotaShort() },
      { section: S_CTX, act: "slash", value: "/export", name: "Export conversation", icon: iconFor("export") },
      { section: S_CTX, act: "slash", value: "/copy", name: "Copy last response", icon: iconFor("copy") },
      { section: S_MODEL, act: "slash", value: "/model", name: "Switch model…", icon: iconFor("model"), meta: shortModel(currentModel) },
      effortRow(S_MODEL),
      { section: S_MODEL, act: "slash", value: "/mode", name: "Agent mode…", icon: iconFor("shield"), meta: MODE_LABEL[currentMode] || "Auto" },
      { section: S_MODEL, act: "noop", value: "", name: "Sandbox", icon: iconFor("lock"), meta: "restrict terminal access",
        control: toggleHtml("sandbox", currentSandbox), controlKind: "sandbox" },
      { section: S_MODEL, act: "noop", value: "", name: "Tool access", icon: iconFor("tools"), meta: "run tools without asking",
        control: toggleHtml("tools", currentTools), controlKind: "tools" },
      { section: S_CUSTOM, act: "slash", value: "/memory", name: "Memory", icon: iconFor("rules"), meta: "AGENTS.md" },
      { section: S_CUSTOM, act: "slash", value: "/mcp", name: "MCP servers…", icon: iconFor("mcp") },
      { section: S_CUSTOM, act: "slash", value: "/skills", name: "Skills…", icon: iconFor("skills") },
      { section: S_CUSTOM, act: "slash", value: "/agents", name: "Agents…", icon: iconFor("agents") },
      { section: S_CUSTOM, act: "slash", value: "/permissions", name: "Permissions…", icon: iconFor("shield") },
      { section: S_CUSTOM, act: "slash", value: "/config", name: "Settings…", icon: iconFor("settings") },
    ];
    const cmds = (cachedCommands.length ? cachedCommands : DEFAULT_SLASH_COMMANDS)
      .filter((c) => c.name !== "/effort" && c.name !== "/sandbox");
    for (const r of renderSlashRows(cmds)) rows.push(Object.assign(r, { section: S_CMD, icon: "", cmd: true }));
    return rows;
  }

  function filterRows(rows, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      (r.name + " " + (r.meta || "") + " " + (r.value || "") + " " + (r.keys || "")).toLowerCase().includes(q));
  }

  function openActionMenu() {
    if (!picker) return;
    closePicker();
    picker.dataset.kind = "actions";
    picker.innerHTML =
      '<div class="picker-filter"><input type="text" placeholder="Filter actions…" ' +
      'spellcheck="false" autocomplete="off" aria-label="Filter actions"></div>' +
      '<div class="picker-rows"></div>';
    picker.hidden = false;
    const filter = picker.querySelector(".picker-filter input");
    const list = picker.querySelector(".picker-rows");
    const paint = () => {
      const rows = filterRows(actionRows(), filter.value);
      list.innerHTML = rows.length
        ? rowsHtml(rows)
        : '<div class="picker-sec">No matching actions</div>';
    };
    paint();
    filter.addEventListener("input", paint);
    filter.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const first = list.querySelector('.pick:not([data-act="noop"])');
        if (first) first.click();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const first = list.querySelector(".pick");
        if (first) first.focus();
      }
    });
    filter.focus();
  }

  /* Up/Down walk the rows of any open menu; Up from the first row returns to
     the filter. A slider keeps its own arrows. */
  function pickNav(e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.target.closest && e.target.closest("[data-slider]")) return;
    if (e.target.matches && e.target.matches(".picker-filter input")) return;
    const rows = [...e.currentTarget.querySelectorAll(".pick")];
    if (!rows.length) return;
    e.preventDefault();
    const i = rows.indexOf(document.activeElement);
    const n = i < 0 ? (e.key === "ArrowDown" ? 0 : rows.length - 1) : i + (e.key === "ArrowDown" ? 1 : -1);
    if (n < 0) {
      const f = e.currentTarget.querySelector(".picker-filter input");
      if (f) f.focus();
      return;
    }
    if (rows[n]) rows[n].focus();
  }
  if (picker) picker.addEventListener("keydown", pickNav);
  if (pickerTop) pickerTop.addEventListener("keydown", pickNav);

  const slashBtn = document.getElementById("slashBtn");
  if (slashBtn) slashBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (picker && !picker.hidden && (picker.dataset.kind === "actions" || picker.dataset.kind === "slash")) {
      closePicker();
      input.focus();
      return;
    }
    openActionMenu();
  });

  if (newBtn) newBtn.addEventListener("click", () => {
    closePicker();
    vscode.postMessage({ type: "newSession" });
  });

  /* Repaint one control in place instead of rebuilding the menu. Reopening
     scrolled a twenty-row command list back to the top on every notch, which
     made stepping through the slider unusable. */
  function repaint(el, kind) {
    const holder = el.closest(".rowcontrol, .picker-custom");
    if (!holder) return;
    morphHtml(holder,
      kind === "effort" ? effortSliderHtml()
      : kind === "tools" ? toggleHtml("tools", currentTools)
      : toggleHtml("sandbox", currentSandbox));
  }

  const onCustom = (e) => {
    // Effort is handled by the pointer/keyboard slider handlers above. Leaving
    // a click branch here too made every drag commit the value twice.
    if (e.target.closest('[data-slider="effort"]')) return true;
    // The whole row flips its switch: a bigger target, and Enter/Space work.
    const row = e.target.closest('.pick[data-act="noop"]');
    const sw = e.target.closest("[data-toggle]") || (row && row.querySelector("[data-toggle]"));
    if (sw) {
      const which = sw.dataset.toggle;
      if (which === "tools") {
        currentTools = !currentTools;
        vscode.postMessage({ type: "setTools", on: currentTools });
      } else {
        currentSandbox = !currentSandbox;
        vscode.postMessage({ type: "setSandbox", on: currentSandbox });
      }
      repaint(sw, which);
      return true;
    }
    return false;
  };

  const onPick = (e) => {
    if (onCustom(e)) return;
    const btn = e.target.closest(".pick");
    if (!btn) return;
    const act = btn.dataset.act, value = btn.dataset.value;
    // A settings row is not a destination. Closing the menu on a stray click
    // near its slider threw away the menu the user was still adjusting.
    if (act === "noop") return;
    if (act === "moreSessions") {
      btn.disabled = true;
      const nameEl = btn.querySelector(".name");
      if (nameEl) nameEl.textContent = "Loading…";
      requestSessions(parseInt(value, 10) || 0);
      return;
    }
    closePicker();
    if (act === "model") {
      chooseModel(value);
    } else if (act === "family") {
      const f = modelFamilies().find((x) => x.family === value);
      if (f) chooseModel(pickVariant(f));
    } else if (act === "mode") {
      vscode.postMessage({ type: "setMode", mode: value });
    } else if (act === "sandbox") {
      vscode.postMessage({ type: "setSandbox", on: !!value });
    } else if (act === "effort") {
      vscode.postMessage({ type: "setEffort", effort: value });
    } else if (act === "session") {
      vscode.postMessage({ type: "resumeSession", id: value });
    } else if (act === "file") {
      // Replace the partial @token with the resolved path agy accepts. Coming
      // from the + browser there is no token to replace, so append instead —
      // otherwise picking a file from the tree silently did nothing.
      if (/(^|\s)@[^\s@]*$/.test(input.value)) {
        input.value = input.value.replace(/(^|\s)@([^\s@]*)$/, "$1@" + value + " ");
      } else {
        input.value = (input.value.trim() + " @" + value + " ").replace(/^\s+/, "");
      }
      input.focus();
      autosize();
    } else if (act === "upload") {
      vscode.postMessage({ type: "attach" });
    } else if (act === "browse") {
      vscode.postMessage({ type: "browse", path: value });
    } else if (act === "openEffort") {
      vscode.postMessage({ type: "listModes", open: "effort" });
    } else if (act === "slash") {
      runSlash(value);
    }
  };
  if (pickerTop) pickerTop.addEventListener("click", onSessionChrome, true);
  if (picker) picker.addEventListener("click", onPick);
  if (pickerTop) pickerTop.addEventListener("click", onPick);
  /* Menus float over the transcript, anchored to the bar that opened them,
     the way Claude Code's do: the composer's menus open upward from it, the
     history list drops from the header. */
  {
    const composerEl = document.getElementById("composer");
    const barEl = document.querySelector(".statusbar");
    if (picker && composerEl) composerEl.insertBefore(picker, composerEl.firstChild);
    if (pickerTop && barEl) barEl.appendChild(pickerTop);
    // Inside the form, Enter in a menu's text box must not send the prompt.
    for (const el of [picker, pickerTop]) {
      if (el) el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && e.target && e.target.tagName === "INPUT") e.preventDefault();
      });
    }
  }

  /* Native commands do the thing; TUI-only ones are inserted as text, because
     firing them into print mode would look like they ran when they did not. */
  /* A panel command that runs a turn shows it as one, like a typed prompt. */
  function startCommandTurn(text) {
    if (busy) {
      noteLine("Wait for the current turn to finish, or press Esc to stop it.");
      return false;
    }
    addTurn("user", text);
    toolRows = {};
    thinkingTurn = thinking();
    setBusy(true);
    return true;
  }

  function noteLine(text) {
    clearEmpty();
    const n = document.createElement("div");
    n.className = "tools-notice note";
    n.textContent = text;
    log.appendChild(n);
    scrollToLatest();
  }

  function transcriptMarkdown() {
    const out = [];
    log.querySelectorAll(".turn").forEach((t) => {
      if (t.dataset.thinking) return;
      const b = t.querySelector(".bubble");
      const text = (t.dataset.raw || (b ? b.innerText || b.textContent : "") || "").trim();
      if (!text) return;
      const who = t.classList.contains("user") ? "You" : t.classList.contains("error") ? "Error" : "Antigravity";
      out.push("## " + who + "\n\n" + text);
    });
    return out.length ? "# Antigravity conversation\n\n" + out.join("\n\n") + "\n" : "";
  }

  /* /status: what the next turn will run with, then the last turn's usage. */
  function statusNote() {
    const parts = [
      "Model " + (shortModel(currentModel) || "default"),
      "Effort " + (effortText() || "default"),
      "Mode " + (MODE_LABEL[currentMode] || "Auto"),
      "Sandbox " + (currentSandbox ? "on" : "off"),
      "Tool access " + (currentTools ? "on" : "off"),
    ];
    const u = usageNote();
    return parts.join(" \u00b7 ") + (u ? "\n" + u : "");
  }

  function usageNote() {
    if (!lastUsage) return "No token usage yet. It appears after the first turn.";
    const u = lastUsage;
    const n = (x) => (x || 0).toLocaleString();
    return "Last turn: " + n(u.input_tokens) + " new input · " + n(u.cache_read_tokens) + " from cache · " +
      n(u.output_tokens) + " output" +
      (u.thinking_tokens ? " · " + n(u.thinking_tokens) + " thinking" : "") +
      " · " + n(u.total_tokens) + " total tokens. Use /compact to shrink the context.";
  }

  function runSlash(name, args) {
    args = args || "";
    // Submitting "/compact" left the typed-command list open over the turn.
    closePicker();
    input.value = "";
    autosize();
    switch (name) {
      case "/compact":
        if (startCommandTurn("/compact" + (args ? " " + args : ""))) {
          vscode.postMessage({ type: "compact", instructions: args });
        }
        return;
      case "/init":
        if (startCommandTurn("/init")) vscode.postMessage({ type: "init" });
        return;
      case "/review":
        if (startCommandTurn("/review" + (args ? " " + args : ""))) {
          vscode.postMessage({ type: "review", extra: args });
        }
        return;
      case "/export":
        vscode.postMessage({ type: "exportConversation", markdown: transcriptMarkdown() });
        return;
      case "/name":
      case "/rename":
        vscode.postMessage({ type: "renameConversation" });
        return;
      case "/config":
      case "/settings":
        vscode.postMessage({ type: "openSettings" });
        return;
      case "/permissions":
        vscode.postMessage({ type: "openPermissions" });
        return;
      case "/rules":
      case "/memory":
        vscode.postMessage({ type: "openMemory" });
        return;
      case "/changelog":
        vscode.postMessage({ type: "changelog" });
        return;
      case "/status":
        noteLine(statusNote());
        return;
      case "/context":
      case "/cost":
        noteLine(usageNote());
        return;
      case "/usage":
        openUsage();
        return;
      case "/model":
        openModelPicker();
        return;
      case "/clear":
      case "/new":
        vscode.postMessage({ type: "newSession" });
        return;
      case "/resume":
      case "/switch":
        vscode.postMessage({ type: "listSessions" });
        return;
      case "/copy": {
        const bubbles = log.querySelectorAll(".turn.assistant .bubble");
        const last = bubbles[bubbles.length - 1];
        if (last) navigator.clipboard.writeText(last.textContent || "");
        return;
      }
      case "/help":
        vscode.postMessage({ type: "listSlash", query: "/" });
        return;
      case "/mode":
        vscode.postMessage({ type: "listModes", open: "mode" });
        return;
      case "/effort":
        vscode.postMessage({ type: "listModes", open: "effort" });
        return;
      case "/sandbox":
        vscode.postMessage({ type: "listModes", open: "sandbox" });
        return;
      case "/attach":
        vscode.postMessage({ type: "attach" });
        return;
      case "/mcp":
        vscode.postMessage({ type: "listMcp" });
        return;
      case "/skills":
        vscode.postMessage({ type: "listSkills" });
        return;
      case "/agents":
        vscode.postMessage({ type: "listAgents" });
        return;
      case "/add-dir":
        vscode.postMessage({ type: "listFolders" });
        return;
      default:
        input.value = name + " ";
        input.focus();
        autosize();
    }
  }

  /* @-mention navigator: agy resolves @path itself, so typing @ offers the
     workspace files and inserts the reference it already understands. */
  input.addEventListener("input", () => {
    const v = input.value;
    const at = /(^|\s)@([^\s@]*)$/.exec(v);
    if (at) {
      vscode.postMessage({ type: "findFiles", query: at[2] });
    } else if (picker && !picker.hidden && picker.dataset.kind === "files") {
      closePicker();
    }
  });

  /* Slash navigator: typing "/" at the start of an empty-ish prompt filters. */
  input.addEventListener("input", () => {
    const v = input.value;
    // Past the first space you are typing arguments, not looking for a command.
    if (v.startsWith("/") && !/\s/.test(v)) {
      requestSlashCommands(v);
    } else if (picker && !picker.hidden && picker.dataset.kind === "slash") {
      closePicker();
    }
  });

  /* Dictation. The button stays hidden unless the runtime actually provides
     speech recognition — an always-visible mic that does nothing would be
     decoration pretending to be a feature. */
  (function setupMic() {
    const micBtn = document.getElementById("micBtn");
    if (!micBtn) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;

    micBtn.hidden = false;
    let rec = null;

    micBtn.addEventListener("click", () => {
      if (rec) { rec.stop(); return; }
      try {
        rec = new SR();
      } catch (_) {
        micBtn.hidden = true;
        return;
      }
      rec.continuous = true;
      rec.interimResults = false;
      const base = input.value;
      rec.onresult = (e) => {
        let said = "";
        for (let i = e.resultIndex; i < e.results.length; i++) said += e.results[i][0].transcript;
        input.value = (base + " " + said).trim();
        autosize();
      };
      const stop = () => { rec = null; micBtn.classList.remove("rec"); };
      rec.onend = stop;
      rec.onerror = stop;
      micBtn.classList.add("rec");
      rec.start();
    });
  })();

  input.focus();
  // Probe the CLI as soon as the panel exists, so the status bar shows a real
  // state instead of sitting on "Connecting…" until the first prompt.
  vscode.postMessage({ type: "ready" });
  vscode.postMessage({ type: "listModels" });
  vscode.postMessage({ type: "listModes" });
})();
