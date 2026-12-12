// popup.js — 提取当前公众号文章 + 选择平台 + 触发发布

let extracted = null;

const el = (id) => document.getElementById(id);
const statusEl = el("extract-status");
const infoEl = el("article-info");
const logArea = el("log-area");
const logEl = el("log");
const publishBtn = el("publish-btn");

// ---------- 平台列表 ----------
function renderPlatforms() {
  const list = el("platform-list");
  list.innerHTML = "";
  Object.entries(PLATFORMS).forEach(([id, p]) => {
    const item = document.createElement("label");
    item.className = "plat-item";
    item.innerHTML = `
      <input type="checkbox" value="${id}" checked />
      <span class="plat-name">${p.name}</span>
      <span class="plat-note">${p.notes}</span>
    `;
    list.appendChild(item);
  });
  list.addEventListener("change", updatePublishState);
}

function selectedPlatforms() {
  return Array.from(document.querySelectorAll("#platform-list input:checked")).map(
    (i) => i.value
  );
}

function updatePublishState() {
  publishBtn.disabled = !(extracted && extracted.ok && selectedPlatforms().length > 0);
}

// ---------- 提取 ----------
async function tryExtract() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !tab.url.includes("mp.weixin.qq.com")) {
    statusEl.textContent = "请先打开一篇微信公众号文章（mp.weixin.qq.com），再点击本插件";
    statusEl.className = "status error";
    return;
  }
  statusEl.textContent = "正在提取文章...";
  try {
    // 注入转换器 + 提取器（同一隔离世界）
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["lib/converter.js", "content/wechat-extractor.js"],
      world: "ISOLATED",
    });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.__wms_extractArticle(),
      world: "ISOLATED",
    });
    const r = results && results[0] && results[0].result;
    if (!r || !r.ok) {
      statusEl.textContent = (r && r.error) || "提取失败";
      statusEl.className = "status error";
      return;
    }
    extracted = r;
    statusEl.textContent = "提取成功";
    statusEl.className = "status ok";
    el("a-title").textContent = "《" + r.title + "》";
    el("a-meta").textContent = `作者：${r.author || "未知"}　图片：${r.images.length} 张　字数：约 ${r.markdown.replace(/\s/g, "").length}`;
    infoEl.classList.remove("hidden");
    updatePublishState();
  } catch (e) {
    statusEl.textContent = "提取出错：" + e.message;
    statusEl.className = "status error";
  }
}

// ---------- 发布 ----------
function addLog(platformId, message, cls) {
  logArea.classList.remove("hidden");
  const line = document.createElement("div");
  line.className = "log-line " + (cls || "run");
  const tag = (PLATFORMS[platformId] && PLATFORMS[platformId].name) || "进度";
  line.innerHTML = `<span class="tag">${tag}</span><span class="msg">${message}</span>`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

async function publish() {
  if (!extracted || !extracted.ok) return;
  const platforms = selectedPlatforms();
  if (!platforms.length) return;
  publishBtn.disabled = true;
  logEl.innerHTML = "";

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "progress") {
      if (msg.stage === "images") addLog("weibo", msg.message, "run"); // 顶部一行进度，借用标签行
      else addLog(msg.stage, msg.message, msg.done ? (msg.ok ? "ok" : "fail") : "run");
    }
    if (msg.type === "publishDone") {
      const fails = Object.values(msg.results).filter((r) => !r.ok).length;
      addLog("all", fails ? `完成，${fails} 个平台需手动处理` : "全部完成！", fails ? "fail" : "ok");
      publishBtn.disabled = false;
    }
  });

  chrome.runtime.sendMessage(
    { type: "publish", payload: extracted, platforms },
    () => void chrome.runtime.lastError
  );
}

// ---------- 初始化 ----------
renderPlatforms();
el("check-all").addEventListener("change", (e) => {
  document.querySelectorAll("#platform-list input").forEach((i) => (i.checked = e.target.checked));
  updatePublishState();
});
publishBtn.addEventListener("click", publish);
tryExtract();
