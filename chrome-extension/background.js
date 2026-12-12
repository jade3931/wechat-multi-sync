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
    return (await runFillOn(tab.id, platformId, payload)) || { ok: false, message: "适配器无返回" };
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
