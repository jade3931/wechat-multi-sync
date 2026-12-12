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

  return {
    ...payload,
    markdown: replacer(payload.markdown),
    html: replacer(payload.html),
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

async function publishToPlatform(platformId, payload) {
  const platform = PLATFORMS[platformId];
  if (!platform) return { ok: false, message: "未知平台" };
  const tab = await chrome.tabs.create({ url: platform.editorUrl, active: false });
  try {
    await waitForTab(tab.id, 30000);
    await new Promise((r) => setTimeout(r, 2500)); // SPA 渲染余量
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content/platform-adapter.js"],
    });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (id, p) => window.__wms_runFill(id, p, 6),
      args: [platformId, payload],
      world: "ISOLATED",
    });
    const r = results && results[0] && results[0].result;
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
