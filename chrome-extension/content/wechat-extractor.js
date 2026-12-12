// content/wechat-extractor.js — 在微信公众号文章页提取标题/作者/正文
// 由 popup 通过 chrome.scripting.executeScript 注入（files + func 两段式）

function __wms_extractArticle() {
  const titleEl = document.querySelector("#activity-name") ||
    document.querySelector('meta[property="og:title"]');
  const title = titleEl
    ? (titleEl.tagName === "META" ? titleEl.content : titleEl.textContent.trim())
    : document.title;
  const authorEl = document.querySelector("#js_name");
  const author = authorEl ? authorEl.textContent.trim() : "";

  const contentEl = document.querySelector("#js_content");
  if (!contentEl) {
    return { ok: false, error: "未找到正文节点 #js_content，请确认当前页面是公众号文章" };
  }

  // 解除懒加载
  contentEl.querySelectorAll("img").forEach((img) => {
    const ds = img.getAttribute("data-src");
    if (ds) img.setAttribute("src", ds);
  });

  // 需要转换器先注入（lib/converter.js）
  if (typeof window.__wms_htmlToMarkdown !== "function") {
    return { ok: false, error: "转换器未加载" };
  }

  const { markdown, images } = window.__wms_htmlToMarkdown(contentEl);

  // 清洗后的富文本 HTML（图片用占位符，background 统一替换为 dataURL）
  const clone = contentEl.cloneNode(true);
  clone.querySelectorAll("script,style,svg,video,iframe").forEach((el) => el.remove());
  clone.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("data-src") || img.getAttribute("src") || "";
    const idx = images.indexOf(src);
    if (idx >= 0) img.setAttribute("src", `__WMS_IMG_${idx + 1}__`);
    img.removeAttribute("data-src");
  });

  return {
    ok: true,
    title,
    author,
    markdown,
    html: clone.innerHTML,
    images,
    url: location.href,
  };
}
