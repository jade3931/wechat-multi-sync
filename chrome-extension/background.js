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
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, // 编辑器可能渲染在 iframe 里
    files: ["content/platform-adapter.js"],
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
    // 标题：textarea（React 受控），用原生 setter 赋值 + input 事件
    const ta =
      document.querySelector('textarea[placeholder*="文章标题"]') ||
      document.querySelector('textarea[placeholder*="标题"]');
    if (ta) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, String(p.title || "").slice(0, 30));
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(400);
    }
    // 正文：页面上最大的 contenteditable（等待 SPA 渲染）
    let body = null;
    for (let i = 0; i < 20 && !body; i++) {
      const eds = Array.from(document.querySelectorAll("[contenteditable='true']")).filter((e) => {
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
    return { ok: false, message: `主世界：填充失败（正文仅 ${len()} 字，标题${ta && ta.value ? "已写入" : "未写入"}）` };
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
      const eds = Array.from(document.querySelectorAll("[contenteditable='true']")).filter((e) => {
        const r = e.getBoundingClientRect();
        if (r.width <= 200 || r.height <= 40) return false;
        const panel = e.closest("[class*='assistant'], [class*='helper'], [class*='panel']");
        return !/assistant|助手|ai-creator/i.test(String(e.className) + " " + ((panel && panel.className) || ""));
      });
      if (eds.length) {
        const ph = (e) => e.getAttribute("data-placeholder") || e.getAttribute("placeholder") || "";
        title = eds.find((e) => ph(e).includes("标题")) || eds[0];
        const tr = title.getBoundingClientRect();
        body =
          eds
            .filter((e) => e !== title && e.getBoundingClientRect().top >= tr.top + 20)
            .sort((a, b) => {
              const ra = a.getBoundingClientRect();
              const rb = b.getBoundingClientRect();
              return rb.width * rb.height - ra.width * ra.height;
            })[0] || null;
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
    // 标题：全选替换
    caret(title);
    document.execCommand("insertText", false, String(p.title || "").slice(0, 40));
    await sleep(300);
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
    const titleLen = (title.textContent || "").trim().length;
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

const MW_FILLERS = { toutiao: mwFillToutiao, baijiahao: mwFillBaijiahao };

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

// 等待出现一个新页签（微博头条文章会开新页签）
function waitForNewTab(pred, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(async () => {
      const tabs = await chrome.tabs.query({});
      const hit = tabs.find(pred);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      } else if (Date.now() - t0 > (timeoutMs || 15000)) {
        clearInterval(timer);
        resolve(null);
      }
    }, 800);
  });
}

// 微博：直连头条文章编辑器（card.weibo.com），失败再退回「首页点入口」老流程
async function publishWeibo(payload) {
  const tab = await chrome.tabs.create({
    url: "https://card.weibo.com/article/h5/editor#/",
    active: false,
  });
  await waitForTab(tab.id, 30000);
  await new Promise((r) => setTimeout(r, 3000));
  await injectAdapter(tab.id);
  const r1 = await runFillOn(tab.id, "weibo", payload, 2);
  if (r1 && r1.ok && r1.method !== "clipboard") return r1; // 直连成功

  // 兜底：打开 weibo.com 首页点「头条文章」（开新页签）→ 捕获新页签填充
  const home = await chrome.tabs.create({ url: "https://weibo.com", active: false });
  await waitForTab(home.id, 30000);
  await new Promise((r) => setTimeout(r, 4000));
  await injectAdapter(home.id);
  const r2 = await runFillOn(home.id, "weibo", payload, 1);
  if (r2 && r2.method === "clipboard") return r2; // 找不到入口，已降级

  const newTab = await waitForNewTab(
    (t) =>
      t.id !== home.id &&
      t.id !== tab.id &&
      t.url &&
      /weibo\.com\/(ttarticle|p\/ttarticle|article)|card\.weibo\.com/.test(t.url),
    15000
  );
  if (!newTab) {
    return {
      ok: true,
      method: "clipboard",
      message: "未检测到头条文章编辑器页签，内容已复制到剪贴板，请手动粘贴发布",
    };
  }
  await waitForTab(newTab.id, 30000);
  await new Promise((r) => setTimeout(r, 3000));
  await injectAdapter(newTab.id);
  return await runFillOn(newTab.id, "weibo", payload, 2);
}

async function publishToPlatform(platformId, payload) {
  const platform = PLATFORMS[platformId];
  if (!platform) return { ok: false, message: "未知平台" };
  if (platformId === "weibo") return publishWeibo(payload);
  // 抖音需要前台页签：视频录制依赖计时器，后台页签会被 Chrome 节流
  const tab = await chrome.tabs.create({
    url: platform.editorUrl,
    active: platformId === "douyin",
  });
  try {
    await waitForTab(tab.id, 30000);
    await new Promise((r) => setTimeout(r, 3000)); // SPA 渲染余量
    await injectAdapter(tab.id);
    let r = await runFillOn(tab.id, platformId, payload);
    // 兜底：ISOLATED world 填充失败时，用 chrome.debugger 在主世界重试
    if ((!r || !r.ok || r.method === "clipboard") && MW_FILLERS[platformId]) {
      chrome.runtime
        .sendMessage({ type: "progress", stage: "fill", message: "常规填充未生效，自动改用主世界填充..." })
        .catch(() => {});
      const mw = await fillInMainWorld(tab.id, MW_FILLERS[platformId], payload);
      if (mw) return mw;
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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "publish") {
    handlePublish(msg.payload, msg.platforms);
    sendResponse({ started: true });
  }
  return false;
});
