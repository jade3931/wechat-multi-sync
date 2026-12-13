// ===== baijiahao 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 baijiahao 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["baijiahao"] = {
    id: "baijiahao",
    version: "1.1.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      // 百家号已直连图文编辑器 URL；若落到管理页则点「发布作品→发布图文」兜底
      dismissBjhErrorDialog(); // 先关掉可能的报错弹窗（如上一轮误传视频弹出的）
      // 百家号标题/正文都是 contenteditable 且 placeholder 不一定挂在属性上，
      // 按「面积最大」选框曾误把标题框当正文（全文灌进标题 4730/64）。
      // 改用「位置序」定位：文档序第一个大编辑框=标题，标题下方面积最大者=正文
      const findBjhFields = () => {
        const collect = (doc) =>
          Array.from(doc.querySelectorAll("[contenteditable='true']")).filter((e) => {
            const r = e.getBoundingClientRect();
            if (r.width <= 200 || r.height <= 40) return false;
            // v0.8.0 修复：旧过滤含 [class*='panel']，百家号编辑器外层容器
            // 类名常含 panel（FeEditorApp 的包裹层），把真编辑器也误杀了
            //（实测诊断明明报出 DIV.FeEditorApp-…-editor 却「未能进入编辑器」）。
            // 只排除明确是 AI 助手/聊天面板的容器
            const panel = e.closest("[class*='assistant'], [class*='helper']");
            return !/assistant|助手|ai-creator|ai[-_]panel|ai[-_]tool|chat/i.test(String(e.className) + " " + ((panel && panel.className) || ""));
          });
        let eds = collect(document);
        // 正文可能藏在同源 iframe 里：顶层文档找不到第二个编辑框时去 iframe 找
        if (eds.length <= 1) {
          for (const f of document.querySelectorAll("iframe")) {
            try {
              const inner = collect(f.contentDocument);
              if (inner.length) eds = eds.concat(inner);
            } catch (e) { /* 跨域 iframe 忽略 */ }
          }
        }
        if (!eds.length) return null;
        const ph = (e) =>
          e.getAttribute("data-placeholder") ||
          e.getAttribute("placeholder") ||
          e.getAttribute("data-placeholder2") ||
          "";
        const title = eds.find((e) => ph(e).includes("标题")) || eds[0];
        const tr = title.getBoundingClientRect();
        const below = eds
          .filter((e) => e !== title && e.getBoundingClientRect().top >= tr.top + 20)
          .sort(
            (a, b) =>
              b.getBoundingClientRect().width * b.getBoundingClientRect().height -
              a.getBoundingClientRect().width * a.getBoundingClientRect().height
          );
        const body = below[0] || null;
        return body ? { title, body } : null;
      };
      let fields = await waitFor(findBjhFields, 6000);
      if (!fields) {
        clickByText(["发布作品"]);
        await sleep(2000);
        clickByText(["发布图文"]);
        await sleep(1500);
        fields = await waitFor(findBjhFields, 15000);
      }
      if (fields && fields.body) {
        const { title: titleEl, body: editor } = fields;
        // 标题守护：标题框内容超过 45 字即为被污染，清空重写为真标题
        const guardTitle = async () => {
          try {
            const t = (titleEl.textContent || "").trim();
            if (t.length > 45) {
              titleEl.focus();
              document.execCommand("selectAll", false, null);
              document.execCommand("insertText", false, p.title.slice(0, 40));
              await sleep(300);
            }
          } catch (e) {}
        };
        // 清掉正文开头的代码碎片：文章含代码块时，百家号粘贴富文本会残留
        // 孤立符号行（如 "}}"、"{"、");"）在正文最顶部
        const deleteLeadingChars = (el, n) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let remain = n, endNode = null, endOffset = 0, node;
          while ((node = walker.nextNode()) && remain > 0) {
            const v = node.nodeValue || "";
            if (v.length <= remain) { remain -= v.length; endNode = node; endOffset = v.length; }
            else { endNode = node; endOffset = remain; remain = 0; }
          }
          if (!endNode) return;
          const sel = window.getSelection();
          const range = document.createRange();
          range.setStart(el, 0);
          range.setEnd(endNode, endOffset);
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand("delete", false, null);
        };
        const cleanBodyLead = () => {
          try {
            const text = editor.textContent || "";
            // 关键：块元素之间在 textContent 里不产生换行符（实测 "}}一个每天…"），
            // 所以不能要求符号后必须紧跟 \n，只要开头是一段纯代码符号即可
            const m = text.match(/^[\s{}[\];<>]{1,20}/);
            if (!m || !/[{}[\];]/.test(m[0])) return; // 必须确实含代码符号
            const next = text.charAt(m[0].length);
            // 下一字符须是正常文字（非符号），且剩余内容足够长，避免误删
            if (next && !/[\s{}[\];<>]/.test(next) && text.length > m[0].length + 20) {
              deleteLeadingChars(editor, m[0].length);
            }
          } catch (e) {}
        };

        // 终极自愈：无论内容因什么原因落错框（标题超长且正文为空），
        // 都强制纠正——把导语搬进正文框，标题框重写真标题
        const repairBjh = async () => {
          try {
            cleanBodyLead();
            const t = (titleEl.textContent || "").trim();
            const b = (editor.textContent || "").trim();
            if (t.length > 45) {
              if (b.length < 50) {
                editor.focus();
                placeCaret(editor);
                document.execCommand("insertText", false, t.slice(0, 200));
                await sleep(400);
              }
              titleEl.focus();
              document.execCommand("selectAll", false, null);
              document.execCommand("insertText", false, p.title.slice(0, 40));
              await sleep(400);
            }
          } catch (e) {}
        };
        // 写标题（contenteditable：全选替换），写完校验
        let titleOk = false;
        try {
          titleEl.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, p.title.slice(0, 40));
          await sleep(400);
          const t = (titleEl.textContent || "").trim();
          titleOk = t.length > 0 && t.length <= 45 && t.includes(p.title.slice(0, 8));
        } catch (e) {}
        if (!titleOk) {
          try { pasteData(titleEl, null, p.title.slice(0, 40)); } catch (e) {}
          await sleep(800);
          const t2 = (titleEl.textContent || "").trim();
          titleOk = t2.length > 0 && t2.length <= 45;
        }
        // 标题合成输入仍无效 → CDP 真实键入（真实点击聚焦 + 全选替换）
        if (!titleOk) {
          say("标题合成输入无效，改用 CDP 真实键入...");
          const m = await cdpFillElement(titleEl, p.title.slice(0, 40), 2);
          if (m) titleOk = true;
        }

        // 小红书同款效果：短导语 + 全文长图（封面 + 分页长图）
        const plain = mdToPlainText(p.markdown);
        const pages = await generateArticleImages(p.title, plain, 17);
        const imgs = [await generateCoverImage(p.title), ...pages];

        // 先填短导语到正文框，校验：正文增长 且 标题框没被污染
        const lead =
          plain.slice(0, 200) +
          (plain.length > 200 ? "……\n\n📄 完整内容已整理成图片，往下看 👇" : "");
        let leadOk = false;
        for (let i = 0; i < 2 && !leadOk; i++) {
          const beforeBody = (editor.textContent || "").length;
          const beforeTitle = (titleEl.textContent || "").trim().length;
          try {
            editor.focus();
            placeCaret(editor);
            pasteData(editor, null, lead);
          } catch (e) {}
          await sleep(1200);
          const curTitle = (titleEl.textContent || "").trim().length;
          leadOk = (editor.textContent || "").length > beforeBody + 50 && curTitle <= 45;
          // 粘贴误落到标题框：立即清空重写
          if (curTitle > 45 && beforeTitle <= 45) await guardTitle();
        }
        // 导语合成粘贴仍无效 → CDP 真实键入
        if (!leadOk) {
          say("正文合成粘贴无效，改用 CDP 真实键入...");
          const m = await cdpFillElement(editor, lead, 50);
          if (m) leadOk = true;
        }

        cleanBodyLead();

        // 上传长图（编辑器插图入口 → 封面入口逐级尝试）
        const uploaded = await bjhUploadImages(p, imgs);

        await repairBjh();
        if (uploaded > 0) {
          return {
            ok: true,
            method: "bjh-longimage",
            message: `已填充：标题${titleOk ? "已替换" : "需手动改"} + 导语${leadOk ? "" : "未写入,"}+ ${uploaded} 张图（封面 + ${pages.length} 页全文长图），发布前请预览确认`,
          };
        }

        // 图片上传不可用：退回富文本填充。剥离代码块（全文已在长图中），
        // 避免粘贴后残留 "}}" 等代码符号
        const bjhHtml = (() => {
          const d = document.createElement("div");
          d.innerHTML = sanitizeRichHtml(p.html);
          d.querySelectorAll("pre, code").forEach((e) => e.remove());
          return d.innerHTML;
        })();
        const m = await fillRichEditor(
          editor,
          bjhHtml,
          mdToPlainText(p.markdown),
          true
        );
        await repairBjh();
        if (m) {
          return { ok: true, method: m, message: "富文本已填充（百家号审核严格，发布前检查导流内容）" };
        }
        return clipboardFallback(p.markdown, p.html, "百家号编辑器填充失败" + (typeof lastCdpDiag !== "undefined" && lastCdpDiag ? "｜" + lastCdpDiag : "") + "，内容已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, p.html, "未能进入百家号编辑器" + (typeof lastCdpDiag !== "undefined" && lastCdpDiag ? "｜" + lastCdpDiag : "") + "，内容已复制，请手动发布");
        }
      })(p, phase);
    },
  };
})();
