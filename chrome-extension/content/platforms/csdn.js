// ===== csdn 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 csdn 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["csdn"] = {
    id: "csdn",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      const titleOk = setTitle(
        ['#txt-title', 'input.title-input', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
        p.title
      );
      const sels = [
        ".editor__inner[contenteditable='true']",
        ".cm-content[contenteditable='true']",
        ".CodeMirror textarea",
        ".editor-content[contenteditable='true']",
        "div[contenteditable='true']",
      ];
      // 确保处于 Markdown 编辑页签（停在「预览」时编辑器是隐藏/空白的）。
      // 合成点击已被 CSDN 忽略（实测页面停在预览态）——改用 CDP 真实点击，
      // 并以「编辑器变为可见」作为切换成功的验证，失败重试一次
      const findTab = () =>
        Array.from(document.querySelectorAll("div, span, button, li")).find(
          (e) =>
            e.children.length === 0 &&
            (e.textContent || "").trim() === "Markdown" &&
            e.getBoundingClientRect().width > 0
        );
      let tabNote = "";
      try {
        const tab = findTab();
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
      // 本 frame 是否有可见编辑框（用于页签切换验证与降级诊断）
      function findEditorVisible() {
        const hit = qVisible(sels) || deepEditables(document).find(
          (e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0
        );
        if (hit) return true;
        for (const f of document.querySelectorAll("iframe")) {
          try {
            const d = f.contentDocument;
            if (!d) continue;
            if (Array.from(d.querySelectorAll(sels.join(","))).some(
              (e) => e.getBoundingClientRect().width > 0
            )) return true;
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
        return false;
      }
      // 编辑器可能在同源 iframe 里（实测 CSDN 主文档无编辑框、2 个 iframe），
      // 也可能藏在开放 Shadow DOM 里——逐级兜底查找
      const findEditor = () => {
        const main = qVisible(sels) || q(sels);
        if (main) return { el: main };
        for (const f of document.querySelectorAll("iframe")) {
          try {
            const d = f.contentDocument;
            if (!d) continue;
            const hit = Array.from(d.querySelectorAll(sels.join(","))).find(
              (e) => e.getBoundingClientRect().width > 0
            );
            if (hit) return { el: hit, frame: f };
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
        const deep = deepEditables(document).find(
          (e) => e.getBoundingClientRect().width > 0
        );
        if (deep) return { el: deep };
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
