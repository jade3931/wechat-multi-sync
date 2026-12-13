// ===== jianshu 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 jianshu 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["jianshu"] = {
    id: "jianshu",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      // 简书 /writer#/ 打开后是文章列表，需要先点「新建文章」
      const EDITOR_SELS = [
        ".cm-content[contenteditable]:not([contenteditable=false])", // Markdown 模式（CodeMirror 6）
        ".CodeMirror textarea",
        ".editor-area [contenteditable]:not([contenteditable=false])", // 富文本模式
        "div[contenteditable]:not([contenteditable=false])",
        "textarea",
      ];
      let editor = await waitFor(() => q(EDITOR_SELS), 3000);
      if (!editor) {
        clickByText(["新建文章", "在下方新建文章"]);
        await sleep(1500);
        editor = await waitFor(() => q(EDITOR_SELS), 12000);
      }
      if (editor) {
        let m;
        const isMdMode =
          editor.classList.contains("cm-content") ||
          !!editor.closest(".CodeMirror") ||
          editor.tagName === "TEXTAREA";
        if (isMdMode) {
          // Markdown 编辑器模式：贴 Markdown 源码
          m = await fillCodeEditor(editor, p.markdown, EDITOR_SELS);
          if (!m) m = await cdpFillEditor(p.markdown, EDITOR_SELS);
        } else {
          // 富文本编辑器模式：只贴 HTML（简书取粘贴事件时优先读 text/plain，
          // 双格式会拿到 Markdown 源码原样显示 ## 和 ```）
          m = await fillRichEditor(editor, sanitizeRichHtml(p.html), p.markdown, true);
        }
        if (!m) {
          return clipboardFallback(p.markdown, p.html, "简书编辑器填充失败，内容已复制，请手动粘贴");
        }
        // 标题：候选选择器 → 日期默认标题反查 → placeholder 反查
        const titleOk = setTitleSmart(
          [
            'textarea[placeholder*="标题"]',
            'input[placeholder*="标题"]',
            "#note-title",
            ".title input",
            ".title textarea",
            "input.note-title",
          ],
          p.title
        );
        return {
          ok: true,
          method: m,
          message: titleOk
            ? isMdMode
              ? "标题已替换，Markdown 源码已填（Markdown 模式下编辑器显示 #、> 符号是正常的，发布后会自动渲染为标题/引用格式）"
              : "标题已替换，富文本已填（格式自动渲染）"
            : `正文已填（${isMdMode ? "Markdown 模式，发布时自动渲染" : "富文本模式"}），标题未找到输入框，请手动把「${new Date().toISOString().slice(0, 10)}」改为文章标题`,
        };
      }
      return clipboardFallback(p.markdown, p.html, "未能打开简书编辑器，内容已复制，请手动新建文章后粘贴");
        }
      })(p, phase);
    },
  };
})();
