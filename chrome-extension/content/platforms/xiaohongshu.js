// ===== xiaohongshu 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 xiaohongshu 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["xiaohongshu"] = {
    id: "xiaohongshu",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      // 点「上传图文」页签（默认是「上传视频」）
      clickByText(["上传图文"]);
      await sleep(2000);

      const plain = mdToPlainText(p.markdown);
      // 图片策略：① 标题封面图 ② 全文长图（双栏排版，最多17页 ≈ 12000字）③ 文章原图补位
      const contentPages = await generateArticleImages(p.title, plain, 17);
      const imgs = [await generateCoverImage(p.title), ...contentPages];
      if (imgs.length < 18 && p.imageData && p.imageData.length) {
        imgs.push(...p.imageData.slice(0, Math.min(3, 18 - imgs.length)));
      }

      const fileInput = await waitFor(
        () => q(['input[type="file"][accept*="image"]', 'input[type="file"]']),
        10000
      );
      let uploaded = 0;
      if (fileInput) {
        uploaded = await uploadImages(fileInput, imgs, 18);
        await sleep(6000); // 等待多张图处理
      }

      // 文案：短摘要（≤400 字左右）+ 引导语 + 5 个话题标签，完整内容在长图里
      const titleOk = setTitle(
        ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        p.title.slice(0, 20)
      );
      const caption = buildXhsCaption(p.title, plain);
      const desc = await waitFor(
        () =>
          q([
            ".ql-editor[contenteditable]:not([contenteditable=false])",
            'textarea[placeholder*="正文"]',
            'div[contenteditable]:not([contenteditable=false])',
          ]),
        8000
      );
      let filled = false;
      if (desc) {
        filled = insertPlainText(desc, caption) || pasteData(desc, null, caption);
      }

      // —— 发布前设置：开启原创声明 + 关闭允许正文复制 ——
      // 行定位：找文本完全匹配的叶子，上溯到行容器
      const leafRow = (txt) => {
        const leaf = Array.from(document.querySelectorAll("span, div, p")).find(
          (e) =>
            e.children.length === 0 &&
            (e.textContent || "").trim() === txt &&
            e.getBoundingClientRect().width > 0
        );
        if (!leaf) return null;
        let el = leaf.parentElement;
        for (let i = 0; i < 5 && el; i++) {
          if (el.getBoundingClientRect().height >= 30) return el;
          el = el.parentElement;
        }
        return leaf.parentElement;
      };
      // 行内开关控件：行右侧的小块元素（取最小者，即开关本体）
      const rowToggle = (row) => {
        const rr = row.getBoundingClientRect();
        const cands = Array.from(row.querySelectorAll("*")).filter((e) => {
          const r = e.getBoundingClientRect();
          return (
            r.width >= 28 && r.width <= 72 &&
            r.height >= 14 && r.height <= 40 &&
            r.left > rr.left + rr.width / 2
          );
        });
        cands.sort(
          (a, b) =>
            a.getBoundingClientRect().width * a.getBoundingClientRect().height -
            b.getBoundingClientRect().width * b.getBoundingClientRect().height
        );
        return cands[0] || null;
      };
      // 开关状态：小红书开启态是红色（背景色判定，不依赖 class）
      const redish = (el) => {
        const m = (getComputedStyle(el).backgroundColor || "").match(
          /rgba?\((\d+),\s*(\d+),\s*(\d+)/
        );
        return !!m && +m[1] > 150 && +m[1] > +m[2] + 40 && +m[1] > +m[3] + 40;
      };
      const toggleOn = (sw) =>
        redish(sw) || (sw.firstElementChild && redish(sw.firstElementChild));
      const reveal = (el) => {
        try { el.scrollIntoView({ block: "center", behavior: "instant" }); } catch (e) {}
      };

      // 1) 原创声明：开关拨开 → 弹窗勾选同意 → 点「声明原创」
      try {
        const declRow = leafRow("原创声明");
        if (declRow) {
          const sw = rowToggle(declRow);
          if (sw && !toggleOn(sw)) {
            reveal(declRow);
            realClick(sw);
            await sleep(1800);
          }
          // 权益弹窗：确保「我已阅读并同意」勾选，再点「声明原创」
          const unchecked = Array.from(
            document.querySelectorAll('input[type="checkbox"]')
          ).find((c) => c.getBoundingClientRect().width > 0 && !c.checked);
          if (unchecked) {
            realClick(unchecked.closest("label") || unchecked);
            await sleep(600);
          }
          if (clickByText(["声明原创"])) {
            await sleep(1800);
          }
        }
      } catch (e) {}

      // 2) 更多设置：关闭「允许正文复制」（仅当前是红色开启态才点）
      try {
        const copyRow = leafRow("允许正文复制");
        const sw = copyRow && rowToggle(copyRow);
        if (sw && toggleOn(sw)) {
          reveal(copyRow);
          realClick(sw);
          await sleep(900);
          if (toggleOn(sw)) {
            realClick(sw); // 第一次未生效再拨一次
            await sleep(900);
          }
        }
      } catch (e) {}

      // 直接点击发布
      await sleep(1000);
      let published = false;
      const all = Array.from(document.querySelectorAll("button, a, [role=button]"));
      const publishBtn = all.find(
        (e) =>
          e.textContent.trim() === "发布" &&
          e.offsetParent !== null // 可见
      );
      if (publishBtn) {
        try {
          publishBtn.click();
          published = true;
        } catch (e) {}
      }

      if (published) {
        return {
          ok: true,
          method: "xhs-graphic",
          message: `已自动发布：封面 + ${contentPages.length} 页全文长图（共 ${uploaded} 张图），完整内容不截断`,
        };
      }
      return {
        ok: uploaded || filled,
        method: "xhs-graphic",
        message: `图文已准备（${uploaded} 张图，含全文长图），但未找到发布按钮，请手动点击发布`,
      };
        }
      })(p, phase);
    },
  };
})();
