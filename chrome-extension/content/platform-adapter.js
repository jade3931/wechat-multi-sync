// content/platform-adapter.js — 各平台编辑器适配器
// 由 background 注入到目标平台编辑器页：先注入本文件，再调用 window.__wms_runFill(platformId, payload)
//
// 设计原则：
// 1. 自动填充失败时，自动降级：把内容放入剪贴板 + 页面浮层提示手动粘贴（保证可用性）
// 2. 选择器用候选数组（平台改版时只需更新对应数组）
// 3. 富文本平台用 paste 事件插入 HTML；Markdown 平台用 insertText

(function () {
  if (window.__wms_runFill) return; // 防重复注入

  // ---------- 通用工具 ----------

  function q(candidates) {
    for (const s of candidates) {
      try {
        const el = document.querySelector(s);
        if (el) return el;
      } catch (e) { /* 选择器非法时忽略 */ }
    }
    return null;
  }

  // React 受控组件兼容的赋值
  function setNativeValue(el, value) {
    const setter = Object.getOwnPropertyDescriptor(
      el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      "value"
    ).set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // 在 contenteditable / textarea / input 中插入纯文本
  function insertText(el, text) {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      setNativeValue(el, text);
      return "value";
    }
    if (el.isContentEditable) {
      // 选中全部后替换，避免追加
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      const ok = document.execCommand("insertText", false, text);
      return ok ? "insertText" : null;
    }
    return null;
  }

  // 以剪贴板 paste 事件插入富文本 HTML（Draft.js / ProseMirror / Quill 兼容）
  function pasteRich(el, html, plainFallback) {
    el.focus();
    const dt = new DataTransfer();
    if (html) dt.setData("text/html", html);
    dt.setData("text/plain", plainFallback || html.replace(/<[^>]+>/g, " "));
    const evt = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(evt);
    return "paste";
  }

  // 降级方案：复制到剪贴板 + 浮层提示
  function clipboardFallback(title, markdown, html, message) {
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
    showOverlay(message || "内容已复制到剪贴板，请在编辑器中按 Ctrl+V / Cmd+V 粘贴", 12000);
    return { ok: true, method: "clipboard", message: message || "已复制到剪贴板，请手动粘贴" };
  }

  function showOverlay(text, ms) {
    const old = document.getElementById("__wms_overlay__");
    if (old) old.remove();
    const div = document.createElement("div");
    div.id = "__wms_overlay__";
    div.style.cssText =
      "position:fixed;top:20px;right:20px;z-index:2147483647;max-width:360px;" +
      "background:#1f2937;color:#fff;padding:14px 18px;border-radius:10px;" +
      "font-size:14px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,.3);font-family:system-ui";
    div.textContent = "【公众号同步】" + text;
    document.documentElement.appendChild(div);
    setTimeout(() => div.remove(), ms || 8000);
  }

  function setTitle(candidates, title) {
    const el = q(candidates);
    if (!el) return false;
    insertText(el, title);
    return true;
  }

  // ---------- 各平台适配器 ----------
  // payload: { title, markdown, html, imagesCount, isShort }

  const FILLS = {
    csdn: (p) => {
      const titleOk = setTitle(
        ['#txt-title', 'input.title-input', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
        p.title
      );
      const editor = q([
        ".editor__inner",
        ".CodeMirror textarea",
        'textarea[placeholder*="markdown"]',
        'textarea[placeholder*="Markdown"]',
        '[contenteditable="true"].editor',
      ]);
      if (editor) {
        const m = insertText(editor, p.markdown) || pasteRich(editor, null, p.markdown);
        return { ok: titleOk, method: m, message: titleOk ? "已自动填充（请检查图片）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.title, p.markdown, null, "未能定位编辑器，Markdown 已复制，请手动粘贴");
    },

    juejin: (p) => {
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'],
        p.title
      );
      const editor = q([
        ".CodeMirror textarea",
        ".editor-content[contenteditable='true']",
        ".cm-content[contenteditable='true']",
        '[contenteditable="true"].CodeMirror',
      ]);
      if (editor) {
        const m = insertText(editor, p.markdown) || pasteRich(editor, null, p.markdown);
        return { ok: titleOk, method: m, message: titleOk ? "已自动填充（记得选分类和标签）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.title, p.markdown, null, "未能定位编辑器，Markdown 已复制，请手动粘贴");
    },

    zhihu: (p) => {
      const titleOk = setTitle(['textarea[placeholder*="标题"]'], p.title);
      const editor = q([
        ".public-DraftEditor-content",
        '[data-contents="true"] [contenteditable="true"]',
        "div[contenteditable='true']",
      ]);
      if (editor) {
        // 知乎支持 Markdown 粘贴自动转富文本
        const m = pasteRich(editor, null, p.markdown);
        return { ok: titleOk, method: m, message: titleOk ? "已自动填充（知乎会自动转换 Markdown）" : "正文已填，标题需手动填写" };
      }
      return clipboardFallback(p.title, p.markdown, null, "未能定位编辑器，内容已复制，请手动粘贴");
    },

    jianshu: (p) => {
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', 'input[placeholder*="标题"]', "#note-title"],
        p.title
      );
      const editor = q([
        "textarea[placeholder*='内容']",
        "#arditor textarea",
        ".editor-area textarea",
        ".CodeMirror textarea",
        "textarea",
      ]);
      if (editor) {
        const m = insertText(editor, p.markdown) || pasteRich(editor, null, p.markdown);
        return { ok: titleOk, method: m, message: "已自动填充（Markdown 模式）" };
      }
      return clipboardFallback(p.title, p.markdown, null, "未能定位编辑器，内容已复制，请手动粘贴");
    },

    toutiao: (p) => {
      const titleOk = setTitle(
        ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        p.title
      );
      const editor = q([
        ".editor-content[contenteditable='true']",
        ".ProseMirror[contenteditable='true']",
        "div[contenteditable='true']",
      ]);
      if (editor) {
        const m = pasteRich(editor, p.html, p.markdown);
        return { ok: titleOk, method: m, message: "富文本已粘贴（请检查图片是否上传成功）" };
      }
      return clipboardFallback(p.title, p.markdown, p.html, "未能定位编辑器，富文本已复制，请手动粘贴");
    },

    baijiahao: (p) => {
      const titleOk = setTitle(
        ['input[placeholder*="标题"]', "#title", 'textarea[placeholder*="标题"]'],
        p.title
      );
      const editor = q([
        ".editor-content[contenteditable='true']",
        ".ql-editor[contenteditable='true']",
        "div[contenteditable='true']",
      ]);
      if (editor) {
        const m = pasteRich(editor, p.html, p.markdown);
        return { ok: titleOk, method: m, message: "富文本已粘贴（百家号审核严格，请检查导流内容）" };
      }
      return clipboardFallback(p.title, p.markdown, p.html, "未能定位编辑器，富文本已复制，请手动粘贴");
    },

    weibo: (p) => {
      // 长文自动化不稳定，直接走剪贴板降级，提示用户粘贴到头条文章
      return clipboardFallback(
        p.title,
        p.markdown,
        p.html,
        "微博长文自动化暂不稳定：已复制内容，请打开「头条文章」编辑器手动粘贴；或发布 140 字短微博引流"
      );
    },

    xiaohongshu: (p) => {
      const text = p.isShort ? p.markdown : p.markdown.slice(0, 950) + "\n\n（长文已截断，请润色后发布）";
      const titleEl = q(['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]']);
      const body = q([
        ".ql-editor[contenteditable='true']",
        'textarea[placeholder*="正文"]',
        "div[contenteditable='true']",
      ]);
      let filled = 0;
      if (titleEl) { insertText(titleEl, p.title.slice(0, 20)); filled++; }
      if (body) { insertText(body, text) || pasteRich(body, null, text); filled++; }
      if (filled) {
        return { ok: true, method: "insert", message: "文案已填（图片需手动上传 3-9 张，建议先配图）" };
      }
      return clipboardFallback("", text, null, "未能定位编辑器，文案已复制（上限 1000 字，图片需手动配）");
    },

    douyin: (p) => {
      const text = p.isShort ? p.markdown : p.markdown.slice(0, 950) + "\n\n（长文已截断，请润色后发布）";
      const titleEl = q(['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]']);
      const body = q([
        ".ql-editor[contenteditable='true']",
        'textarea[placeholder*="正文"]',
        "textarea[placeholder*='描述']",
        "div[contenteditable='true']",
      ]);
      let filled = 0;
      if (titleEl) { insertText(titleEl, p.title.slice(0, 20)); filled++; }
      if (body) { insertText(body, text) || pasteRich(body, null, text); filled++; }
      if (filled) {
        return { ok: true, method: "insert", message: "文案已填（图文需手动上传图片，建议 3-10 张）" };
      }
      return clipboardFallback("", text, null, "未能定位编辑器，文案已复制（上限 1000 字，图片需手动配）");
    },
  };

  // ---------- 运行入口 ----------
  // 带重试：SPA 编辑器加载慢时，等待编辑器出现
  async function runFill(platformId, payload, retries) {
    retries = retries || 6;
    for (let i = 0; i < retries; i++) {
      if (FILLS[platformId]) {
        try {
          return FILLS[platformId](payload);
        } catch (e) {
          if (i === retries - 1) {
            return clipboardFallback(payload.title, payload.markdown, payload.html,
              "自动填充出错：" + e.message + "，内容已复制，请手动粘贴");
          }
        }
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    return { ok: false, message: "平台适配器不存在: " + platformId };
  }

  window.__wms_runFill = runFill;
})();
