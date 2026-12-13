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
      await waitFor(
        () =>
          /juejin\.cn\/editor\/drafts\/(?!new\b)/.test(location.href) ? true : null,
        12000
      );
      const editor = await waitFor(() => qVisible(sels) || q(sels), 10000);
      if (editor) {
        let m = await fillCodeEditor(editor, p.markdown, sels);
        // 合成粘贴被掘金编辑器忽略（正文空白）→ CDP 真实键入兜底
        if (!m) {
          say("合成粘贴无效，改用 CDP 真实键入正文...");
          m = await cdpFillEditor(p.markdown, sels);
        }
        if (m) {
          return { ok: true, method: m, message: "已填充（发布前请选分类和标签）" };
        }
      }
      return clipboardFallback(p.markdown, null, "掘金编辑器填充失败，Markdown 已复制，请手动粘贴");
        }
      })(p, phase);
    },
  };
})();
