/* EasySink web reader — vanilla JS, no build step. */
// Models (and older cached answers) sometimes put "—"/"无" in the meaning column and the real gloss in the note.
const isFiller = (v) => !v || /^[\s—–\-。.]*$/.test(v) || /^\s*(无|没有|none)[。.]?\s*$/i.test(v);
const fixKp = (k) => isFiller(k.meaning) ? { ...k, meaning: isFiller(k.note) ? "" : k.note, note: undefined } : (isFiller(k.note) ? { ...k, note: undefined } : k);
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const LS = {
    get(k, d) { try { const v = localStorage.getItem("es:" + k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem("es:" + k, JSON.stringify(v)); } catch {} },
  };

  const COVERS = {
    "sherlock-holmes": "linear-gradient(160deg,#2f4858,#1d2b36)",
    "pride-and-prejudice": "linear-gradient(160deg,#9c4a5b,#6d2c3c)",
    "great-gatsby": "linear-gradient(160deg,#1f5f5b,#0f3a3f)",
  };

  const state = {
    config: { imessageNumber: null, mock: true },
    books: [],
    book: null, // full book json
    ch: 0,
    page: 0,
    pages: 1,
    active: null, // {el, sentence, context, focus}
    level: "normal",
    lastEx: null,
    cache: new Map(),
    words: LS.get("words", []),
    seen: new Set(LS.get("seen", [])),
  };

  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove("show"), 1800);
  }
  function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  // Sentence splitting that survives Mr./Mrs./Dr./St. and closing quotes.
  const ABBR = /\b(Mr|Mrs|Ms|Dr|St|Mt|Jr|Sr|Col|Capt|Gen|Lt|Rev|Prof|No|vs|etc|i\.e|e\.g)\./g;
  function splitSentences(text) {
    const guarded = text.replace(ABBR, (m) => m.replace(/\./g, "\u0001"));
    const parts = guarded.match(/[^.!?…]+(?:[.!?…]+[”’"')\]]*|$)\s*/g) || [guarded];
    const out = [];
    for (const p of parts) {
      const s = p.replace(/\u0001/g, ".");
      // merge tiny fragments (e.g. "“Oh!” said she") into the previous sentence
      if (out.length && /^[a-z”’,;:—]/.test(s.trim())) out[out.length - 1] += s;
      else out.push(s);
    }
    // Safety net: never drop text (e.g. paragraphs starting with an ellipsis).
    if (out.join("").replace(/\s/g, "").length !== text.replace(/\s/g, "").length) return [text];
    return out.filter((s) => s.trim());
  }

  // ---------- theme / font ----------
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    $("themeBtn").textContent = t === "dark" ? "日间" : "夜间";
    document.querySelector('meta[name="theme-color"]').content = t === "dark" ? "#1b1916" : "#f6f0e4";
    LS.set("theme", t);
  }
  applyTheme(LS.get("theme", matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  $("themeBtn").onclick = () => { applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"); };
  const FONT_STEPS = [16, 17, 18, 19, 21, 23];
  let fontIdx = LS.get("fontIdx", innerWidth < 760 ? 2 : 3);
  function applyFont() {
    document.documentElement.style.setProperty("--font-size", FONT_STEPS[fontIdx] + "px");
    LS.set("fontIdx", fontIdx);
  }
  applyFont();
  $("fontBtn").onclick = () => { fontIdx = (fontIdx + 1) % FONT_STEPS.length; applyFont(); relayout(true); toast(`字号 ${FONT_STEPS[fontIdx]}px`); };

  // ---------- library ----------
  async function loadLibrary() {
    const [cfg, books] = await Promise.all([
      fetch("/api/config").then((r) => r.json()).catch(() => ({})),
      fetch("/books/index.json").then((r) => r.json()),
    ]);
    state.config = { ...state.config, ...cfg };
    state.books = books;
    if (state.config.imessageNumber) {
      const n = state.config.imessageNumber;
      $("imsgText").innerHTML = `把卡住的句子用 iMessage 发到 <a href="sms:${esc(n)}">${esc(n)}</a>，一条消息讲清楚。`;
    }
    renderShelf();
    updateWordCount();
    route();
  }

  function renderShelf() {
    $("shelf").innerHTML = state.books
      .map((b) => {
        const prog = LS.get("progress:" + b.id, null);
        const progTag = prog ? `<span class="tag progress">读到第 ${prog.ch + 1} 章</span>` : "";
        return `<button class="book-card" data-id="${b.id}">
          <div class="cover" style="background:${COVERS[b.id] || "#555"}"><span class="ct">${esc(b.title)}</span><span class="ca">${esc(b.author)}</span></div>
          <div class="book-meta">
            <h3>${esc(b.title)}</h3>
            <span class="zh">${esc(b.titleZh)} · ${b.year}</span>
            <p class="blurb">${esc(b.blurb)}</p>
            <div class="tags"><span class="tag">${esc(b.level)}</span><span class="tag">${b.chapterCount} ${b.id === "sherlock-holmes" ? "篇" : "章"}</span>${progTag}</div>
          </div></button>`;
      })
      .join("");
    $("shelf").querySelectorAll(".book-card").forEach((el) => (el.onclick = () => { location.hash = "#/read/" + el.dataset.id; }));
  }

  // ---------- routing ----------
  function route() {
    const m = location.hash.match(/^#\/read\/([\w-]+)/);
    if (m) openBook(m[1]);
    else showLibrary();
  }
  addEventListener("hashchange", route);
  $("homeBtn").onclick = () => { location.hash = ""; };

  function showLibrary() {
    closePanel();
    $("reader").hidden = true;
    $("library").hidden = false;
    $("readerTitle").hidden = true;
    $("fontBtn").hidden = true;
    renderShelf();
  }

  // ---------- reader ----------
  async function openBook(id) {
    if (!state.book || state.book.id !== id) {
      const res = await fetch(`/books/${id}.json`);
      if (!res.ok) { location.hash = ""; return; }
      state.book = await res.json();
    }
    $("library").hidden = true;
    $("reader").hidden = false;
    $("readerTitle").hidden = false;
    $("fontBtn").hidden = false;
    $("bookTitle").textContent = state.book.title;
    const sel = $("chapterSelect");
    sel.innerHTML = state.book.chapters.map((c, i) => `<option value="${i}">${esc(c.title)}</option>`).join("");
    const prog = LS.get("progress:" + id, { ch: 0, frac: 0 });
    renderChapter(Math.min(prog.ch, state.book.chapters.length - 1), prog.frac || 0);
    if (!LS.get("hintSeen", false)) { setTimeout(() => toast("点任意一句话，看中文讲解"), 600); LS.set("hintSeen", true); }
  }

  $("chapterSelect").onchange = (e) => renderChapter(Number(e.target.value), 0);

  function renderChapter(ch, frac = 0, toEnd = false) {
    state.ch = ch;
    $("chapterSelect").value = String(ch);
    const c = state.book.chapters[ch];
    let html = `<h2>${esc(c.title)}</h2>`;
    let first = true;
    let sIdx = 0;
    for (const p of c.paragraphs) {
      if (typeof p === "object") { html += `<h3>${esc(p.h)}</h3>`; first = true; continue; }
      const sents = splitSentences(p)
        .map((s) => {
          const key = hashStr(state.book.id + "|" + s.trim());
          return `<span class="s${state.seen.has(key) ? " seen" : ""}" data-i="${sIdx++}" data-k="${key}">${esc(s)}</span>`;
        })
        .join("");
      html += `<p${first ? ' class="first"' : ""}>${sents}</p>`;
      first = false;
    }
    $("flow").innerHTML = html;
    relayout(false);
    state.page = toEnd ? state.pages - 1 : Math.min(state.pages - 1, Math.round(frac * (state.pages - 1)));
    showPage(false);
  }

  function relayout(keep) {
    const book = $("book");
    const frac = state.pages > 1 ? state.page / (state.pages - 1) : 0;
    book.classList.toggle("spread", $("viewport").clientWidth > 820);
    const flow = $("flow");
    flow.style.transition = "none";
    flow.style.transform = "translateX(0)";
    const W = $("viewport").clientWidth;
    const gap = parseFloat(getComputedStyle(flow).columnGap) || 0;
    state.step = W + gap;
    state.pages = Math.max(1, Math.round((flow.scrollWidth + gap) / state.step));
    if (keep) { state.page = Math.min(state.pages - 1, Math.round(frac * (state.pages - 1))); showPage(false); }
  }

  function showPage(animate = true) {
    const flow = $("flow");
    flow.style.transition = animate ? "" : "none";
    flow.style.transform = `translateX(${-state.page * state.step}px)`;
    const spread = $("book").classList.contains("spread");
    const pageNo = spread ? `${state.page * 2 + 1}–${state.page * 2 + 2}` : `${state.page + 1}`;
    const total = spread ? state.pages * 2 : state.pages;
    $("pageInfo").textContent = `${state.book.chapters[state.ch].title} · 第 ${pageNo} / ${total} 页`;
    LS.set("progress:" + state.book.id, { ch: state.ch, frac: state.pages > 1 ? state.page / (state.pages - 1) : 0 });
  }

  function turn(dir) {
    if (!state.book) return;
    const np = state.page + dir;
    if (np >= 0 && np < state.pages) { state.page = np; showPage(); return; }
    const nc = state.ch + dir;
    if (nc < 0) { toast("已经是开头了"); return; }
    if (nc >= state.book.chapters.length) { toast("试读到这里结束 🎉 完整版即将上线"); return; }
    renderChapter(nc, 0, dir < 0);
  }
  $("prevBtn").onclick = () => turn(-1);
  $("nextBtn").onclick = () => turn(1);
  addEventListener("keydown", (e) => {
    if ($("reader").hidden || e.target.tagName === "SELECT") return;
    if (e.key === "ArrowRight" || e.key === "PageDown") turn(1);
    else if (e.key === "ArrowLeft" || e.key === "PageUp") turn(-1);
    else if (e.key === "Escape") closePanel();
  });
  let resizeT;
  addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => !$("reader").hidden && relayout(true), 150); });

  // Touch: swipe to turn; tap a sentence to explain; tap page edges to turn.
  let touch = null;
  $("viewport").addEventListener("touchstart", (e) => { const t = e.touches[0]; touch = { x: t.clientX, y: t.clientY, at: Date.now() }; }, { passive: true });
  $("viewport").addEventListener("touchend", (e) => {
    if (!touch) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touch.x, dy = t.clientY - touch.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - touch.at < 600) {
      e.preventDefault();
      turn(dx < 0 ? 1 : -1);
      state.swiped = true;
      setTimeout(() => (state.swiped = false), 350);
    }
    touch = null;
  });

  $("viewport").addEventListener("click", (e) => {
    if (state.swiped) return;
    const sel = getSelection();
    const selected = sel && !sel.isCollapsed ? sel.toString().trim() : "";
    let el = e.target.closest(".s");
    if (selected && sel.anchorNode) {
      const a = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
      el = a.closest(".s") || el;
    }
    if (!el) {
      const r = $("viewport").getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      if (x < 0.12) turn(-1);
      else if (x > 0.88) turn(1);
      return;
    }
    const focus = selected && selected.length <= 80 && el.textContent.includes(selected) && selected !== el.textContent.trim() ? selected : "";
    selectSentence(el, focus);
  });

  // ---------- explanation ----------
  function selectSentence(el, focus) {
    document.querySelectorAll(".s.active").forEach((x) => x.classList.remove("active"));
    el.classList.add("active");
    const sentence = el.textContent.trim();
    const para = el.closest("p");
    state.active = { el, sentence, context: para ? para.textContent.trim() : "", focus };
    state.level = "normal";
    el.classList.add("seen");
    state.seen.add(el.dataset.k);
    LS.set("seen", [...state.seen].slice(-3000));
    openPanel();
    runExplain();
  }

  function openPanel() {
    const p = $("panel");
    p.classList.add("open");
    p.setAttribute("aria-hidden", "false");
    const a = state.active;
    $("quote").innerHTML = a.focus
      ? esc(a.sentence).replace(esc(a.focus), `<mark>${esc(a.focus)}</mark>`)
      : esc(a.sentence);
    $("panelLabel").textContent = a.focus ? `讲解 · ${a.focus}` : "讲解";
    const n = state.config.imessageNumber;
    const sms = $("smsBtn");
    if (n) { sms.hidden = false; sms.href = `sms:${n}&body=${encodeURIComponent(a.sentence)}`; }
    else sms.hidden = true;
  }
  function closePanel() {
    $("panel").classList.remove("open");
    $("panel").setAttribute("aria-hidden", "true");
    document.querySelectorAll(".s.active").forEach((x) => x.classList.remove("active"));
  }
  $("closePanel").onclick = closePanel;

  // Streams the explanation over SSE: the meaning appears first, then hard words, structure, tip.
  const NO_MEANING_MS = 25000; // client-side guard: never stare at a skeleton longer than this
  const TOTAL_MS = 50000;
  function loadingHtml(msg) {
    return `<div class="skeleton tall w80"></div><div class="skeleton"></div><div class="skeleton w60"></div><div class="skeleton w80"></div><p class="loading-text" id="loadingText">${esc(msg)}</p>`;
  }
  function showError(msg) {
    $("panelBody").innerHTML = `<div class="empty">没讲出来 😵<br/>${esc(msg)}<br/><button class="btn" id="retryBtn" style="margin-top:12px">再试一次</button></div>`;
    $("retryBtn").onclick = runExplain;
  }

  async function runExplain() {
    const a = state.active;
    const body = { sentence: a.sentence, context: a.context, book: state.book.title, focus: a.focus, level: state.level };
    const key = JSON.stringify(body);
    if (state.abort) state.abort.abort();
    $("simplerBtn").disabled = true;
    const baseMsg = state.level === "simple" ? "换个更简单的说法…" : "正在结合上下文讲解…";
    $("panelBody").innerHTML = loadingHtml(baseMsg);
    const cached = state.cache.get(key);
    if (cached) {
      state.lastEx = cached;
      renderExplanation(cached);
      $("simplerBtn").disabled = state.level === "simple";
      return;
    }

    const ac = new AbortController();
    state.abort = ac;
    const t0 = Date.now();
    let note = "";
    let gotMeaning = false;
    let finished = false;
    let timedOut = "";
    const tick = setInterval(() => {
      if (state.active !== a) { ac.abort(); return; }
      const sec = Math.round((Date.now() - t0) / 1000);
      const lt = $("loadingText");
      if (lt && !gotMeaning) lt.textContent = `${note || baseMsg}${sec >= 3 ? `（${sec} 秒）` : ""}`;
      if (!gotMeaning && Date.now() - t0 > NO_MEANING_MS) { timedOut = "nomeaning"; ac.abort(); }
      else if (Date.now() - t0 > TOTAL_MS) { timedOut = "total"; ac.abort(); }
    }, 500);

    const onEvent = (type, data) => {
      if (state.active !== a) return;
      if (type === "model" && data.attempt > 1) note = "上一个免费模型有点慢，换一个继续…";
      else if (type === "switch") note = "上一个免费模型有点慢，换一个继续…";
      else if (type === "partial") {
        gotMeaning = true;
        const ex = { ...data.ex, model: data.model };
        state.lastEx = ex;
        renderExplanation(ex, true);
      } else if (type === "done") {
        finished = true;
        gotMeaning = true;
        if (!data.ex.partial) state.cache.set(key, data.ex);
        state.lastEx = data.ex;
        renderExplanation(data.ex);
      } else if (type === "error") {
        finished = true;
        showError(data.message || "讲解服务暂时不可用");
      }
    };

    try {
      const res = await fetch("/api/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: key,
        signal: ac.signal,
      });
      const ct = res.headers.get("Content-Type") || "";
      if (!ct.includes("text/event-stream")) {
        // Plain JSON (errors like 429/400, or an older server).
        const ex = await res.json();
        if (!res.ok) throw new Error(ex.error || "请求失败");
        onEvent("done", { ex });
      } else {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let ev = "message", data = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) ev = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (data) { try { onEvent(ev, JSON.parse(data)); } catch {} }
          }
        }
        if (!finished && state.active === a) {
          if (gotMeaning && state.lastEx) renderExplanation({ ...state.lastEx, partial: true });
          else throw new Error("连接中断了");
        }
      }
    } catch (err) {
      if (state.active !== a) return;
      if (gotMeaning && state.lastEx && !finished) renderExplanation({ ...state.lastEx, partial: true });
      else if (timedOut === "nomeaning") showError("免费模型这会儿太忙，等了 25 秒还没出结果。");
      else if (!finished) showError(err.name === "AbortError" ? "请求超时了" : err.message);
    } finally {
      clearInterval(tick);
      if (state.abort === ac) state.abort = null;
      if (state.active === a) $("simplerBtn").disabled = state.level === "simple";
    }
  }

  function renderExplanation(ex, streaming = false) {
    const inList = (t) => state.words.some((w) => w.term.toLowerCase() === t.toLowerCase());
    let h = "";
    if (ex.answer) h += `<h4>回答</h4><p class="answer">${esc(ex.answer)}</p>`;
    h += `<h4>${state.level === "simple" ? "简单说" : "意思"}</h4><p class="translation">${esc(ex.translation)}${streaming && !(ex.keyPoints && ex.keyPoints.length) && !ex.structure && !ex.tip ? '<span class="caret"></span>' : ""}</p>`;
    if (ex.keyPoints && ex.keyPoints.length) {
      h += `<h4>难点</h4>` + ex.keyPoints.map((k0) => fixKp(k0)).map((k, i) => `<div class="kp"><div><span class="term" lang="en">${esc(k.term)}</span> — ${esc(k.meaning)}${k.note && !/^[\s—–\-。.]*$/.test(k.note) ? `<div class="note">${esc(k.note)}</div>` : ""}</div><button class="star${inList(k.term) ? " on" : ""}" data-i="${i}">${inList(k.term) ? "已收藏" : "＋生词"}</button></div>`).join("");
    }
    if (ex.structure) h += `<h4>结构</h4><p>${esc(ex.structure)}</p>`;
    if (ex.tip) h += `<h4>读下去</h4><p>${esc(ex.tip)}</p>`;
    if (streaming) h += `<div class="skeleton w60"></div><p class="loading-text">继续讲难点和结构…</p>`;
    if (ex.mock) h += `<div class="demo-note">演示模式：服务器尚未接入模型，以上为示例内容。</div>`;
    if (ex.partial) h += `<div class="demo-note">模型中途卡住了，后面的部分没讲完。<button class="btn ghost" id="retryBtn" style="margin-left:6px">重新讲</button></div>`;
    if (!streaming) h += `<div class="meta">${ex.mock ? "示例" : `由 ${esc(ex.model)}（OpenRouter 免费模型）生成`}${ex.cached ? " · 缓存" : ""} · 仅供学习参考</div>`;
    $("panelBody").innerHTML = h;
    $("panelBody").querySelectorAll(".star").forEach((b) => (b.onclick = () => toggleWord(fixKp(ex.keyPoints[Number(b.dataset.i)]), b)));
    if (ex.partial && $("retryBtn")) $("retryBtn").onclick = runExplain;
  }

  $("simplerBtn").onclick = () => { state.level = "simple"; runExplain(); };
  $("copyBtn").onclick = async () => {
    const ex = state.lastEx;
    if (!ex) return;
    const text = [state.active.sentence, "", ex.translation, ...(ex.keyPoints || []).map((k) => `• ${k.term} — ${k.meaning}`), ex.structure, ex.tip].filter(Boolean).join("\n");
    try { await navigator.clipboard.writeText(text); toast("已复制"); } catch { toast("复制失败"); }
  };

  // ---------- word list ----------
  function updateWordCount() { $("wordCount").textContent = state.words.length; }
  function saveWords() { LS.set("words", state.words); updateWordCount(); }
  function toggleWord(k, btn) {
    const i = state.words.findIndex((w) => w.term.toLowerCase() === k.term.toLowerCase());
    if (i >= 0) { state.words.splice(i, 1); btn.classList.remove("on"); btn.textContent = "＋生词"; toast("已移出生词本"); }
    else {
      state.words.unshift({ term: k.term, meaning: k.meaning, sentence: state.active.sentence, book: state.book.title, at: Date.now() });
      btn.classList.add("on"); btn.textContent = "已收藏"; toast("已加入生词本");
    }
    saveWords();
  }
  function renderWords() {
    $("wordList").innerHTML = state.words.length
      ? state.words.map((w, i) => `<div class="word"><button class="del" data-i="${i}" aria-label="删除">×</button><div class="wt" lang="en">${esc(w.term)}</div><div class="wm">${esc(w.meaning)}</div><div class="ws" lang="en">${esc(w.sentence)}</div></div>`).join("")
      : `<div class="empty">生词本还是空的<br/>在讲解里点「＋生词」收藏</div>`;
    $("wordList").querySelectorAll(".del").forEach((b) => (b.onclick = () => { state.words.splice(Number(b.dataset.i), 1); saveWords(); renderWords(); }));
  }
  function openDrawer() { renderWords(); $("drawer").classList.add("open"); $("drawer").setAttribute("aria-hidden", "false"); $("scrim").hidden = false; }
  function closeDrawer() { $("drawer").classList.remove("open"); $("drawer").setAttribute("aria-hidden", "true"); $("scrim").hidden = true; }
  $("wordsBtn").onclick = openDrawer;
  $("closeDrawer").onclick = closeDrawer;
  $("scrim").onclick = closeDrawer;
  $("exportWords").onclick = async () => {
    const text = state.words.map((w) => `${w.term}\t${w.meaning}\t${w.sentence}`).join("\n");
    try { await navigator.clipboard.writeText(text); toast("已复制，可粘贴到 Anki / 表格"); } catch { toast("复制失败"); }
  };

  loadLibrary();
})();
