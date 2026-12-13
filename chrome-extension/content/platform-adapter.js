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

  // v0.9.0：跨 iframe 查找——掘金编辑器实测迁入同源 srcdoc iframe，
  // q/qVisible 只搜主文档会永远「未定位到」。
  // v0.9.2：改为任意深度递归（此前只查一层，编辑器若嵌套两层 iframe 即致盲），
  // 同层内可见优先、无可见取第一个；跨域 iframe 自动跳过
  function qDeep(candidates) {
    const hit = qVisible(candidates) || q(candidates);
    if (hit) return hit;
    const dig = (doc, depth) => {
      if (!doc || depth > 4) return null;
      for (const s of candidates) {
        try {
          for (const el of doc.querySelectorAll(s)) {
            if (el.offsetParent !== null && (el.clientWidth || 0) > 150) return el;
          }
        } catch (e) { /* 选择器非法时忽略 */ }
      }
      try {
        for (const f of doc.querySelectorAll("iframe")) {
          try {
            const sub = dig(f.contentDocument, depth + 1);
            if (sub) return sub;
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
      } catch (e) {}
      for (const s of candidates) {
        try {
          const el = doc.querySelector(s);
          if (el) return el;
        } catch (e) {}
      }
      return null;
    };
    return dig(document, 0);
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
  // v0.9.0：Selection/Range 必须用元素所属文档的 API——掘金编辑器在
  // srcdoc iframe 里时，主文档的 getSelection 操作的是错误文档
  function placeCaret(el, atStart = true) {
    try {
      const d = el.ownerDocument || document;
      const sel = d.getSelection();
      const range = d.createRange();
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
        r.querySelectorAll("[contenteditable]:not([contenteditable=false])").forEach((e) => acc.push(e));
        r.querySelectorAll("*").forEach((e) => {
          if (e.shadowRoot) walk(e.shadowRoot);
        });
      } catch (e) {}
    };
    walk(root);
    return acc;
  }

  // 从候选编辑框中挑出「正文主编辑器」：排除标题框与 AI 助手聊天框，
  // 取可见面积最大者（实测：CSDN 新增 AI 助手聊天框是 contenteditable，
  // 且 DOM 序靠前——正文曾被整段打进聊天框而文章编辑器 0 字）
  function pickMainEditor(cands) {
    const vis = (cands || []).filter((e) => {
      const r = e.getBoundingClientRect();
      if (!(r.width > 100 && r.height > 60)) return false;
      const ph = (e.getAttribute && (e.getAttribute("placeholder") || "")) || "";
      const id = String(e.id || "");
      if (/标题|title/i.test(ph) || /title/i.test(id)) return false; // 标题框
      // AI 助手/聊天面板特征（class / aria 标签）
      for (let n = e, up = 0; n && up < 10; up++, n = n.parentElement) {
        const sig = String(n.className || "") + " " + String(
          (n.getAttribute && (n.getAttribute("aria-label") || n.getAttribute("placeholder"))) || ""
        );
        if (/ai[-_]?助手|ai[-_]?assist|ai[-_]?chat|ai[-_]?tool|aihelper|chat[-_]?input|deepseek/i.test(sig)) return false;
      }
      return true;
    });
    if (!vis.length) return null;
    return vis.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0];
  }

  // CDP 真实点击元素中心（合成点击被页面忽略时使用，如 CSDN 的 Markdown 页签）
  async function cdpClickEl(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    return await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: "cdp-click", x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
          (rr) => {
            void chrome.runtime.lastError;
            resolve(!!(rr && rr.ok));
          }
        );
      } catch (e) {
        resolve(false);
      }
    });
  }

  // CDP 真实输入正文兜底：合成 paste/execCommand 被编辑器忽略（CSDN/掘金/百家号
  // 实测）时，用真实鼠标点击聚焦 → 全选替换 → Input.insertText（同真实键盘）
  // 失败原因写入 WMS.lastCdpDiag（如「另一调试器已附加」= 用户开着 F12）
  async function cdpFillElement(el, text, minLen, frameEl) {
    try { window.WMS.lastCdpDiag = ""; } catch (e) {}
    const minOk = minLen || Math.min(50, Math.max(20, Math.floor(text.length / 4)));
    // 两段式：① el.focus() + 无点击键入（跨域 iframe 里坐标偏移不可知，
    // 坐标点击必然点错位置——focus 是子 frame 唯一可靠的聚焦方式）
    // ② 失败再退回坐标点击（主 frame 元素坐标准确）
    for (const mode of ["focus", "click"]) {
      let x = 0, y = 0, noClick = false;
      if (mode === "focus") {
        // 聚焦模式：content script 侧 focus（子 frame 可靠），后台不点鼠标
        // v0.9.0：选区用元素所属文档的 API（srcdoc iframe 元素）
        try { el.focus({ preventScroll: false }); } catch (e) {}
        try {
          const d = el.ownerDocument || document;
          const sel = d.getSelection();
          if (sel) {
            const rg = d.createRange();
            rg.selectNodeContents(el);
            // v0.9.1：不 collapse——全选现有内容，CDP insertText 会替换选区
            //（此前 collapse 到末尾=追加写入，编辑器有残留时必然重复）
            sel.removeAllRanges();
            sel.addRange(rg);
          }
        } catch (e) {}
        noClick = true;
      } else {
        // 坐标点击模式：主 frame 元素（或带 iframe 偏移）计算真实视口坐标
        const r = el.getBoundingClientRect();
        let ox = 0, oy = 0;
        if (frameEl) {
          const fr = frameEl.getBoundingClientRect();
          ox = fr.left;
          oy = fr.top;
        }
        if (!r || (r.width <= 0 && !frameEl)) break; // 无有效坐标，放弃
        x = ox + r.left + Math.min(r.width / 2, 300);
        y = oy + r.top + Math.min(r.height / 2, 150);
      }
      const res = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage(
            { type: "cdp-fill-text", x: Math.round(x), y: Math.round(y), text, noClick },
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
      if (res.ok && len >= minOk) return "cdp-insert";
      try {
        window.WMS.lastCdpDiag = res.ok
          ? "CDP 键入完成但字数校验未过（当前 " + len + " 字，" + mode + " 模式）"
          : "CDP 失败: " + (res.error || "无响应") + "（若开着 F12 开发者工具请关闭——会抢占调试通道）";
      } catch (e) {}
    }
    return null;
  }

  async function cdpFillEditor(text, sels) {
    // 优先可见元素：CDP 真实点击落在不可见元素的零尺寸矩形上只会点空
    // v0.9.0：qDeep 递归同源 iframe（掘金编辑器实测在 srcdoc iframe 里）
    const el = qDeep(sels);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return null;
    // srcdoc iframe 内元素的坐标是 iframe 本地坐标——focus 模式不依赖
    // 坐标（两段式第一段），iframe 偏移由 frameEl 参数处理
    return cdpFillElement(el, text);
  }

  async function fillCodeEditor(el, text, sels) {
    const okLen = Math.min(50, Math.max(20, Math.floor(text.length / 4)));
    const len = (e) =>
      e.tagName === "TEXTAREA" || e.tagName === "INPUT"
        ? (e.value || "").length
        : (e.textContent || "").length;
    for (let attempt = 0; attempt < 3; attempt++) {
      // 编辑器可能重挂载（如掘金创建草稿后 URL 跳转），重新定位。
      // v0.8.2：重定位不到说明正在重挂载——等待后重试，绝不能用失效的
      // 旧元素填充/校验（会白填 + 字数恒 0 误报失败）
      // v0.9.0：qDeep 递归同源 iframe（掘金编辑器实测在 srcdoc iframe 里）；
      // 重定位不到但传入元素仍连接在文档里时继续用它
      if (sels) {
        const again = qDeep(sels);
        if (again) el = again;
        else if ((!el || !el.isConnected) && attempt < 2) {
          await sleep(800);
          continue;
        }
      }
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        setNativeValue(el, text);
        return "value";
      }
      const edoc = el.ownerDocument || document;
      // v0.9.1 幂等守卫（实测重复内容根因）：编辑器已含目标内容（上一路径/
      // 上一轮写入的残留）→ 跳过写入直接判成功。重挂载 + 多级兜底时序下，
      // 多个写入方会各写一次造成重复，此守卫一次性封死
      const norm = (s) => String(s || "").replace(/\s+/g, "");
      const textOf = (e) =>
        e.tagName === "TEXTAREA" || e.tagName === "INPUT" ? e.value : e.textContent;
      const probe = norm(text).slice(0, 40);
      if (probe && norm(textOf(el)).includes(probe)) return "already";
      // 清掉上次残留：显式 Range 选中元素内容再 delete（execCommand selectAll
      // 在 iframe 里选的是整个文档，CM6 不理会——实测清空失败→再写→重复）
      if (len(el) > 0) {
        try {
          el.focus();
          const s = edoc.getSelection();
          const rg = edoc.createRange();
          rg.selectNodeContents(el);
          s.removeAllRanges();
          s.addRange(rg);
          edoc.execCommand("delete", false, null);
        } catch (e) {}
        await sleep(300);
        if (len(el) > 0 && norm(textOf(el)).includes(probe)) return "already"; // 清不掉但内容就是目标 → 已填过
      }
      // 方式 1：合成 paste 事件（先点击聚焦，CM6 需要焦点才响应）
      try { el.click(); } catch (e) {}
      el.focus();
      try { pasteData(el, null, text); } catch (e) {} // 不让合成粘贴抛错中断 CDP 兜底
      await sleep(1800);
      if (len(el) >= okLen) {
        await sleep(2500); // 再等一会，确认内容没被编辑器重挂载清空
        if (len(el) >= okLen) return "paste";
      }
      // 方式 2：execCommand insertText（CM6 对 beforeinput 的兼容路径）
      el.focus();
      try {
        edoc.execCommand("selectAll", false, null);
        edoc.execCommand("insertText", false, text);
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
      const ces = Array.from(document.querySelectorAll("[contenteditable]:not([contenteditable=false])"))
        .slice(0, 3)
        .map((e) => `${e.tagName}.${String(e.className).slice(0, 40)}`)
        .join(" / ");
      const iframes = document.querySelectorAll("iframe");
      const srcs = Array.from(iframes)
        .slice(0, 3)
        .map((f) => {
          const s = f.getAttribute("src") || "";
          if (s) return s.slice(0, 60);
          return f.hasAttribute("srcdoc") ? "(srcdoc)" : "(no src)";
        })
        .join(" | ");
      if (ces) {
        diag = `（编辑区域: ${ces}${lastFillDiag ? " | " + lastFillDiag : ""}）`;
      } else {
        diag =
          "（本 frame 无编辑区域" +
          (iframes.length ? `，${iframes.length} 个 iframe${srcs ? ": " + srcs : ""}）` : "）");
      }
    } catch (e) {}
    const msg = message + diag;
    // v0.8.1 静默模式（csdn/baijiahao）：后台还有主世界/CDP 逐框两级兜底，
    // 内容脚本过早弹错会造成「内容填好了还报错」的误解（实测）——
    // 失败提示由后台按最终结果统一给出
    if (window.__wms_quietFallback !== true) showOverlay(msg, 15000);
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
    const fields = Array.from(document.querySelectorAll("input, textarea, [contenteditable]:not([contenteditable=false])"));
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
      document.querySelectorAll("[contenteditable]:not([contenteditable=false])")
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

  // v0.8.5：百家号上传完图片后停在「正文/本地上传(1)」弹窗没动静（实测）——
  // 新版上传后必须点右下角「确定」才把图片插入正文并关闭弹窗，旧版是自动
  // 插图。「确定」按钮常带计数后缀（「确定 (1)」），精确匹配点不中——
  // 改为匹配 确定/确认 开头（允许短后缀），取最内层可见元素真实点击；
  // 弹窗未关闭自动重试一次
  async function confirmBjhUploadDialog() {
    const findBtn = () => {
      const cands = Array.from(document.querySelectorAll("button, div, span, a")).filter((e) => {
        const r = e.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const t = (e.textContent || "").trim();
        return /^确[定认]/.test(t) && t.length <= 12 && !e.querySelector("button");
      });
      if (!cands.length) return null;
      return cands.find((e) => !cands.some((c) => c !== e && e.contains(c))) || cands[0];
    };
    const dialogStillOpen = () =>
      Array.from(document.querySelectorAll("div, span")).some((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 200 && r.height > 100 && /^正文\/本地上传/.test((e.textContent || "").trim().slice(0, 10));
      });
    const btn = await waitFor(findBtn, 5000);
    if (!btn) return false;
    realClick(btn);
    await sleep(2000);
    if (dialogStillOpen()) {
      const btn2 = findBtn();
      if (btn2) {
        realClick(btn2.closest("button") || btn2);
        await sleep(2000);
      }
    }
    return !dialogStillOpen();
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
        // v0.8.5：新版上传后停在「本地上传」弹窗，必须点「确定」才插图并关闭
        await confirmBjhUploadDialog();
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
          // 封面弹窗同理：上传后点「确定」确认选择
          await confirmBjhUploadDialog();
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


  // ---------- 运行入口 ----------
  // 适配器版本号：附在每条结果消息里，用于确认页面运行的是哪一版代码
  const ADAPTER_VERSION = "0.9.3";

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


  // ---------- Model：公共工具库 ----------
  // 各平台适配模块（content/platforms/*.js）通过 with(window.WMS) 使用这些工具。
  // 平台对象表 WMS_PLATFORMS：{ id, version, fill }，runFill 按表分发。
  window.WMS = {
    waitFor,
    q,
    qVisible,
    qDeep,
    clickByText,
    findButtonByText,
    realClick,
    setNativeValue,
    pasteData,
    insertPlainText,
    insertRich,
    placeCaret,
    fillRichEditor,
    deepEditables,
    cdpFillElement,
    cdpFillEditor,
    cdpClickEl,
    pickMainEditor,
    lastCdpDiag: "", // CDP 兜底失败原因（cdpFillElement 动态写入，平台失败消息读取）
    fillCodeEditor,
    uploadImages,
    flattenTables,
    sanitizeRichHtml,
    mdToPlainText,
    clipboardFallback,
    showOverlay,
    say,
    setTitle,
    setTitleSmart,
    generateCoverImage,
    generateHorizontalCover,
    generateArticleImages,
    findBodyEditor,
    dismissBjhErrorDialog,
    bjhUploadImages,
    pickHashtags,
    insertRealTopic,
    buildXhsCaption,
    overlayLog,
    runFill,
    sleep,
    ADAPTER_VERSION,
  };

  // 进度提示：右上角短暂显示（6 秒自动消失），同时进控制台。
  // v0.7.1 修复：此前 say 未定义，4 个平台共 16 处调用会抛 ReferenceError
  // 且被 try/catch 静默吞掉，导致后续步骤被莫名跳过
  function say(msg) {
    try {
      console.log("[wms] " + msg);
      showOverlay(msg, 6000);
    } catch (e) {}
  }

  async function runFill(platformId, payload, retries, phase) {
    retries = retries || 3;
    // 只在主 frame 执行：后台按 allFrames 注入并调用，若 iframe 里也各跑一份，
    // 会出现双份图片生成/双份上传/互相抢点击的混乱（抖音新版发布页尤其明显）。
    // 例外：CSDN 编辑器整个渲染在跨域 iframe 里，主 frame 找不到任何编辑框——
    // 此时允许「本 frame 确实存在可见编辑器」的子 frame 执行填充。
    // 百家号同病（编辑器也可能迁入 iframe），同样放行；
    // v0.8.4：掘金诊断出现「本 frame 无编辑区域，1 个 iframe」——编辑器
    // 重挂载后可能迁入同源 iframe，子 frame 同样放行
    if (window !== window.top) {
      if (platformId !== "csdn" && platformId !== "baijiahao" && platformId !== "juejin") return null;
      try {
        const hasEditor = Array.from(
          document.querySelectorAll("[contenteditable]:not([contenteditable=false]), textarea")
        ).some((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0);
        if (!hasEditor) return null;
      } catch (e) {
        return null;
      }
    }
    overlayLog(platformId + " 填充开始");
    // 心跳提示：右上角短暂显示版本号，用户一眼确认跑的是哪个版本
    // （若页面毫无反应 = 内容脚本/版本未加载，而非平台逻辑问题）
    say(`[${ADAPTER_VERSION}] 开始填充 ${platformId}...`);
    for (let i = 0; i < retries; i++) {
      const mod = (window.WMS_PLATFORMS || {})[platformId];
      if (mod && mod.fill) {
        try {
          const r = await mod.fill(payload, phase);
          if (r && r.message)
            r.message = `[v${ADAPTER_VERSION}${mod.version ? "/p" + mod.version : ""}] ` + r.message;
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
