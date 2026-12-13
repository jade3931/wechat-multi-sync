// ===== douyin 平台适配模块（适配层 / View）=====
// MVC 分离：本文件只做 douyin 平台自己的定位/填充/发布前设置逻辑。
// 公共工具（选择器查找、粘贴、CDP 真实输入、封面生成、图片上传等）
// 由 platform-adapter.js（Controller+Model）注入 window.WMS 提供。
// 修改本文件不会影响其它平台；注册进下面的平台对象表后自动生效。
(function () {
  window.WMS_PLATFORMS = window.WMS_PLATFORMS || {};
  window.WMS_PLATFORMS["douyin"] = {
    id: "douyin",
    version: "1.0.0",
    fill: function (p, phase) {
      return (async function (p, phase) {
        with (window.WMS || {}) {
      // 每步进度上报：弹窗日志 + 页面内诊断浮层双通道，中断时能定位卡在哪一步
      const say = (msg) => {
        overlayLog(msg);
        try {
          chrome.runtime
            .sendMessage({ type: "progress", stage: "fill", message: "抖音：" + msg })
            .catch(() => {});
        } catch (e) {}
      };
      const plain = mdToPlainText(p.markdown);
      say("生成封面与全文长图...");
      // 画面：设计好的标题封面 + 全文长图（最多 9 页）
      const pages = await generateArticleImages(p.title, plain, 9);
      const imgs = [await generateCoverImage(p.title), ...pages];
      // 与小红书完全一致（标题 + 摘要 + 引导语），引导语按视频形态微调。
      // 末尾 5 个话题不再以纯文本直接拼接，而是填充后逐个触发抖音话题
      // 联想面板点击插入（真实「#话题」）；纯文本话题作为兜底保留在文案里
      const full = buildXhsCaption(p.title, plain).replace(
        "📖 完整内容已做成图片，左滑阅读全文 👉",
        "🎬 完整内容做成了视频，看完记得点赞收藏 👍"
      );
      const CAP_LIMIT = 600;
      const lastNL = full.lastIndexOf("\n");
      const tagStr = lastNL >= 0 ? full.slice(lastNL + 1) : "";
      const tagKws = tagStr
        .split(/\s+/)
        .filter((t) => t.startsWith("#"))
        .map((t) => t.slice(1));
      const baseCaption = (lastNL >= 0 ? full.slice(0, lastNL + 1) : full).trimEnd();
      const plainCaption = baseCaption + "\n" + tagStr; // 含话题文本（CDP 修复兜底用）
      const safeCaption =
        plainCaption.length > CAP_LIMIT ? plainCaption.slice(0, CAP_LIMIT - 1) + "…" : plainCaption;

      // 清空 contenteditable / textarea 描述框，防止多次填充叠加
      const clearDesc = (el) => {
        try {
          if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
            setNativeValue(el, "");
            return;
          }
          el.focus();
          placeCaret(el);
          document.execCommand("selectAll", false, null);
          document.execCommand("delete", false, null);
        } catch (e) {}
      };
      // 填充 + 校验，超限自动重填
      const fillDesc = async (el) => {
        for (let i = 0; i < 2; i++) {
          clearDesc(el);
          // 正文不含话题（话题随后以真实话题方式逐个插入）
          insertPlainText(el, baseCaption) || pasteData(el, null, baseCaption);
          await sleep(800);
          const len = ((el.textContent || el.value || "") + "").length;
          if (len > 30 && len <= CAP_LIMIT + 20) return true;
        }
        return false;
      };

      // 作品名称（input，≤30 字）：标题与小红书一致，用完整文章标题
      const nameInput = await waitFor(
        () =>
          q([
            'input[placeholder*="作品标题"]',
            'input[placeholder*="作品名"]',
            'input[placeholder*="名称"]',
            'textarea[placeholder*="作品"]',
          ]),
        4000
      );
      let nameOk = false;
      if (nameInput) {
        setNativeValue(nameInput, p.title.slice(0, 30));
        await sleep(300);
        nameOk = ((nameInput.value || "") + "").trim().length >= 2;
      }

      // 视频入口（默认页签即「上传视频」）
      say("查找视频上传入口...");
      clickByText(["上传视频"]);
      await sleep(2000);
      const videoInput = await waitFor(
        () => q(['input[type="file"][accept*="video"]']),
        6000
      );
      say(videoInput ? "找到视频上传框，开始合成视频（约 " + Math.round(imgs.length * 2.5) + " 秒）..." : "未找到视频上传框");

      let videoDataURL = null;
      try {
        // 视频合成在扩展离屏文档（offscreen）执行：扩展页面豁免自动播放策略，
        // AudioContext 背景音乐全自动运行。页面内两条方案均已证伪：
        // 内容脚本 AudioContext 需手势（suspended 0 字节）、
        // MediaStreamTrackGenerator 产生损坏流（抖音拒收）
        say("请求后台合成视频（含背景音乐，约 " + Math.round(imgs.length * 2.5) + " 秒）...");
        const rec = await Promise.race([
          new Promise((resolve) => {
            try {
              chrome.runtime.sendMessage(
                { type: "record-video-request", images: imgs, secPerImage: 2.5 },
                (r) => {
                  void chrome.runtime.lastError;
                  resolve(r || { ok: false, error: "后台合成无响应" });
                }
              );
            } catch (e) {
              resolve({ ok: false, error: e.message });
            }
          }),
          sleep(150000).then(() => ({ ok: false, error: "后台合成超时" })),
        ]);
        if (rec && rec.ok && rec.dataUrl) {
          videoDataURL = rec.dataUrl;
          overlayLog("离屏视频合成完成");
          // 自动下载一份到本地（~/Downloads）供发布前试播（MP4 优先）
          try {
            const vExt = rec.ext || "webm";
            const a = document.createElement("a");
            a.href = videoDataURL;
            a.download = "douyin-video-preview-" + Date.now() + "." + vExt;
            document.body.appendChild(a);
            a.click();
            a.remove();
            overlayLog(
              "试播视频已触发下载（douyin-video-preview-xxx." + vExt +
              (vExt === "mp4" ? "，QuickTime 可直接播放）" : "，请用 Chrome 打开播放——QuickTime 不支持 VP9 画面）")
            );
          } catch (e) {
            overlayLog("试播下载失败：" + e.message);
          }
        } else {
          overlayLog("视频合成失败：" + ((rec && rec.error) || "未知"));
        }
      } catch (e) {
        overlayLog("视频合成抛错：" + (e && e.stack ? e.stack.split("\n")[0] : e));
      }

      // 描述框优先可见元素，避免粘进隐藏编辑器
      const descSelector = () =>
        qVisible([
          'div[contenteditable]:not([contenteditable=false])[data-placeholder*="描述"]',
          'div[contenteditable]:not([contenteditable=false])[data-placeholder*="简介"]',
          ".ql-editor[contenteditable]:not([contenteditable=false])",
          'textarea[placeholder*="描述"]',
          'div[contenteditable]:not([contenteditable=false])',
        ]);

      // 填充描述 + 逐个插入 5 个真实话题（触发联想面板点击）
      const fillDescAndTopics = async (el) => {
        const filled = await fillDesc(el);
        const modes = [];
        for (const kw of tagKws.slice(0, 5)) {
          const how = await insertRealTopic(el, kw);
          modes.push(kw + (how === "panel" ? "✓" : "文本"));
          await sleep(400);
        }
        overlayLog("话题：" + modes.join(" "));
        return filled;
      };

      // 自动上传封面：点击「设置封面」区「选择封面」→ 弹窗内找图片上传框 →
      // 上传设计好的封面图 → 点完成。失败不影响主流程（可手动补）
      const autoUploadCover = async () => {
        try {
          const coverBtn = Array.from(document.querySelectorAll("div, span, button")).find(
            (e) =>
              e.children.length === 0 &&
              (e.textContent || "").trim() === "选择封面" &&
              e.getBoundingClientRect().width > 0
          );
          if (!coverBtn) {
            overlayLog("未找到「选择封面」按钮，请手动设置封面");
            return false;
          }
          say("打开封面设置，自动上传设计好的封面...");
          realClick(coverBtn.closest("div, label, button") || coverBtn);
          await sleep(1800);
          let coverInput = await waitFor(
            () =>
              Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                (el.getAttribute("accept") || "").toLowerCase().includes("image")
              ) || null,
            4000
          );
          if (!coverInput) {
            // 弹窗内可能要先切「上传封面」页签才出现图片上传框
            clickByText(["上传封面"]);
            await sleep(1200);
            coverInput = await waitFor(
              () =>
                Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                  (el.getAttribute("accept") || "").toLowerCase().includes("image")
                ) || null,
              4000
            );
          }
          if (!coverInput) {
            overlayLog("封面弹窗内未找到上传入口，请手动设置封面");
            return false;
          }
          const ok = await uploadImages(coverInput, [imgs[0]], 1);
          await sleep(3500); // 等待封面裁剪预览加载
          // 封面弹窗的确认按钮是「保存」（v0.6.1 误点外层「完成」导致保存失败），
          // 优先保存，若弹窗关闭后仍有「完成」按钮再补点一次
          const saveBtn = findButtonByText(["保存", "保存并发布", "完成", "确定", "确认"]);
          if (saveBtn) {
            realClick(saveBtn);
            await sleep(1800);
          }
          const doneBtn = findButtonByText(["完成"]);
          if (doneBtn && doneBtn !== saveBtn) {
            realClick(doneBtn);
            await sleep(1200);
          }
          overlayLog(ok ? "封面已自动上传" : "封面文件注入失败，请手动设置封面");
          return !!ok;
        } catch (e) {
          overlayLog("封面自动上传异常：" + (e && e.message ? e.message : e));
          return false;
        }
      };

      // 处理「设置横封面获得更多流量」弹窗：点「设置横封面」→ 上传 16:9 横版
      // 设计封面 → 保存；打不开或找不到上传入口时点「暂不设置」收尾，
      // 绝不让弹窗留在页面上挡住发布
      const handleLandscapeCover = async () => {
        const skipPopup = async () => {
          const skip = findButtonByText(["暂不设置", "跳过"]);
          if (skip) {
            realClick(skip);
            await sleep(1000);
          }
        };
        try {
          const popupBtn = await waitFor(() => {
            const el = Array.from(document.querySelectorAll("div, span, button")).find(
              (e) =>
                e.children.length === 0 &&
                (e.textContent || "").trim() === "设置横封面" &&
                e.getBoundingClientRect().width > 0
            );
            return el || null;
          }, 5000, 400);
          if (!popupBtn) return "none";
          say("检测到横封面弹窗，自动设置横版封面...");
          realClick(popupBtn.closest("button, div, label") || popupBtn);
          await sleep(1800);
          let input = await waitFor(
            () =>
              Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                (el.getAttribute("accept") || "").toLowerCase().includes("image")
              ) || null,
            4000
          );
          if (!input) {
            clickByText(["上传封面", "上传"]);
            await sleep(1200);
            input = await waitFor(
              () =>
                Array.from(document.querySelectorAll('input[type="file"]')).find((el) =>
                  (el.getAttribute("accept") || "").toLowerCase().includes("image")
                ) || null,
              4000
            );
          }
          if (!input) {
            overlayLog("横封面弹窗未找到上传入口，点「暂不设置」跳过");
            await skipPopup();
            return "skip";
          }
          const hCover = await generateHorizontalCover(p.title);
          const ok = await uploadImages(input, [hCover], 1);
          await sleep(3500); // 等待横封面裁剪预览
          const saveBtn = findButtonByText(["保存", "完成", "确定", "确认"]);
          if (saveBtn) {
            realClick(saveBtn);
            await sleep(1500);
          }
          overlayLog(ok ? "横封面已自动上传" : "横封面注入失败，请手动处理弹窗");
          if (!ok) await skipPopup();
          return ok ? "ok" : "fail";
        } catch (e) {
          overlayLog("横封面处理异常：" + (e && e.message ? e.message : e));
          await skipPopup();
          return "fail";
        }
      };

      // 保存权限 → 不允许（扩展信息区）：定位「保存权限」标签，在其附近
      // 容器里点「不允许」选项；找不到时兜底全局匹配，绝不误报成功
      const setSavePermission = async () => {
        try {
          const findDeny = (root) =>
            Array.from((root || document).querySelectorAll("div, span, button, label")).find(
              (e) =>
                e.children.length === 0 &&
                (e.textContent || "").trim() === "不允许" &&
                e.getBoundingClientRect().width > 0
            );
          const label = Array.from(document.querySelectorAll("div, span, label")).find(
            (e) =>
              e.children.length === 0 &&
              (e.textContent || "").trim() === "保存权限" &&
              e.getBoundingClientRect().width > 0
          );
          if (label) {
            let container = label.parentElement;
            for (let up = 0; up < 4 && container; up++) {
              const opt = findDeny(container);
              if (opt && !opt.contains(label)) {
                realClick(opt.closest("label, div, button") || opt);
                await sleep(600);
                overlayLog("保存权限已设为「不允许」");
                return true;
              }
              container = container.parentElement;
            }
          }
          const opt = findDeny(document);
          if (opt) {
            realClick(opt.closest("label, div, button") || opt);
            await sleep(600);
            overlayLog("保存权限已设为「不允许」（全局匹配）");
            return true;
          }
          overlayLog("未找到「不允许」选项，请手动设置保存权限");
          return false;
        } catch (e) {
          overlayLog("保存权限设置异常：" + (e && e.message ? e.message : e));
          return false;
        }
      };

      // 自主声明改由后台 CDP 全程处理（选中→确定→验证关闭）：
      // v0.6.5 的「点击后读 DOM」判断在内容脚本侧不可靠，弹窗留在了页面上。
      // 这里不再处理声明，只保留保存权限的页面内设置

      if (videoDataURL && videoInput) {
        // 视频自动上传：最多 3 次提交，每次最多等 60 秒校验（抖音异步处理慢）。
        // 接受信号：上传面板消失，或出现视频预览元素
        let accepted = false;
        for (let attempt = 1; attempt <= 3 && !accepted; attempt++) {
          say("自动上传视频（第 " + attempt + "/3 次）...");
          const n = await uploadImages(videoInput, [videoDataURL], 1);
          if (!n) {
            overlayLog("视频文件注入失败，2 秒后重试");
            await sleep(2000);
            continue;
          }
          say("视频已提交，等待抖音校验（最多 60 秒）...");
          for (let i = 0; i < 12 && !accepted; i++) {
            await sleep(5000);
            accepted =
              !qVisible(['input[type="file"][accept*="video"]']) ||
              !!qVisible(["video", '[class*="video-player"]']);
            if (!accepted) overlayLog("抖音校验中...（" + (i + 1) + "/12）");
          }
          if (!accepted && attempt < 3) {
            overlayLog("视频未被接受，重新提交...");
            videoInput = await waitFor(() => q(['input[type="file"][accept*="video"]']), 4000);
            if (!videoInput) {
              // 上传框消失了 → 抖音已收下视频
              accepted = true;
              break;
            }
          }
        }
        if (accepted) {
          say("视频已被抖音接受，填充描述、话题与作品名称...");
          const desc = await waitFor(descSelector, 10000);
          const filled = desc ? await fillDescAndTopics(desc) : false;

          // 描述看门狗：抖音 AI（快速填写/发文助手）会在上传后自动改写描述
          // 为全文，导致 1000/1000 超限——持续监测，超 620 字立即清空重填
          for (let k = 0; k < 5; k++) {
            await sleep(4000);
            const cur = descSelector();
            if (!cur) continue;
            const curLen = ((cur.textContent || cur.value || "") + "").replace(/\s+/g, "").length;
            if (curLen > 620) {
              overlayLog("描述被抖音AI改写（" + curLen + " 字），自动恢复精简文案...");
              clearDesc(cur);
              insertPlainText(cur, safeCaption) || pasteData(cur, null, safeCaption);
            }
          }

          // 自动设计封面：上传合成视频同款标题封面图，随后处理横封面弹窗
          const coverOk = await autoUploadCover();
          const hCover = await handleLandscapeCover();
          // 保存权限不允许（自主声明由后台 CDP 在填充结束后统一处理）
          const permOk = await setSavePermission();

          say(
            "填充完成：" + baseCaption.length + " 字描述 + " + tagKws.length + " 个话题" +
            (nameOk ? " + 作品名称" : "") + (coverOk ? " + 封面" : "") +
            (hCover === "ok" ? " + 横封面" : hCover === "skip" ? "（横封面跳过）" : "") +
            (permOk ? " + 保存权限不允许" : "")
          );
          return {
            ok: true,
            method: "douyin-video",
            caption: safeCaption, // 供后台 CDP 描述修复使用（含话题文本兜底）
            message: `短视频已自动上传并校验通过（${imgs.length} 个画面串成，约 ${Math.round(imgs.length * 2.5)} 秒，含背景音乐），MP4 已下载到「下载」目录可试播；描述已填并插入 ${tagKws.length} 个话题${nameOk ? "、作品名称已填" : ""}${coverOk ? "、竖封面已自动上传" : "、竖封面请手动确认"}${hCover === "ok" ? "、横封面已自动设置" : hCover === "skip" ? "、横封面弹窗已跳过" : ""}${permOk ? "、保存权限已设为不允许" : "、保存权限请手动设置"}；自主声明将由后台真实点击选「个人观点」并关闭；请确认后手动点击发布`,
          };
        }
        // 上传始终未通过：不降级图文（用户要视频作品）。描述与话题照常填充，
        // 视频文件已下载，用户手动拖入右侧上传区即可
        say("视频自动上传未通过校验，请把「下载」目录里的 webm 手动拖入上传区");
        const desc2 = await waitFor(descSelector, 8000);
        if (desc2) await fillDescAndTopics(desc2);
        return {
          ok: true,
          method: "douyin-video-manual",
          caption: safeCaption,
          message: `视频文件已下载到「下载」目录（douyin-video-preview-xxx.webm，请用 Chrome 播放），但自动上传未通过抖音校验，请手动将文件拖入右侧上传区；描述与话题已自动填好${nameOk ? "、作品名称已填" : ""}`,
        };
      }

      // 降级：图文模式（封面 + 长图，不发视频）
      say("视频录制不可用或被抖音拒收，降级为图文模式（上传封面 + 长图）...");
      clickByText(["图文"]);
      await sleep(2000);
      const fileInput = await waitFor(
        () => q(['input[type="file"][accept*="image"]']),
        10000
      );
      let uploaded = 0;
      if (fileInput) {
        uploaded = await uploadImages(fileInput, imgs, 18);
        await sleep(4000);
      }
      const desc2 = await waitFor(
        () =>
          q([
            'div[contenteditable]:not([contenteditable=false])[data-placeholder*="描述"]',
            'div[contenteditable]:not([contenteditable=false])[data-placeholder*="简介"]',
            ".ql-editor[contenteditable]:not([contenteditable=false])",
            'textarea[placeholder*="描述"]',
            'div[contenteditable]:not([contenteditable=false])',
          ]),
        8000
      );
      const filled2 = desc2 ? await fillDescAndTopics(desc2) : false;
      if (uploaded || filled2) {
        return {
          ok: true,
          method: "douyin-graphic",
          caption: safeCaption, // 供后台 CDP 描述修复使用
          message: `已降级图文：上传 ${uploaded} 张图（首图即封面），描述 ${baseCaption.length} 字 + ${tagKws.length} 个真实话题（≤600 上限）${nameOk ? "、作品名称已填" : ""}${filled2 ? "填充完成" : "填充失败请手动粘贴"}`,
        };
      }
      return clipboardFallback(safeCaption, null, "未能进入抖音发布页，文案已复制，请手动操作");
        }
      })(p, phase);
    },
  };
})();
