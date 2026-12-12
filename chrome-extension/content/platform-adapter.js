// content/platform-adapter.js — 各平台编辑器适配器 v0.2
// 由 background 注入到目标平台编辑器页：先注入本文件，再调用 window.__wms_runFill(platformId, payload, retries, phase)
//
// v0.2 关键修复：
// 1. 行内插入改用「剪贴板 paste 事件」——execCommand insertText 会吞掉换行导致格式全乱
// 2. 掘金/简书/头条/百家号：打开后台后需先点击界面入口（新建文章/发布图文），不能只开 URL
// 3. 微博：两段式（先点头条文章入口 → 新页签里填内容）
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

  // 通过 input[type=file] 上传图片（DataTransfer 构造 File 列表）
  async function uploadImages(input, dataUrls) {
    if (!input || !dataUrls || !dataUrls.length) return 0;
    const dt = new DataTransfer();
    let n = 0;
    for (let i = 0; i < Math.min(dataUrls.length, 10); i++) {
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
      .replace(/^\|(.+)\|\s*$/gm, (m, cells) =>
        cells.split("|").map((c) => c.trim()).filter(Boolean).join("｜")
      )
      .replace(/^\s*[-*]\s+/gm, "· ")
      .replace(/\n{2,}/g, "\n")
      .replace(/[ \t]+/g, " ")
      .trim();
  }

  // 降级方案：复制到剪贴板 + 浮层提示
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
    showOverlay(message || "内容已复制到剪贴板，请在编辑器中按 Ctrl+V / Cmd+V 粘贴", 15000);
    return { ok: true, method: "clipboard", message: message || "已复制到剪贴板，请手动粘贴" };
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
    else pasteData(el, null, title);
    return true;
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

  // ---------- 各平台适配器 ----------
  // payload: { title, markdown, html, imageData([dataURL]), imagesCount }

  const FILLS = {
    // ---------- Markdown 平台：粘贴 Markdown 文本 ----------
    csdn: async (p) => {
      const titleOk = setTitle(
        ['#txt-title', 'input.title-input', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
        p.title
      );
      const editor = await waitFor(
        () =>
          q([
            ".editor__inner[contenteditable='true']",
            ".cm-content[contenteditable='true']",
            ".CodeMirror textarea",
            ".editor-content[contenteditable='true']",
            "div[contenteditable='true']",
          ]),
        10000
      );
      if (editor) {
        const m = insertPlainText(editor, p.markdown) || pasteData(editor, null, p.markdown);
        return { ok: titleOk, method: m, message: titleOk ? "Markdown 已粘贴（表格/代码块原生支持）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.markdown, null, "未定位到 CSDN 编辑器，Markdown 已复制，请手动粘贴");
    },

    juejin: async (p) => {
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'],
        p.title
      );
      const editor = await waitFor(
        () =>
          q([
            ".cm-content[contenteditable='true']", // CodeMirror 6
            ".CodeMirror textarea",
            ".editor-content[contenteditable='true']",
          ]),
        10000
      );
      if (editor) {
        const m = insertPlainText(editor, p.markdown) || pasteData(editor, null, p.markdown);
        return { ok: true, method: m, message: "已粘贴（发布前请选分类和标签）" };
      }
      return clipboardFallback(p.markdown, null, "未定位到掘金编辑器，Markdown 已复制，请手动粘贴");
    },

    jianshu: async (p) => {
      // 简书 /writer#/ 打开后是文章列表，需要先点「新建文章」
      let editor = await waitFor(
        () => q(["textarea", ".editor-area [contenteditable='true']", ".CodeMirror textarea"]),
        3000
      );
      if (!editor) {
        clickByText(["新建文章", "在下方新建文章"]);
        await sleep(1500);
        editor = await waitFor(
          () =>
            q([
              "textarea",
              ".editor-area [contenteditable='true']",
              ".CodeMirror textarea",
              "[contenteditable='true']",
            ]),
          12000
        );
      }
      if (editor) {
        // 简书编辑器默认 Markdown 模式，直接粘贴
        const m = insertPlainText(editor, p.markdown) || pasteData(editor, null, p.markdown);
        const titleOk = setTitle(
          ['textarea[placeholder*="标题"]', 'input[placeholder*="标题"]', "#note-title"],
          p.title
        );
        return { ok: true, method: m, message: titleOk ? "已自动填充（右上角切换预览确认格式）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.markdown, null, "未能打开简书编辑器，内容已复制，请手动新建文章后粘贴");
    },

    // ---------- 富文本平台：粘贴 HTML（表格已转文本） ----------
    zhihu: async (p) => {
      const titleOk = setTitle(['textarea[placeholder*="标题"]'], p.title);
      const editor = await waitFor(
        () =>
          q([
            ".public-DraftEditor-content",
            '[data-contents="true"] [contenteditable="true"]',
            "div[contenteditable='true']",
          ]),
        10000
      );
      if (editor) {
        // 粘贴富文本 HTML（比粘贴 Markdown 依赖知乎自动转换更可靠）
        const m = insertRich(editor, flattenTables(p.html), p.markdown);
        return { ok: titleOk, method: m, message: titleOk ? "富文本已粘贴（知乎不支持表格，已转为文本）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.markdown, p.html, "未定位到知乎编辑器，内容已复制，请手动粘贴");
    },

    toutiao: async (p) => {
      // 头条号可能落到首页，需要点「创作 → 文章」进入编辑器
      let editor = await waitFor(
        () =>
          q([
            ".editor-content[contenteditable='true']",
            ".ProseMirror[contenteditable='true']",
            "div[contenteditable='true']",
          ]),
        6000
      );
      let clickedNav = false;
      if (!editor) {
        clickedNav = clickByText(["文章"]);
        await sleep(2500);
        editor = await waitFor(
          () =>
            q([
              ".editor-content[contenteditable='true']",
              ".ProseMirror[contenteditable='true']",
              "div[contenteditable='true']",
            ]),
          12000
        );
      }
      if (editor) {
        const titleOk = setTitle(
          ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
          p.title
        );
        const m = insertRich(editor, flattenTables(p.html), p.markdown);
        return { ok: true, method: m, message: "富文本已粘贴（请确认封面与图片上传情况）" };
      }
      return clipboardFallback(p.markdown, p.html, "未能进入头条编辑器，内容已复制，请手动发布");
    },

    baijiahao: async (p) => {
      // 百家号落到内容管理页，需要点「发布作品 → 图文」
      let editor = await waitFor(
        () =>
          q([
            ".editor-content[contenteditable='true']",
            ".ql-editor[contenteditable='true']",
            "div[contenteditable='true']",
          ]),
        6000
      );
      if (!editor) {
        clickByText(["发布作品"]);
        await sleep(1500);
        clickByText(["发布图文", "图文"]);
        editor = await waitFor(
          () =>
            q([
              ".editor-content[contenteditable='true']",
              ".ql-editor[contenteditable='true']",
              "div[contenteditable='true']",
            ]),
          15000
        );
      }
      if (editor) {
        const titleOk = setTitle(
          ['input[placeholder*="标题"]', "#title", 'textarea[placeholder*="标题"]'],
          p.title
        );
        const m = insertRich(editor, flattenTables(p.html), p.markdown);
        return { ok: true, method: m, message: "富文本已粘贴（百家号审核严格，发布前检查导流内容）" };
      }
      return clipboardFallback(p.markdown, p.html, "未能进入百家号编辑器，内容已复制，请手动发布");
    },

    // ---------- 微博：两段式 ----------
    weibo: async (p, phase) => {
      if (phase === 1) {
        // 在 weibo.com 首页点「头条文章」入口（会打开新页签）
        const clicked = clickByText(["头条文章"]);
        if (clicked) {
          return { ok: true, method: "clicked", phase: 1, message: "已点击头条文章，等待编辑器页签..." };
        }
        return clipboardFallback(p.markdown, p.html, "未找到「头条文章」入口（可能未开通），内容已复制，请手动打开头条文章粘贴");
      }
      // phase 2：在头条文章编辑器内填充
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', 'input[placeholder*="标题"]', "#title"],
        p.title
      );
      const summary = q(['textarea[placeholder*="摘要"]', 'textarea[placeholder*="简介"]']);
      if (summary) {
        setNativeValue(summary, mdToPlainText(p.markdown).slice(0, 90));
      }
      const editor = await waitFor(
        () =>
          q([
            ".ProseMirror[contenteditable='true']",
            "div[contenteditable='true']",
            ".editor-content",
          ]),
        10000
      );
      if (editor) {
        insertRich(editor, flattenTables(p.html), p.markdown);
        return { ok: true, method: "paste-html", message: titleOk ? "头条文章已填充（请检查封面图）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.markdown, p.html, "头条文章编辑器未就绪，内容已复制，请手动粘贴");
    },

    // ---------- 小红书：上传图文形态，自动传图并直接发布 ----------
    xiaohongshu: async (p) => {
      // 点「上传图文」页签（默认是「上传视频」）
      clickByText(["上传图文"]);
      await sleep(2000);

      // 上传图片：优先文章配图（最多 9 张）；无图时用标题自动生成一张封面图
      const fileInput = await waitFor(
        () => q(['input[type="file"][accept*="image"]', 'input[type="file"]']),
        10000
      );
      let uploaded = 0;
      let imgs = (p.imageData || []).slice(0, 9);
      if (!imgs.length) {
        imgs = [await generateCoverImage(p.title)];
      }
      if (fileInput) {
        uploaded = await uploadImages(fileInput, imgs);
        await sleep(4000); // 等待缩略图生成
      }

      // 填标题（≤20 字）与正文（纯文本 ≤1000 字）
      const titleOk = setTitle(
        ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        p.title.slice(0, 20)
      );
      const caption = mdToPlainText(p.markdown).slice(0, 950);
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
          message: `已自动发布：上传 ${uploaded} 张图（无图时自动生成标题封面），标题/文案已填`,
        };
      }
      return {
        ok: uploaded || filled,
        method: "xhs-graphic",
        message: `图文已准备（${uploaded} 张图），但未找到发布按钮，请手动点击发布`,
      };
    },

    // ---------- 抖音：图文形态 + 自动传图 ----------
    douyin: async (p) => {
      // 点「图文」页签（默认是视频）
      clickByText(["图文"]);
      await sleep(2000);
      // 上传图片（自动生成的封面图 + 正文配图，前 10 张）
      const fileInput = await waitFor(
        () => q(['input[type="file"][accept*="image"]', 'input[type="file"]']),
        10000
      );
      let uploaded = 0;
      if (fileInput && p.imageData && p.imageData.length) {
        uploaded = await uploadImages(fileInput, p.imageData);
        await sleep(3000); // 等待图片处理
      }
      // 填作品描述（纯文本，≤1000 字）
      const caption = mdToPlainText(p.markdown).slice(0, 950);
      const desc = await waitFor(
        () =>
          q([
            'div[contenteditable="true"][data-placeholder*="描述"]',
            ".ql-editor[contenteditable='true']",
            'textarea[placeholder*="描述"]',
            'div[contenteditable="true"]',
          ]),
        8000
      );
      let filled = false;
      if (desc) {
        filled = insertPlainText(desc, caption) || pasteData(desc, null, caption);
      }
      if (uploaded || filled) {
        return {
          ok: true,
          method: "douyin-graphic",
          message: `图文模式：已上传 ${uploaded} 张图（首图为封面）${filled ? "，描述已填" : "，描述需手动填"}`,
        };
      }
      return clipboardFallback(caption, null, "未能进入抖音图文编辑器，文案已复制，请手动操作");
    },
  };

  // ---------- 运行入口 ----------
  async function runFill(platformId, payload, retries, phase) {
    retries = retries || 3;
    for (let i = 0; i < retries; i++) {
      if (FILLS[platformId]) {
        try {
          return await FILLS[platformId](payload, phase);
        } catch (e) {
          if (i === retries - 1) {
            return clipboardFallback(
              payload.markdown,
              payload.html,
              "自动填充出错：" + e.message + "，内容已复制，请手动粘贴"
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
