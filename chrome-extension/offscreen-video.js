// Offscreen 离屏文档：视频合成引擎。
// 扩展页面（chrome-extension://）不受浏览器自动播放策略限制，AudioContext
// 可以无需用户手势直接运行——背景音乐在此全自动合成并烧进视频。
// 此前两条页面内方案均已证伪：AudioContext 在内容脚本中因无手势而 suspended
// （音轨 0 字节）；MediaStreamTrackGenerator 产生损坏的 Opus/VP9 流
//（ffprobe 实测 "Error parsing Opus packet header" + "Failed to read frame
// header"，抖音因此拒收整个视频）。本方案使用 v0.5.7 已验证产出完好的
// AudioContext 合成链路。

let busy = false;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "record-video") {
    if (busy) {
      sendResponse({ ok: false, error: "离屏文档正在合成中" });
      return;
    }
    busy = true;
    recordVideo(msg.images, msg.secPerImage)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e && e.message }))
      .finally(() => {
        busy = false;
        // 合成完毕，主动关闭离屏文档释放资源
        chrome.runtime.sendMessage({ type: "close-offscreen" }).catch(() => {});
      });
    return true; // 异步 sendResponse
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 合成轻音乐 BGM（纯 WebAudio 生成，无版权问题）：
// C→G→Am→F 琶音循环 + 低八度衬底，正弦波 + 指数衰减，音量 0.12 很轻
function createBgmStream(durationSec) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const ac = new AC(); // 扩展页面豁免自动播放策略：直接运行
    const dest = ac.createMediaStreamDestination();
    const master = ac.createGain();
    master.gain.value = 0.12;
    master.connect(dest);
    const chords = [
      [261.63, 329.63, 392.0], // C
      [196.0, 246.94, 293.66], // G
      [220.0, 261.63, 329.63], // Am
      [174.61, 220.0, 261.63], // F
    ];
    const beat = 0.5;
    const t0 = ac.currentTime + 0.05;
    let t = t0;
    let ci = 0;
    while (t < t0 + durationSec) {
      const chord = chords[ci++ % chords.length];
      for (let n = 0; n < 3; n++) {
        const notes = [chord[n], chord[(n + 1) % 3] / 2]; // 琶音 + 低八度衬底
        for (const f of notes) {
          const osc = ac.createOscillator();
          const g = ac.createGain();
          osc.type = "sine";
          osc.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.5, t + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t + beat * 0.95);
          osc.connect(g);
          g.connect(master);
          osc.start(t);
          osc.stop(t + beat);
        }
        t += beat;
        if (t >= t0 + durationSec) break;
      }
    }
    return { stream: dest.stream, stop: () => { try { ac.close(); } catch (e) {} } };
  } catch (e) {
    return null;
  }
}

async function recordVideo(dataUrls, secPerImage) {
  const logs = [];
  const log = (m) => {
    logs.push(m);
    try {
      chrome.runtime
        .sendMessage({ type: "progress", stage: "fill", message: "视频合成：" + m })
        .catch(() => {});
    } catch (e) {}
  };
  if (typeof MediaRecorder === "undefined") {
    return { ok: false, error: "环境不支持 MediaRecorder" };
  }

  const imgs = [];
  for (const d of (dataUrls || []).slice(0, 10)) {
    try {
      imgs.push(
        await new Promise((res, rej) => {
          const im = new Image();
          im.onload = () => res(im);
          im.onerror = rej;
          im.src = d;
        })
      );
    } catch (e) { /* 跳过加载失败图片 */ }
  }
  if (imgs.length < 1) return { ok: false, error: "图片全部加载失败" };

  const W = 1080, H = 1440;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const drawCover = (img, alpha = 1) => {
    const r = Math.max(W / img.width, H / img.height);
    const w = img.width * r, h = img.height * r;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = alpha;
    ctx.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
    ctx.restore();
  };
  drawCover(imgs[0], 1);

  const drawSequence = async () => {
    // v0.6.5：去掉黑场淡入。抖音封面取自视频开头帧，之前的淡入让首帧
    // 接近全黑（用户反馈「封面太暗看不到字体」）；现在每页全亮起始，
    // 页与页之间仅保留交叉淡出过渡
    for (let i = 0; i < imgs.length; i++) {
      const seg = secPerImage * 1000;
      drawCover(imgs[i], 1); // 全亮起始，无黑场
      await sleep(seg * 0.85); // 静置
      if (i < imgs.length - 1) {
        for (let t = 1; t <= 6; t++) { // 交叉淡出到下一页
          drawCover(imgs[i], 1);
          ctx.globalAlpha = t / 6;
          const nx = imgs[i + 1];
          const r = Math.max(W / nx.width, H / nx.height);
          ctx.drawImage(nx, (W - nx.width * r) / 2, (H - nx.height * r) / 2, nx.width * r, nx.height * r);
          ctx.globalAlpha = 1;
          await sleep((seg * 0.15) / 6);
        }
      } else {
        await sleep(seg * 0.15);
      }
    }
  };

  // 录制一轮：withAudio=true 时混入 AudioContext 合成 BGM
  const recordOnce = async (withAudio) => {
    const stream = canvas.captureStream(30);
    let bgm = null;
    if (withAudio) {
      try {
        bgm = createBgmStream(imgs.length * secPerImage + 1);
        if (bgm && bgm.stream.getAudioTracks().length) {
          bgm.stream.getAudioTracks().forEach((tr) => stream.addTrack(tr));
        } else {
          bgm = null;
        }
      } catch (e) {
        log("BGM 合成失败（降级无音轨）：" + e.message);
        bgm = null;
      }
    }
    // 优先 MP4（H.264+AAC）：QuickTime 可直接播放、抖音兼容性最好；
    // 环境不支持 MP4 编码时退回 WebM（VP9/Opus）
    const mimes = withAudio
      ? [
          'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
          'video/mp4;codecs="avc1.4D401F,mp4a.40.2"',
          "video/mp4",
          "video/webm;codecs=vp9,opus",
          "video/webm;codecs=vp8,opus",
          "video/webm",
        ]
      : [
          'video/mp4;codecs="avc1.42E01E"',
          'video/mp4;codecs="avc1.4D401F"',
          "video/mp4",
          "video/webm;codecs=vp9",
          "video/webm;codecs=vp8",
          "video/webm",
        ];
    let rec = null;
    let usedMime = null;
    for (const m of mimes) {
      try {
        if (!MediaRecorder.isTypeSupported(m)) continue;
        rec = new MediaRecorder(stream, { mimeType: m, videoBitsPerSecond: 4000000 });
        usedMime = m;
        break;
      } catch (e) {
        log("MediaRecorder(" + m + ") 创建失败：" + e.message);
      }
    }
    if (!rec) {
      log("无可用的 MediaRecorder 编码（音轨=" + withAudio + "）");
      return null;
    }
    log("录制开始：mime=" + usedMime + " 音轨=" + withAudio + " 帧数=" + imgs.length);
    const chunks = [];
    let recErr = null;
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onerror = (e) => { recErr = (e.error && e.error.message) || "recorder error"; };
    const stopped = new Promise((res) => { rec.onstop = res; });
    rec.start(1000);
    try {
      await drawSequence();
    } catch (e) {
      log("画面渲染异常：" + e.message);
      try { rec.stop(); } catch (e2) {}
      if (bgm) bgm.stop();
      return null;
    }
    rec.stop();
    await stopped;
    if (bgm) bgm.stop();
    if (recErr) log("录制器报错：" + recErr);
    const isMp4 = (usedMime || "").includes("mp4");
    const blob = new Blob(chunks, { type: isMp4 ? "video/mp4" : "video/webm" });
    log("录制结束：格式=" + (isMp4 ? "mp4" : "webm") + " blob=" + Math.round(blob.size / 1024) + "KB 分片=" + chunks.length);
    if (blob.size < 10000) return null; // 录制异常
    const dataUrl = await new Promise((res) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.readAsDataURL(blob);
    });
    return { dataUrl, blob, ext: isMp4 ? "mp4" : "webm" };
  };

  // 录制后在离屏文档内解码自检：音频损坏则自动重录无声版，
  // 保证交给抖音的文件一定有效
  const validateBlob = async (blob) => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return true;
      const ac = new AC();
      try {
        await ac.decodeAudioData(await blob.arrayBuffer());
        return true;
      } catch (e) {
        log("音频解码校验失败：" + e.message);
        return false;
      } finally {
        try { ac.close(); } catch (e2) {}
      }
    } catch (e) {
      return true;
    }
  };

  let result = await recordOnce(true);
  if (result) {
    const audioOk = await validateBlob(result.blob);
    if (!audioOk) {
      log("带音轨录制产出损坏，自动重录无声版...");
      result = null;
    }
  }
  if (!result) {
    result = await recordOnce(false);
  }
  if (!result) {
    return { ok: false, error: "视频录制彻底失败" };
  }
  log("视频合成完成（约 " + Math.round(imgs.length * secPerImage) + " 秒）");
  return { ok: true, dataUrl: result.dataUrl, ext: result.ext, logs };
}
