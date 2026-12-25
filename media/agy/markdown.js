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

  function hasClosingBackticks(str, from, len) {
    for (let k = from; k < str.length; k++) {
      if (str[k] === "`") {
        let run = 0;
        while (k + run < str.length && str[k + run] === "`") run++;
        if (run === len) return true;
        k += run - 1;
      }
    }
    return false;
  }

  /** Split a GFM table row on unescaped pipes outside inline backtick spans. */
  function splitTableRow(line) {
    const trimmed = line.trim();
    if (!trimmed) return null;

    const cells = [];
    let buf = "";
    let hasPipe = false;
    let startsWithPipe = false;
    let endsWithPipe = false;
    let codeFenceLen = 0;

    for (let idx = 0; idx < trimmed.length; idx++) {
      const ch = trimmed[idx];
      if (ch === "`") {
        let n = 0;
        while (idx + n < trimmed.length && trimmed[idx + n] === "`") n++;
        if (codeFenceLen === 0) {
          if (hasClosingBackticks(trimmed, idx + n, n)) codeFenceLen = n;
        } else if (n === codeFenceLen) {
          codeFenceLen = 0;
        }
        buf += trimmed.slice(idx, idx + n);
        idx += n - 1;
      } else if (ch === "\\" && idx + 1 < trimmed.length && trimmed[idx + 1] === "|") {
        buf += "|";
        idx++;
      } else if (ch === "|" && codeFenceLen === 0) {
        hasPipe = true;
        if (idx === 0) startsWithPipe = true;
        if (idx === trimmed.length - 1) endsWithPipe = true;
        cells.push(buf);
        buf = "";
      } else {
        buf += ch;
      }
    }
    cells.push(buf);

    if (!hasPipe) return null;
    if (startsWithPipe) cells.shift();
    if (endsWithPipe) cells.pop();
    if (!cells.length) return null;

    return cells.map(function (c) { return c.trim(); });
  }

  /** Parse a GFM delimiter row into column alignments, or null if invalid. */
  function parseTableDelimiter(line) {
    const cells = splitTableRow(line);
    if (!cells) return null;

    const aligns = [];
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      if (!/^:?-+:?$/.test(cell)) return null;
      const left = cell[0] === ":";
      const right = cell[cell.length - 1] === ":";
      aligns.push(left && right ? "center" : right ? "right" : left ? "left" : "");
    }
    return aligns;
  }

  function renderTable(headers, aligns, rows) {
    function alignAttr(c) {
      return aligns[c] ? ' class="md-align-' + aligns[c] + '"' : "";
    }
    let head = "";
    for (let c = 0; c < headers.length; c++) {
      head += "<th" + alignAttr(c) + ">" + inline(headers[c]) + "</th>";
    }
    let body = "";
    if (rows.length) {
      body = "<tbody>";
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        let cellsHtml = "";
        for (let c = 0; c < headers.length; c++) {
          cellsHtml += "<td" + alignAttr(c) + ">" + inline(c < row.length ? row[c] : "") + "</td>";
        }
        body += "<tr>" + cellsHtml + "</tr>";
      }
      body += "</tbody>";
    }
    return '<div class="md-table-wrap"><table class="md-table"><thead><tr>' + head + "</tr></thead>" + body + "</table></div>";
  }

  function startsNonTableBlock(line) {
    return /^(#{1,4})\s+/.test(line) ||
      /^\s*(?:[-*+]|\d+[.)])\s+/.test(line) ||
      /^\s*(?:&gt;|>)\s*/.test(line) ||
      /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
  }

  function measureIndent(ws) {
    let n = 0;
    for (let i = 0; i < ws.length; i++) n += ws[i] === "\t" ? 4 : 1;
    return n;
  }

  /** Render block-level markdown from already-escaped, fence-free text. */
  function blocks(text) {
    const lines = text.split("\n");
    const out = [];
    const listStack = []; // { tag: "ul" | "ol", indent: number, liOpen: boolean }
    let para = [];

    function flushPara() {
      if (para.length) {
        out.push("<p>" + inline(para.join("\n")) + "</p>");
        para = [];
      }
    }
    function closeListTop() {
      const top = listStack.pop();
      if (!top) return;
      if (top.liOpen) out.push("</li>");
      out.push("</" + top.tag + ">");
    }
    function flushList() {
      while (listStack.length) closeListTop();
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\s+$/, "");
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      const ul = /^([ \t]*)[-*+]\s+(.*)$/.exec(line);
      const ol = /^([ \t]*)(\d{1,9})[.)]\s+(.*)$/.exec(line);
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
        const indent = measureIndent((ul || ol)[1]);
        const body = ul ? ul[2] : ol[3];
        const start = ol ? parseInt(ol[2], 10) : 1;

        while (listStack.length && listStack[listStack.length - 1].indent > indent) {
          closeListTop();
        }
        const top = listStack[listStack.length - 1];
        if (top && top.indent === indent) {
          if (top.tag !== want) {
            closeListTop();
            const openTag = want === "ol" && start !== 1 ? '<ol start="' + start + '">' : "<" + want + ">";
            out.push(openTag + "<li>" + inline(body));
            listStack.push({ tag: want, indent: indent, liOpen: true });
          } else {
            if (top.liOpen) out.push("</li>");
            out.push("<li>" + inline(body));
            top.liOpen = true;
          }
        } else {
          const openTag = want === "ol" && start !== 1 ? '<ol start="' + start + '">' : "<" + want + ">";
          out.push(openTag + "<li>" + inline(body));
          listStack.push({ tag: want, indent: indent, liOpen: true });
        }
      } else if (!line.trim()) {
        flushPara(); flushList();
      } else {
        if (i + 1 < lines.length) {
          const headerCells = splitTableRow(line);
          const aligns = headerCells ? parseTableDelimiter(lines[i + 1].replace(/\s+$/, "")) : null;
          if (headerCells && aligns && headerCells.length === aligns.length) {
            flushPara(); flushList();
            const rows = [];
            let j = i + 2;
            for (; j < lines.length; j++) {
              const rowLine = lines[j].replace(/\s+$/, "");
              if (!rowLine.trim()) break;
              if (!/^\s*\|/.test(rowLine) && startsNonTableBlock(rowLine)) break;
              const rowCells = splitTableRow(rowLine);
              if (!rowCells) break;
              rows.push(rowCells);
            }
            out.push(renderTable(headerCells, aligns, rows));
            i = j - 1;
            continue;
          }
        }
        if (listStack.length) {
          const lead = /^[ \t]*/.exec(line)[0];
          if (measureIndent(lead) > listStack[listStack.length - 1].indent) {
            out.push(" " + inline(line.trim()));
            continue;
          }
        }
        flushList();
        para.push(line);
      }
    }
    flushPara(); flushList();
    return out.join("");
  }

  /*
   * Math, the way Claude Code renders it: $$...$$ and \[...\] as display,
   * $...$ and \(...\) inline. A dollar only opens math when a non-space
   * follows it and only closes when a non-space precedes it and no digit
   * follows, so "$5 and $10" stays prose. The TeX is kept (already escaped)
   * in a data attribute; the panel typesets it with KaTeX when it loads.
   */
  const MATH_MARK = "\u0001";
  function stashMath(text, store) {
    const put = (tex, display) => {
      store.push('<span class="md-math' + (display ? " md-math-display" : "") + '" data-tex="' + tex +
        '"' + (display ? ' data-display="1"' : "") + ">" + tex + "</span>");
      return MATH_MARK + (store.length - 1) + MATH_MARK;
    };
    // Code spans are literal: set them aside so "`$x$`" stays code.
    const code = [];
    const guarded = text.replace(/(`+)[^`\n]*?\1/g, (m) => "\u0002" + (code.push(m) - 1) + "\u0002");
    return guarded
      .replace(/\$\$([\s\S]+?)\$\$/g, (m, tex) => put(tex.trim(), true))
      .replace(/\\\[([\s\S]+?)\\\]/g, (m, tex) => put(tex.trim(), true))
      .replace(/\\\(([\s\S]+?)\\\)/g, (m, tex) => put(tex.trim(), false))
      .replace(/(^|[^\\$\w])\$(?=\S)([^$\n]*?\S)\$(?!\d)/g, (m, pre, tex) => pre + put(tex, false))
      .replace(/\u0002(\d+)\u0002/g, (m, i) => code[+i]);
  }
  function unstashMath(html, store) {
    return html.replace(new RegExp(MATH_MARK + "(\\d+)" + MATH_MARK, "g"), (m, i) => store[+i] || "");
  }

  /* A closed ```mermaid fence becomes a diagram slot, with its source kept
     as an ordinary code block (shown on demand, and the fallback when the
     diagram does not parse). An unclosed fence is still streaming: it stays
     a plain code block until the closing fence arrives. */
  function mermaidBlock(body) {
    return (
      '<div class="md-mermaid" data-state="pending">' +
      '<div class="md-mermaid-head"><span class="md-lang">mermaid</span>' +
      '<button class="md-mermaid-toggle" type="button" data-mermaid-toggle>Show source</button></div>' +
      '<div class="md-mermaid-out" aria-label="Diagram"></div>' +
      '<div class="md-mermaid-src">' + codeBlock("mermaid", body) + "</div></div>"
    );
  }

  /** markdown -> safe HTML. */
  function render(src) {
    const escaped = esc(src == null ? "" : src);
    const parts = escaped.split(/```/);
    let html = "";
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) {
        const math = [];
        html += unstashMath(blocks(stashMath(parts[i], math)), math);
      } else {
        // Inside a fence: first line may name the language.
        const nl = parts[i].indexOf("\n");
        const lang = nl === -1 ? parts[i].trim() : parts[i].slice(0, nl).trim();
        const body = nl === -1 ? "" : parts[i].slice(nl + 1).replace(/\n$/, "");
        const closed = i < parts.length - 1;
        if (closed && lang.toLowerCase() === "mermaid" && body.trim()) {
          html += mermaidBlock(body);
        } else {
          html += codeBlock(/^[\w+-]{1,20}$/.test(lang) ? lang : "", body);
        }
      }
    }
    return html;
  }

  global.AgyMarkdown = { render: render, escape: esc };
})(typeof window !== "undefined" ? window : globalThis);
