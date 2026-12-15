// background.js — 发布编排：图片本地化 → 逐平台打开编辑器 → 注入适配器填充 → 回报进度

importScripts("platforms.js");

const MAX_IMAGES = 20;

async function fetchAsDataURL(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal, credentials: "omit" });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (blob.size > 8 * 1024 * 1024) return null; // 单图 8MB 上限
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 把占位符 __WMS_IMG_n__ 替换为 dataURL（失败保留原图 URL）
async function localizeImages(payload, report) {
  const urls = payload.images || [];
  const total = Math.min(urls.length, MAX_IMAGES);
  if (total) report("images", `开始转存图片 0/${total}`);
  let done = 0;
  const map = {};
  const workers = [];
  const queue = urls.slice(0, MAX_IMAGES).map((url, i) => ({ url, i }));

  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      const dataURL = await fetchAsDataURL(item.url);
      if (dataURL) {
        map[item.i] = dataURL;
      }
      done++;
      if (done % 3 === 0 || done === total) report("images", `图片转存 ${done}/${total}`);
    }
  }
  for (let i = 0; i < 4; i++) workers.push(worker());
  await Promise.all(workers);

  const replacer = (str) =>
    str.replace(/__WMS_IMG_(\d+)__/g, (m, n) => {
      const idx = parseInt(n, 10) - 1;
      return map[idx] !== undefined ? map[idx] : urls[idx] || m;
    });

  // 有序 dataURL 数组（抖音/微博封面等需要以文件形式上传的场景）
  const imageData = urls
    .slice(0, MAX_IMAGES)
    .map((url, i) => map[i] || null)
    .filter(Boolean);

  return {
    ...payload,
    markdown: replacer(payload.markdown),
    html: replacer(payload.html),
    imageData,
  };
}

function waitForTab(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    function listener(id, info) {
      if (id === tabId && info.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs || 30000);
  });
}

async function injectAdapter(tabId) {
  // MVC 分离：先注入各平台适配模块（注册进 window.WMS_PLATFORMS 对象表），
  // 最后注入核心引擎 platform-adapter.js（定义 window.WMS 公共工具库并查表分发）
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, // 编辑器可能渲染在 iframe 里
    files: [
      "content/platforms/csdn.js",
      "content/platforms/juejin.js",
      "content/platforms/jianshu.js",
      "content/platforms/zhihu.js",
      "content/platforms/toutiao.js",
      "content/platforms/baijiahao.js",
      "content/platforms/xiaohongshu.js",
      "content/platforms/douyin.js",
      "content/platform-adapter.js",
    ],
    world: "ISOLATED",
  });
}

// 注入到所有 frame 并合并结果：优先取成功填充的 frame，否则取带诊断信息的降级结果
async function runFillOn(tabId, platformId, payload, phase) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (id, p, ph) => (window.__wms_runFill ? window.__wms_runFill(id, p, 3, ph) : null),
    args: [platformId, payload, phase || null],
    world: "ISOLATED",
  });
  const rs = (results || []).map((r) => r.result).filter(Boolean);
  const good = rs.find((r) => r.ok && r.method && r.method !== "clipboard");
  if (good) return good;
  const diag = rs.find((r) => r.message && r.message.includes("编辑区域"));
  return diag || rs[0] || { ok: false, message: "适配器无返回" };
}

// ---------- 主世界填充兜底 ----------
// 部分编辑器会忽略 ISOLATED world 的合成事件；用 chrome.debugger 在页面
// 主世界执行同样的填充逻辑，绕过隔离环境限制。以下函数必须完全自包含
//（会被序列化后在主世界执行，不能引用本文件其他变量）。

async function mwFillToutiao(p) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    // 标题：textarea（React 受控），先原生 setter 赋值；头条标题框实测对
    // value 赋值不响应，再退回「聚焦 + 全选 + insertText 模拟真实输入」
    let titleFilled = false;
    const ta =
      document.querySelector('textarea[placeholder*="文章标题"]') ||
      document.querySelector('textarea[placeholder*="标题"]');
    if (ta) {
      const want = String(p.title || "").slice(0, 30);
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, want);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(300);
      if ((ta.value || "").trim().length < 2) {
        ta.focus();
        try {
          ta.select();
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, want);
        } catch (e) {}
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(300);
      }
      titleFilled = (ta.value || "").trim().length >= 2;
    }
    // 正文：页面上最大的 contenteditable（等待 SPA 渲染）
    let body = null;
    for (let i = 0; i < 20 && !body; i++) {
      const eds = Array.from(document.querySelectorAll("[contenteditable]:not([contenteditable=false])")).filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 200 && r.height > 60;
      });
      body =
        eds.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return rb.width * rb.height - ra.width * ra.height;
        })[0] || null;
      if (!body) await sleep(500);
    }
    if (!body) return { ok: false, message: "主世界：未找到正文编辑器" };
    // 简易 md → 纯文本（不依赖外部工具）
    const plain = String(p.markdown || "")
      .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?/g, ""))
      .replace(/^#+\s+/gm, "")
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1")
      .replace(/^>\s?/gm, "")
      .replace(/[*_`]/g, "")
      .trim();
    const okLen = Math.min(50, Math.max(20, Math.floor(plain.length / 8)));
    const len = () => (body.textContent || "").trim().length;
    const caret = () => {
      body.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(body);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    };
    const dt = new DataTransfer();
    dt.setData("text/html", String(p.html || ""));
    dt.setData("text/plain", plain);
    for (let attempt = 0; attempt < 2; attempt++) {
      caret();
      body.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      await sleep(1500);
      if (len() >= okLen) return { ok: true, method: "mw-paste", message: "主世界填充成功（粘贴）" };
      caret();
      document.execCommand("insertHTML", false, String(p.html || plain));
      await sleep(800);
      if (len() >= okLen) return { ok: true, method: "mw-insertHTML", message: "主世界填充成功（insertHTML）" };
      caret();
      document.execCommand("insertText", false, plain);
      await sleep(800);
      if (len() >= okLen) return { ok: true, method: "mw-insertText", message: "主世界填充成功（insertText）" };
      await sleep(1000);
    }
    return {
      ok: false,
      message: `主世界：填充失败（正文仅 ${len()} 字，标题${titleFilled ? "已写入" : "未写入，需手动填写"}）`,
    };
  } catch (e) {
    return { ok: false, message: "主世界填充异常：" + e.message };
  }
}

async function mwFillBaijiahao(p) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let title = null;
    let body = null;
    for (let i = 0; i < 20 && !(title && body); i++) {
      const eds = Array.from(document.querySelectorAll("[contenteditable]:not([contenteditable=false])")).filter((e) => {
        const r = e.getBoundingClientRect();
        // v0.8.3：空态编辑框只有一行高，旧阈值 h>40 会把空标题/空正文全误杀
        if (r.width <= 200 || r.height <= 20) return false;
        // v0.8.0 修复：[class*='panel'] 会误杀外层容器类名含 panel 的真编辑器
        const panel = e.closest("[class*='assistant'], [class*='helper']");
        return !/assistant|助手|ai-creator|ai[-_]panel|ai[-_]tool|chat/i.test(String(e.className) + " " + ((panel && panel.className) || ""));
      });
      if (eds.length) {
        const ph = (e) => e.getAttribute("data-placeholder") || e.getAttribute("placeholder") || "";
        // v0.8.1：新版 FeEditorApp 的标题可能是 input/textarea 而非 contenteditable
        const titleInput = Array.from(document.querySelectorAll("input, textarea")).find((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 200 && r.height > 20 && r.height < 120 &&
            /标题|title/i.test((e.getAttribute("placeholder") || "") + String(e.className || ""));
        });
        title = eds.find((e) => ph(e).includes("标题")) || titleInput || eds[0];
        const titleIsInput = title.tagName === "INPUT" || title.tagName === "TEXTAREA";
        const tr = title.getBoundingClientRect();
        const area = (e) => e.getBoundingClientRect().width * e.getBoundingClientRect().height;
        const pool = titleIsInput ? eds : eds.filter((e) => e !== title);
        const below = pool.filter((e) => e.getBoundingClientRect().top >= tr.top + 20).sort((a, b) => area(b) - area(a));
        body = below[0] || pool.sort((a, b) => area(b) - area(a))[0] || null;
        if (body === title) body = null; // 单框被当成标题时宁可不填，交给 CDP 逐框兜底
      }
      if (!(title && body)) await sleep(500);
    }
    if (!title || !body) return { ok: false, message: "主世界：未找到标题/正文编辑框" };
    const caret = (el) => {
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    };
    // 标题：全选替换（input/textarea 用 select()，contenteditable 用 Range）
    if (title.tagName === "INPUT" || title.tagName === "TEXTAREA") {
      title.focus();
      try { title.select(); } catch (e) {}
      document.execCommand("insertText", false, String(p.title || "").slice(0, 40));
      await sleep(300);
      if ((title.value || "").trim().length < 2) {
        const proto = title.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(title, String(p.title || "").slice(0, 40));
        title.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } else {
      caret(title);
      document.execCommand("insertText", false, String(p.title || "").slice(0, 40));
      await sleep(300);
    }
    // 正文：导语 + 清理开头代码碎片（textContent 无换行符，不能按行匹配）
    const plain = String(p.markdown || "")
      .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?/g, ""))
      .replace(/^#+\s+/gm, "")
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1")
      .replace(/^>\s?/gm, "")
      .replace(/[*_`]/g, "")
      .trim();
    const lead =
      plain.slice(0, 200) +
      (plain.length > 200 ? "……\n\n📄 完整内容已整理成图片，往下看 👇" : "");
    caret(body);
    document.execCommand("insertText", false, lead);
    await sleep(600);
    // 清理正文开头的孤立代码符号（如 "}}"）
    const m = (body.textContent || "").match(/^[\s{}[\];<>]{1,20}/);
    if (m && /[{}[\];]/.test(m[0])) {
      const next = (body.textContent || "").charAt(m[0].length);
      if (next && !/[\s{}[\];<>]/.test(next)) {
        caret(body);
        const sel = window.getSelection();
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        let remain = m[0].length, endNode = null, endOffset = 0, node;
        while ((node = walker.nextNode()) && remain > 0) {
          const v = node.nodeValue || "";
          if (v.length <= remain) { remain -= v.length; endNode = node; endOffset = v.length; }
          else { endNode = node; endOffset = remain; remain = 0; }
        }
        if (endNode) {
          const range = document.createRange();
          range.setStart(body, 0);
          range.setEnd(endNode, endOffset);
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand("delete", false, null);
        }
      }
    }
    const titleLen = (title.tagName === "INPUT" || title.tagName === "TEXTAREA" ? title.value || "" : title.textContent || "").trim().length;
    const bodyLen = (body.textContent || "").trim().length;
    return {
      ok: bodyLen > 50,
      method: bodyLen > 50 ? "mw-bjh" : null,
      message: `主世界填充：标题 ${titleLen} 字，正文 ${bodyLen} 字${titleLen > 45 ? "（标题疑似被污染，请手动检查）" : ""}`,
    };
  } catch (e) {
    return { ok: false, message: "主世界填充异常：" + e.message };
  }
}

// v0.9.3 掘金专用主世界填充：CodeMirror 6 官方 API 直接写入。
// 背景：掘金编辑器重挂载/srcdoc iframe/plaintext-only 反复多变，合成 DOM
// 事件（paste/execCommand/CDP 键入）的成功率随时序波动（实测反复空白）。
// EditorView.dispatch 是编辑器自己的数据通道（等同程序化改文档），
// 不依赖焦点/选区/事件派发，时序免疫——治本路径。
// 兜底：主世界 focus+Selection 全选+execCommand insertText。
async function mwFillJuejin(p) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const md = String(p.markdown || "");
  const norm = (s) => String(s || "").replace(/\s+/g, "");
  const probe = norm(md).slice(0, 40);
  const okLen = Math.min(50, Math.max(20, Math.floor(md.length / 4)));
  const notes = [];
  // 主文档 + 同源 iframe 递归（srcdoc 可达；跨域自动跳过）
  const docsOf = () => {
    const docs = [document];
    const dig = (doc, depth) => {
      if (!doc || depth > 4) return;
      let fs = [];
      try { fs = Array.from(doc.querySelectorAll("iframe")); } catch (e) {}
      for (const f of fs) {
        try {
          if (f.contentDocument) { docs.push(f.contentDocument); dig(f.contentDocument, depth + 1); }
        } catch (e) {}
      }
    };
    dig(document, 0);
    return docs;
  };
  // v0.9.4：CM6 实例查找不再依赖固定的 .cm-editor.cmView 结构——从任意
  // 可编辑元素向上遍历祖先找 cmView expando（MAIN world 可见），DOM 形态
  // 变化也能拿到 EditorView。全文读取一律走 state.doc（虚拟滚动下
  // textContent 只有可见行，长文会误判字数不足→空白）。
  const viewOf = (el) => {
    try {
      let node = el;
      for (let d = 0; node && d < 6; d++) {
        let v = node.cmView;
        if (v && v.view) v = v.view;
        if (v && v.state && v.state.doc && typeof v.dispatch === "function") return v;
        node = node.parentElement;
      }
    } catch (e) {}
    return null;
  };
  const fullText = (el) => {
    const v = viewOf(el);
    if (v) return v.state.doc.toString();
    return (el.value !== undefined && el.value !== null ? el.value : el.textContent) || "";
  };
  // 最多 8 轮 × 2 秒：覆盖草稿创建后的整段重挂载窗口
  for (let round = 0; round < 8; round++) {
    if (round > 0) await sleep(2000);
    for (const doc of docsOf()) {
      const eds = Array.from(doc.querySelectorAll(".cm-content, [contenteditable]:not([contenteditable=false]), textarea"));
      for (const ed of eds) {
        const r = ed.getBoundingClientRect();
        if (r.width <= 100 || r.height <= 20) continue;
        const ph = (ed.getAttribute && (ed.getAttribute("placeholder") || ed.getAttribute("data-placeholder") || "")) || "";
        const cls = String(ed.className || "");
        const v = viewOf(ed);
        // 标题框（非 CM6 且带标题特征）跳过
        if (!v && /标题|title/i.test(ph + " " + cls)) continue;
        const cur = fullText(ed);
        // 幂等：已含目标全文片段（去空白）→ 直接成功
        if (probe && norm(cur).includes(probe)) {
          return { ok: true, method: "mw-cm6", message: "正文已确认写入掘金编辑器（字数 " + cur.length + "）" };
        }
        // 方式 1：CodeMirror 6 官方 API（state.doc 整文档替换，虚拟滚动免疫）
        if (v) {
          try {
            v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: md } });
            await sleep(600);
            const len = v.state.doc.length;
            if (len >= okLen) {
              return { ok: true, method: "mw-cm6", message: "正文已用 CodeMirror 官方 API 写入掘金编辑器（" + len + " 字，Markdown 语法保留）" };
            }
            notes.push("dispatch后doc=" + len);
          } catch (e) {
            notes.push("dispatch异常:" + String((e && e.message) || e).slice(0, 60));
          }
        } else {
          // 方式 2：非 CM6 编辑器——主世界 focus + 显式 Range 全选 + insertText
          try {
            ed.focus();
            const sel = doc.getSelection();
            const rg = doc.createRange();
            rg.selectNodeContents(ed);
            sel.removeAllRanges();
            sel.addRange(rg);
            doc.execCommand("insertText", false, md);
            await sleep(1000);
            const len = fullText(ed).length;
            if (len >= okLen) {
              return { ok: true, method: "mw-execcommand", message: "正文已用主世界 insertText 写入掘金编辑器（" + len + " 字）" };
            }
            notes.push("insertText后=" + len);
          } catch (e) {
            notes.push("insertText异常:" + String((e && e.message) || e).slice(0, 60));
          }
        }
      }
    }
  }
  return { ok: false, message: "主世界写入未生效：" + notes.slice(-3).join("；") };
}

const MW_FILLERS = { toutiao: mwFillToutiao, baijiahao: mwFillBaijiahao, juejin: mwFillJuejin };

// ---------- CDP 真实键入标题（头条专属兜底） ----------
// 头条标题 textarea 对 JS 赋值不响应，document.execCommand 在表单域上
// 基本无效（只对 contenteditable 可靠）——实测唯一可靠的路径是 CDP
// Input.insertText（走真实输入管线，React onChange 必然触发）。
const TT_TITLE_TA =
  `document.querySelector('textarea[placeholder*="文章标题"]') || ` +
  `document.querySelector('textarea[placeholder*="标题"]')`;

async function cdpTypeTitle(tabId, title) {
  const target = { tabId };
  let attached = false;
  const evalJs = async (expr) => {
    const res = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    return res && res.result ? res.result.value : null;
  };
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    const state = await evalJs(`(() => {
      const ta = ${TT_TITLE_TA};
      if (!ta) return "none";
      if ((ta.value || "").trim().length >= 2) return "filled";
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      ).set;
      setter.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.focus();
      return "empty";
    })()`);
    if (state !== "empty") return state === "filled"; // 已有标题或找不到框
    await new Promise((r) => setTimeout(r, 300));
    await chrome.debugger.sendCommand(target, "Input.insertText", {
      text: String(title || "").slice(0, 30),
    });
    await new Promise((r) => setTimeout(r, 500));
    return !!(await evalJs(
      `(() => { const ta = ${TT_TITLE_TA}; return !!(ta && (ta.value || "").trim().length >= 2); })()`
    ));
  } catch (e) {
    return false;
  } finally {
    if (attached) {
      try { await chrome.debugger.detach(target); } catch (e) {}
    }
  }
}

// 在主世界执行填充函数（序列化函数体 → Runtime.evaluate）
async function fillInMainWorld(tabId, fillFn, payload) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, "1.3");
    const expr =
      `(${fillFn.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(payload))}))`;
    const res = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res && res.result) return res.result.value;
    return null;
  } catch (e) {
    return { ok: false, message: "主世界执行失败：" + e.message };
  } finally {
    try { await chrome.debugger.detach(target); } catch (e) {}
  }
}

// ---------- 抖音描述 CDP 修复 ----------
// 实测：内容脚本（含 execCommand/DataTransfer 粘贴）对抖音新版描述编辑器
// 的清空/重填会被框架完全忽略，抖音 AI 还会把描述改写成全文导致 1000/1000。
// 用 CDP 真实输入（选区 → Input.insertText，同真实键盘）替换，框架无法忽略。
const DY_DESC_EL =
  `document.querySelector('div[contenteditable]:not([contenteditable=false])[data-placeholder*="描述"]') || ` +
  `document.querySelector('div[contenteditable]:not([contenteditable=false])[data-placeholder*="简介"]') || ` +
  `document.querySelector('.ql-editor[contenteditable]:not([contenteditable=false])') || ` +
  `document.querySelector('textarea[placeholder*="描述"]') || ` +
  `document.querySelector('div[contenteditable]:not([contenteditable=false])')`;

async function cdpFixDouyinDesc(tabId, caption) {
  const target = { tabId };
  let attached = false;
  // 对某个调试目标执行一轮「检测长度 → 超限则选区+真实键入替换」
  const tryFix = async (evalTarget) => {
    const evalJs = async (expr) => {
      const res = await chrome.debugger.sendCommand(evalTarget, "Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      });
      return res && res.result ? res.result.value : null;
    };
    const descLen = () =>
      evalJs(
        `(() => { const el = ${DY_DESC_EL}; if (!el) return -1; return ((el.textContent || el.value || "") + "").replace(/\\s+/g, "").length; })()`
      );
    const len = await descLen();
    if (len < 0) return { found: false };
    if (len <= 620) return { found: true, fixed: true, note: "描述正常（" + len + " 字）" };
    const focused = await evalJs(`(() => {
      const el = ${DY_DESC_EL};
      if (!el) return false;
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    })()`);
    if (!focused) return { found: true, fixed: false, note: "无法选中描述框" };
    await new Promise((r) => setTimeout(r, 300));
    await chrome.debugger.sendCommand(evalTarget, "Input.insertText", {
      text: String(caption || "").slice(0, 600),
    });
    await new Promise((r) => setTimeout(r, 800));
    const len2 = await descLen();
    return {
      found: true,
      fixed: len2 > 0 && len2 <= 650,
      note: `描述被AI改写（${len} 字），CDP 修复后 ${len2} 字`,
    };
  };
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    let out = await tryFix(target);
    // 主文档找不到（或修复无效）时，尝试页内 iframe 目标——抖音编辑器可能藏在 iframe 里
    if (!out.found || (!out.fixed && out.note && out.note.includes("AI改写"))) {
      try {
        const t = await chrome.debugger.sendCommand(target, "Target.getTargets", {});
        const frames = (t.targetInfos || []).filter(
          (ti) => ti.type === "iframe" && /douyin\.com/.test(ti.url || "")
        );
        for (const f of frames) {
          const ft = { targetId: f.targetId };
          try {
            await chrome.debugger.attach(ft, "1.3");
            try {
              const r2 = await tryFix(ft);
              if (r2.found) {
                out = r2;
                if (r2.fixed) break;
              }
            } finally {
              try { await chrome.debugger.detach(ft); } catch (e) {}
            }
          } catch (e) {}
        }
      } catch (e) {}
    }
    return { ok: !!out.fixed, reason: out.note || "未找到描述框" };
  } catch (e) {
    return { ok: false, reason: "CDP 修复异常：" + e.message };
  } finally {
    if (attached) {
      try { await chrome.debugger.detach(target); } catch (e) {}
    }
  }
}

// ---------- 抖音自主声明：CDP 全程处理 ----------
// v0.6.5 教训：内容脚本「点击后读 DOM」的判断不可靠，弹窗留在页面上。
// 这里在后台一次 attach 内完成：快照 → 真实点击选中 → 对比 DOM 确认选中
// → 点确定 → 验证弹窗关闭，每一步都有 DOM 证据
const DY_DECL_SNAP = `(function(){
  var TEXT = "内容为个人观点或见解";
  function vis(e) {
    if (!e) return false;
    var r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var cs = getComputedStyle(e);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }
  var leaf = Array.from(document.querySelectorAll("div, span, p, label, li"))
    .find(function(e){ return e.children.length === 0 && (e.textContent||"").trim() === TEXT && vis(e); }) || null;
  if (!leaf) return { found: false };
  var lr = leaf.getBoundingClientRect();
  var lc = { x: lr.left + lr.width/2, y: lr.top + lr.height/2 };
  // 弹窗容器：从选项叶子向上找第一个同时包含「确定」「取消」的祖先，
  // 确定按钮只在该容器内找——页面上可能有其它弹窗的同名按钮（v0.6.8 前
  // 全局找第一个「确定」，坐标点错位置导致弹窗关不掉）
  var dlg = null, el = leaf.parentElement;
  for (var i = 0; i < 10 && el && el !== document.body; i++) {
    var t = el.textContent || "";
    if (t.indexOf("确定") >= 0 && t.indexOf("取消") >= 0) { dlg = el; break; }
    el = el.parentElement;
  }
  var root = dlg || document;
  // 确定按钮：容器内「全部文本=确定」的元素里取最小（最深）者。
  // v0.6.9 只搜 button/div/span 叶子——抖音的确定文字嵌在其它标签/结构里，
  // 结果「无按钮」，确定从未被点击（诊断输出 hit=- 已实锤）
  var okEls = Array.from(root.querySelectorAll("*")).filter(function(e){
    var t = (e.textContent || "").replace(/\s+/g, "");
    if (t !== "确定") return false;
    var r = e.getBoundingClientRect();
    return r.width > 30 && r.height > 15 && vis(e);
  });
  okEls.sort(function(a, b){
    var ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    return ra.width * ra.height - rb.width * rb.height;
  });
  var ok = okEls[0] || null;
  if (!ok) {
    // 兜底：全局可见「确定」元素里选离选项文字最近的
    var cands = Array.from(document.querySelectorAll("*")).filter(function(e){
      var t = (e.textContent || "").replace(/\s+/g, "");
      if (t !== "确定") return false;
      var r = e.getBoundingClientRect();
      return r.width > 30 && r.height > 15 && vis(e);
    });
    var best = null, bd = 1e9;
    cands.forEach(function(e){
      var r = e.getBoundingClientRect();
      var d = Math.abs(r.left + r.width/2 - lc.x) + Math.abs(r.top + r.height/2 - lc.y);
      if (d < bd) { bd = d; best = e; }
    });
    ok = best;
  }
  var row = null, rowRect = null, rowCls = "";
  var el2 = leaf.parentElement;
  for (var j = 0; j < 4 && el2; j++) {
    var rr = el2.getBoundingClientRect();
    if (rr.height > 30 && rr.height < 140) { row = el2; rowRect = rr; rowCls = el2.className || ""; break; }
    el2 = el2.parentElement;
  }
  var radio = row && row.querySelector ? row.querySelector('input[type="radio"]') : null;
  return {
    found: true,
    leaf: lc,
    dlgFound: !!dlg,
    row: rowRect ? {
      left: { x: rowRect.left + 20, y: rowRect.top + rowRect.height/2 },
      center: { x: rowRect.left + rowRect.width/2, y: rowRect.top + rowRect.height/2 }
    } : null,
    rowCls: rowCls + "",
    radioChecked: radio ? !!radio.checked : null,
    ok: ok ? (function(){
      var or = ok.getBoundingClientRect();
      var b = ok.closest("button") || ok;
      var ox = or.left + or.width/2, oy = or.top + or.height/2;
      var cls = "";
      try { cls = (b.className && b.className.toString()) || ""; } catch (e) {}
      // 遮挡诊断：该坐标上实际最顶层的元素是谁（若不是按钮本身说明被盖住/坐标错）
      var hit = document.elementFromPoint(ox, oy);
      return {
        x: ox, y: oy,
        disabled: !!(b.disabled || (b.getAttribute && b.getAttribute("aria-disabled") === "true") || /disabled/i.test(cls)),
        tag: ok.tagName,
        hit: hit ? ((hit.textContent || "").trim().slice(0, 6) || "<" + hit.tagName + ">") : "null"
      };
    })() : null
  };
})()`;

async function cdpFixDeclaration(tabId) {
  const mainTarget = { tabId };
  let attached = false;
  let closed = false; // 弹窗是否成功关闭（finally 里也要用，须提到 try 外）
  const frameTargets = []; // 额外 attach 的 frame 目标，finally 统一释放
  const evalOn = async (tgt, expr) => {
    const res = await chrome.debugger.sendCommand(tgt, "Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    return res && res.result ? res.result.value : null;
  };
  const mouseClickOn = async (tgt, x, y) => {
    const opts = { x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1 };
    await chrome.debugger.sendCommand(tgt, "Input.dispatchMouseEvent", { type: "mousePressed", ...opts });
    await chrome.debugger.sendCommand(tgt, "Input.dispatchMouseEvent", { type: "mouseReleased", ...opts });
  };
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  // 诊断日志：应用户要求不再写入页面浮层，仅输出到 Service Worker 控制台
  const diag = (msg) => {
    try { console.log("[wms 声明] " + msg); } catch (e) {}
  };
  // 清理页面残留的旧版诊断浮层（v0.6.11 起页面不再创建）
  const removeOverlay = async () => {
    try {
      await evalOn(
        mainTarget,
        `(function(){ var el = document.getElementById("__wms_overlay"); if (el) el.remove(); return true; })()`
      );
    } catch (e) {}
  };
  // 声明弹窗可能渲染在 iframe 里（v0.6.6 只查主 frame，找不到就误判
  // 「未出现」跳过）——收集主页面 + 所有已附加的 iframe 调试目标
  const collectFrames = async () => {
    const list = [{ tgt: mainTarget, label: "主页面" }];
    try {
      const t = await chrome.debugger.sendCommand(mainTarget, "Target.getTargets", {});
      for (const ti of t.targetInfos || []) {
        if (ti.type === "iframe" && ti.attached) {
          list.push({ tgt: { targetId: ti.targetId }, label: "iframe(" + (ti.url || "").slice(0, 40) + ")" });
        }
      }
    } catch (e) {}
    return list;
  };
  // 取得某个 frame 上可用的目标（未附加则附加并记录，finally 统一释放）
  const usableTarget = async (item) => {
    try {
      await chrome.debugger.sendCommand(item.tgt, "Runtime.evaluate", {
        expression: "1",
        returnByValue: true,
      });
      return item.tgt;
    } catch (e) {
      try {
        await chrome.debugger.attach(item.tgt, "1.3");
        frameTargets.push(item.tgt);
        return item.tgt;
      } catch (e2) {
        return null;
      }
    }
  };
  // 在一个 frame 里完成：快照 → 逐候选点真实点击 → DOM 对比确认选中
  // → 点确定 → 验证弹窗关闭；返回 { handled, selected }
  const tryFixInFrame = async (tgt, inMain) => {
    let s = await evalOn(tgt, DY_DECL_SNAP);
    if (!s || !s.found) return { handled: false, selected: false };
    if (inMain) {
      await diag(
        "快照: 弹窗容器=" + (s.dlgFound ? "有" : "无(全局兜底)") +
        " 确定按钮=" + (s.ok ? s.ok.tag + "/disabled=" + s.ok.disabled : "无按钮") +
        " hit=" + (s.ok ? s.ok.hit : "-")
      );
    }
    const sig = (st) => st.rowCls + "|" + (st.radioChecked === null ? "" : st.radioChecked);
    const before = sig(s);
    const pts = [s.leaf, s.row && s.row.left, s.row && s.row.center].filter(Boolean);
    let selected = false;
    // 选中循环最多 2 轮（每轮 3 个候选点），点击后以 DOM 变化/确定解禁为准
    for (let cycle = 0; cycle < 2 && !selected && !closed; cycle++) {
      for (const pt of pts) {
        await mouseClickOn(tgt, pt.x, pt.y);
        await sleepMs(1000);
        const s2 = await evalOn(tgt, DY_DECL_SNAP);
        if (!s2 || !s2.found) {
          closed = true;
          return { handled: true, selected: true };
        }
        s = s2;
        if (sig(s2) !== before || (s2.ok && !s2.ok.disabled)) {
          selected = true;
          break;
        }
      }
    }
    if (inMain) {
      await diag(
        "选中: " + (selected ? "已选中" : "未确认") +
        " 确定disabled=" + (s.ok ? s.ok.disabled : "?") +
        " 行class=" + String(s.rowCls || "").slice(0, 40)
      );
    }
    // 点确定直到弹窗关闭（最多 4 次），关闭以「选项元素不可见」为准
    for (let i = 0; i < 4 && !closed; i++) {
      if (s && s.ok) {
        await mouseClickOn(tgt, s.ok.x, s.ok.y);
        await sleepMs(1400);
      }
      const s3 = await evalOn(tgt, DY_DECL_SNAP);
      if (!s3 || !s3.found) {
        closed = true;
        break;
      }
      s = s3;
      if (inMain && i < 3) {
        await diag("第" + (i + 1) + "次点确定后仍开着 hit=" + (s.ok ? s.ok.hit + "/" + s.ok.tag : "?") + " disabled=" + (s.ok ? s.ok.disabled : "?"));
      }
    }
    if (!closed && inMain) {
      // 兜底：弹窗关闭有动画/DOM 卸载延迟（v0.6.10 曾在最后一次点击后
      // 1.4 秒就下结论「未关闭」，实际弹窗随后正常关掉了）——再等 3 秒终判
      await sleepMs(3000);
      const sf = await evalOn(tgt, DY_DECL_SNAP);
      if (!sf || !sf.found) closed = true;
    }
    return { handled: true, selected };
  };
  // 弹窗没开时：找「自主声明/添加声明/作品声明/声明」入口，先 CDP 真实点击
  // （抖音组件忽略合成事件），失败再合成事件兜底
  const tryOpenEntry = async (tgt) => {
    try {
      const pt = await evalOn(tgt, `(function(){
        var names = ["自主声明", "添加声明", "作品声明", "声明"];
        var el = null;
        for (var i = 0; i < names.length; i++) {
          el = Array.from(document.querySelectorAll("span, div, button, li")).find(function(e){
            return e.children.length === 0 && (e.textContent||"").trim() === names[i] && e.getBoundingClientRect().width > 0;
          });
          if (el) break;
        }
        if (!el) return null;
        var r = el.getBoundingClientRect();
        return { x: r.left + r.width/2, y: r.top + r.height/2 };
      })()`);
      if (pt && pt.x) {
        await mouseClickOn(tgt, pt.x, pt.y);
        return true;
      }
      return !!(await evalOn(tgt, `(function(){
        var names = ["自主声明", "添加声明", "作品声明", "声明"];
        var el = null;
        for (var i = 0; i < names.length; i++) {
          el = Array.from(document.querySelectorAll("div, span, button, li, [role=button]")).find(function(e){
            return e.children.length === 0 && (e.textContent||"").trim() === names[i] && e.getBoundingClientRect().width > 0;
          });
          if (el) break;
        }
        if (!el) return false;
        var t = el.closest("[role=button], button, li, label, div") || el;
        ["pointerdown","mousedown","pointerup","mouseup","click"].forEach(function(ty){
          try { t.dispatchEvent(new MouseEvent(ty, {bubbles:true, cancelable:true})); } catch(e){}
        });
        try { t.click(); } catch(e){}
        return true;
      })()`));
    } catch (e) {
      return false;
    }
  };
  try {
    await chrome.debugger.attach(mainTarget, "1.3");
    attached = true;
    // 弹窗可能在填充结束后较久才自动弹出：总共轮询约 60 秒
    let handled = false;
    let selected = false;
    let where = "";
    for (let round = 0; round < 15 && !closed; round++) {
      const frames = await collectFrames();
      for (const f of frames) {
        const tgt = await usableTarget(f);
        if (!tgt) continue;
        try {
          const r = await tryFixInFrame(tgt, f.label === "主页面");
          if (r.handled) {
            handled = true;
            selected = r.selected;
            where = f.label;
            break;
          }
        } catch (e) { /* 该 frame 失败换下一个 */ }
      }
      if (handled) break;
      if (round === 0) await diag("后台声明：弹窗未找到，等待其自动弹出并重试...");
      if (round >= 1) {
        // 每轮都尝试点开声明入口（CDP 真实点击优先）
        for (const f of frames) {
          const tgt = await usableTarget(f);
          if (tgt) await tryOpenEntry(tgt);
        }
        await sleepMs(1500);
      }
      await sleepMs(4000);
    }
    if (closed) {
      await removeOverlay();
      return {
        ok: true,
        note: "已选「个人观点或见解」并确定关闭" + (selected ? "" : "（选中态未确认）"),
      };
    }
    if (!handled) {
      // 没有弹窗需要处理 = 无事可做，同样清掉左上角浮层
      await removeOverlay();
      return { ok: true, note: "声明弹窗始终未找到（可能未弹出），请手动确认" };
    }
    await diag("后台声明：弹窗未能关闭，请手动处理（" + where + "）");
    return { ok: true, note: "弹窗未能关闭，请手动处理" };
  } catch (e) {
    return { ok: true, note: "自主声明处理异常：" + e.message + "，请手动确认" };
  } finally {
    if (closed) {
      try { await removeOverlay(); } catch (e) {}
    }
    for (const ft of frameTargets) {
      try { await chrome.debugger.detach(ft); } catch (e) {}
    }
    if (attached) {
      try { await chrome.debugger.detach(mainTarget); } catch (e) {}
    }
  }
}

// ---------- CDP 逐 frame 主世界填充（CSDN/百家号终极兜底） ----------
// v0.7.9 实测截图：CSDN 编辑器整个在跨域 iframe 里、百家号编辑器对 ISOLATED
// 世界的合成输入免疫——内容脚本定位/键入双双失效（正文标题空白）。
// 改用 chrome.debugger：主页面 + 全部 OOPIF iframe 逐个 attach，在各自主世界
// 定位编辑器并 CDP 真实键入（抖音自主声明修复的同款管线，页面无法区分真人）
// v0.8.6 关键改造：遍历范围从「顶层文档」扩展为「主文档 + 同源 iframe 递归」。
// 实测掘金编辑器重挂载后迁入同源 iframe（诊断反复出现「本 frame 无编辑区域，
// 1 个 iframe」），旧快照对同源 iframe 完全致盲。SNAP/FOCUS/LEN 三个表达式
// 必须使用完全一致的遍历顺序，保证候选索引 i 三处对齐
//
// v0.9.4 ★结构性根因：掘金编辑器是 CodeMirror 6，采用虚拟滚动——DOM 的
// .cm-content 只渲染视口内可见的几十行，长文全文在 EditorView.state.doc 里，
// textContent 读不到。此前三处校验（终判/字数/幂等）全读 textContent，导致
// 长文「写成功了但校验字数不足」→ 判失败 → 降级乱写 → 清空空白。
// CDP Runtime.evaluate 运行在 MAIN world，可访问 DOM expando cmView，
// 故统一改为优先读 state.doc.toString()，读不到才回退 textContent。
const CM6_TEXT_FN = `
  function __wmsCmText(e) {
    try {
      var ed = (e.closest && e.closest(".cm-editor")) || null;
      var v = (ed && ed.cmView) || e.cmView;
      if (v && v.view) v = v.view;
      if (v && v.state && v.state.doc) {
        var s = (v.state.doc.toString && v.state.doc.toString()) || "";
        if (s.length) return s;
      }
    } catch (err) {}
    return (e.value !== undefined && e.value !== null ? e.value : e.textContent) || "";
  }
`;

const CDPF_SNAP = `(function(){
  var out = { cands: [], tab: null, iframes: 0 };
  try {
    var cands = [];
    function collect(doc, depth, ox, oy) {
      if (!doc || depth > 4) return;
      try {
        var es = doc.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])");
        for (var k = 0; k < es.length; k++) {
          var e = es[k];
          var r = e.getBoundingClientRect();
          var isField = e.tagName === "TEXTAREA" || e.tagName === "INPUT";
          // v0.8.3：空态编辑框只有一行高（约 24~30px），contenteditable 阈值
          // 从 50 降到 24，否则百家号空标题/空正文框全部被过滤（实测全空白）
          if (!(r.width > 100 && r.height > (isField ? 20 : 24))) continue;
          var ph = "";
          try { ph = e.getAttribute("placeholder") || e.getAttribute("data-placeholder") || e.getAttribute("data-placeholder2") || ""; } catch (err) {}
          var cls = "";
          try { cls = (e.className && e.className.toString()) || ""; } catch (err) {}
          var sig = cls + " " + ph;
          // 坐标换算到顶层视口：叠加 iframe 自身的偏移
          cands.push({
            ta: isField,
            x: Math.round(r.left + ox), y: Math.round(r.top + oy),
            w: Math.round(r.width), h: Math.round(r.height),
            ph: String(ph).slice(0, 30), cls: cls.slice(0, 80),
            ai: /chat|ai[-_]?assist|aihelp|deepseek|ai[-_]?chat/i.test(sig)
          });
        }
        var fs = doc.querySelectorAll("iframe");
        for (var j = 0; j < fs.length; j++) {
          try {
            var fd = fs[j].contentDocument;
            if (!fd) continue;
            out.iframes++;
            var fr = fs[j].getBoundingClientRect();
            collect(fd, depth + 1, ox + fr.left, oy + fr.top);
          } catch (e2) { /* 跨域 iframe 忽略 */ }
        }
      } catch (e3) {}
    }
    collect(document, 0, 0, 0);
    for (var i = 0; i < cands.length; i++) { cands[i].i = i; out.cands.push(cands[i]); }
    var els = document.querySelectorAll("div, span, button, li, a");
    var tabEl = null;
    for (var j = 0; j < els.length; j++) {
      var t = (els[j].textContent || "").trim();
      if (/^Markdown/.test(t) && t.length < 16 && els[j].getBoundingClientRect().width > 0) tabEl = els[j];
    }
    if (tabEl) {
      var tr = tabEl.getBoundingClientRect();
      out.tab = { x: Math.round(tr.left + tr.width / 2), y: Math.round(tr.top + tr.height / 2) };
    }
  } catch (err) { out.err = String(err); }
  return out;
})()`;

// 索引必须与 CDPF_SNAP 的遍历顺序和**尺寸过滤**完全一致（主文档 + 同源
// iframe 递归）——v0.8.6 曾只加过滤到 SNAP、FOCUS/LEN 不加，索引错位导致
// fillOne 聚焦错元素、校验错元素 → 误判失败 → 重试追加 → 内容重复（实测）。
// 注意：iframe 内元素的 Selection/Range 必须用其所属文档的 API
const cdpfFocusExpr = (i) => `(function(){
  var list = [];
  function collect(doc, depth) {
    if (!doc || depth > 4) return;
    try {
      var es = doc.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])");
      for (var k = 0; k < es.length; k++) {
        var e = es[k];
        var r = e.getBoundingClientRect();
        var isField = e.tagName === "TEXTAREA" || e.tagName === "INPUT";
        // 与 CDPF_SNAP 完全一致的过滤条件，保证索引对齐
        if (!(r.width > 100 && r.height > (isField ? 20 : 24))) continue;
        list.push(e);
      }
      var fs = doc.querySelectorAll("iframe");
      for (var j = 0; j < fs.length; j++) {
        try { if (fs[j].contentDocument) collect(fs[j].contentDocument, depth + 1); } catch (e2) {}
      }
    } catch (e3) {}
  }
  collect(document, 0);
  var e = list[${i}];
  if (!e) return false;
  var d = e.ownerDocument || document;
  e.focus();
  try {
    if (e.tagName === "TEXTAREA" || e.tagName === "INPUT") {
      var n = (e.value || "").length;
      e.setSelectionRange(n, n);
    } else {
      var s = d.getSelection();
      var rg = d.createRange();
      rg.selectNodeContents(e);
      // v0.9.1：不 collapse——全选现有内容，insertText 替换选区
      //（此前 collapse 到末尾=追加写入，编辑器有残留时必然重复）
      s.removeAllRanges();
      s.addRange(rg);
    }
  } catch (err) {}
  // v0.9.2：返回元素签名——调用方与快照候选比对，防止「快照后编辑器
  // 重挂载、按索引聚焦到错误元素」（掘金重挂载常态，实测「有时空白」）
  var rr = e.getBoundingClientRect();
  return {
    cls: String((e.className && e.className.toString()) || "").slice(0, 40),
    ph: String((e.getAttribute && e.getAttribute("placeholder")) || "").slice(0, 30),
    w: Math.round(rr.width), h: Math.round(rr.height)
  };
})()`;
// 兼容旧调用形态：真值判断
const cdpfFocused = (v) => v && typeof v === "object" && typeof v.cls === "string";
const cdpfLenExpr = (i) => `(function(){
  ${CM6_TEXT_FN}
  var list = [];
  function collect(doc, depth) {
    if (!doc || depth > 4) return;
    try {
      var es = doc.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])");
      for (var k = 0; k < es.length; k++) {
        var e = es[k];
        var r = e.getBoundingClientRect();
        var isField = e.tagName === "TEXTAREA" || e.tagName === "INPUT";
        // 与 CDPF_SNAP 完全一致的过滤条件，保证索引对齐
        if (!(r.width > 100 && r.height > (isField ? 20 : 24))) continue;
        list.push(e);
      }
      var fs = doc.querySelectorAll("iframe");
      for (var j = 0; j < fs.length; j++) {
        try { if (fs[j].contentDocument) collect(fs[j].contentDocument, depth + 1); } catch (e2) {}
      }
    } catch (e3) {}
  }
  collect(document, 0);
  var e = list[${i}];
  if (!e) return -1;
  return __wmsCmText(e).length;
})()`;

// v0.9.1 幂等预检：候选元素内容（去空白后）已含目标片段 → 已写过
const cdpfContainsExpr = (i, snippet) => `(function(){
  ${CM6_TEXT_FN}
  var list = [];
  function collect(doc, depth) {
    if (!doc || depth > 4) return;
    try {
      var es = doc.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])");
      for (var k = 0; k < es.length; k++) {
        var e = es[k];
        var r = e.getBoundingClientRect();
        var isField = e.tagName === "TEXTAREA" || e.tagName === "INPUT";
        // 与 CDPF_SNAP 完全一致的过滤条件，保证索引对齐
        if (!(r.width > 100 && r.height > (isField ? 20 : 24))) continue;
        list.push(e);
      }
      var fs = doc.querySelectorAll("iframe");
      for (var j = 0; j < fs.length; j++) {
        try { if (fs[j].contentDocument) collect(fs[j].contentDocument, depth + 1); } catch (e2) {}
      }
    } catch (e3) {}
  }
  collect(document, 0);
  var e = list[${i}];
  if (!e) return false;
  var t = __wmsCmText(e).replace(/\\s+/g, "");
  return t.indexOf(${JSON.stringify(snippet)}) !== -1;
})()`;
async function cdpFillFrames(tabId, kind, payload) {
  const mainTarget = { tabId };
  const held = []; // 本流程 attach 的目标，finally 统一释放
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const evalOn = async (tgt, expr) => {
    const res = await chrome.debugger.sendCommand(tgt, "Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    return res && res.result ? res.result.value : null;
  };
  // 已附加则复用（不动别人的会话），否则新附加并记录到 held
  const usable = async (tgt) => {
    try {
      await chrome.debugger.sendCommand(tgt, "Runtime.evaluate", { expression: "1", returnByValue: true });
      return true;
    } catch (e) {
      try { await chrome.debugger.attach(tgt, "1.3"); held.push(tgt); return true; }
      catch (e2) { return false; }
    }
  };
  const clickOn = async (tgt, x, y) => {
    const o = { x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1 };
    await chrome.debugger.sendCommand(tgt, "Input.dispatchMouseEvent", { type: "mousePressed", ...o });
    await chrome.debugger.sendCommand(tgt, "Input.dispatchMouseEvent", { type: "mouseReleased", ...o });
  };
  const selectAll = async (tgt) => {
    const mods = [
      { modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, // Ctrl+A
      { modifiers: 4, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, // Cmd+A
    ];
    for (const m of mods) {
      await chrome.debugger.sendCommand(tgt, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...m });
      await chrome.debugger.sendCommand(tgt, "Input.dispatchKeyEvent", { type: "keyUp", ...m });
      await sleepMs(150);
    }
  };
  const progress = (m) =>
    chrome.runtime.sendMessage({ type: "progress", stage: "fill", message: m }).catch(() => {});
  // v0.8.1：CDP 兜底成功后，清掉所有 frame 里内容脚本早前弹的错误提示
  //（子 frame 在页签切换前找不到编辑器就先报了「未定位到编辑器」，而内容
  // 随后才由 CDP 写入——旧提示不清理会被误认为「填好了还报错」）
  const clearOverlays = async (frames) => {
    const all = [{ tgt: mainTarget }].concat(frames || []);
    for (const f of all) {
      try {
        await evalOn(f.tgt, `(function(){
          var el = document.getElementById("__wms_overlay__");
          if (el) el.remove();
          return 1;
        })()`);
      } catch (e) {}
    }
  };
  const showOkOverlay = async (msg) => {
    try {
      await evalOn(mainTarget, `(function(){
        var old = document.getElementById("__wms_overlay__");
        if (old) old.remove();
        var d = document.createElement("div");
        d.id = "__wms_overlay__";
        d.style.cssText = "position:fixed;top:20px;right:20px;z-index:2147483647;max-width:380px;background:#166534;color:#fff;padding:14px 18px;border-radius:10px;font-size:14px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,.3);font-family:system-ui";
        d.textContent = "【公众号同步】" + ${JSON.stringify(msg)};
        document.documentElement.appendChild(d);
        setTimeout(function(){ if (d.parentNode) d.parentNode.removeChild(d); }, 12000);
        return true;
      })()`);
    } catch (e) {}
  };
  // 单框填充：幂等预检 → focus 全选（签名比对）→ insertText 替换 → 字数校验
  // v0.9.2：cand 传快照候选对象（含 cls/ph/w/h），聚焦后比对签名——
  // 快照与聚焦之间编辑器重挂载时索引必然漂移，按索引聚焦会打错元素
  //（掘金重挂载常态，实测「有时空白」），不匹配则本轮放弃下轮重扫
  const fillOne = async (tgt, cand, text, minOk) => {
    const i = cand.i;
    // v0.9.1 幂等：已含目标内容 → 跳过写入直接判成功（重挂载 + 多级兜底
    // 时序下多个写入方会各写一次造成内容重复，实测截图内容翻倍）
    const probe = String(text || "").replace(/\s+/g, "").slice(0, 40);
    if (probe && (await evalOn(tgt, cdpfContainsExpr(i, probe)))) {
      const len0 = await evalOn(tgt, cdpfLenExpr(i));
      return { ok: typeof len0 === "number" && len0 >= minOk, len: len0, skipped: true };
    }
    const sig = await evalOn(tgt, cdpfFocusExpr(i));
    if (!cdpfFocused(sig)) return { ok: false, why: "元素已消失" };
    const clsA = String(sig.cls || "").slice(0, 40);
    const clsB = String(cand.cls || "").slice(0, 40);
    if (clsA !== clsB || String(sig.ph || "") !== String(cand.ph || "") ||
        Math.abs(sig.w - cand.w) > 20 || Math.abs(sig.h - cand.h) > 30) {
      return { ok: false, why: "索引漂移（编辑器重挂载），本轮放弃待重扫" };
    }
    await selectAll(tgt);
    await chrome.debugger.sendCommand(tgt, "Input.insertText", { text: String(text || "") });
    await sleepMs(1000);
    const len = await evalOn(tgt, cdpfLenExpr(i));
    return { ok: typeof len === "number" && len >= minOk, len };
  };
  // md → 纯文本（百家号 CDP 路径用，自包含）
  const plainOf = (md) =>
    String(md || "")
      .replace(/```[\w-]*\n([\s\S]*?)```/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^>\s?/gm, "")
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\s*[-*]\s+/gm, "· ")
      .replace(/\n{2,}/g, "\n")
      .trim();

  try {
    if (!(await usable(mainTarget))) return null;
    // 收集「有候选编辑器」的 frame（主页面 + 全部 OOPIF iframe）
    const collect = async () => {
      const list = [{ tgt: mainTarget, label: "主" }];
      try {
        const t = await chrome.debugger.sendCommand(mainTarget, "Target.getTargets", {});
        for (const ti of t.targetInfos || []) {
          if (ti.type === "iframe") list.push({ tgt: { targetId: ti.targetId }, label: (ti.url || "").slice(0, 40) });
        }
      } catch (e) {}
      const out = [];
      for (const it of list) {
        if (!(await usable(it.tgt))) continue;
        const snap = await evalOn(it.tgt, CDPF_SNAP).catch(() => null);
        if (snap && snap.cands && snap.cands.length) out.push({ tgt: it.tgt, label: it.label, snap });
      }
      return out;
    };
    // CSDN 编辑器挑选：排除 AI 聊天框后取面积最大者（跨所有 frame）
    const pickCsdn = (frames) => {
      let best = null;
      for (const f of frames) {
        for (const c of f.snap.cands) {
          if (c.ai) continue;
          if (!best || c.w * c.h > best.c.w * best.c.h) best = { f, c };
        }
      }
      return best;
    };
    // 百家号字段挑选：正文=最大的非 AI contenteditable；标题=placeholder/
    // 类名含「标题/title」的框（input/textarea/contenteditable 皆可——
    // v0.8.1 实测新版 FeEditorApp 的标题是普通输入框）
    const pickBjh = (frames) => {
      let body = null;
      let title = null;
      for (const f of frames) {
        for (const c of f.snap.cands) {
          if (c.ai) continue;
          if (/标题|title/i.test(c.ph + " " + c.cls)) {
            if (!title || c.y < title.y) title = { ...c, f };
            continue;
          }
          if (c.w > 200 && c.h > 20 && (!body || c.w * c.h > body.w * body.h)) body = { ...c, f };
        }
      }
      if (title && body && title.f === body.f && title.i === body.i) title = null;
      return { title, body };
    };

    // v0.8.4：掘金重挂载间隙更长（草稿创建→编辑器重建→自动保存恢复），
    // 多给一轮、每轮歇更久，避免兜底跑完时编辑器还没回来
    for (let round = 0; round < (kind === "juejin" ? 3 : 2); round++) {
      const frames = await collect();
      if (kind === "csdn" || kind === "juejin") {
        const hit = pickCsdn(frames);
        if (hit) {
          progress("CDP 逐框填充：定位到编辑器（" + hit.c.w + "×" + hit.c.h + "），真实键入正文...");
          const text = payload.markdown;
          const minOk = Math.min(50, Math.max(20, Math.floor(text.length / 4)));
          const r1 = await fillOne(hit.f.tgt, hit.c, text, minOk);
          if (r1.ok) {
            await clearOverlays(frames);
            await showOkOverlay(
              (kind === "csdn" ? "CSDN" : "掘金") +
              " 填充成功：正文已用 CDP 真实键入写入编辑器（此前红色提示是重挂载期间的误报，可忽略）"
            );
            return {
              ok: true,
              method: "cdp-frames",
              message: "正文已用 CDP 真实键入写入 " + (kind === "csdn" ? "CSDN" : "掘金") + " 编辑器（Markdown 语法保留）",
            };
          }
        } else if (kind === "csdn" && frames.length && round === 0) {
          // 编辑器不可见 → 可能停在预览页签：找 Markdown 页签真实点击后重扫
          const tabFrame = frames.find((f) => f.snap && f.snap.tab);
          if (tabFrame) {
            progress("CDP 逐框填充：点击 Markdown 页签切换编辑模式...");
            await clickOn(tabFrame.tgt, tabFrame.snap.tab.x, tabFrame.snap.tab.y);
            await sleepMs(2000);
          }
        }
      } else if (kind === "baijiahao") {
        const hit = pickBjh(frames);
        if (hit && (hit.title || hit.body)) {
          const plain = plainOf(payload.markdown);
          let titleOk = false;
          let bodyOk = false;
          if (hit.title) {
            const r1 = await fillOne(hit.title.f.tgt, hit.title, String(payload.title || "").slice(0, 40), 2);
            titleOk = r1.ok;
          }
          if (hit.body) {
            const r2 = await fillOne(hit.body.f.tgt, hit.body, plain, Math.min(50, Math.max(20, Math.floor(plain.length / 4))));
            bodyOk = r2.ok;
          }
          if (bodyOk || titleOk) {
            await clearOverlays(frames);
            await showOkOverlay(
              "百家号填充成功：" + (titleOk ? "标题已写入" : "标题需手动补") +
              "、正文" + (bodyOk ? "已写入（纯文本，图片/排版需手动补）" : "需手动粘贴") +
              "（此前红色提示是误报，可忽略）"
            );
            return {
              ok: true,
              method: "cdp-frames",
              message:
                "CDP 真实键入：" + (titleOk ? "标题已写入" : "标题未写入") +
                "、正文" + (bodyOk ? "已写入（纯文本，图片/排版需手动补）" : "未写入"),
            };
          }
        }
      }
      await sleepMs(kind === "juejin" ? 3000 : 1500); // 编辑器可能仍在渲染，稍候重扫
    }
    return null; // 全部失败 → 保留原剪贴板兜底结果
  } catch (e) {
    return null;
  } finally {
    for (const t of held) {
      try { await chrome.debugger.detach(t); } catch (e) {}
    }
  }
}

// v0.8.4 终判验证：所有填充路径失败后，编辑器可能恰处重挂载间隙（实测掘金：
// 内容脚本 30 余秒跑完判定字数 0，随后草稿自动保存把内容带回新编辑器——
// 「内容填好了还报错」）。等几秒再跨 frame 读实际字数，达标直接改判成功。
// 扫描范围：主文档 + 同源 iframe 递归（contentDocument 可达时）+ OOPIF 独立 target
const CDPF_VERIFY_EXPR = `(function(){
  ${CM6_TEXT_FN}
  var out = 0, where = "", list = [], ifr = [];
  function scan(doc, depth, tag){
    if (!doc || depth > 4) return;
    try {
      var es = doc.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])");
      for (var i = 0; i < es.length; i++){
        var e = es[i];
        var ph = (e.getAttribute && (e.getAttribute("placeholder") || "")) || "";
        var cls = String(e.className || "");
        var t = __wmsCmText(e);
        var r = e.getBoundingClientRect();
        // 诊断清单：所有可见编辑区（标题框也列出并标注，便于人工判读）
        if (r.width > 0 && list.length < 4) {
          var isTitle = (e.tagName === "TEXTAREA" || e.tagName === "INPUT") && /标题|title/i.test(ph + " " + cls);
          list.push((isTitle ? "[标题框]" : "") + e.tagName + "." + cls.slice(0, 24) + "@" + Math.round(r.width) + "x" + Math.round(r.height) + "#" + t.length);
        }
        // 标题框（textarea/input 且 placeholder/类名含标题）不算正文证据
        if ((e.tagName === "TEXTAREA" || e.tagName === "INPUT") && /标题|title/i.test(ph + " " + cls)) continue;
        if (t.length > out){ out = t.length; where = tag + " " + e.tagName + "." + cls.slice(0, 40); }
      }
      var fs = doc.querySelectorAll("iframe");
      for (var j = 0; j < fs.length; j++){
        try {
          if (ifr.length < 3) {
            var s = fs[j].getAttribute("src") || "";
            ifr.push(s ? s.slice(0, 60) : (fs[j].hasAttribute("srcdoc") ? "(srcdoc)" : "(no src)"));
          }
          if (fs[j].contentDocument) scan(fs[j].contentDocument, depth + 1, tag + ">iframe");
        } catch (e2) { /* 跨域 iframe：contentDocument 不可达，仅记录地址 */ }
      }
    } catch (e3) {}
  }
  scan(document, 0, "main");
  return { maxLen: out, where: where, list: list, iframes: ifr };
})()`;

async function cdpVerifyFilled(tabId, minLen, quiet) {
  const mainTarget = { tabId };
  const held = [];
  let lastEvalErr = "";
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  // v0.9.0：evalOn 捕获异常详情（表达式抛错时 res.result.value 为 undefined，
  // 此前静默变 null → 观察恒空 → 诊断只报「不可用」，无从定位）
  const evalOn = async (tgt, expr) => {
    try {
      const res = await chrome.debugger.sendCommand(tgt, "Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
      });
      if (res && res.exceptionDetails) {
        const ed = res.exceptionDetails;
        lastEvalErr = String((ed.exception && ed.exception.description) || ed.text || "表达式异常").slice(0, 150);
        return null;
      }
      // v0.9.1：无返回值也自报——不再静默变 null 导致诊断只剩「不可用」
      if (!res || !res.result || res.result.value === undefined) {
        if (!lastEvalErr) lastEvalErr = "表达式无返回值（result.type=" + (res && res.result ? res.result.type : "无result") + "）";
        return null;
      }
      return res.result.value;
    } catch (e) {
      lastEvalErr = String((e && e.message) || e).slice(0, 150);
      return null;
    }
  };
  const usable = async (tgt) => {
    try {
      await chrome.debugger.sendCommand(tgt, "Runtime.evaluate", { expression: "1", returnByValue: true });
      return true;
    } catch (e) {
      try { await chrome.debugger.attach(tgt, "1.3"); held.push(tgt); return true; }
      catch (e2) { return false; }
    }
  };
  const targets = async () => {
    const list = [mainTarget];
    try {
      const t = await chrome.debugger.sendCommand(mainTarget, "Target.getTargets", {});
      for (const ti of t.targetInfos || []) {
        if (ti.type === "iframe") list.push({ targetId: ti.targetId });
      }
    } catch (e) {}
    return list;
  };
  const clearAll = async () => {
    for (const tgt of await targets()) {
      try {
        await evalOn(tgt, `(function(){ var el = document.getElementById("__wms_overlay__"); if (el) el.remove(); return 1; })()`);
      } catch (e) {}
    }
  };
  const showOk = async (msg) => {
    try {
      await evalOn(mainTarget, `(function(){
        var old = document.getElementById("__wms_overlay__");
        if (old) old.remove();
        var d = document.createElement("div");
        d.id = "__wms_overlay__";
        d.style.cssText = "position:fixed;top:20px;right:20px;z-index:2147483647;max-width:380px;background:#166534;color:#fff;padding:14px 18px;border-radius:10px;font-size:14px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,.3);font-family:system-ui";
        d.textContent = "【公众号同步】" + ${JSON.stringify(msg)};
        document.documentElement.appendChild(d);
        setTimeout(function(){ if (d.parentNode) d.parentNode.removeChild(d); }, 12000);
        return true;
      })()`);
    } catch (e) {}
  };
  try {
    // v0.8.8：附加失败重试一次并自报原因——此前附加失败静默返回 null，
    // 终判复核的追加诊断凭空消失（实测截图），无从判断页面真实状态
    if (!(await usable(mainTarget))) {
      await sleepMs(1500);
      if (!(await usable(mainTarget))) {
        return { error: "无法附加调试器（可能开发者工具占用/其他扩展调试冲突）" };
      }
    }
    // 最多 4 次、每次间隔 4 秒：给「重挂载 + 草稿自动保存恢复」留足时间
    let observed = null;
    for (let i = 0; i < 4; i++) {
      if (i > 0) await sleepMs(4000);
      let best = null;
      for (const tgt of await targets()) {
        if (!(await usable(tgt))) continue;
        const v = await evalOn(tgt, CDPF_VERIFY_EXPR).catch(() => null);
        if (v && v.maxLen > (best ? best.maxLen : 0)) best = v;
      }
      if (best && (!observed || best.maxLen > observed.maxLen)) observed = best;
      if (best && best.maxLen >= minLen) {
        await clearAll();
        // quiet=true（假成功复查用）：不弹「此前失败提示是误报」——该场景没有失败提示
        if (!quiet) await showOk("填充成功：此前失败提示是编辑器重挂载期间的误报，内容已确认写入（字数 " + best.maxLen + "）");
        return best;
      }
    }
    // 未达标也返回最后一次观察结果（调用方写进诊断：是真没写入还是误报）；
    // 全程无观察时带回 evalOn 的异常详情，不再只报「不可用」
    return observed || (lastEvalErr ? { error: "复核表达式执行失败: " + lastEvalErr } : null);
  } catch (e) {
    return { error: String((e && e.message) || e) };
  } finally {
    for (const t of held) {
      try { await chrome.debugger.detach(t); } catch (e) {}
    }
  }
}

// v0.8.1 静默标记：csdn/baijiahao 内容脚本填充失败时不弹错（后台还有
// 主世界/CDP 逐框兜底），由 publishToPlatform 按最终结果统一提示
async function markQuietFallback(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => { try { window.__wms_quietFallback = true; } catch (e) {} },
      world: "ISOLATED",
    });
  } catch (e) {}
}

async function publishToPlatform(platformId, payload) {
  const platform = PLATFORMS[platformId];
  if (!platform) return { ok: false, message: "未知平台" };
  // 抖音需要前台页签：视频录制依赖计时器，后台页签会被 Chrome 节流
  const tab = await chrome.tabs.create({
    url: platform.editorUrl,
    active: platformId === "douyin",
  });
  try {
    await waitForTab(tab.id, 30000);
    await new Promise((r) => setTimeout(r, 3000)); // SPA 渲染余量
    await injectAdapter(tab.id);
    if (platformId === "csdn" || platformId === "baijiahao" || platformId === "juejin") {
      await markQuietFallback(tab.id);
    }
    let r = await runFillOn(tab.id, platformId, payload);
    // 兜底：ISOLATED world 填充失败时，用 chrome.debugger 在主世界重试
    if ((!r || !r.ok || r.method === "clipboard") && MW_FILLERS[platformId]) {
      chrome.runtime
        .sendMessage({ type: "progress", stage: "fill", message: "常规填充未生效，自动改用主世界填充..." })
        .catch(() => {});
      const mw = await fillInMainWorld(tab.id, MW_FILLERS[platformId], payload);
      if (mw) r = mw;
    }
    // v0.9.3 掘金「假成功」复查（实测截图：保存成功但正文空白）：内容脚本/
    // 主世界判定成功后，编辑器仍可能在盯梢窗口之外重挂载清空——成功判定会
    // 跳过全部后续兜底，空白就漏网了。等 3 秒跨 frame 复查内容还在才放行，
    // 不在则降级为失败，落入下面的 CDP 逐框 + 终判验证兜底
    if (platformId === "juejin" && r && r.ok) {
      const minLen = Math.min(50, Math.max(20, Math.floor(String((payload && payload.markdown) || "").length / 4)));
      await new Promise((res) => setTimeout(res, 3000));
      const v = await cdpVerifyFilled(tab.id, minLen, true);
      if (!(v && v.maxLen >= minLen)) {
        r = {
          ok: false,
          method: "clipboard",
          message: (r.message || "已判定成功") + "｜成功判定 3 秒后复查内容不在编辑器中（重挂载清空），自动重试",
        };
      }
    }
    // v0.8.0 CSDN/百家号终极兜底：编辑器在跨域 iframe 或对合成事件免疫的
    // 主世界 contenteditable 里，ISOLATED 内容脚本与主世界 MW 兜底都可能
    // 失效（实测正文/标题空白）——CDP 逐 frame attach 后真实键入
    if ((!r || !r.ok || r.method === "clipboard") && (platformId === "csdn" || platformId === "baijiahao" || platformId === "juejin")) {
      chrome.runtime
        .sendMessage({ type: "progress", stage: "fill", message: "常规填充未生效，改用 CDP 逐框真实键入..." })
        .catch(() => {});
      const cf = await cdpFillFrames(tab.id, platformId, payload);
      if (cf) r = cf;
    }
    // v0.8.4 终判验证（掘金/CSDN）：全部路径失败后，编辑器可能恰处重挂载
    // 间隙——内容脚本按过期快照判字数 0（实测截图：内容随后由草稿自动
    // 保存带回新编辑器，造成「内容填好了还报错」）。等几秒跨 frame 读
    // 实际字数，达标改判成功并弹绿色提示，不再误报失败
    if ((!r || !r.ok || r.method === "clipboard") && (platformId === "juejin" || platformId === "csdn")) {
      const minLen = Math.min(50, Math.max(20, Math.floor(String((payload && payload.markdown) || "").length / 4)));
      const v = await cdpVerifyFilled(tab.id, minLen);
      if (v && v.maxLen >= minLen) {
        r = {
          ok: true,
          method: "remount-verify",
          message: "内容已确认写入编辑器（重挂载恢复，字数 " + v.maxLen + "）",
        };
      } else if (r && r.message) {
        // 未达标：把终判观察完整写进最终消息——「真没写入」有据可查，
        // 编辑区清单 + iframe 地址足以判断是找不到框还是写入被忽略
        let diag = "终判复核：";
        if (!v) diag += "不可用";
        else if (v.error) diag += "异常（" + v.error + "）";
        else {
          diag += "最大字数 " + (v.maxLen || 0) + (v.where ? "（位于 " + v.where + "）" : "");
          diag += v.list && v.list.length ? "；编辑区[" + v.list.join(" / ") + "]" : "；未见任何可见编辑区";
          if (v.iframes && v.iframes.length) diag += "；iframe[" + v.iframes.join(" | ") + "]";
        }
        r.message += "｜" + diag;
      }
    }
    // 头条标题最终兜底：无论前面哪条路径，只要标题框还是空的，
    // 就用 CDP Input.insertText 真实键入（textarea 对 JS 赋值/execCommand 不响应）
    if (platformId === "toutiao") {
      const titleOk = await cdpTypeTitle(tab.id, payload.title);
      if (r) {
        r.message =
          (titleOk ? "标题已写入" : "标题未写入，需手动补（2~30字）") +
          "；" +
          (r.message || "");
      }
    }
    // 抖音描述最终兜底：抖音 AI 会把描述改写成全文（1000/1000 超限），
    // 内容脚本的修复被编辑器框架忽略——用 CDP 真实输入替换为精简文案
    if (platformId === "douyin" && r && r.caption) {
      const fix = await cdpFixDouyinDesc(tab.id, r.caption);
      if (r.message) r.message = `描述检查：${fix.reason}；` + r.message;
    }
    // 抖音自主声明：填充结束后弹窗往往还开着——后台 CDP 选「个人观点
    // 或见解」并点确定关闭，验证弹窗真的关掉才报成功
    if (platformId === "douyin" && r && r.ok) {
      const decl = await cdpFixDeclaration(tab.id);
      if (r.message) r.message = `自主声明：${decl.note}；` + r.message;
    }
    // v0.8.1 静默模式下最终仍失败（clipboard）→ 主 frame 补弹最终提示
    if (r && r.method === "clipboard" && (platformId === "csdn" || platformId === "baijiahao" || platformId === "juejin")) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (m) => { try { window.WMS && window.WMS.showOverlay(m, 15000); } catch (e) {} },
          args: [String((r && r.message) || "填充失败，内容已复制，请手动粘贴")],
          world: "ISOLATED",
        });
      } catch (e) {}
    }
    return r || { ok: false, message: "适配器无返回" };
  } catch (e) {
    return { ok: false, message: "注入失败（可能未登录或页面禁止脚本注入）：" + e.message };
  }
}

async function handlePublish(payload, platformIds) {
  // 1. 图片转存
  const withLocalImages = await localizeImages(payload, (stage, msg) => {
    chrome.runtime.sendMessage({ type: "progress", stage, message: msg }).catch(() => {});
  });

  // 2. 逐平台发布
  const results = {};
  for (const pid of platformIds) {
    chrome.runtime
      .sendMessage({ type: "progress", stage: pid, message: "发布中..." })
      .catch(() => {});
    const r = await publishToPlatform(pid, withLocalImages);
    results[pid] = r;
    chrome.runtime
      .sendMessage({ type: "progress", stage: pid, message: r.message, done: true, ok: r.ok })
      .catch(() => {});
  }
  chrome.runtime.sendMessage({ type: "publishDone", results }).catch(() => {});
}

// ---------- CDP 真实鼠标点击（通用兜底） ----------
// 抖音部分弹窗控件（自主声明单选等）会忽略内容脚本的合成事件
// （isTrusted=false）——用 CDP Input.dispatchMouseEvent 走真实输入管线，
// 页面无法区分与真人操作的区别
async function cdpClickAt(tabId, x, y) {
  const target = { tabId };
  let attached = false;
  try {
    // 已附加（如其他 CDP 流程持有）则直接复用，否则新附加并在用完释放
    try {
      await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
        expression: "1",
        returnByValue: true,
      });
    } catch (e) {
      await chrome.debugger.attach(target, "1.3");
      attached = true;
    }
    const opts = { x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1 };
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...opts,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...opts,
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (attached) {
      try { await chrome.debugger.detach(target); } catch (e) {}
    }
  }
}

// ---------- Offscreen 离屏文档：视频合成引擎 ----------
// 扩展页面豁免浏览器自动播放策略，AudioContext 可无手势运行——
// ---------- CDP 正文填充兜底（CSDN 等） ----------
// 实测：CSDN 新编辑器会忽略内容脚本的合成 paste/execCommand（isTrusted=false），
// 导致正文空白。改用 CDP 真实输入：真实鼠标点击聚焦 → 全选 → Input.insertText，
// 走浏览器真实输入管线，编辑器无法区分于人工操作。
async function cdpFillBody(tabId, x, y, text, noClick) {
  const target = { tabId };
  let attached = false;
  const key = (type, opts) =>
    chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type, ...opts });
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    // 真实点击编辑器位置聚焦（noClick 模式跳过：子 frame/跨域 iframe 的
    // rect 与主页面视口有偏移，坐标点击会点错位置；依赖内容脚本已 focus）
    if (!noClick) {
      const mOpts = { x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1 };
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", ...mOpts });
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", ...mOpts });
      await new Promise((r) => setTimeout(r, 500));
    }
    // 全选（Windows: Ctrl+A，macOS: Cmd+A），后续 insertText 会替换选中内容
    const mods = [
      { modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, // Ctrl+A
      { modifiers: 4, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, // Cmd+A
    ];
    for (const m of mods) {
      await key("rawKeyDown", m);
      await key("keyUp", m);
      await new Promise((r) => setTimeout(r, 150));
    }
    await chrome.debugger.sendCommand(target, "Input.insertText", { text: String(text || "") });
    await new Promise((r) => setTimeout(r, 800));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (attached) {
      try { await chrome.debugger.detach(target); } catch (e) {}
    }
  }
}

// 背景音乐合成、画面绘制、MediaRecorder 全部在离屏文档中执行
const OFFSCREEN_URL = "offscreen-video.html";

async function ensureOffscreen() {
  const ctxs = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (ctxs && ctxs.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["AUDIO_PLAYBACK"],
    justification: "合成抖音短视频背景音乐（扩展页面豁免自动播放策略）",
  });
}

function recordVideoOffscreen(images, secPerImage) {
  return new Promise(async (resolve) => {
    try {
      await ensureOffscreen();
      chrome.runtime.sendMessage({ type: "record-video", images, secPerImage }, (r) => {
        void chrome.runtime.lastError;
        resolve(r || { ok: false, error: "离屏文档无响应" });
      });
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "publish") {
    handlePublish(msg.payload, msg.platforms);
    sendResponse({ started: true });
  }
  if (msg.type === "record-video-request") {
    recordVideoOffscreen(msg.images, msg.secPerImage).then((r) => sendResponse(r));
    return true; // 异步响应
  }
  if (msg.type === "close-offscreen") {
    chrome.offscreen.closeDocument().catch(() => {});
    sendResponse({ ok: true });
  }
  if (msg.type === "cdp-click" && sender.tab) {
    cdpClickAt(sender.tab.id, msg.x, msg.y).then((r) => sendResponse(r));
    return true; // 异步响应
  }
  if (msg.type === "cdp-fill-text" && sender.tab) {
    cdpFillBody(sender.tab.id, msg.x, msg.y, msg.text, msg.noClick).then((r) => sendResponse(r));
    return true; // 异步响应
  }
  return false;
});
