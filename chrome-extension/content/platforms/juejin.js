// ===== juejin 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 juejin 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["juejin"] = {
    id: "juejin",
    version: "1.5.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      const titleOk = setTitle(
        ['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'],
        p.title
      );
      const sels = [
        ".cm-content[contenteditable]:not([contenteditable=false])", // CodeMirror 6
        ".CodeMirror textarea",
        ".editor-content[contenteditable]:not([contenteditable=false])",
      ];
      // 关键：等草稿创建完成（URL 从 /drafts/new 变为 /drafts/{id}）。
      // 否则编辑器随后重挂载会把粘贴的内容清空（实测踩坑）
      // v0.9.0：编辑器实测迁入同源 srcdoc iframe——qDeep 递归同源 iframe
      // 查找（q/qVisible 只搜主文档会永远「未定位到」，之前几轮「1 个
      // iframe」诊断即此）。排 AI 聊天框后取面积最大者
      const findEd = () => {
        const selsAll = sels.join(",");
        const cands = Array.from(document.querySelectorAll(selsAll));
        for (const f of document.querySelectorAll("iframe")) {
          try {
            if (f.contentDocument) cands.push(...Array.from(f.contentDocument.querySelectorAll(selsAll)));
          } catch (e) { /* 跨域 iframe 忽略 */ }
        }
        return pickMainEditor(cands) || qDeep(sels);
      };
      say("掘金：等待草稿创建完成（最长 12 秒）...");
      await waitFor(
        () =>
          /juejin\.cn\/editor\/drafts\/(?!new\b)/.test(location.href) ? true : null,
        12000
      );
      say("掘金：定位正文编辑器...");
      // 排除标题框/AI 聊天框后取面积最大者（防正文打进 AI 助手聊天框）
      const editor = await waitFor(findEd, 10000);
      if (editor) {
        say("掘金：已定位编辑器，开始填充正文...");
        // v0.8.1/v0.8.2 防重挂载（「有时成功有时空白/填好了还报错」的根因）：
        // 草稿创建后编辑器重挂载，时机不固定——重挂载还会让校验读到旧元素
        //（字数 0 误报失败），而草稿自动保存会把键入的内容带回新编辑器。
        // 策略：多轮填充（每轮重新定位）+ 成功后盯梢 6 秒被清则重灌
        // + 终判重找当前真实编辑器按字数判成功
        const minOk = Math.min(50, Math.max(20, Math.floor((p.markdown || "").length / 4)));
        // v0.9.1 内容匹配判定（实测重复内容 + 误报失败的共同根源是「字数判定」）：
        // 去空白后比对目标片段——旧内容残留时字数达标但内容不符、重挂载间隙
        // 读旧元素字数恒 0，字数判定两头都会错；内容匹配两头都对
        const norm = (s) => String(s || "").replace(/\s+/g, "");
        const probe = norm(p.markdown).slice(0, 40);
        const textOf = (e) => (e.tagName === "TEXTAREA" || e.tagName === "INPUT" ? e.value : e.textContent);
        const hasContent = (ed) => {
          if (!ed) return false;
          const t = norm(textOf(ed));
          return t.length >= 20 && (!probe || t.includes(probe));
        };
        let m = null;
        for (let round = 0; round < 4 && !m; round++) {
          if (round > 0) {
            say("掘金：编辑器重挂载中，稍候重试（第 " + (round + 1) + " 轮）...");
            await sleep(2500);
          }
          const cur = findEd();
          if (!cur) continue; // 重挂载间隙：等下一轮，绝不用失效元素
          // v0.9.1 幂等：当前编辑器已含目标内容（上一写入方/草稿自动保存带回）→ 不再写
          if (hasContent(cur)) {
            m = "already";
            break;
          }
          m = await fillCodeEditor(cur, p.markdown, sels);
          if (!m) m = await cdpFillEditor(p.markdown, sels);
          if (m) {
            for (let i = 0; i < 6; i++) {
              await sleep(1000);
              const again = findEd();
              if (!hasContent(again)) {
                say("掘金：检测到编辑器重挂载清空内容，自动重灌...");
                m = null;
                break;
              }
            }
          }
        }
        // v0.8.2 终判（v0.9.1 改内容匹配）：重挂载 + 草稿自动保存会把已键入
        // 的内容带回新编辑器——当前真实编辑器含目标内容即成功
        if (!m) {
          if (hasContent(findEd())) m = "remount-restored";
        }
        // 标题同样可能因重挂载被清：填充结束后复查，空了就重写
        const titleEl2 = q(['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]']);
        if (!titleOk || !titleEl2 || ((titleEl2.value || "").trim().length < 2)) {
          setTitle(['textarea[placeholder*="标题"]', ".title-input textarea", 'input[placeholder*="标题"]'], p.title);
        }
        if (m) {
          return { ok: true, method: m, message: "已填充（发布前请选分类和标签）" };
        }
        const finEditor = findEd();
        const finLen2 = finEditor ? ((finEditor.textContent || finEditor.value || "") + "").length : 0;
        return clipboardFallback(p.markdown, null,
          "掘金填充失败（编辑器重挂载期间合成粘贴与 CDP 键入均未写入，当前编辑器字数 " + finLen2 + (typeof lastCdpDiag !== "undefined" && lastCdpDiag ? "｜" + lastCdpDiag : "") + "），Markdown 已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, null, "掘金编辑器未定位到（可能页面结构变化），Markdown 已复制，请手动粘贴");
        }
      })(p, phase);
    },
  };
})();
