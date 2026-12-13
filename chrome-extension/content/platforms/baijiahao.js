// ===== baijiahao 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 baijiahao 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["baijiahao"] = {
    id: "baijiahao",
    version: "1.3.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      // 百家号已直连图文编辑器 URL；若落到管理页则点「发布作品→发布图文」兜底
      dismissBjhErrorDialog(); // 先关掉可能的报错弹窗（如上一轮误传视频弹出的）
      // v0.8.1 关键修复：新版百家号编辑器（FeEditorApp）的标题框可能是普通
      // input/textarea 而非 contenteditable——旧逻辑只收集 contenteditable，
      // 找到 1 个正文框时因「凑不齐标题+正文两个框」整体失败（实测诊断明明
      // 报出 DIV.FeEditorApp-…-editor 却「未能进入百家号编辑器」）。
      // 标题改为「contenteditable + 标题输入框」两路查找，单正文框也能填
      const aiExclude = (e) => {
        // 旧过滤含 [class*='panel'] 会误杀外层容器类名含 panel 的真编辑器，
        // 只排除明确是 AI 助手/聊天面板的容器
        const panel = e.closest("[class*='assistant'], [class*='helper']");
        return /assistant|助手|ai-creator|ai[-_]panel|ai[-_]tool|chat/i.test(String(e.className) + " " + ((panel && panel.className) || ""));
      };
      const findBjhFields = () => {
        const collect = (doc) =>
          Array.from(doc.querySelectorAll("[contenteditable]:not([contenteditable=false])")).filter((e) => {
            const r = e.getBoundingClientRect();
            // v0.8.3：空态编辑框只有一行高（实测约 24~30px）——旧阈值 h>40
            // 把「请输入标题/请输入正文」两个空框全部误杀，三条填充路径
            // 集体找不到框 → 全空白。放宽到 20px
            if (r.width <= 200 || r.height <= 20) return false;
            return !aiExclude(e);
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
        const looksTitle = (e) =>
          /标题|title/i.test(ph(e) + " " + String(e.className || ""));
        const titleInput = Array.from(document.querySelectorAll("input, textarea")).find((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 200 && r.height > 20 && r.height < 120 && looksTitle(e) && !aiExclude(e);
        });
        // 标题：① placeholder/类名含标题的 contenteditable ② 标题输入框 ③ 文档序第一个
        let title = eds.find(looksTitle) || titleInput || eds[0];
        const titleIsInput = title.tagName === "INPUT" || title.tagName === "TEXTAREA";
        const tr = title.getBoundingClientRect();
        const area = (e) => e.getBoundingClientRect().width * e.getBoundingClientRect().height;
        // 正文：标题（若同为 contenteditable）之外，标题下方面积最大者
        const pool = titleIsInput ? eds : eds.filter((e) => e !== title);
        const below = pool
          .filter((e) => e.getBoundingClientRect().top >= tr.top + 20)
          .sort((a, b) => area(b) - area(a));
        let body = below[0] || pool.sort((a, b) => area(b) - area(a))[0] || null;
        // 只有 1 个 contenteditable 且被当成了标题：标题框漏检（不在
        // contenteditable 里）——把它当正文，标题交给输入框或后续兜底
        if (body === title && !titleIsInput) {
          if (titleInput) { title = titleInput; body = eds[0]; }
          else { body = null; }
        }
        return body ? { title, body } : null;
      };
      // 读写助手：标题可能是 input/textarea（value）或 contenteditable（textContent）
      const setField = (el, txt) => {
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          setNativeValue(el, txt);
        } else {
          el.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, txt);
        }
      };
      const readField = (el) =>
        el.tagName === "INPUT" || el.tagName === "TEXTAREA"
          ? (el.value || "").trim()
          : (el.textContent || "").trim();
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
            const t = readField(titleEl);
            if (t.length > 45) {
              setField(titleEl, p.title.slice(0, 40));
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
            const t = readField(titleEl);
            const b = (editor.textContent || "").trim();
            if (t.length > 45) {
              if (b.length < 50) {
                editor.focus();
                placeCaret(editor);
                document.execCommand("insertText", false, t.slice(0, 200));
                await sleep(400);
              }
              setField(titleEl, p.title.slice(0, 40));
              await sleep(400);
            }
          } catch (e) {}
        };
        // 写标题（input→value 赋值；contenteditable→全选替换），写完校验
        let titleOk = false;
        try {
          setField(titleEl, p.title.slice(0, 40));
          await sleep(400);
          const t = readField(titleEl);
          titleOk = t.length > 0 && t.length <= 45 && t.includes(p.title.slice(0, 8));
        } catch (e) {}
        if (!titleOk) {
          try { pasteData(titleEl, null, p.title.slice(0, 40)); } catch (e) {}
          await sleep(800);
          const t2 = readField(titleEl);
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
        // v0.8.7 导语去代码碎片（实测截图正文开头「}}这是上一篇…」）：
        // 文章以代码块尾巴/JSON 残片开头时 mdToPlainText 会保留代码内容，
        // 导语开头必然带出「}}」等符号；cleanBodyLead 在编辑器里删会被
        // 编辑器框架重渲染还原（CDP 键入路径实测无效）——治本 = 在源头
        // 剥掉开头代码碎片，循环剥离直到遇到正常文字。长图不受影响
        //（generateArticleImages 仍用完整 plain，代码内容保留在长图里）
        const stripLeadJunk = (s) => {
          let out = String(s || "");
          for (let i = 0; i < 6; i++) {
            const m = out.match(/^[{}[\];<>\s]{1,40}/);
            if (!m || !/[{}[\];<>]/.test(m[0])) break; // 必须确实含代码符号
            const next = out.charAt(m[0].length);
            // 下一字符须是正常文字且剩余内容足够长，避免误剥
            if (next && !/[\s{}[\];<>\s]/.test(next) && out.length > m[0].length + 20) {
              out = out.slice(m[0].length).replace(/^\s+/, "");
            } else break;
          }
          return out;
        };
        const plainLead = stripLeadJunk(plain);
        const pages = await generateArticleImages(p.title, plain, 17);
        const imgs = [await generateCoverImage(p.title), ...pages];

        // 先填短导语到正文框，校验：正文增长 且 标题框没被污染
        const lead =
          plainLead.slice(0, 200) +
          (plainLead.length > 200 ? "……\n\n📄 完整内容已整理成图片，往下看 👇" : "");
        let leadOk = false;
        for (let i = 0; i < 2 && !leadOk; i++) {
          const beforeBody = (editor.textContent || "").length;
          const beforeTitle = readField(titleEl).length;
          try {
            editor.focus();
            placeCaret(editor);
            pasteData(editor, null, lead);
          } catch (e) {}
          await sleep(1200);
          const curTitle = readField(titleEl).length;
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
      // 决定性诊断：把本 frame 所有可编辑框的类名/尺寸带进最终消息，
      // 若仍失败可一步定位是「找不到框」还是「写入被忽略」
      const dbgEds = (() => {
        try {
          return Array.from(document.querySelectorAll("[contenteditable]:not([contenteditable=false]), input, textarea"))
            .slice(0, 4)
            .map((e) => {
              const r = e.getBoundingClientRect();
              return e.tagName + "." + String(e.className || "").slice(0, 24) + "@" + Math.round(r.width) + "x" + Math.round(r.height);
            })
            .filter((s) => !/@0x0/.test(s) && !/@-/.test(s))
            .join(" / ") || "无可编辑框";
        } catch (e) {
          return "诊断异常";
        }
      })();
      return clipboardFallback(p.markdown, p.html, "未能进入百家号编辑器（可编辑框: " + dbgEds + (typeof lastCdpDiag !== "undefined" && lastCdpDiag ? "｜" + lastCdpDiag : "") + "），内容已复制，请手动发布");
        }
      })(p, phase);
    },
  };
})();
