// ===== zhihu 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 zhihu 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["zhihu"] = {
    id: "zhihu",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      const titleOk = setTitle(['textarea[placeholder*="标题"]'], p.title);
      const editor = await waitFor(
        () =>
          qVisible([
            ".public-DraftEditor-content",
            '[data-contents="true"] [contenteditable]:not([contenteditable=false])',
            "div[contenteditable]:not([contenteditable=false])",
          ]),
        10000
      );
      if (editor) {
        // 粘贴净化后的富文本 HTML；纯文本兜底用净化文本（不用 Markdown 源码，
        // 防止编辑器优先取 text/plain 时把 ##、> 等符号原样显示）
        const m = await fillRichEditor(editor, sanitizeRichHtml(p.html), mdToPlainText(p.markdown));
        // 自动添加文章封面：点「添加文章封面」→ 上传标题封面图 → 确认
        let coverOk = false;
        try {
          if (clickByText(["添加文章封面"])) {
            await sleep(2200);
            const inp = await waitFor(
              () => qVisible(['input[type="file"][accept*="image"]']) || q('input[type="file"][accept*="image"]'),
              6000
            );
            if (inp) {
              const cover = await generateCoverImage(p.title);
              const n = await uploadImages(inp, [cover], 1);
              await sleep(3500); // 等待上传/裁剪预览
              const okBtn = findButtonByText(["确定", "确认", "完成"]);
              if (okBtn) {
                realClick(okBtn);
                await sleep(1500);
              }
              coverOk = n > 0;
            }
          }
        } catch (e) {}
        if (m) {
          return {
            ok: titleOk,
            method: m,
            message:
              (titleOk ? "富文本已填充（知乎不支持表格，已转为文本）" : "正文已填，标题需手动填写") +
              (coverOk ? "；封面已自动上传" : coverOk === false ? "；封面请手动添加" : ""),
          };
        }
        return clipboardFallback(p.markdown, p.html, "知乎编辑器填充失败，内容已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, p.html, "未定位到知乎编辑器，内容已复制，请手动粘贴");
        }
      })(p, phase);
    },
  };
})();
