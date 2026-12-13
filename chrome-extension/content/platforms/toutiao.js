// ===== toutiao 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 toutiao 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["toutiao"] = {
    id: "toutiao",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      // 头条实测 DOM（已在真实编辑器页验证）：
      // - 标题是 <textarea placeholder="请输入文章标题（2～30个字）">，不是 contenteditable
      // - 正文是页面里唯一的大 <div contenteditable>（ProseMirror）
      // - 右侧「头条创作助手」输入框是 <textarea>，不会被 contenteditable 选择器误中
      // 注意：之前按「文档序第一个编辑框=标题」定位在头条必然失败——
      // 唯一的 contenteditable 就是正文框本身，函数永远返回 null，什么都不填
      let editor = await waitFor(() => findBodyEditor(null, null), 8000);
      if (!editor) {
        clickByText(["文章", "写文章"]);
        await sleep(3000);
        editor = await waitFor(() => findBodyEditor(null, null), 15000);
      }
      if (editor) {
        // 标题：textarea，先试 React 原生 setter 赋值；头条标题框实测对
        // value 赋值不响应，再退回「聚焦 + 全选 + insertText 模拟真实输入」
        let titleOk = false;
        const titleTa = q([
          'textarea[placeholder*="文章标题"]',
          'textarea[placeholder*="标题"]',
        ]);
        if (titleTa) {
          setNativeValue(titleTa, p.title.slice(0, 30));
          await sleep(300);
          const t = (titleTa.value || "").trim();
          titleOk = t.length >= 2 && t.length <= 32;
          if (!titleOk) {
            try {
              titleTa.focus();
              titleTa.select();
              document.execCommand("insertText", false, p.title.slice(0, 30));
              await sleep(300);
            } catch (e) {}
            const t2 = (titleTa.value || "").trim();
            titleOk = t2.length >= 2 && t2.length <= 32;
          }
        }
        // 兜底：若标题是 contenteditable（页面改版），走 setTitleSmart
        if (!titleOk) {
          titleOk = setTitleSmart(
            [
              '[contenteditable]:not([contenteditable=false])[data-placeholder*="标题"]',
              'input[placeholder*="标题"]',
            ],
            p.title.slice(0, 30)
          );
        }

        // 正文四级填充：粘贴 → beforeinput → insertHTML → insertText，逐级校验
        const html = sanitizeRichHtml(p.html);
        const plain = mdToPlainText(p.markdown);
        const okLen = Math.min(50, Math.max(20, Math.floor(plain.length / 8)));
        const len = (e) => (e.textContent || "").trim().length;
        const viaBeforeinput = (el) => {
          const dt = new DataTransfer();
          dt.setData("text/html", html);
          dt.setData("text/plain", plain);
          el.focus();
          placeCaret(el);
          el.dispatchEvent(
            new InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              inputType: "insertFromPaste",
              data: plain,
              dataTransfer: dt,
            })
          );
        };
        let method = null;
        for (let round = 0; round < 2 && !method; round++) {
          // 每轮重新定位（编辑器可能重挂载）
          const target = findBodyEditor(null, null) || editor;
          // 1) 合成粘贴（text/html + text/plain）
          try {
            target.click();
            target.focus();
            placeCaret(target);
            pasteData(target, html, plain);
          } catch (e) {}
          await sleep(1800);
          if (len(target) >= okLen) { method = "paste-html"; break; }
          // 2) beforeinput 事件（ProseMirror 原生监听）
          try { viaBeforeinput(target); } catch (e) {}
          await sleep(1200);
          if (len(target) >= okLen) { method = "beforeinput"; break; }
          // 3) insertHTML
          try {
            target.focus();
            placeCaret(target);
            document.execCommand("insertHTML", false, html);
          } catch (e) {}
          await sleep(800);
          if (len(target) >= okLen) { method = "insertHTML"; break; }
          // 4) insertText 平文本（丢格式保内容）
          try {
            target.focus();
            placeCaret(target);
            document.execCommand("insertText", false, plain);
          } catch (e) {}
          await sleep(800);
          if (len(target) >= okLen) { method = "insertText"; break; }
          await sleep(1500);
        }
        // 自动上传展示封面（单图）：优先找隐藏的图片 file input 直接注入；
        // 没有则点击「展示封面」区的 + 号上传框后再找
        let coverOk = false;
        try {
          let coverInput =
            qVisible(['input[type="file"][accept*="image"]']) ||
            q('input[type="file"][accept*="image"]');
          if (!coverInput) {
            const plus = Array.from(document.querySelectorAll("div, span, label")).find((e) => {
              const r = e.getBoundingClientRect();
              return (
                r.width >= 80 && r.width <= 220 &&
                r.height >= 80 && r.height <= 220 &&
                /upload|cover|poster|image-picker/i.test(String(e.className))
              );
            });
            if (plus) {
              realClick(plus);
              await sleep(1500);
            }
            coverInput =
              qVisible(['input[type="file"][accept*="image"]']) ||
              q('input[type="file"][accept*="image"]');
          }
          if (coverInput) {
            const cover = await generateCoverImage(p.title);
            const n = await uploadImages(coverInput, [cover], 1);
            await sleep(3000);
            coverOk = n > 0;
          }
        } catch (e) {}

        // 作品声明：勾选「个人观点，仅供参考」
        let declOk = false;
        try {
          const leaf = Array.from(document.querySelectorAll("span, div, label")).find(
            (e) => {
              const t = (e.textContent || "").replace(/\s/g, "");
              return (
                e.children.length === 0 &&
                t.indexOf("个人观点") === 0 &&
                t.length <= 16 &&
                e.getBoundingClientRect().width > 0
              );
            }
          );
          if (leaf) {
            const holder = leaf.closest("label") || leaf.parentElement;
            const cb =
              (holder && holder.querySelector('input[type="checkbox"]')) ||
              leaf.querySelector('input[type="checkbox"]');
            if (cb) {
              if (!cb.checked) {
                realClick(cb.closest("label") || cb);
                await sleep(600);
              }
              declOk = !!cb.checked;
            }
          }
        } catch (e) {}

        if (method) {
          return {
            ok: true,
            method,
            message:
              (titleOk ? "标题已替换，富文本已填充" : "正文已填充，标题需手动填写（2~30字）") +
              (coverOk ? "；封面已自动上传" : "；封面请手动添加") +
              (declOk ? "；作品声明已勾选个人观点" : "；作品声明请手动勾选"),
          };
        }
        return clipboardFallback(p.markdown, p.html, "头条编辑器填充失败，内容已复制，请手动粘贴");
      }
      return clipboardFallback(p.markdown, p.html, "未能进入头条编辑器，内容已复制，请手动发布");
        }
      })(p, phase);
    },
  };
})();
