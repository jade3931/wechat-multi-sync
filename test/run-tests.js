// 自动化测试：v0.7.1 起，每次推送前必须全部通过
// 用法：node test/run-tests.js
// 1) 语法检查（node --check 由外层脚本做，这里做更深的）
// 2) 平台模块加载 + 注册表完整性
// 3) 标识符解析审计：抓「调用了不存在的 helper」这类运行时才炸的隐患
// 4) 调度冒烟测试：用桩 DOM 跑通 runFill 全链路（8 平台）
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const ROOT = path.join(__dirname, "..", "chrome-extension");
let failures = 0;
const ok = (name) => console.log("  ✓ " + name);
const bad = (name, detail) => { failures++; console.log("  ✗ " + name + (detail ? " — " + detail : "")); };

// ---------- 浏览器全局白名单（with() 未命中 WMS 时会落到这些，合法） ----------
const BROWSER_GLOBALS = new Set([
  "window", "document", "chrome", "console", "Math", "JSON", "Date", "Array", "Object",
  "String", "Number", "Boolean", "Promise", "Error", "RegExp", "Set", "Map", "WeakMap",
  "Symbol", "Proxy", "Reflect", "fetch", "FormData", "Blob", "File", "FileReader",
  "DOMParser", "XMLSerializer", "DataTransfer", "DataTransferItem", "InputEvent",
  "MouseEvent", "Event", "CustomEvent", "KeyboardEvent", "ClipboardEvent", "PointerEvent",
  "WheelEvent", "MutationObserver", "IntersectionObserver", "ResizeObserver",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout",
  "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "location", "navigator",
  "localStorage", "sessionStorage", "URL", "URLSearchParams", "TextEncoder", "TextDecoder",
  "btoa", "atob", "crypto", "alert", "confirm", "prompt", "undefined", "NaN", "Infinity",
  "arguments", "top", "self", "frames", "parent", "screen", "history", "Image", "Option",
  "XMLHttpRequest", "WebSocket", "Worker", "AudioContext", "Audio", "Video", "Canvas",
  "OffscreenCanvas", "createImageBitmap", "AbortController", "performance", "structuredClone",
  "Intl", "isNaN", "parseInt", "parseFloat", "encodeURIComponent", "decodeURIComponent",
  "encodeURI", "decodeURI", "globalThis", "Function", "EvalError", "TypeError", "RangeError",
  "URIError", "SyntaxError", "BigInt", "Number", "MediaRecorder", "MediaStream",
  "MediaStreamTrackGenerator", "AudioBufferSourceNode", "CanvasRenderingContext2D",
  "HTMLCanvasElement", "HTMLImageElement", "ImageBitmap", "WebSocket", "Notification",
  "screen", "visualViewport", "caches", "indexedDB", "matchMedia", "scrollTo", "scrollBy",
  "getSelection", "open", "close", "postMessage", "addEventListener", "removeEventListener",
  "dispatchEvent", "innerWidth", "innerHeight", "devicePixelRatio", "origin", "name",
  "status", "customElements", "trustedTypes", "onmessage", "SharedArrayBuffer", "Atomics",
  "WebAssembly", "queueMicrotask", "requestIdleCallback", "reportError", "crossOriginIsolated",
  "isSecureContext", "chrome", "browser", "Text", "Element", "Node", "HTMLElement",
  "HTMLInputElement", "HTMLTextAreaElement", "HTMLDivElement", "CSS", "Range", "Selection",
  "NodeFilter", "TreeWalker", "NodeIterator", "XPathResult", "DOMException", "EventTarget",
]);

const RESERVED = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
  "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield", "let", "static", "await",
  "async", "of", "get", "set",
]);

console.log("\n[1] 平台模块加载与注册表完整性");
const stubEl = () => ({
  style: {},
  remove() {},
  appendChild() {},
  set textContent(v) {},
  get textContent() { return ""; },
});
const stubDoc = {
  getElementById: () => null,
  createElement: stubEl,
  documentElement: { appendChild() {} },
  body: { appendChild() {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  createTreeWalker: () => ({ nextNode: () => null }),
  execCommand: () => false,
};
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  document: stubDoc,
  location: { href: "https://example.com/" },
  navigator: {},
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.top = sandbox; // runFill 的主 frame 门禁
sandbox.parent = sandbox;
sandbox.frames = sandbox;
sandbox.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
vm.createContext(sandbox);
const adapterSrc = fs.readFileSync(path.join(ROOT, "content/platform-adapter.js"), "utf8");
vm.runInContext(adapterSrc + "\n;__loaded = true;", sandbox, { filename: "platform-adapter.js" });
const WMS = sandbox.window.WMS;
const WMS_NAMES = new Set(Object.getOwnPropertyNames(WMS || {}));
if (WMS && WMS_NAMES.size >= 30) ok("window.WMS 公共库已注入（" + WMS_NAMES.size + " 个工具）");
else bad("window.WMS 缺失", WMS_NAMES.size + " 个工具");

const platformFiles = fs.readdirSync(path.join(ROOT, "content/platforms")).filter((f) => f.endsWith(".js"));
const EXPECT = ["csdn", "juejin", "jianshu", "zhihu", "toutiao", "baijiahao", "xiaohongshu", "douyin"];
const registered = [];
for (const f of platformFiles) {
  const src = fs.readFileSync(path.join(ROOT, "content/platforms", f), "utf8");
  try {
    vm.runInContext(src, sandbox, { filename: f });
    ok("加载 " + f);
  } catch (e) {
    bad("加载 " + f, e.message);
    continue;
  }
  const id = f.replace(".js", "");
  const mod = sandbox.window.WMS_PLATFORMS && sandbox.window.WMS_PLATFORMS[id];
  if (mod && typeof mod.fill === "function" && mod.version) {
    registered.push(id);
  } else {
    bad(id + " 注册不完整", mod ? "缺 fill/version" : "未注册");
  }
}
if (EXPECT.every((x) => registered.includes(x)) && registered.length === 8)
  ok("平台对象表完整：" + registered.join(", "));
else bad("平台对象表不完整", "期望 8 个，实际 " + registered.join(", "));

console.log("\n[2] 标识符解析审计（抓运行时 ReferenceError）");
for (const f of platformFiles) {
  const src = fs.readFileSync(path.join(ROOT, "content/platforms", f), "utf8");
  const id = f.replace(".js", "");
  const mod = sandbox.window.WMS_PLATFORMS[id];
  const body = mod.fill.toString();
  // 去掉注释、字符串、正则字面量、属性访问后再收集标识符
  const stripped = body
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(['"`])(?:\\.|(?!\1)[\s\S])*\1/g, "S")
    // 正则字面量（简单启发：/.../flags，不含换行；除法 a/b/c 少见且分行）
    .replace(/\/(?:\\.|[^/\\\n])+\/[gimsuyvd]{0,3}/g, "R")
    .replace(/\.\s*([A-Za-z_$][\w$]*)/g, ".P")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "N");
  // 占位符本身不是标识符
  const PLACEHOLDERS = new Set(["P", "S", "N", "R"]);
  // 收集本文件声明过的名字（var/let/const 多变量、function/参数/catch、for-of、解构）
  const declared = new Set();
  for (const m of stripped.matchAll(/\b(?:var|let|const)\s+([^;\n]+)/g)) {
    m[1].split(",").forEach((chunk) => {
      const name = chunk.trim().match(/^[A-Za-z_$][\w$]*/);
      if (name) declared.add(name[0]);
      // 解构声明 const { a, b: c } = ...
      const brace = chunk.match(/\{([^}]*)\}/);
      if (brace) brace[1].split(",").forEach((a) => {
        const n = a.trim().split(":").pop().replace(/=.*/, "").trim();
        if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
      });
    });
  }
  for (const m of stripped.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of stripped.matchAll(/\b(?:function|catch)\s*\(([^)]*)\)/g))
    m[1].split(",").forEach((a) => declared.add(a.trim().replace(/=.*/, "").trim()));
  for (const m of stripped.matchAll(/\(\s*([A-Za-z_$][\w$]*)\s*(?:,[^)]*)?\)\s*=>/g))
    m[1].split(",").forEach((a) => declared.add(a.trim()));
  for (const m of stripped.matchAll(/\(\s*([A-Za-z_$][\w$]*)\s*,/g)) declared.add(m[1]);
  for (const m of stripped.matchAll(/,\s*([A-Za-z_$][\w$]*)\s*\)\s*=>/g)) declared.add(m[1]);
  for (const m of stripped.matchAll(/\(\s*([A-Za-z_$][\w$]*)\s*\)\s*=>/g)) declared.add(m[1]);
  // for-of / for-in / for(;;) 变量
  for (const m of stripped.matchAll(/\bfor\s*\(\s*(?:const|let|var)?\s*([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  // 多变量 for 头：for (let i = 0, j = 1; ...)
  for (const m of stripped.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([^;]+)/g)) {
    m[1].split(",").forEach((chunk) => {
      const name = chunk.trim().match(/^[A-Za-z_$][\w$]*/);
      if (name) declared.add(name[0]);
    });
  }
  // 对象键（后跟冒号）与标签
  const candidates = new Set();
  for (const m of stripped.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
    const name = m[1];
    if (PLACEHOLDERS.has(name)) continue;
    if (RESERVED.has(name) || BROWSER_GLOBALS.has(name) || declared.has(name)) continue;
    if (WMS_NAMES.has(name)) continue;
    // 后跟冒号 → 对象键或三元标签，跳过
    const after = stripped.slice(m.index + name.length).match(/^\s*:/);
    if (after) continue;
    candidates.add(name);
  }
  if (candidates.size === 0) ok(id + "：所有标识符可解析");
  else bad(id + " 存在未解析标识符（运行时会 ReferenceError）", [...candidates].join(", "));
}

console.log("\n[3] runFill 调度冒烟测试（桩 DOM，8 平台全链路）");
const smokeCalls = [];
// 给每个平台注入 mock fill，验证 runFill 查表分发 + 版本号前缀 + 降级路径
for (const id of registered) {
  sandbox.window.WMS_PLATFORMS[id].fill = async () => ({ ok: true, method: "mock-" + id, message: "mock" });
}
(async () => {
  for (const id of registered) {
    try {
      const r = await sandbox.window.__wms_runFill(id, { title: "T", markdown: "# T", html: "<p>T</p>" }, 1, null);
      if (r && r.ok && String(r.message).includes("[v") && String(r.message).includes("/p"))
        ok(id + " 分发成功 + 版本前缀正常（" + r.method + "）");
      else bad(id + " 分发结果异常", JSON.stringify(r).slice(0, 120));
    } catch (e) {
      bad(id + " 分发抛错", e.message);
    }
  }
  // 未知平台应安全降级（显式报错或剪贴板兜底，绝不能抛异常）
  try {
    const r = await sandbox.window.__wms_runFill("notexist", { title: "T", markdown: "x", html: "x" }, 1, null);
    if (r && r.message && (String(r.message).includes("不存在") || String(r.message).includes("复制")))
      ok("未知平台安全降级（" + r.message.slice(0, 30) + "）");
    else bad("未知平台降级异常", JSON.stringify(r).slice(0, 120));
  } catch (e) {
    bad("未知平台分发抛错", e.message);
  }

  console.log("\n[4] 关键 helper 存在性（历史上真实踩过的坑）");
  const mustHave = ["say", "sleep", "q", "qVisible", "waitFor", "pasteData", "insertPlainText",
    "cdpFillElement", "cdpClickEl", "pickMainEditor", "uploadImages", "generateCoverImage", "clipboardFallback", "overlayLog",
    "buildXhsCaption", "setTitle", "fillCodeEditor", "fillRichEditor"];
  for (const n of mustHave) {
    if (typeof WMS[n] === "function") ok("WMS." + n);
    else bad("WMS." + n + " 缺失", "平台模块调用会 ReferenceError");
  }

  console.log("\n[5] background 关键接线存在性（CDP 兜底链路防回归）");
  const bgSrc = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  for (const n of ["cdpFillFrames", "cdpFillBody", "cdpClickAt", "cdpFixDeclaration", "runFillOn", "fillInMainWorld"]) {
    if (new RegExp("(async )?function " + n + "\\b").test(bgSrc)) ok("background." + n);
    else bad("background." + n + " 缺失", "CDP 兜底链路断裂");
  }
  if (/cdpFillFrames\(tab\.id, platformId, payload\)/.test(bgSrc))
    ok("publishToPlatform 已接 CDP 逐框兜底（csdn/baijiahao）");
  else bad("publishToPlatform 未接 cdpFillFrames", "填充失败时无终极兜底");
  // v0.8.4 终判验证防回归：全部填充路径失败后，跨 frame 读实际字数改判成功
  if (/function cdpVerifyFilled\b/.test(bgSrc) && /cdpVerifyFilled\(tab\.id, minLen\)/.test(bgSrc))
    ok("publishToPlatform 已接终判验证（掘金/CSDN 重挂载误报防护）");
  else bad("publishToPlatform 未接 cdpVerifyFilled", "重挂载期间会误报「填充失败」（内容其实已写入）");

  // v0.9.1 幂等防重复防回归：写入前先查「已含目标内容」就跳过，各写入方
  // 不再互相追加（实测重复内容根因）
  if (/cdpfContainsExpr\b/.test(bgSrc) && /skipped: true/.test(bgSrc))
    ok("CDP fillOne 已接幂等预检（含目标内容则跳过写入）");
  else bad("CDP fillOne 缺幂等预检", "重试/多级兜底会重复写入（内容翻倍）");
  // v0.9.2 索引漂移守卫防回归：快照与聚焦之间编辑器重挂载会打错元素（有时空白）
  if (/cdpfFocused\b/.test(bgSrc) && /索引漂移/.test(bgSrc))
    ok("CDP fillOne 已接签名比对（防快照后重挂载索引漂移）");
  else bad("CDP fillOne 缺签名比对", "重挂载竞态下按索引聚焦到错误元素，键入落空（空白）");
  if (/includes\(probe\)\) return "already"/.test(adapterSrc))
    ok("fillCodeEditor 已接幂等守卫（已含目标内容不再写入）");
  else bad("fillCodeEditor 缺幂等守卫", "编辑器残留内容时再写入会重复");

  // v0.9.3 CodeMirror 官方 API 主世界写入（合成事件时序免疫的治本路径）
  if (/function mwFillJuejin\b/.test(bgSrc) && /juejin:\s*mwFillJuejin/.test(bgSrc))
    ok("掘金已接主世界 CM6 API 填充（EditorView.dispatch 整文档替换）");
  else bad("掘金未接 mwFillJuejin", "合成 DOM 事件对 CM6 时序敏感，反复空白");
  if (/假成功/.test(bgSrc) && /cdpVerifyFilled\(tab\.id, minLen, true\)/.test(bgSrc))
    ok("掘金已接「假成功」复查（成功判定后 3 秒复核内容还在才放行）");
  else bad("掘金缺假成功复查", "成功判定后重挂载清空会漏网（保存成功但正文空白）");
  // v0.9.4 结构性根因守卫：CM6 虚拟滚动下 textContent 只有可见行，
  // 所有校验必须优先读 state.doc，否则长文填好了仍判字数不足→空白
  if (/__wmsCmText/.test(bgSrc) && /state\.doc\.toString/.test(bgSrc))
    ok("CM6 虚拟滚动防护：校验优先读 state.doc（长文全文，非可见行）");
  else bad("缺 CM6 全文读取", "CM6 虚拟滚动下 textContent 只有几十行，长文误判空白");

  console.log("");
  if (failures === 0) {
    console.log("全部通过 ✓ (" + (registered.length + 1) + " 项分发 + " + platformFiles.length + " 个模块审计)");
    process.exit(0);
  } else {
    console.log(failures + " 项失败 ✗");
    process.exit(1);
  }
})();
