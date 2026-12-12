"use strict";
/* Minimal markdown renderer for agy's replies.
 *
 * agy natively answers in markdown — fenced code blocks, **bold**, `code`,
 * bullet lists — and rendering it as preformatted text was the single biggest
 * visual gap against Claude Code. This turns it into real elements.
 *
 * Safety: every character is HTML-escaped FIRST, then formatting is applied to
 * the escaped text. Nothing the model emits can become live markup, so a reply
 * containing <script> renders as visible text rather than executing.
 *
 * Streaming: the last fence may be unterminated mid-answer, so an odd number of
 * fences is treated as "code block still open" and closed for rendering. That
 * keeps a partially-streamed block looking like code instead of leaking its
 * backticks into prose.
 */
(function (global) {
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function formatLink(text, rawUrl) {
    let url = String(rawUrl || "").trim();
    url = url.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch (e) {}

    const isFile = /^file:\/\//i.test(decoded) || /^[a-z]:[\\/]/i.test(decoded);

    if (isFile) {
      let label = String(text || "").trim();
      label = label.replace(/<[^>]*>/g, "").trim();
      if (!label || label === rawUrl || /^file:\/\//i.test(label)) {
        const lineM = /(?:#L?|:)(\d+)(?:-L?(\d+))?$/i.exec(decoded);
        const lineSpec = lineM ? ":" + lineM[1] + (lineM[2] ? "-" + lineM[2] : "") : "";
        const clean = decoded.replace(/(?:#L?|:)\d+(?:-L?\d+)?$/i, "").replace(/^file:\/\/\/*/i, "");
        const parts = clean.split(/[\\/]/);
        const baseName = parts[parts.length - 1] || clean;
        label = baseName + lineSpec;
      }
      return '<a href="#" class="md-file-link" data-path="' + esc(decoded) + '" title="Open ' + esc(decoded) + '">📄 ' + esc(label) + '</a>';
    }

    let label = String(text || "").trim() || decoded;
    label = label.replace(/<[^>]*>/g, "").trim();
    return '<a href="' + esc(url) + '" class="md-web-link" target="_blank" rel="noopener" title="' + esc(url) + '">🔗 ' + esc(label) + '</a>';
  }

  /** Inline spans, applied to already-escaped text safely via token stashing. */
  function inline(t) {
    const tokens = [];
    function stash(html) {
      tokens.push(html);
      return "___TOK" + (tokens.length - 1) + "___";
    }

    let s = t;

    // 1. `code` first: its contents must not get bold/italic treatment or link replacement.
    s = s.replace(/`([^`\n]+)`/g, function (_, c) {
      return stash("<code>" + c + "</code>");
    });

    // 2. Image markdown syntax ![alt](url) -> real rendered <img> tags!
    s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (_, alt, url) {
      const cleanUrl = url.trim().replace(/^&quot;|&quot;$/g, "").replace(/^&lt;|&gt;$/g, "");
      // Remote images stay links. Loading them unasked lets text in a file agy
      // read smuggle data out through the image URL.
      if (!/^(data:image\/|file:|vscode-(resource|webview):|https:\/\/[^/]*\.vscode-(cdn|resource)\.net\/)/i.test(cleanUrl)) {
        return stash(formatLink(alt || "image", cleanUrl));
      }
      return stash('<img class="md-img" src="' + cleanUrl + '" alt="' + alt + '" title="' + alt + '" loading="lazy">');
    });

    // 3. Markdown links [text](url) -> clean scannable chips!
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (_, text, url) {
      return stash(formatLink(text, url));
    });

    // 4. Bare file:/// URLs -> clean scannable chips!
    s = s.replace(/(file:\/\/\/\S+)/gi, function (_, url) {
      const cleanUrl = url.replace(/[)\].,;:!?]+$/, "");
      const trail = url.slice(cleanUrl.length);
      return stash(formatLink("", cleanUrl)) + trail;
    });

    // 5. Bold & Italic
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

    // 6. Restore stashed HTML tokens safely!
    s = s.replace(/___TOK(\d+)___/g, function (_, idx) {
      return tokens[parseInt(idx, 10)] || "";
    });

    return s;
  }

  function codeBlock(lang, body) {
    const label = lang ? '<span class="md-lang">' + esc(lang) + "</span>" : "";
    return (
      '<div class="md-code">' +
      '<div class="md-code-head">' + label +
      '<button class="md-copy" type="button" data-copy>Copy</button></div>' +
      "<pre><code>" + body + "</code></pre></div>"
    );
  }

  /** Render block-level markdown from already-escaped, fence-free text. */
  function blocks(text) {
    const lines = text.split("\n");
    const out = [];
    let list = null; // "ul" | "ol"
    let para = [];

    function flushPara() {
      if (para.length) {
        out.push("<p>" + inline(para.join("\n")) + "</p>");
        para = [];
      }
    }
    function flushList() {
      if (list) { out.push("</" + list + ">"); list = null; }
    }

    for (const raw of lines) {
      const line = raw.replace(/\s+$/, "");
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
      const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      const bq = /^\s*>\s*(.*)$/.exec(line);
      const hr = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);

      if (h) {
        flushPara(); flushList();
        const lvl = Math.min(h[1].length + 2, 6);
        out.push("<h" + lvl + ">" + inline(h[2]) + "</h" + lvl + ">");
      } else if (hr) {
        flushPara(); flushList();
        out.push("<hr>");
      } else if (bq) {
        flushPara(); flushList();
        out.push("<blockquote>" + inline(bq[1]) + "</blockquote>");
      } else if (ul || ol) {
        flushPara();
        const want = ul ? "ul" : "ol";
        if (list !== want) { flushList(); out.push("<" + want + ">"); list = want; }
        out.push("<li>" + inline((ul || ol)[1]) + "</li>");
      } else if (!line.trim()) {
        flushPara(); flushList();
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara(); flushList();
    return out.join("");
  }

  /** markdown -> safe HTML. */
  function render(src) {
    const escaped = esc(src == null ? "" : src);
    const parts = escaped.split(/```/);
    let html = "";
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) {
        html += blocks(parts[i]);
      } else {
        // Inside a fence: first line may name the language.
        const nl = parts[i].indexOf("\n");
        const lang = nl === -1 ? parts[i].trim() : parts[i].slice(0, nl).trim();
        const body = nl === -1 ? "" : parts[i].slice(nl + 1);
        html += codeBlock(/^[\w+-]{1,20}$/.test(lang) ? lang : "", body.replace(/\n$/, ""));
      }
    }
    return html;
  }

  global.AgyMarkdown = { render: render, escape: esc };
})(typeof window !== "undefined" ? window : globalThis);
