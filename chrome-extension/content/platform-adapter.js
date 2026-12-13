// content/platform-adapter.js — 各平台编辑器适配器 v0.2
// 由 background 注入到目标平台编辑器页：先注入本文件，再调用 window.__wms_runFill(platformId, payload, retries, phase)
//
// v0.2 关键修复：
// 1. 行内插入改用「剪贴板 paste 事件」——execCommand insertText 会吞掉换行导致格式全乱
// 2. 掘金/简书/头条/百家号：打开后台后需先点击界面入口（新建文章/发布图文），不能只开 URL
// 4. 小红书：切「写长文」形态；抖音：切「图文」形态 + 自动上传图片（首图为封面）
// 5. 知乎/头条/百家号：表格转文本（这些编辑器不支持表格）

(function () {
  if (window.__wms_runFill) return; // 防重复注入

  // ---------- 通用工具 ----------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeout = 10000, interval = 500) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      let v = null;
      try { v = fn(); } catch (e) { /* ignore */ }
      if (v) return v;
      await sleep(interval);
    }
    return null;
  }

  function q(candidates) {
    for (const s of candidates) {
      try {
        const el = document.querySelector(s);
        if (el) return el;
      } catch (e) { /* 选择器非法时忽略 */ }
    }
    return null;
  }

  // 带可见性/尺寸过滤的查找：排除隐藏元素和右侧助手面板等小容器，
  // 避免把内容粘到错误的 contenteditable 上
  function qVisible(candidates) {
    for (const s of candidates) {
      try {
        for (const el of document.querySelectorAll(s)) {
          if (el.offsetParent !== null && (el.clientWidth || 0) > 150) return el;
        }
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  // 精确文本匹配并点击（叶子节点优先，同时点父级容器提高 React 兼容性）
  function clickByText(texts) {
    const all = Array.from(document.querySelectorAll("a,button,span,div,li,p,[role=tab]"));
    for (const t of texts) {
      const el = all.find(
        (e) => e.children.length === 0 && e.textContent && e.textContent.trim() === t
      );
      if (el) {
        const target = el.closest("a,button,[role=tab],[role=menuitem]") || el;
        try { el.click(); } catch (e) {}
        try { target.click(); } catch (e) {}
        return true;
      }
    }
    return false;
  }

  // 按文本查找可见按钮（getBoundingClientRect 判定可见性：
  // offsetParent 对 position:fixed 元素返回 null，会把固定底栏里的「发布」误判为隐藏）
  function findButtonByText(texts) {
    const all = Array.from(
      document.querySelectorAll("button, a, [role=button], span, div")
    );
    for (const t of texts) {
      const el = all.find((e) => {
        if (!e.textContent || e.textContent.trim() !== t) return false;
        // 叶子节点或明确的按钮语义
        if (e.children.length > 0 && !e.matches("button, a, [role=button]")) return false;
        const r = e.getBoundingClientRect();
        if (r.width < 20 || r.height < 12) return false;
        const cs = getComputedStyle(e);
        return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
      });
      if (el) return el;
    }
    return null;
  }

  // 模拟真实点击序列（部分 React 组件只响应 mousedown/mouseup）
  function realClick(el) {
    try {
      el.scrollIntoView({ block: "center" });
    } catch (e) {}
    const r = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach((type) => {
      try {
        el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, opts));
      } catch (e) {
        try { el.dispatchEvent(new MouseEvent(type, opts)); } catch (e2) {}
      }
    });
    try { el.click(); } catch (e) {}
  }

  // React 受控组件兼容的赋值
  function setNativeValue(el, value) {
    const proto =
      el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // 核心插入方式：剪贴板 paste 事件（保留换行，CodeMirror/Draft/ProseMirror/Quill 均兼容）
  function pasteData(el, html, plain) {
    const dt = new DataTransfer();
    if (html) dt.setData("text/html", html);
    if (plain) dt.setData("text/plain", plain);
    const evt = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.focus();
    el.dispatchEvent(evt);
    return html ? "paste-html" : "paste-plain";
  }

  // 插入 Markdown/纯文本（自动适配 textarea / contenteditable）
  function insertPlainText(el, text) {
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      setNativeValue(el, text);
      return "value";
    }
    if (el.isContentEditable || el.classList.contains("CodeMirror")) {
      return pasteData(el, null, text);
    }
    return null;
  }

  // 插入富文本 HTML
  function insertRich(el, html, plainFallback) {
    return pasteData(el, html, plainFallback || html.replace(/<[^>]+>/g, " "));
  }

  // 把光标真正放进 contenteditable（部分编辑器要求有选区才接受粘贴）
  function placeCaret(el, atStart = true) {
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(atStart);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {}
  }

  // 填充诊断（失败时随结果回报，用于定位编辑器行为）
  let lastFillDiag = "";

  // 富文本编辑器（Draft.js / ProseMirror / Quill）的可靠填充：
  // 光标就位 → 粘贴 → 校验 → insertHTML → 平文本。记录每步诊断。
  async function fillRichEditor(el, html, plain, htmlOnly) {
    const okLen = Math.min(50, Math.max(20, Math.floor((plain || "").length / 8)));
    const len = () => (el.textContent || "").trim().length;
    // 兜底平文本一律净化：绝不允许 Markdown 源码（##、>）被塞进富文本编辑器
    const safePlain = mdToPlainText(plain || "");
    const steps = [];
    for (let i = 0; i < 2; i++) {
      try { el.click(); } catch (e) {}
      el.focus();
      placeCaret(el);
      if (htmlOnly) pasteData(el, html, null);
      else pasteData(el, html, safePlain);
      await sleep(1800);
      steps.push(`paste${i}:${len()}`);
      if (len() >= okLen) return "paste-html";
      await sleep(1200);
    }
    el.focus();
    placeCaret(el);
    try {
      document.execCommand("insertHTML", false, html);
    } catch (e) {}
    await sleep(800);
    steps.push(`iHTML:${len()}`);
    if (len() >= okLen) return "insertHTML";
    // 最后一级：插入平文本（丢格式保内容）
    el.focus();
    placeCaret(el);
    try {
      document.execCommand("insertText", false, safePlain || html.replace(/<[^>]+>/g, " "));
    } catch (e) {}
    await sleep(800);
    steps.push(`iText:${len()}`);
    lastFillDiag = `编辑器=${el.tagName}.${String(el.className).slice(0, 50)} 尝试[${steps.join(" ")}] 阈值=${okLen}`;
    if (len() >= okLen) return "insertText";
    return null;
  }

  // 代码/Markdown 编辑器（CodeMirror 6 等）的可靠填充：
  // 粘贴 → 校验内容确实写入且「持久」（部分编辑器初始化后会重挂载清空内容）→
  // 失败则清空重试 → execCommand 兜底。sels 用于编辑器重挂载后重新定位。
  // 穿透开放 Shadow DOM 收集编辑框（部分编辑器用 web components 渲染）
  function deepEditables(root) {
    const acc = [];
    const walk = (r) => {
      try {
        r.querySelectorAll("[contenteditable='true']").forEach((e) => acc.push(e));
        r.querySelectorAll("*").forEach((e) => {
          if (e.shadowRoot) walk(e.shadowRoot);
        });
      } catch (e) {}
    };
    walk(root);
    return acc;
  }

  // CDP 真实输入正文兜底：合成 paste/execCommand 被编辑器忽略（CSDN/掘金/百家号
  // 实测）时，用真实鼠标点击聚焦 → 全选替换 → Input.insertText（同真实键盘）
  async function cdpFillElement(el, text, minLen, frameEl) {
    const r = el.getBoundingClientRect();
    // 编辑器在 iframe 里时，坐标要加上 iframe 相对视口的偏移
    let ox = 0, oy = 0;
    if (frameEl) {
      const fr = frameEl.getBoundingClientRect();
      ox = fr.left;
      oy = fr.top;
    }
    if (!r || (r.width <= 0 && !frameEl)) return null;
    const cx = ox + r.left + Math.min(r.width / 2, 300);
    const cy = oy + r.top + Math.min(r.height / 2, 150);
    const res = await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: "cdp-fill-text", x: Math.round(cx), y: Math.round(cy), text },
          (rr) => {
            void chrome.runtime.lastError;
            resolve(rr || { ok: false });
          }
        );
      } catch (e) {
        resolve({ ok: false });
      }
    });
    await sleep(2000);
    const len = ((el.textContent || el.value || "") + "").length;
    if (res.ok && len >= (minLen || Math.min(50, Math.max(20, Math.floor(text.length / 4))))) {
      return "cdp-insert";
    }
    return null;
  }

  async function cdpFillEditor(text, sels) {
    const el = qVisible(sels) || q(sels);
    if (!el) return null;
    return cdpFillElement(el, text);
  }

  async function fillCodeEditor(el, text, sels) {
    const okLen = Math.min(50, Math.max(20, Math.floor(text.length / 4)));
    const len = (e) =>
      e.tagName === "TEXTAREA" || e.tagName === "INPUT"
        ? (e.value || "").length
        : (e.textContent || "").length;
    for (let attempt = 0; attempt < 3; attempt++) {
      // 编辑器可能重挂载（如掘金创建草稿后 URL 跳转），重新定位
      if (sels) {
        const again = qVisible(sels) || q(sels);
        if (again) el = again;
      }
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        setNativeValue(el, text);
        return "value";
      }
      // 清掉上次残留，避免重复粘贴
      if (len(el) > 0) {
        try {
          el.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("delete", false, null);
        } catch (e) {}
        await sleep(300);
      }
      // 方式 1：合成 paste 事件（先点击聚焦，CM6 需要焦点才响应）
      try { el.click(); } catch (e) {}
      el.focus();
      pasteData(el, null, text);
      await sleep(1800);
      if (len(el) >= okLen) {
        await sleep(2500); // 再等一会，确认内容没被编辑器重挂载清空
        if (len(el) >= okLen) return "paste";
      }
      // 方式 2：execCommand insertText（CM6 对 beforeinput 的兼容路径）
      el.focus();
      try {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, text);
      } catch (e) {}
      await sleep(1200);
      if (len(el) >= okLen) {
        await sleep(2500);
        if (len(el) >= okLen) return "execcommand";
      }
      await sleep(2000); // 等待编辑器初始化完成后重试
    }
    return null;
  }

  // 通过 input[type=file] 上传图片（DataTransfer 构造 File 列表）
  async function uploadImages(input, dataUrls, max = 10) {
    if (!input || !dataUrls || !dataUrls.length) return 0;
    const dt = new DataTransfer();
    let n = 0;
    for (let i = 0; i < Math.min(dataUrls.length, max); i++) {
      try {
        const blob = await (await fetch(dataUrls[i])).blob();
        const ext = (blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg");
        dt.items.add(new File([blob], `cover_${i + 1}.${ext}`, { type: blob.type }));
        n++;
      } catch (e) { /* 跳过失败图片 */ }
    }
    if (!n) return 0;
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return n;
  }

  // HTML 表格 → 文本段落（知乎/头条/百家号编辑器不支持表格）
  function flattenTables(html) {
    try {
      const doc = new DOMParser().parseFromString(html, "text/html");
      doc.querySelectorAll("table").forEach((t) => {
        const frag = doc.createDocumentFragment();
        t.querySelectorAll("tr").forEach((tr) => {
          const cells = Array.from(tr.querySelectorAll("td,th"))
            .map((td) => td.textContent.trim())
            .filter(Boolean);
          if (!cells.length) return;
          const p = doc.createElement("p");
          p.textContent = cells.join("｜");
          frag.appendChild(p);
        });
        t.replaceWith(frag);
      });
      return doc.body.innerHTML;
    } catch (e) {
      return html;
    }
  }

  // 为富文本编辑器（Draft.js / ProseMirror / Quill）生成干净的 HTML。
  // 微信文章的 section/div 深层嵌套和空 <li> 粘进知乎会被解析成空圆点和大片空白，
  // 这里做白名单净化：只保留编辑器普遍支持的块级标签。
  function sanitizeRichHtml(html) {
    try {
      const doc = new DOMParser().parseFromString(html, "text/html");
      // 1. 移除无关节点
      doc.querySelectorAll("script,style,svg,video,iframe,link,meta,input,button").forEach(
        (n) => n.remove()
      );
      // 2. 表格转文本（知乎/头条/百家号编辑器不支持表格）
      doc.querySelectorAll("table").forEach((t) => {
        const frag = doc.createDocumentFragment();
        t.querySelectorAll("tr").forEach((tr) => {
          const cells = Array.from(tr.querySelectorAll("td,th"))
            .map((td) => td.textContent.trim())
            .filter(Boolean);
          if (!cells.length) return;
          const p = doc.createElement("p");
          p.textContent = cells.join("｜");
          frag.appendChild(p);
        });
        t.replaceWith(frag);
      });
      // 3. 解开容器标签（保留其子节点，img 等内容不丢）
      doc
        .querySelectorAll("section,div,article,main,span,figure,figcaption,center,font")
        .forEach((n) => {
          const parent = n.parentNode;
          if (!parent) return;
          while (n.firstChild) parent.insertBefore(n.firstChild, n);
          n.remove();
        });
      // 4. 循环删除空块与空列表（删掉空 li 后可能产生空 ul，需迭代到稳定）
      let changed = true;
      while (changed) {
        changed = false;
        doc
          .querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,blockquote,pre")
          .forEach((n) => {
            if (!n.textContent.trim() && !n.querySelector("img")) {
              n.remove();
              changed = true;
            }
          });
        doc.querySelectorAll("ul,ol").forEach((n) => {
          if (!n.querySelector("li")) {
            n.remove();
            changed = true;
          }
        });
      }
      // 5. 属性白名单：只保留 a[href] 与 img[src]/img[alt]，去掉 style/class 等干扰
      doc.querySelectorAll("*").forEach((n) => {
        for (const a of Array.from(n.attributes)) {
          const keep =
            (n.tagName === "A" && a.name === "href") ||
            (n.tagName === "IMG" && (a.name === "src" || a.name === "alt"));
          if (!keep) n.removeAttribute(a.name);
        }
      });
      return doc.body.innerHTML;
    } catch (e) {
      return html;
    }
  }

  // Markdown → 纯文本（抖音文案用，去 md 语法）
  function mdToPlainText(md) {
    return md
      .replace(/```[\w-]*\n([\s\S]*?)```/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^>\s?/gm, "")
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\|[\s:|-]+\|\s*$/gm, "") // 删除表格分隔行（| --- | --- |）
      .replace(/^\|(.+)\|\s*$/gm, (m, cells) =>
        cells.split("|").map((c) => c.trim()).filter(Boolean).join("｜")
      )
      .replace(/^\s*[-*]\s+/gm, "· ")
      .replace(/\n{2,}/g, "\n")
      .replace(/[ \t]+/g, " ")
      .trim();
  }

  // 降级方案：复制到剪贴板 + 浮层提示（附编辑器诊断信息，便于定位）
  function clipboardFallback(markdown, html, message) {
    try {
      const items = {};
      if (html && typeof ClipboardItem !== "undefined") {
        items["text/html"] = new Blob([html], { type: "text/html" });
      }
      items["text/plain"] = new Blob([markdown], { type: "text/plain" });
      navigator.clipboard.write([new ClipboardItem(items)]);
    } catch (e) {
      navigator.clipboard.writeText(markdown).catch(() => {});
    }
    let diag = "";
    try {
      const ces = Array.from(document.querySelectorAll("[contenteditable='true']"))
        .slice(0, 3)
        .map((e) => `${e.tagName}.${String(e.className).slice(0, 40)}`)
        .join(" / ");
      const iframes = document.querySelectorAll("iframe").length;
      if (ces) {
        diag = `（编辑区域: ${ces}${lastFillDiag ? " | " + lastFillDiag : ""}）`;
      } else {
        diag = "（本 frame 无编辑区域" + (iframes ? `，${iframes} 个 iframe）` : "）");
      }
    } catch (e) {}
    const msg = message + diag;
    showOverlay(msg, 15000);
    return { ok: true, method: "clipboard", message: msg };
  }

  function showOverlay(text, ms) {
    const old = document.getElementById("__wms_overlay__");
    if (old) old.remove();
    const div = document.createElement("div");
    div.id = "__wms_overlay__";
    div.style.cssText =
      "position:fixed;top:20px;right:20px;z-index:2147483647;max-width:380px;" +
      "background:#1f2937;color:#fff;padding:14px 18px;border-radius:10px;" +
      "font-size:14px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,.3);font-family:system-ui";
    div.textContent = "【公众号同步】" + text;
    document.documentElement.appendChild(div);
    setTimeout(() => div.remove(), ms || 8000);
  }

  function setTitle(candidates, title) {
    const el = q(candidates);
    if (!el) return false;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") setNativeValue(el, title);
    else {
      // contenteditable 标题框（百家号）：先全选替换，防止追加在旧内容后
      el.focus();
      try {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, title);
      } catch (e) {
        pasteData(el, null, title);
      }
    }
    return true;
  }

  // 智能标题定位：候选选择器失败时，按特征反查标题框——
  // 简书等平台新建文章的默认标题是当天日期（YYYY-MM-DD 或 YYYY年M月D日），
  // 值匹配日期模式的可见输入框即为标题框
  function setTitleSmart(candidates, title) {
    if (setTitle(candidates, title)) return true;
    const dateRe = /^\s*\d{4}[-/年]\s*\d{1,2}[-/月]\s*\d{1,2}\s*日?\s*$/;
    const fields = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true']"));
    // 1) 默认值为日期的输入框
    const byDate = fields.find((e) => {
      const v = e.value !== undefined ? e.value : e.textContent || "";
      if (!dateRe.test(v)) return false;
      const r = e.getBoundingClientRect();
      return r.width > 100 && r.height > 20;
    });
    if (byDate) {
      if (byDate.tagName === "TEXTAREA" || byDate.tagName === "INPUT") setNativeValue(byDate, title);
      else {
        byDate.focus();
        try {
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, title);
        } catch (e) {}
      }
      return true;
    }
    // 2) placeholder 含「标题」的任意元素（含 contenteditable）
    const byPh = fields.find((e) => {
      const ph = (e.getAttribute && (e.getAttribute("placeholder") || e.getAttribute("data-placeholder") || e.getAttribute("data-placeholder2"))) || "";
      if (!ph.includes("标题")) return false;
      const r = e.getBoundingClientRect();
      return r.width > 100 && r.height > 20;
    });
    if (byPh) {
      if (byPh.tagName === "TEXTAREA" || byPh.tagName === "INPUT") setNativeValue(byPh, title);
      else {
        byPh.focus();
        pasteData(byPh, null, title);
      }
      return true;
    }
    return false;
  }

  // 生成标题封面图（1080x1440 竖版，渐变底 + 标题文字），返回 dataURL
  async function generateCoverImage(title) {
    const W = 1080, H = 1440;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, "#ff2442");
    grad.addColorStop(1, "#ff6b81");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    // 标题自动换行
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "top";
    const fontSize = title.length > 12 ? 88 : 108;
    ctx.font = `bold ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
    const maxW = W - 160;
    const lines = [];
    let line = "";
    for (const ch of title.slice(0, 20)) {
      if (ctx.measureText(line + ch).width > maxW) {
        lines.push(line);
        line = ch;
      } else {
        line += ch;
      }
    }
    if (line) lines.push(line);
    const lh = fontSize * 1.35;
    const startY = (H - lines.length * lh) / 2;
    lines.forEach((l, i) => ctx.fillText(l, 80, startY + i * lh));
    // 底部小字
    ctx.font = "36px 'PingFang SC', sans-serif";
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.fillText("长按识别 · 阅读全文", 80, H - 120);
    return new Promise((resolve) => canvas.toBlob(
      (blob) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.readAsDataURL(blob);
      },
      "image/jpeg",
      0.92
    ));
  }

  // 生成横版封面（1920x1080，16:9，与竖版封面同风格），抖音「设置横封面」用
  async function generateHorizontalCover(title) {
    const W = 1920, H = 1080;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, "#ff2442");
    grad.addColorStop(1, "#ff6b81");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "top";
    const fontSize = title.length > 16 ? 96 : 128;
    ctx.font = `bold ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
    const maxW = W - 320;
    const lines = [];
    let line = "";
    for (const ch of title.slice(0, 24)) {
      if (ctx.measureText(line + ch).width > maxW) {
        lines.push(line);
        line = ch;
      } else {
        line += ch;
      }
    }
    if (line) lines.push(line);
    const lh = fontSize * 1.35;
    const startY = (H - lines.length * lh) / 2;
    lines.forEach((l, i) => ctx.fillText(l, 160, startY + i * lh));
    ctx.font = "40px 'PingFang SC', sans-serif";
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.fillText("点赞收藏 · 看完记得关注", 160, H - 130);
    return new Promise((resolve) => canvas.toBlob(
      (blob) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.readAsDataURL(blob);
      },
      "image/jpeg",
      0.92
    ));
  }

  // 把长文本渲染成分页长图（1080x1440 白底双栏排版），返回 dataURL 数组。
  // 双栏小字号：每页约 750 字，17 页可承载约 12000 字，长文不再截断
  async function generateArticleImages(title, text, maxPages = 17) {
    const W = 1080, H = 1440, margin = 70, colGap = 50;
    const fs = 30, lh = 46, headerH = 90;
    const colW = (W - margin * 2 - colGap) / 2;
    const linesPerCol = Math.floor((H - margin * 2 - headerH) / lh);
    const perPage = linesPerCol * 2;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.textBaseline = "top";
    // 预排版：段落按栏宽硬换行，段间留空行
    ctx.font = `${fs}px "PingFang SC","Microsoft YaHei",sans-serif`;
    const lines = [];
    for (const para of text.split("\n")) {
      if (!para.trim()) {
        lines.push("");
        continue;
      }
      let line = "";
      for (const ch of para) {
        if (ctx.measureText(line + ch).width > colW) {
          lines.push(line);
          line = ch;
        } else {
          line += ch;
        }
      }
      if (line) lines.push(line);
      lines.push(""); // 段间距
    }
    const totalPages = Math.min(maxPages, Math.max(1, Math.ceil(lines.length / perPage)));
    const imgs = [];
    for (let pg = 0; pg < totalPages; pg++) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);
      // 顶部品牌条 + 小标题
      ctx.fillStyle = "#ff2442";
      ctx.fillRect(0, 0, W, 8);
      ctx.fillStyle = "#888888";
      ctx.font = `26px "PingFang SC",sans-serif`;
      let head = title;
      while (head && ctx.measureText(head + "…").width > W - margin * 2) {
        head = head.slice(0, -1);
      }
      ctx.fillText((pg > 0 ? "…" : "") + head, margin, 34);
      // 正文双栏
      ctx.fillStyle = "#222222";
      ctx.font = `${fs}px "PingFang SC","Microsoft YaHei",sans-serif`;
      const start = pg * perPage;
      for (let col = 0; col < 2; col++) {
        const x = margin + col * (colW + colGap);
        let y = margin + headerH;
        for (let i = 0; i < linesPerCol; i++) {
          const idx = start + col * linesPerCol + i;
          if (idx >= lines.length || idx >= start + perPage) break;
          if (lines[idx]) ctx.fillText(lines[idx], x, y);
          y += lh;
        }
      }
      // 页码
      ctx.fillStyle = "#bbbbbb";
      ctx.font = `24px "PingFang SC",sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText(`${pg + 1}/${totalPages}`, W / 2, H - 50);
      ctx.textAlign = "left";
      imgs.push(
        await new Promise((resolve) =>
          canvas.toBlob(
            (blob) => {
              const fr = new FileReader();
              fr.onload = () => resolve(fr.result);
              fr.readAsDataURL(blob);
            },
            "image/jpeg",
            0.9
          )
        )
      );
    }
    return imgs;
  }

  // 图片序列 → 短视频（webm）：每图约 2.5 秒，带淡入淡出。返回 dataURL
  // 注意：需要页签在前台（background 对抖音页签 active:true），否则定时器被节流
  // 百家号/头条通用：按 placeholder 定位正文编辑框，绝不误中标题框或右侧 AI 助手面板。
  // 两家的标题都是 contenteditable div，通用 div[contenteditable] 会抢先匹配错元素
  function findBodyEditor(hint, excludeHint) {
    const eds = Array.from(
      document.querySelectorAll("[contenteditable='true']")
    ).filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 200 && r.height > 60;
    });
    const ph = (e) =>
      (e.getAttribute("data-placeholder") ||
        e.getAttribute("placeholder") ||
        e.getAttribute("data-placeholder2") ||
        "");
    // 1) placeholder 明确含提示词（如「正文」）
    if (hint) {
      const byPh = eds.find((e) => ph(e).includes(hint));
      if (byPh) return byPh;
    }
    // 2) 排除标题框/助手面板后取面积最大的编辑区
    const rest = eds.filter(
      (e) =>
        (!excludeHint || !ph(e).includes(excludeHint)) &&
        !/助手|assistant|AI|ai-creator/i.test(e.className + " " + (e.closest("[class*='assistant'], [class*='helper'], [class*='panel']") || {}).className || "")
    );
    const body = rest.sort(
      (a, b) =>
        b.getBoundingClientRect().width * b.getBoundingClientRect().height -
        a.getBoundingClientRect().width * a.getBoundingClientRect().height
    )[0];
    return body || null;
  }

  // 关闭百家号的报错弹窗（如「视频格式不正确」），避免遮挡后续操作
  function dismissBjhErrorDialog() {
    try {
      if (!(document.body.textContent || "").includes("格式不正确")) return;
      const btn = Array.from(document.querySelectorAll("button, div, span, a")).find(
        (e) =>
          e.children.length === 0 &&
          ["确认", "确定", "我知道了", "×", "✕"].includes((e.textContent || "").trim()) &&
          e.getBoundingClientRect().width > 0
      );
      if (btn) realClick(btn);
    } catch (e) { /* 无弹窗则忽略 */ }
  }

  // 百家号：上传图片（编辑器插图入口 + 封面入口都试）。
  // 关键：只认 accept 含 image 的 file input——百家号编辑器有视频上传的
  // 通用 input[type=file]，把图片塞进去会弹「视频格式不正确」错误
  async function bjhUploadImages(p, imgs) {
    // 入口 1：accept 含 image 的隐藏 file input（绝不使用无 accept 过滤的通用 input）
    let fileInput = await waitFor(
      () =>
        Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
          (el.getAttribute("accept") || "").toLowerCase().includes("image")
        ) || null,
      4000
    );
    // 入口 2：点工具栏图片图标（无文字的 svg 图标按钮，按 title/aria-label/类名找）
    if (!fileInput) {
      const icon = Array.from(
        document.querySelectorAll("[title], [aria-label], button, .tool-item, [class*='tool']")
      ).find((e) => {
        const t = ((e.getAttribute("title") || "") + (e.getAttribute("aria-label") || "") + e.className).toLowerCase();
        return t.includes("图片") || t.includes("image") || t.includes("tuji") || t.includes("insert");
      });
      if (icon) {
        realClick(icon);
        fileInput = await waitFor(
          () =>
            Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
              (el.getAttribute("accept") || "").toLowerCase().includes("image")
            ) || null,
          4000
        );
      }
    }
    let uploaded = 0;
    if (fileInput) {
      uploaded = await uploadImages(fileInput, imgs, 18);
      await sleep(4000);
      // 误传失败（如弹「格式不正确」）就关弹窗，不计入成功
      if (uploaded > 0 && !(document.body.textContent || "").includes("格式不正确")) {
        return uploaded;
      }
      dismissBjhErrorDialog();
      uploaded = 0;
    }
    // 入口 3：封面区「选择封面」（至少保证封面是设计好的标题图）
    try {
      const coverBtn = Array.from(document.querySelectorAll("div, span, button"))
        .find((e) => e.children.length === 0 && (e.textContent || "").trim() === "选择封面");
      if (coverBtn) {
        realClick(coverBtn.closest("div, label, button") || coverBtn);
        const coverInput = await waitFor(
          () =>
            Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
              (el.getAttribute("accept") || "").toLowerCase().includes("image")
            ) || null,
          4000
        );
        if (coverInput) {
          uploaded = await uploadImages(coverInput, [imgs[0]], 1);
          await sleep(2000);
        }
      }
    } catch (e) { /* 封面选填 */ }
    return uploaded;
  }

  // 按文章关键词挑 5 个话题标签（抖音/小红书共用）：命中优先，不足用通用热词补齐
  function pickHashtags(title, plain) {
    const pool = [
      ["AI", "#AI"], ["人工智能", "#AI"], ["Agent", "#AIAgent"], ["智能体", "#AIAgent"],
      ["效率", "#效率工具"], ["自动化", "#自动化"], ["办公", "#办公技巧"], ["职场", "#职场干货"],
      ["程序员", "#程序员"], ["代码", "#编程"], ["编程", "#编程"], ["Python", "#Python"],
      ["教程", "#教程"], ["攻略", "#攻略"], ["副业", "#副业"], ["工具", "#工具分享"],
      ["科技", "#科技"], ["数码", "#数码"], ["Chrome", "#浏览器"], ["浏览器", "#浏览器"],
      ["签到", "#自动签到"], ["积分", "#积分福利"],
    ];
    const defaults = ["#AI", "#效率工具", "#自动化", "#科技", "#干货分享"];
    const text = title + "\n" + plain;
    const picked = [];
    for (const [kw, tag] of pool) {
      if (picked.length >= 5) break;
      if (text.includes(kw) && !picked.includes(tag)) picked.push(tag);
    }
    for (const tag of defaults) {
      if (picked.length >= 5) break;
      if (!picked.includes(tag)) picked.push(tag);
    }
    return picked.join(" ");
  }

  // 在抖音描述编辑器里插入「真实话题」：输入 #关键词 触发话题联想面板，
  // 点击面板里匹配的第一项（抖音只认这种插入方式，纯文本 #xx 不算话题）。
  // 联想面板没出现时退回纯文本话题 + 空格（发布后抖音仍可能识别）
  async function insertRealTopic(el, keyword) {
    const typeText = (t) => {
      try {
        el.focus();
        placeCaret(el, false); // 光标移到末尾
        return document.execCommand("insertText", false, t);
      } catch (e) {
        return false;
      }
    };
    if (!typeText("#" + keyword)) pasteData(el, null, "#" + keyword);
    // 等待话题联想面板（class 含 mention/suggest/hashtag/topic 的浮层）
    const panel = await waitFor(() => {
      const cands = document.querySelectorAll(
        '[class*="mention"], [class*="suggest"], [class*="hashtag"], [class*="topic"], [class*="associate"]'
      );
      for (const pn of cands) {
        if (pn === el || el.contains(pn) || pn.contains(el)) continue;
        const r = pn.getBoundingClientRect();
        // 浮层要有实际尺寸、包含多条目且含关键词文本，避免把编辑器自身当面板
        if (r.width > 120 && r.height > 40 && (pn.textContent || "").includes(keyword)) {
          const items = pn.querySelectorAll("li, [class*='item']");
          if (items.length) return pn;
        }
      }
      return null;
    }, 2500, 300);
    if (panel) {
      const item =
        Array.from(panel.querySelectorAll("li, [class*='item'], div, span")).find(
          (n) => n.children.length === 0 && (n.textContent || "").includes(keyword)
        ) || panel.querySelector("li, [class*='item']");
      if (item) {
        realClick(item);
        await sleep(600);
        return "panel"; // 真实话题插入成功
      }
    }
    typeText(" "); // 退回纯文本
    return "text";
  }

  // 小红书文案：短摘要（用户反馈 785 字太长 → 控制在 400 字内）+ 引导语 + 5 个话题
  function buildXhsCaption(title, plain) {
    const tags = pickHashtags(title, plain);
    const guide = "\n\n📖 完整内容已做成图片，左滑阅读全文 👉";
    const fixed = title.slice(0, 20) + "\n" + guide + "\n" + tags;
    let summary = plain.slice(0, Math.max(150, 620 - fixed.length));
    if (plain.length > summary.length) summary = summary.replace(/[，。、；！？\s]+$/, "") + "……";
    summary = summary.replace(/·\s*/g, "").replace(/\|/g, "｜").trim();

    const caption = title.slice(0, 20) + "\n" + summary + guide + "\n" + tags;
    return caption.length > 1000 ? caption.slice(0, 995) + "…" : caption;
  }

  // ---------- 各平台适配器 ----------
  // payload: { title, markdown, html, imageData([dataURL]), imagesCount }

  const FILLS = {
    // ---------- Markdown 平台：粘贴 Markdown 文本 ----------
    csdn: async (p) => {
      const titleOk = setTitle(
        ['#txt-title', 'input.title-input', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
        p.title
      );
      // 确保处于 Markdown 编辑页签（停在「预览」时编辑器是隐藏/空白的）
      try {
        if (clickByText(["Markdown"])) await sleep(1000);
      } catch (e) {}
      const sels = [
        ".editor__inner[contenteditable='true']",
        ".cm-content[contenteditable='true']",
        ".CodeMirror textarea",
        ".editor-content[contenteditable='true']",
        "div[contenteditable='true']",
      ];
      // 编辑器可能在同源 iframe 里（实测 CSDN 主文档无编辑框、2 个 iframe），
      // 也可能藏在开放 Shadow DOM 里——逐级兜底查找
      const findEditor = () => {
        const main = qVisible(sels) || q(sels);
        if (main) return { el: main };
        for (const f of document.querySelectorAll("iframe")) {
          try {
            const d = f.contentDocument;
            if (!d) continue;
            const hit = Array.from(d.querySelectorAll(sels.join(","))).find(
              (e) => e.getBoundingClientRect().width > 0
            );
            if (hit) return { el: hit, frame: f };
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
        const deep = deepEditables(document).find(
          (e) => e.getBoundingClientRect().width > 0
        );
        if (deep) return { el: deep };
        return null;
      };
      const found = await waitFor(findEditor, 10000);
      if (found && found.el) {
        let m = await fillCodeEditor(found.el, p.markdown, null);
        // 合成 paste/execCommand 被 CSDN 编辑器忽略（正文空白）→
        // CDP 真实点击聚焦（含 iframe 坐标偏移）+ 全选替换 + Input.insertText
        if (!m) {
          say("合成粘贴无效，改用 CDP 真实键入正文...");
          m = await cdpFillElement(found.el, p.markdown, null, found.frame);
        }
        if (m) {
          return { ok: titleOk, method: m, message: titleOk ? "Markdown 已填充（表格/代码块原生支持）" : "正文已填，标题需手动填写" };
        }
      }
      return clipboardFallback(p.markdown, null, "未定位到 CSDN 编辑器或填充失败，Markdown 已复制，请手动粘贴");
    },

    juejin: async (p) => {
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'],
        p.title
      );
      const sels = [
        ".cm-content[contenteditable='true']", // CodeMirror 6
        ".CodeMirror textarea",
        ".editor-content[contenteditable='true']",
      ];
      // 关键：等草稿创建完成（URL 从 /drafts/new 变为 /drafts/{id}）。
      // 否则编辑器随后重挂载会把粘贴的内容清空（实测踩坑）
      await waitFor(
        () =>
          /juejin\.cn\/editor\/drafts\/(?!new\b)/.test(location.href) ? true : null,
        12000
      );
      const editor = await waitFor(() => qVisible(sels) || q(sels), 10000);
      if (editor) {
        let m = await fillCodeEditor(editor, p.markdown, sels);
        // 合成粘贴被掘金编辑器忽略（正文空白）→ CDP 真实键入兜底
        if (!m) {
          say("合成粘贴无效，改用 CDP 真实键入正文...");
          m = await cdpFillEditor(p.markdown, sels);
        }
        if (m) {
          return { ok: true, method: m, message: "已填充（发布前请选分类和标签）" };
        }
      }
      return clipboardFallback(p.markdown, null, "掘金编辑器填充失败，Markdown 已复制，请手动粘贴");
    },

    jianshu: async (p) => {
      // 简书 /writer#/ 打开后是文章列表，需要先点「新建文章」
      const EDITOR_SELS = [
        ".cm-content[contenteditable='true']", // Markdown 模式（CodeMirror 6）
        ".CodeMirror textarea",
        ".editor-area [contenteditable='true']", // 富文本模式
        "div[contenteditable='true']",
        "textarea",
      ];
      let editor = await waitFor(() => q(EDITOR_SELS), 3000);
      if (!editor) {
        clickByText(["新建文章", "在下方新建文章"]);
        await sleep(1500);
        editor = await waitFor(() => q(EDITOR_SELS), 12000);
      }
      if (editor) {
        let m;
        const isMdMode =
          editor.classList.contains("cm-content") ||
          !!editor.closest(".CodeMirror") ||
          editor.tagName === "TEXTAREA";
        if (isMdMode) {
          // Markdown 编辑器模式：贴 Markdown 源码
          m = await fillCodeEditor(editor, p.markdown, EDITOR_SELS);
          if (!m) m = await cdpFillEditor(p.markdown, EDITOR_SELS);
        } else {
          // 富文本编辑器模式：只贴 HTML（简书取粘贴事件时优先读 text/plain，
          // 双格式会拿到 Markdown 源码原样显示 ## 和 ```）
          m = await fillRichEditor(editor, sanitizeRichHtml(p.html), p.markdown, true);
        }
        if (!m) {
          return clipboardFallback(p.markdown, p.html, "简书编辑器填充失败，内容已复制，请手动粘贴");
        }
        // 标题：候选选择器 → 日期默认标题反查 → placeholder 反查
        const titleOk = setTitleSmart(
          [
            'textarea[placeholder*="标题"]',
            'input[placeholder*="标题"]',
            "#note-title",
            ".title input",
            ".title textarea",
            "input.note-title",
          ],
          p.title
        );
        return {
          ok: true,
          method: m,
          message: titleOk
            ? isMdMode
              ? "标题已替换，Markdown 源码已填（Markdown 模式下编辑器显示 #、> 符号是正常的，发布后会自动渲染为标题/引用格式）"
              : "标题已替换，富文本已填（格式自动渲染）"
            : `正文已填（${isMdMode ? "Markdown 模式，发布时自动渲染" : "富文本模式"}），标题未找到输入框，请手动把「${new Date().toISOString().slice(0, 10)}」改为文章标题`,
        };
      }
      return clipboardFallback(p.markdown, p.html, "未能打开简书编辑器，内容已复制，请手动新建文章后粘贴");
    },

    // ---------- 富文本平台：粘贴净化后的 HTML ----------
    zhihu: async (p) => {
      const titleOk = setTitle(['textarea[placeholder*="标题"]'], p.title);
      const editor = await waitFor(
        () =>
          qVisible([
            ".public-DraftEditor-content",
            '[data-contents="true"] [contenteditable="true"]',
            "div[contenteditable='true']",
          ]),
        10000
      );
      if (editor) {
        // 粘贴净化后的富文本 HTML；纯文本兜底用净化文本（不用 Markdown 源码，
        // 防止编辑器优先取 text/plain 时把 ##、> 等符号原样显示）
        const m = await fillRichEditor(editor, sanitizeRichHtml(p.html), mdToPlainText(p.markdown));
        // 自动添加文章封面：点「添加文章封面」→ 上传标题封面图 → 确认
        let coverOk = false;
        try {
          if (clickByText(["添加文章封面"])) {
            await sleep(2200);
            const inp = await waitFor(
              () => qVisible(['input[type="file"][accept*="image"]']) || q('input[type="file"][accept*="image"]'),
              6000
            );
            if (inp) {
              const cover = await generateCoverImage(p.title);
              const n = await uploadImages(inp, [cover], 1);
              await sleep(3500); // 等待上传/裁剪预览
              const okBtn = findButtonByText(["确定", "确认", "完成"]);
              if (okBtn) {
                realClick(okBtn);
                await sleep(1500);
              }
              coverOk = n > 0;
            }
          }
        } catch (e) {}
        if (m) {
          return {
            ok: titleOk,
            method: m,
            message:
              (titleOk ? "富文本已填充（知乎不支持表格，已转为文本）" : "正文已填，标题需手动填写") +
              (coverOk ? "；封面已自动上传" : coverOk === false ? "；封面请手动添加" : ""),
          };
        }
        return clipboardFallback(p.markdown, p.html, "知乎编辑器填充失败，内容已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, p.html, "未定位到知乎编辑器，内容已复制，请手动粘贴");
    },

    toutiao: async (p) => {
      // 头条实测 DOM（已在真实编辑器页验证）：
      // - 标题是 <textarea placeholder="请输入文章标题（2～30个字）">，不是 contenteditable
      // - 正文是页面里唯一的大 <div contenteditable>（ProseMirror）
      // - 右侧「头条创作助手」输入框是 <textarea>，不会被 contenteditable 选择器误中
      // 注意：之前按「文档序第一个编辑框=标题」定位在头条必然失败——
      // 唯一的 contenteditable 就是正文框本身，函数永远返回 null，什么都不填
      let editor = await waitFor(() => findBodyEditor(null, null), 8000);
      if (!editor) {
        clickByText(["文章", "写文章"]);
        await sleep(3000);
        editor = await waitFor(() => findBodyEditor(null, null), 15000);
      }
      if (editor) {
        // 标题：textarea，先试 React 原生 setter 赋值；头条标题框实测对
        // value 赋值不响应，再退回「聚焦 + 全选 + insertText 模拟真实输入」
        let titleOk = false;
        const titleTa = q([
          'textarea[placeholder*="文章标题"]',
          'textarea[placeholder*="标题"]',
        ]);
        if (titleTa) {
          setNativeValue(titleTa, p.title.slice(0, 30));
          await sleep(300);
          const t = (titleTa.value || "").trim();
          titleOk = t.length >= 2 && t.length <= 32;
          if (!titleOk) {
            try {
              titleTa.focus();
              titleTa.select();
              document.execCommand("insertText", false, p.title.slice(0, 30));
              await sleep(300);
            } catch (e) {}
            const t2 = (titleTa.value || "").trim();
            titleOk = t2.length >= 2 && t2.length <= 32;
          }
        }
        // 兜底：若标题是 contenteditable（页面改版），走 setTitleSmart
        if (!titleOk) {
          titleOk = setTitleSmart(
            [
              '[contenteditable="true"][data-placeholder*="标题"]',
              'input[placeholder*="标题"]',
            ],
            p.title.slice(0, 30)
          );
        }

        // 正文四级填充：粘贴 → beforeinput → insertHTML → insertText，逐级校验
        const html = sanitizeRichHtml(p.html);
        const plain = mdToPlainText(p.markdown);
        const okLen = Math.min(50, Math.max(20, Math.floor(plain.length / 8)));
        const len = (e) => (e.textContent || "").trim().length;
        const viaBeforeinput = (el) => {
          const dt = new DataTransfer();
          dt.setData("text/html", html);
          dt.setData("text/plain", plain);
          el.focus();
          placeCaret(el);
          el.dispatchEvent(
            new InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              inputType: "insertFromPaste",
              data: plain,
              dataTransfer: dt,
            })
          );
        };
        let method = null;
        for (let round = 0; round < 2 && !method; round++) {
          // 每轮重新定位（编辑器可能重挂载）
          const target = findBodyEditor(null, null) || editor;
          // 1) 合成粘贴（text/html + text/plain）
          try {
            target.click();
            target.focus();
            placeCaret(target);
            pasteData(target, html, plain);
          } catch (e) {}
          await sleep(1800);
          if (len(target) >= okLen) { method = "paste-html"; break; }
          // 2) beforeinput 事件（ProseMirror 原生监听）
          try { viaBeforeinput(target); } catch (e) {}
          await sleep(1200);
          if (len(target) >= okLen) { method = "beforeinput"; break; }
          // 3) insertHTML
          try {
            target.focus();
            placeCaret(target);
            document.execCommand("insertHTML", false, html);
          } catch (e) {}
          await sleep(800);
          if (len(target) >= okLen) { method = "insertHTML"; break; }
          // 4) insertText 平文本（丢格式保内容）
          try {
            target.focus();
            placeCaret(target);
            document.execCommand("insertText", false, plain);
          } catch (e) {}
          await sleep(800);
          if (len(target) >= okLen) { method = "insertText"; break; }
          await sleep(1500);
        }
        // 自动上传展示封面（单图）：优先找隐藏的图片 file input 直接注入；
        // 没有则点击「展示封面」区的 + 号上传框后再找
        let coverOk = false;
        try {
          let coverInput =
            qVisible(['input[type="file"][accept*="image"]']) ||
            q('input[type="file"][accept*="image"]');
          if (!coverInput) {
            const plus = Array.from(document.querySelectorAll("div, span, label")).find((e) => {
              const r = e.getBoundingClientRect();
              return (
                r.width >= 80 && r.width <= 220 &&
                r.height >= 80 && r.height <= 220 &&
                /upload|cover|poster|image-picker/i.test(String(e.className))
              );
            });
            if (plus) {
              realClick(plus);
              await sleep(1500);
            }
            coverInput =
              qVisible(['input[type="file"][accept*="image"]']) ||
              q('input[type="file"][accept*="image"]');
          }
          if (coverInput) {
            const cover = await generateCoverImage(p.title);
            const n = await uploadImages(coverInput, [cover], 1);
            await sleep(3000);
            coverOk = n > 0;
          }
        } catch (e) {}

        // 作品声明：勾选「个人观点，仅供参考」
        let declOk = false;
        try {
          const leaf = Array.from(document.querySelectorAll("span, div, label")).find(
            (e) => {
              const t = (e.textContent || "").replace(/\s/g, "");
              return (
                e.children.length === 0 &&
                t.indexOf("个人观点") === 0 &&
                t.length <= 16 &&
                e.getBoundingClientRect().width > 0
              );
            }
          );
          if (leaf) {
            const holder = leaf.closest("label") || leaf.parentElement;
            const cb =
              (holder && holder.querySelector('input[type="checkbox"]')) ||
              leaf.querySelector('input[type="checkbox"]');
            if (cb) {
              if (!cb.checked) {
                realClick(cb.closest("label") || cb);
                await sleep(600);
              }
              declOk = !!cb.checked;
            }
          }
        } catch (e) {}

        if (method) {
          return {
            ok: true,
            method,
            message:
              (titleOk ? "标题已替换，富文本已填充" : "正文已填充，标题需手动填写（2~30字）") +
              (coverOk ? "；封面已自动上传" : "；封面请手动添加") +
              (declOk ? "；作品声明已勾选个人观点" : "；作品声明请手动勾选"),
          };
        }
        return clipboardFallback(p.markdown, p.html, "头条编辑器填充失败，内容已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, p.html, "未能进入头条编辑器，内容已复制，请手动发布");
    },

    baijiahao: async (p) => {
      // 百家号已直连图文编辑器 URL；若落到管理页则点「发布作品→发布图文」兜底
      dismissBjhErrorDialog(); // 先关掉可能的报错弹窗（如上一轮误传视频弹出的）
      // 百家号标题/正文都是 contenteditable 且 placeholder 不一定挂在属性上，
      // 按「面积最大」选框曾误把标题框当正文（全文灌进标题 4730/64）。
      // 改用「位置序」定位：文档序第一个大编辑框=标题，标题下方面积最大者=正文
      const findBjhFields = () => {
        const collect = (doc) =>
          Array.from(doc.querySelectorAll("[contenteditable='true']")).filter((e) => {
            const r = e.getBoundingClientRect();
            if (r.width <= 200 || r.height <= 40) return false;
            const panel = e.closest("[class*='assistant'], [class*='helper'], [class*='panel']");
            return !/assistant|助手|ai-creator/i.test(String(e.className) + " " + ((panel && panel.className) || ""));
          });
        let eds = collect(document);
        // 正文可能藏在同源 iframe 里：顶层文档找不到第二个编辑框时去 iframe 找
        if (eds.length <= 1) {
          for (const f of document.querySelectorAll("iframe")) {
            try {
              const inner = collect(f.contentDocument);
              if (inner.length) eds = eds.concat(inner);
            } catch (e) { /* 跨域 iframe 忽略 */ }
          }
        }
        if (!eds.length) return null;
        const ph = (e) =>
          e.getAttribute("data-placeholder") ||
          e.getAttribute("placeholder") ||
          e.getAttribute("data-placeholder2") ||
          "";
        const title = eds.find((e) => ph(e).includes("标题")) || eds[0];
        const tr = title.getBoundingClientRect();
        const below = eds
          .filter((e) => e !== title && e.getBoundingClientRect().top >= tr.top + 20)
          .sort(
            (a, b) =>
              b.getBoundingClientRect().width * b.getBoundingClientRect().height -
              a.getBoundingClientRect().width * a.getBoundingClientRect().height
          );
        const body = below[0] || null;
        return body ? { title, body } : null;
      };
      let fields = await waitFor(findBjhFields, 6000);
      if (!fields) {
        clickByText(["发布作品"]);
        await sleep(2000);
        clickByText(["发布图文"]);
        await sleep(1500);
        fields = await waitFor(findBjhFields, 15000);
      }
      if (fields && fields.body) {
        const { title: titleEl, body: editor } = fields;
        // 标题守护：标题框内容超过 45 字即为被污染，清空重写为真标题
        const guardTitle = async () => {
          try {
            const t = (titleEl.textContent || "").trim();
            if (t.length > 45) {
              titleEl.focus();
              document.execCommand("selectAll", false, null);
              document.execCommand("insertText", false, p.title.slice(0, 40));
              await sleep(300);
            }
          } catch (e) {}
        };
        // 清掉正文开头的代码碎片：文章含代码块时，百家号粘贴富文本会残留
        // 孤立符号行（如 "}}"、"{"、");"）在正文最顶部
        const deleteLeadingChars = (el, n) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let remain = n, endNode = null, endOffset = 0, node;
          while ((node = walker.nextNode()) && remain > 0) {
            const v = node.nodeValue || "";
            if (v.length <= remain) { remain -= v.length; endNode = node; endOffset = v.length; }
            else { endNode = node; endOffset = remain; remain = 0; }
          }
          if (!endNode) return;
          const sel = window.getSelection();
          const range = document.createRange();
          range.setStart(el, 0);
          range.setEnd(endNode, endOffset);
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand("delete", false, null);
        };
        const cleanBodyLead = () => {
          try {
            const text = editor.textContent || "";
            // 关键：块元素之间在 textContent 里不产生换行符（实测 "}}一个每天…"），
            // 所以不能要求符号后必须紧跟 \n，只要开头是一段纯代码符号即可
            const m = text.match(/^[\s{}[\];<>]{1,20}/);
            if (!m || !/[{}[\];]/.test(m[0])) return; // 必须确实含代码符号
            const next = text.charAt(m[0].length);
            // 下一字符须是正常文字（非符号），且剩余内容足够长，避免误删
            if (next && !/[\s{}[\];<>]/.test(next) && text.length > m[0].length + 20) {
              deleteLeadingChars(editor, m[0].length);
            }
          } catch (e) {}
        };

        // 终极自愈：无论内容因什么原因落错框（标题超长且正文为空），
        // 都强制纠正——把导语搬进正文框，标题框重写真标题
        const repairBjh = async () => {
          try {
            cleanBodyLead();
            const t = (titleEl.textContent || "").trim();
            const b = (editor.textContent || "").trim();
            if (t.length > 45) {
              if (b.length < 50) {
                editor.focus();
                placeCaret(editor);
                document.execCommand("insertText", false, t.slice(0, 200));
                await sleep(400);
              }
              titleEl.focus();
              document.execCommand("selectAll", false, null);
              document.execCommand("insertText", false, p.title.slice(0, 40));
              await sleep(400);
            }
          } catch (e) {}
        };
        // 写标题（contenteditable：全选替换），写完校验
        let titleOk = false;
        try {
          titleEl.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, p.title.slice(0, 40));
          await sleep(400);
          const t = (titleEl.textContent || "").trim();
          titleOk = t.length > 0 && t.length <= 45 && t.includes(p.title.slice(0, 8));
        } catch (e) {}
        if (!titleOk) {
          try { pasteData(titleEl, null, p.title.slice(0, 40)); } catch (e) {}
          await sleep(800);
          const t2 = (titleEl.textContent || "").trim();
          titleOk = t2.length > 0 && t2.length <= 45;
        }
        // 标题合成输入仍无效 → CDP 真实键入（真实点击聚焦 + 全选替换）
        if (!titleOk) {
          say("标题合成输入无效，改用 CDP 真实键入...");
          const m = await cdpFillElement(titleEl, p.title.slice(0, 40), 2);
          if (m) titleOk = true;
        }

        // 小红书同款效果：短导语 + 全文长图（封面 + 分页长图）
        const plain = mdToPlainText(p.markdown);
        const pages = await generateArticleImages(p.title, plain, 17);
        const imgs = [await generateCoverImage(p.title), ...pages];

        // 先填短导语到正文框，校验：正文增长 且 标题框没被污染
        const lead =
          plain.slice(0, 200) +
          (plain.length > 200 ? "……\n\n📄 完整内容已整理成图片，往下看 👇" : "");
        let leadOk = false;
        for (let i = 0; i < 2 && !leadOk; i++) {
          const beforeBody = (editor.textContent || "").length;
          const beforeTitle = (titleEl.textContent || "").trim().length;
          try {
            editor.focus();
            placeCaret(editor);
            pasteData(editor, null, lead);
          } catch (e) {}
          await sleep(1200);
          const curTitle = (titleEl.textContent || "").trim().length;
          leadOk = (editor.textContent || "").length > beforeBody + 50 && curTitle <= 45;
          // 粘贴误落到标题框：立即清空重写
          if (curTitle > 45 && beforeTitle <= 45) await guardTitle();
        }
        // 导语合成粘贴仍无效 → CDP 真实键入
        if (!leadOk) {
          say("正文合成粘贴无效，改用 CDP 真实键入...");
          const m = await cdpFillElement(editor, lead, 50);
          if (m) leadOk = true;
        }

        cleanBodyLead();

        // 上传长图（编辑器插图入口 → 封面入口逐级尝试）
        const uploaded = await bjhUploadImages(p, imgs);

        await repairBjh();
        if (uploaded > 0) {
          return {
            ok: true,
            method: "bjh-longimage",
            message: `已填充：标题${titleOk ? "已替换" : "需手动改"} + 导语${leadOk ? "" : "未写入,"}+ ${uploaded} 张图（封面 + ${pages.length} 页全文长图），发布前请预览确认`,
          };
        }

        // 图片上传不可用：退回富文本填充。剥离代码块（全文已在长图中），
        // 避免粘贴后残留 "}}" 等代码符号
        const bjhHtml = (() => {
          const d = document.createElement("div");
          d.innerHTML = sanitizeRichHtml(p.html);
          d.querySelectorAll("pre, code").forEach((e) => e.remove());
          return d.innerHTML;
        })();
        const m = await fillRichEditor(
          editor,
          bjhHtml,
          mdToPlainText(p.markdown),
          true
        );
        await repairBjh();
        if (m) {
          return { ok: true, method: m, message: "富文本已填充（百家号审核严格，发布前检查导流内容）" };
        }
        return clipboardFallback(p.markdown, p.html, "百家号编辑器填充失败，内容已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, p.html, "未能进入百家号编辑器，内容已复制，请手动发布");
    },

    // ---------- 小红书：封面 + 全文长图 + 精简文案，直接发布 ----------
    xiaohongshu: async (p) => {
      // 点「上传图文」页签（默认是「上传视频」）
      clickByText(["上传图文"]);
      await sleep(2000);

      const plain = mdToPlainText(p.markdown);
      // 图片策略：① 标题封面图 ② 全文长图（双栏排版，最多17页 ≈ 12000字）③ 文章原图补位
      const contentPages = await generateArticleImages(p.title, plain, 17);
      const imgs = [await generateCoverImage(p.title), ...contentPages];
      if (imgs.length < 18 && p.imageData && p.imageData.length) {
        imgs.push(...p.imageData.slice(0, Math.min(3, 18 - imgs.length)));
      }

      const fileInput = await waitFor(
        () => q(['input[type="file"][accept*="image"]', 'input[type="file"]']),
        10000
      );
      let uploaded = 0;
      if (fileInput) {
        uploaded = await uploadImages(fileInput, imgs, 18);
        await sleep(6000); // 等待多张图处理
      }

      // 文案：短摘要（≤400 字左右）+ 引导语 + 5 个话题标签，完整内容在长图里
      const titleOk = setTitle(
        ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        p.title.slice(0, 20)
      );
      const caption = buildXhsCaption(p.title, plain);
      const desc = await waitFor(
        () =>
          q([
            ".ql-editor[contenteditable='true']",
            'textarea[placeholder*="正文"]',
            'div[contenteditable="true"]',
          ]),
        8000
      );
      let filled = false;
      if (desc) {
        filled = insertPlainText(desc, caption) || pasteData(desc, null, caption);
      }

      // —— 发布前设置：开启原创声明 + 关闭允许正文复制 ——
      // 行定位：找文本完全匹配的叶子，上溯到行容器
      const leafRow = (txt) => {
        const leaf = Array.from(document.querySelectorAll("span, div, p")).find(
          (e) =>
            e.children.length === 0 &&
            (e.textContent || "").trim() === txt &&
            e.getBoundingClientRect().width > 0
        );
        if (!leaf) return null;
        let el = leaf.parentElement;
        for (let i = 0; i < 5 && el; i++) {
          if (el.getBoundingClientRect().height >= 30) return el;
          el = el.parentElement;
        }
        return leaf.parentElement;
      };
      // 行内开关控件：行右侧的小块元素（取最小者，即开关本体）
      const rowToggle = (row) => {
        const rr = row.getBoundingClientRect();
        const cands = Array.from(row.querySelectorAll("*")).filter((e) => {
          const r = e.getBoundingClientRect();
          return (
            r.width >= 28 && r.width <= 72 &&
            r.height >= 14 && r.height <= 40 &&
            r.left > rr.left + rr.width / 2
          );
        });
        cands.sort(
          (a, b) =>
            a.getBoundingClientRect().width * a.getBoundingClientRect().height -
            b.getBoundingClientRect().width * b.getBoundingClientRect().height
        );
        return cands[0] || null;
      };
      // 开关状态：小红书开启态是红色（背景色判定，不依赖 class）
      const redish = (el) => {
        const m = (getComputedStyle(el).backgroundColor || "").match(
          /rgba?\((\d+),\s*(\d+),\s*(\d+)/
        );
        return !!m && +m[1] > 150 && +m[1] > +m[2] + 40 && +m[1] > +m[3] + 40;
      };
      const toggleOn = (sw) =>
        redish(sw) || (sw.firstElementChild && redish(sw.firstElementChild));
      const reveal = (el) => {
        try { el.scrollIntoView({ block: "center", behavior: "instant" }); } catch (e) {}
      };

      // 1) 原创声明：开关拨开 → 弹窗勾选同意 → 点「声明原创」
      try {
        const declRow = leafRow("原创声明");
        if (declRow) {
          const sw = rowToggle(declRow);
          if (sw && !toggleOn(sw)) {
            reveal(declRow);
            realClick(sw);
            await sleep(1800);
          }
          // 权益弹窗：确保「我已阅读并同意」勾选，再点「声明原创」
          const unchecked = Array.from(
            document.querySelectorAll('input[type="checkbox"]')
          ).find((c) => c.getBoundingClientRect().width > 0 && !c.checked);
          if (unchecked) {
            realClick(unchecked.closest("label") || unchecked);
            await sleep(600);
          }
          if (clickByText(["声明原创"])) {
            await sleep(1800);
          }
        }
      } catch (e) {}

      // 2) 更多设置：关闭「允许正文复制」（仅当前是红色开启态才点）
      try {
        const copyRow = leafRow("允许正文复制");
        const sw = copyRow && rowToggle(copyRow);
        if (sw && toggleOn(sw)) {
          reveal(copyRow);
          realClick(sw);
          await sleep(900);
          if (toggleOn(sw)) {
            realClick(sw); // 第一次未生效再拨一次
            await sleep(900);
          }
        }
      } catch (e) {}

      // 直接点击发布
      await sleep(1000);
      let published = false;
      const all = Array.from(document.querySelectorAll("button, a, [role=button]"));
      const publishBtn = all.find(
        (e) =>
          e.textContent.trim() === "发布" &&
          e.offsetParent !== null // 可见
      );
      if (publishBtn) {
        try {
          publishBtn.click();
          published = true;
        } catch (e) {}
      }

      if (published) {
        return {
          ok: true,
          method: "xhs-graphic",
          message: `已自动发布：封面 + ${contentPages.length} 页全文长图（共 ${uploaded} 张图），完整内容不截断`,
        };
      }
      return {
        ok: uploaded || filled,
        method: "xhs-graphic",
        message: `图文已准备（${uploaded} 张图，含全文长图），但未找到发布按钮，请手动点击发布`,
      };
    },

    // ---------- 抖音：封面 + 全文长图 → 串联成短视频上传；失败降级图文 ----------
    // 文案与小红书保持同一生成逻辑（用户要求），仅引导语按视频形态微调；
    // 硬上限 600 字。填充前先清空描述编辑器（防重试叠加导致 1000/1000）
    douyin: async (p) => {
      // 每步进度上报：弹窗日志 + 页面内诊断浮层双通道，中断时能定位卡在哪一步
      const say = (msg) => {
        overlayLog(msg);
        try {
          chrome.runtime
            .sendMessage({ type: "progress", stage: "fill", message: "抖音：" + msg })
            .catch(() => {});
        } catch (e) {}
      };
      const plain = mdToPlainText(p.markdown);
      say("生成封面与全文长图...");
      // 画面：设计好的标题封面 + 全文长图（最多 9 页）
      const pages = await generateArticleImages(p.title, plain, 9);
      const imgs = [await generateCoverImage(p.title), ...pages];
      // 与小红书完全一致（标题 + 摘要 + 引导语），引导语按视频形态微调。
      // 末尾 5 个话题不再以纯文本直接拼接，而是填充后逐个触发抖音话题
      // 联想面板点击插入（真实「#话题」）；纯文本话题作为兜底保留在文案里
      const full = buildXhsCaption(p.title, plain).replace(
        "📖 完整内容已做成图片，左滑阅读全文 👉",
        "🎬 完整内容做成了视频，看完记得点赞收藏 👍"
      );
      const CAP_LIMIT = 600;
      const lastNL = full.lastIndexOf("\n");
      const tagStr = lastNL >= 0 ? full.slice(lastNL + 1) : "";
      const tagKws = tagStr
        .split(/\s+/)
        .filter((t) => t.startsWith("#"))
        .map((t) => t.slice(1));
      const baseCaption = (lastNL >= 0 ? full.slice(0, lastNL + 1) : full).trimEnd();
      const plainCaption = baseCaption + "\n" + tagStr; // 含话题文本（CDP 修复兜底用）
      const safeCaption =
        plainCaption.length > CAP_LIMIT ? plainCaption.slice(0, CAP_LIMIT - 1) + "…" : plainCaption;

      // 清空 contenteditable / textarea 描述框，防止多次填充叠加
      const clearDesc = (el) => {
        try {
          if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
            setNativeValue(el, "");
            return;
          }
          el.focus();
          placeCaret(el);
          document.execCommand("selectAll", false, null);
          document.execCommand("delete", false, null);
        } catch (e) {}
      };
      // 填充 + 校验，超限自动重填
      const fillDesc = async (el) => {
        for (let i = 0; i < 2; i++) {
          clearDesc(el);
          // 正文不含话题（话题随后以真实话题方式逐个插入）
          insertPlainText(el, baseCaption) || pasteData(el, null, baseCaption);
          await sleep(800);
          const len = ((el.textContent || el.value || "") + "").length;
          if (len > 30 && len <= CAP_LIMIT + 20) return true;
        }
        return false;
      };

      // 作品名称（input，≤30 字）：标题与小红书一致，用完整文章标题
      const nameInput = await waitFor(
        () =>
          q([
            'input[placeholder*="作品标题"]',
            'input[placeholder*="作品名"]',
            'input[placeholder*="名称"]',
            'textarea[placeholder*="作品"]',
          ]),
        4000
      );
      let nameOk = false;
      if (nameInput) {
        setNativeValue(nameInput, p.title.slice(0, 30));
        await sleep(300);
        nameOk = ((nameInput.value || "") + "").trim().length >= 2;
      }

      // 视频入口（默认页签即「上传视频」）
      say("查找视频上传入口...");
      clickByText(["上传视频"]);
      await sleep(2000);
      const videoInput = await waitFor(
        () => q(['input[type="file"][accept*="video"]']),
        6000
      );
      say(videoInput ? "找到视频上传框，开始合成视频（约 " + Math.round(imgs.length * 2.5) + " 秒）..." : "未找到视频上传框");

      let videoDataURL = null;
      try {
        // 视频合成在扩展离屏文档（offscreen）执行：扩展页面豁免自动播放策略，
        // AudioContext 背景音乐全自动运行。页面内两条方案均已证伪：
        // 内容脚本 AudioContext 需手势（suspended 0 字节）、
        // MediaStreamTrackGenerator 产生损坏流（抖音拒收）
        say("请求后台合成视频（含背景音乐，约 " + Math.round(imgs.length * 2.5) + " 秒）...");
        const rec = await Promise.race([
          new Promise((resolve) => {
            try {
              chrome.runtime.sendMessage(
                { type: "record-video-request", images: imgs, secPerImage: 2.5 },
                (r) => {
                  void chrome.runtime.lastError;
                  resolve(r || { ok: false, error: "后台合成无响应" });
                }
              );
            } catch (e) {
              resolve({ ok: false, error: e.message });
            }
          }),
          sleep(150000).then(() => ({ ok: false, error: "后台合成超时" })),
        ]);
        if (rec && rec.ok && rec.dataUrl) {
          videoDataURL = rec.dataUrl;
          overlayLog("离屏视频合成完成");
          // 自动下载一份到本地（~/Downloads）供发布前试播（MP4 优先）
          try {
            const vExt = rec.ext || "webm";
            const a = document.createElement("a");
            a.href = videoDataURL;
            a.download = "douyin-video-preview-" + Date.now() + "." + vExt;
            document.body.appendChild(a);
            a.click();
            a.remove();
            overlayLog(
              "试播视频已触发下载（douyin-video-preview-xxx." + vExt +
              (vExt === "mp4" ? "，QuickTime 可直接播放）" : "，请用 Chrome 打开播放——QuickTime 不支持 VP9 画面）")
            );
          } catch (e) {
            overlayLog("试播下载失败：" + e.message);
          }
        } else {
          overlayLog("视频合成失败：" + ((rec && rec.error) || "未知"));
        }
      } catch (e) {
        overlayLog("视频合成抛错：" + (e && e.stack ? e.stack.split("\n")[0] : e));
      }

      // 描述框优先可见元素，避免粘进隐藏编辑器
      const descSelector = () =>
        qVisible([
          'div[contenteditable="true"][data-placeholder*="描述"]',
          'div[contenteditable="true"][data-placeholder*="简介"]',
          ".ql-editor[contenteditable='true']",
          'textarea[placeholder*="描述"]',
          'div[contenteditable="true"]',
        ]);

      // 填充描述 + 逐个插入 5 个真实话题（触发联想面板点击）
      const fillDescAndTopics = async (el) => {
        const filled = await fillDesc(el);
        const modes = [];
        for (const kw of tagKws.slice(0, 5)) {
          const how = await insertRealTopic(el, kw);
          modes.push(kw + (how === "panel" ? "✓" : "文本"));
          await sleep(400);
        }
        overlayLog("话题：" + modes.join(" "));
        return filled;
      };

      // 自动上传封面：点击「设置封面」区「选择封面」→ 弹窗内找图片上传框 →
      // 上传设计好的封面图 → 点完成。失败不影响主流程（可手动补）
      const autoUploadCover = async () => {
        try {
          const coverBtn = Array.from(document.querySelectorAll("div, span, button")).find(
            (e) =>
              e.children.length === 0 &&
              (e.textContent || "").trim() === "选择封面" &&
              e.getBoundingClientRect().width > 0
          );
          if (!coverBtn) {
            overlayLog("未找到「选择封面」按钮，请手动设置封面");
            return false;
          }
          say("打开封面设置，自动上传设计好的封面...");
          realClick(coverBtn.closest("div, label, button") || coverBtn);
          await sleep(1800);
          let coverInput = await waitFor(
            () =>
              Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                (el.getAttribute("accept") || "").toLowerCase().includes("image")
              ) || null,
            4000
          );
          if (!coverInput) {
            // 弹窗内可能要先切「上传封面」页签才出现图片上传框
            clickByText(["上传封面"]);
            await sleep(1200);
            coverInput = await waitFor(
              () =>
                Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                  (el.getAttribute("accept") || "").toLowerCase().includes("image")
                ) || null,
              4000
            );
          }
          if (!coverInput) {
            overlayLog("封面弹窗内未找到上传入口，请手动设置封面");
            return false;
          }
          const ok = await uploadImages(coverInput, [imgs[0]], 1);
          await sleep(3500); // 等待封面裁剪预览加载
          // 封面弹窗的确认按钮是「保存」（v0.6.1 误点外层「完成」导致保存失败），
          // 优先保存，若弹窗关闭后仍有「完成」按钮再补点一次
          const saveBtn = findButtonByText(["保存", "保存并发布", "完成", "确定", "确认"]);
          if (saveBtn) {
            realClick(saveBtn);
            await sleep(1800);
          }
          const doneBtn = findButtonByText(["完成"]);
          if (doneBtn && doneBtn !== saveBtn) {
            realClick(doneBtn);
            await sleep(1200);
          }
          overlayLog(ok ? "封面已自动上传" : "封面文件注入失败，请手动设置封面");
          return !!ok;
        } catch (e) {
          overlayLog("封面自动上传异常：" + (e && e.message ? e.message : e));
          return false;
        }
      };

      // 处理「设置横封面获得更多流量」弹窗：点「设置横封面」→ 上传 16:9 横版
      // 设计封面 → 保存；打不开或找不到上传入口时点「暂不设置」收尾，
      // 绝不让弹窗留在页面上挡住发布
      const handleLandscapeCover = async () => {
        const skipPopup = async () => {
          const skip = findButtonByText(["暂不设置", "跳过"]);
          if (skip) {
            realClick(skip);
            await sleep(1000);
          }
        };
        try {
          const popupBtn = await waitFor(() => {
            const el = Array.from(document.querySelectorAll("div, span, button")).find(
              (e) =>
                e.children.length === 0 &&
                (e.textContent || "").trim() === "设置横封面" &&
                e.getBoundingClientRect().width > 0
            );
            return el || null;
          }, 5000, 400);
          if (!popupBtn) return "none";
          say("检测到横封面弹窗，自动设置横版封面...");
          realClick(popupBtn.closest("button, div, label") || popupBtn);
          await sleep(1800);
          let input = await waitFor(
            () =>
              Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                (el.getAttribute("accept") || "").toLowerCase().includes("image")
              ) || null,
            4000
          );
          if (!input) {
            clickByText(["上传封面", "上传"]);
            await sleep(1200);
            input = await waitFor(
              () =>
                Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                  (el.getAttribute("accept") || "").toLowerCase().includes("image")
                ) || null,
              4000
            );
          }
          if (!input) {
            overlayLog("横封面弹窗未找到上传入口，点「暂不设置」跳过");
            await skipPopup();
            return "skip";
          }
          const hCover = await generateHorizontalCover(p.title);
          const ok = await uploadImages(input, [hCover], 1);
          await sleep(3500); // 等待横封面裁剪预览
          const saveBtn = findButtonByText(["保存", "完成", "确定", "确认"]);
          if (saveBtn) {
            realClick(saveBtn);
            await sleep(1500);
          }
          overlayLog(ok ? "横封面已自动上传" : "横封面注入失败，请手动处理弹窗");
          if (!ok) await skipPopup();
          return ok ? "ok" : "fail";
        } catch (e) {
          overlayLog("横封面处理异常：" + (e && e.message ? e.message : e));
          await skipPopup();
          return "fail";
        }
      };

      // 保存权限 → 不允许（扩展信息区）：定位「保存权限」标签，在其附近
      // 容器里点「不允许」选项；找不到时兜底全局匹配，绝不误报成功
      const setSavePermission = async () => {
        try {
          const findDeny = (root) =>
            Array.from((root || document).querySelectorAll("div, span, button, label")).find(
              (e) =>
                e.children.length === 0 &&
                (e.textContent || "").trim() === "不允许" &&
                e.getBoundingClientRect().width > 0
            );
          const label = Array.from(document.querySelectorAll("div, span, label")).find(
            (e) =>
              e.children.length === 0 &&
              (e.textContent || "").trim() === "保存权限" &&
              e.getBoundingClientRect().width > 0
          );
          if (label) {
            let container = label.parentElement;
            for (let up = 0; up < 4 && container; up++) {
              const opt = findDeny(container);
              if (opt && !opt.contains(label)) {
                realClick(opt.closest("label, div, button") || opt);
                await sleep(600);
                overlayLog("保存权限已设为「不允许」");
                return true;
              }
              container = container.parentElement;
            }
          }
          const opt = findDeny(document);
          if (opt) {
            realClick(opt.closest("label, div, button") || opt);
            await sleep(600);
            overlayLog("保存权限已设为「不允许」（全局匹配）");
            return true;
          }
          overlayLog("未找到「不允许」选项，请手动设置保存权限");
          return false;
        } catch (e) {
          overlayLog("保存权限设置异常：" + (e && e.message ? e.message : e));
          return false;
        }
      };

      // 自主声明改由后台 CDP 全程处理（选中→确定→验证关闭）：
      // v0.6.5 的「点击后读 DOM」判断在内容脚本侧不可靠，弹窗留在了页面上。
      // 这里不再处理声明，只保留保存权限的页面内设置

      if (videoDataURL && videoInput) {
        // 视频自动上传：最多 3 次提交，每次最多等 60 秒校验（抖音异步处理慢）。
        // 接受信号：上传面板消失，或出现视频预览元素
        let accepted = false;
        for (let attempt = 1; attempt <= 3 && !accepted; attempt++) {
          say("自动上传视频（第 " + attempt + "/3 次）...");
          const n = await uploadImages(videoInput, [videoDataURL], 1);
          if (!n) {
            overlayLog("视频文件注入失败，2 秒后重试");
            await sleep(2000);
            continue;
          }
          say("视频已提交，等待抖音校验（最多 60 秒）...");
          for (let i = 0; i < 12 && !accepted; i++) {
            await sleep(5000);
            accepted =
              !qVisible(['input[type="file"][accept*="video"]']) ||
              !!qVisible(["video", '[class*="video-player"]']);
            if (!accepted) overlayLog("抖音校验中...（" + (i + 1) + "/12）");
          }
          if (!accepted && attempt < 3) {
            overlayLog("视频未被接受，重新提交...");
            videoInput = await waitFor(() => q(['input[type="file"][accept*="video"]']), 4000);
            if (!videoInput) {
              // 上传框消失了 → 抖音已收下视频
              accepted = true;
              break;
            }
          }
        }
        if (accepted) {
          say("视频已被抖音接受，填充描述、话题与作品名称...");
          const desc = await waitFor(descSelector, 10000);
          const filled = desc ? await fillDescAndTopics(desc) : false;

          // 描述看门狗：抖音 AI（快速填写/发文助手）会在上传后自动改写描述
          // 为全文，导致 1000/1000 超限——持续监测，超 620 字立即清空重填
          for (let k = 0; k < 5; k++) {
            await sleep(4000);
            const cur = descSelector();
            if (!cur) continue;
            const curLen = ((cur.textContent || cur.value || "") + "").replace(/\s+/g, "").length;
            if (curLen > 620) {
              overlayLog("描述被抖音AI改写（" + curLen + " 字），自动恢复精简文案...");
              clearDesc(cur);
              insertPlainText(cur, safeCaption) || pasteData(cur, null, safeCaption);
            }
          }

          // 自动设计封面：上传合成视频同款标题封面图，随后处理横封面弹窗
          const coverOk = await autoUploadCover();
          const hCover = await handleLandscapeCover();
          // 保存权限不允许（自主声明由后台 CDP 在填充结束后统一处理）
          const permOk = await setSavePermission();

          say(
            "填充完成：" + baseCaption.length + " 字描述 + " + tagKws.length + " 个话题" +
            (nameOk ? " + 作品名称" : "") + (coverOk ? " + 封面" : "") +
            (hCover === "ok" ? " + 横封面" : hCover === "skip" ? "（横封面跳过）" : "") +
            (permOk ? " + 保存权限不允许" : "")
          );
          return {
            ok: true,
            method: "douyin-video",
            caption: safeCaption, // 供后台 CDP 描述修复使用（含话题文本兜底）
            message: `短视频已自动上传并校验通过（${imgs.length} 个画面串成，约 ${Math.round(imgs.length * 2.5)} 秒，含背景音乐），MP4 已下载到「下载」目录可试播；描述已填并插入 ${tagKws.length} 个话题${nameOk ? "、作品名称已填" : ""}${coverOk ? "、竖封面已自动上传" : "、竖封面请手动确认"}${hCover === "ok" ? "、横封面已自动设置" : hCover === "skip" ? "、横封面弹窗已跳过" : ""}${permOk ? "、保存权限已设为不允许" : "、保存权限请手动设置"}；自主声明将由后台真实点击选「个人观点」并关闭；请确认后手动点击发布`,
          };
        }
        // 上传始终未通过：不降级图文（用户要视频作品）。描述与话题照常填充，
        // 视频文件已下载，用户手动拖入右侧上传区即可
        say("视频自动上传未通过校验，请把「下载」目录里的 webm 手动拖入上传区");
        const desc2 = await waitFor(descSelector, 8000);
        if (desc2) await fillDescAndTopics(desc2);
        return {
          ok: true,
          method: "douyin-video-manual",
          caption: safeCaption,
          message: `视频文件已下载到「下载」目录（douyin-video-preview-xxx.webm，请用 Chrome 播放），但自动上传未通过抖音校验，请手动将文件拖入右侧上传区；描述与话题已自动填好${nameOk ? "、作品名称已填" : ""}`,
        };
      }

      // 降级：图文模式（封面 + 长图，不发视频）
      say("视频录制不可用或被抖音拒收，降级为图文模式（上传封面 + 长图）...");
      clickByText(["图文"]);
      await sleep(2000);
      const fileInput = await waitFor(
        () => q(['input[type="file"][accept*="image"]']),
        10000
      );
      let uploaded = 0;
      if (fileInput) {
        uploaded = await uploadImages(fileInput, imgs, 18);
        await sleep(4000);
      }
      const desc2 = await waitFor(
        () =>
          q([
            'div[contenteditable="true"][data-placeholder*="描述"]',
            'div[contenteditable="true"][data-placeholder*="简介"]',
            ".ql-editor[contenteditable='true']",
            'textarea[placeholder*="描述"]',
            'div[contenteditable="true"]',
          ]),
        8000
      );
      const filled2 = desc2 ? await fillDescAndTopics(desc2) : false;
      if (uploaded || filled2) {
        return {
          ok: true,
          method: "douyin-graphic",
          caption: safeCaption, // 供后台 CDP 描述修复使用
          message: `已降级图文：上传 ${uploaded} 张图（首图即封面），描述 ${baseCaption.length} 字 + ${tagKws.length} 个真实话题（≤600 上限）${nameOk ? "、作品名称已填" : ""}${filled2 ? "填充完成" : "填充失败请手动粘贴"}`,
        };
      }
      return clipboardFallback(safeCaption, null, "未能进入抖音发布页，文案已复制，请手动操作");
    },
  };

  // ---------- 运行入口 ----------
  // 适配器版本号：附在每条结果消息里，用于确认页面运行的是哪一版代码
  const ADAPTER_VERSION = "0.6.18";

  // 页面内诊断日志：应用户要求不再在页面上显示打印框，仅输出到控制台
  // （F12 → Console 可看完整日志；后台声明阶段会用 CDP Runtime.consoleAPICalled 同步）
  function overlayLog(msg) {
    try {
      console.log("[wms v" + ADAPTER_VERSION + "] " + msg);
      // 兜底：若页面上存在旧版残留的浮层，顺手清掉
      const legacy = document.getElementById("__wms_overlay");
      if (legacy) legacy.remove();
    } catch (e) {}
  }

  async function runFill(platformId, payload, retries, phase) {
    retries = retries || 3;
    // 只在主 frame 执行：后台按 allFrames 注入并调用，若 iframe 里也各跑一份，
    // 会出现双份图片生成/双份上传/互相抢点击的混乱（抖音新版发布页尤其明显）。
    // 例外：CSDN 编辑器整个渲染在跨域 iframe 里，主 frame 找不到任何编辑框——
    // 此时允许「本 frame 确实存在可见编辑器」的子 frame 执行填充
    if (window !== window.top) {
      if (platformId !== "csdn") return null;
      try {
        const hasEditor = Array.from(
          document.querySelectorAll("[contenteditable='true'], textarea")
        ).some((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0);
        if (!hasEditor) return null;
      } catch (e) {
        return null;
      }
    }
    overlayLog(platformId + " 填充开始");
    for (let i = 0; i < retries; i++) {
      if (FILLS[platformId]) {
        try {
          const r = await FILLS[platformId](payload, phase);
          if (r && r.message) r.message = `[v${ADAPTER_VERSION}] ` + r.message;
          overlayLog(platformId + " 填充结束：" + (r ? r.message || r.method : "无返回"));
          return r;
        } catch (e) {
          overlayLog(platformId + " 第" + (i + 1) + "轮报错：" + (e && e.stack ? e.stack.split("\n")[0] : e));
          if (i === retries - 1) {
            return clipboardFallback(
              payload.markdown,
              payload.html,
              `[v${ADAPTER_VERSION}] 自动填充出错：` + e.message + "，内容已复制，请手动粘贴"
            );
          }
          await sleep(1500);
        }
      } else {
        return { ok: false, message: "平台适配器不存在: " + platformId };
      }
    }
  }

  window.__wms_runFill = runFill;
})();
