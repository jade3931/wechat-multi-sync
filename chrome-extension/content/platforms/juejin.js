// ===== juejin 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 juejin 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["juejin"] = {
    id: "juejin",
    version: "1.1.0",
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
        // v0.8.1 防重挂载清空（「有时成功有时空白」的根因）：草稿创建完成后
        // 编辑器会重挂载，时机不固定——有时恰好落在填充校验之后，把已写入
        // 的内容清空。改为「填充 → 盯梢 6 秒 → 被清则重灌」，最多 3 轮
        let m = null;
        for (let round = 0; round < 3 && !m; round++) {
          const cur =
            pickMainEditor(Array.from(document.querySelectorAll(sels.join(",")))) ||
            qVisible(sels) ||
            q(sels);
          if (!cur) {
            await sleep(1000);
            continue;
          }
          if (round > 0) say("掘金：第 " + (round + 1) + " 轮填充...");
          m = await fillCodeEditor(cur, p.markdown, sels);
          if (!m) m = await cdpFillEditor(p.markdown, sels);
          if (m) {
            for (let i = 0; i < 6; i++) {
              await sleep(1000);
              const again =
                pickMainEditor(Array.from(document.querySelectorAll(sels.join(",")))) ||
                qVisible(sels) ||
                q(sels);
              const len = again ? ((again.textContent || again.value || "") + "").length : 0;
              if (len < 20) {
                say("掘金：检测到编辑器重挂载清空内容，自动重灌...");
                m = null;
                break;
              }
            }
          }
        }
        // 标题同样可能因重挂载被清：填充结束后复查，空了就重写
        const titleEl2 = q(['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]']);
        if (!titleOk || !titleEl2 || ((titleEl2.value || "").trim().length < 2)) {
          setTitle(['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'], p.title);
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
