// ===== juejin 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 juejin 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["juejin"] = {
    id: "juejin",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'],
        p.title
      );
      const sels = [
        ".cm-content[contenteditable='true']", // CodeMirror 6
        ".CodeMirror textarea",
        ".editor-content[contenteditable='true']",
      ];
      // 关键：等草稿创建完成（URL 从 /drafts/new 变为 /drafts/{id}）。
      // 否则编辑器随后重挂载会把粘贴的内容清空（实测踩坑）
      say("掘金：等待草稿创建完成（最长 12 秒）...");
      await waitFor(
        () =>
          /juejin\.cn\/editor\/drafts\/(?!new\b)/.test(location.href) ? true : null,
        12000
      );
      say("掘金：定位正文编辑器...");
      // 排除标题框/AI 聊天框后取面积最大者（防正文打进 AI 助手聊天框）
      const editor = await waitFor(
        () =>
          pickMainEditor(Array.from(document.querySelectorAll(sels.join(",")))) ||
          qVisible(sels) ||
          q(sels),
        10000
      );
      if (editor) {
        say("掘金：已定位编辑器，开始填充正文...");
        let m = await fillCodeEditor(editor, p.markdown, sels);
        // 合成粘贴被掘金编辑器忽略（正文空白）→ CDP 真实键入兜底
        if (!m) {
          say("掘金：合成粘贴无效，改用 CDP 真实键入正文...");
          m = await cdpFillEditor(p.markdown, sels);
        }
        if (m) {
          return { ok: true, method: m, message: "已填充（发布前请选分类和标签）" };
        }
        const curLen = ((editor.textContent || editor.value || "") + "").length;
        return clipboardFallback(p.markdown, null,
          "掘金填充失败（编辑器已找到，合成粘贴与 CDP 键入均未写入，当前编辑器字数 " + curLen + (typeof lastCdpDiag !== "undefined" && lastCdpDiag ? "｜" + lastCdpDiag : "") + "），Markdown 已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, null, "掘金编辑器未定位到（可能页面结构变化），Markdown 已复制，请手动粘贴");
        }
      })(p, phase);
    },
  };
})();
