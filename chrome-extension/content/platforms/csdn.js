// ===== csdn 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 csdn 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["csdn"] = {
    id: "csdn",
    version: "1.1.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      const titleOk = setTitle(
        ['#txt-title', 'input.title-input', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
        p.title
      );
      // 确保处于 Markdown 编辑页签（停在「预览」时编辑器是隐藏/空白的）。
      // 合成点击已被 CSDN 忽略（实测页面停在预览态）——改用 CDP 真实点击，
      // 并以「编辑器变为可见」作为切换成功的验证，失败重试一次
      // v0.8.0 放宽：旧实现要求叶子节点（children.length===0），实测页签内含
      // 图标等子元素时永远匹配不到 →「未找到 Markdown 页签」卡死在预览态。
      // 改为文本以 Markdown 开头的可见元素，取文档序最后一个（最深层）
      const findTab = () => {
        let hit = null;
        for (const e of document.querySelectorAll("div, span, button, li, a")) {
          const t = (e.textContent || "").trim();
          if (/^Markdown/.test(t) && t.length < 16 && e.getBoundingClientRect().width > 0) hit = e;
        }
        return hit;
      };
      let tabNote = "";
      try {
        // 编辑器已可见时不再点页签（避免误点同名帮助链接跳走）
        const tab = findEditorVisible() ? null : findTab();
        if (tab) {
          await cdpClickEl(tab);
          await sleep(1200);
          if (!findEditorVisible()) {
            await cdpClickEl(findTab());
            await sleep(1500);
          }
          tabNote = findEditorVisible() ? "" : "（页签切换后编辑器仍不可见）";
        } else {
          tabNote = "（未找到 Markdown 页签）";
        }
      } catch (e) {
        tabNote = "（页签切换异常：" + (e && e.message ? e.message : e) + "）";
      }
      // 本 frame 是否有可见的正文主编辑器（排除 AI 聊天框，用于页签切换验证）
      function findEditorVisible() {
        if (pickMainEditor(
          Array.from(document.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])"))
        )) return true;
        for (const f of document.querySelectorAll("iframe")) {
          try {
            const d = f.contentDocument;
            if (!d) continue;
            if (pickMainEditor(
              Array.from(d.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])"))
            )) return true;
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
        return !!pickMainEditor(deepEditables(document));
      }
      // 编辑器查找：在候选 contenteditable/textarea 中排除标题框与 AI 助手
      // 聊天框后取可见面积最大者（实测 AI 助手聊天框 DOM 序靠前，
      // 「取第一个」会把正文整段打进聊天框）。覆盖主文档 + 同源 iframe +
      // 开放 Shadow DOM 三条路径
      const findEditor = () => {
        const main = pickMainEditor(
          Array.from(document.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])"))
        );
        if (main) return { el: main };
        for (const f of document.querySelectorAll("iframe")) {
          try {
            const d = f.contentDocument;
            if (!d) continue;
            const hit = pickMainEditor(
              Array.from(d.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])"))
            );
            if (hit) return { el: hit, frame: f };
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
        const deep = pickMainEditor(deepEditables(document));
        if (deep) return { el: deep };
        // v0.8.0 终极兜底：严格过滤全灭时（编辑器被外层容器特征误伤），
        // 放宽为「自身类名非 AI 特征的大编辑框（>300×100）取面积最大」，
        // 避免明明有编辑器却报「未定位到 CSDN 编辑器」
        const big = Array.from(document.querySelectorAll("textarea, [contenteditable]:not([contenteditable=false])")).filter((e) => {
          const r = e.getBoundingClientRect();
          if (!(r.width > 300 && r.height > 100)) return false;
          const sig = String(e.className || "") + " " + (e.getAttribute("placeholder") || "");
          return !/chat|ai[-_]?assist|aihelp|deepseek|ai[-_]?chat/i.test(sig);
        });
        const last = big.sort((a, b) => {
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          return rb.width * rb.height - ra.width * ra.height;
        })[0];
        if (last) return { el: last };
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
      return clipboardFallback(p.markdown, null, "未定位到 CSDN 编辑器或填充失败" + tabNote + (typeof lastCdpDiag !== "undefined" && lastCdpDiag ? "｜" + lastCdpDiag : "") + "，Markdown 已复制，请手动粘贴");
        }
      })(p, phase);
    },
  };
})();
