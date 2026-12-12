// lib/converter.js — 轻量 HTML → Markdown 转换器
// 从微信文章 DOM 转换，逻辑与 workbuddy-skill/scripts/fetch_wechat_article.py 对齐
// 注入到微信文章页的隔离世界执行

(function () {
  const BLOCK = new Set(["p","h1","h2","h3","h4","h5","h6","ul","ol","blockquote",
    "pre","table","hr","li","tr","figure","figcaption"]);
  const CONTAINER = new Set(["div","section","article","main","body"]);
  const fmtMap = { jpeg: "jpg" };

  function cleanText(s) {
    return String(s).replace(/\s+/g, " ").trim();
  }

  function pickUrl(img) {
    return img.getAttribute("data-src") || img.getAttribute("src") || "";
  }

  // img 节点 → markdown 占位，图片收集到 ctx.images，由 background 批量转 dataURL
  function renderImg(img, ctx) {
    const url = pickUrl(img);
    if (!url) return "";
    ctx.images.push(url);
    const idx = ctx.images.length; // 1-based
    const alt = cleanText(img.getAttribute("alt") || "");
    return `![${alt}](__WMS_IMG_${idx}__)`;
  }

  function inline(node, ctx) {
    if (node.nodeType === Node.TEXT_NODE) return cleanText(node.textContent);
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    const inner = Array.from(node.childNodes).map((c) => inline(c, ctx)).join("");
    switch (tag) {
      case "strong": case "b":
        return inner.trim() ? `**${inner.trim()}**` : "";
      case "em": case "i":
        return inner.trim() ? `*${inner.trim()}*` : "";
      case "a": {
        const href = node.getAttribute("href") || "";
        if (!href || href.startsWith("javascript")) return inner;
        return `[${inner.trim()}](${href})`;
      }
      case "img": return renderImg(node, ctx);
      case "br": return "\n";
      case "span": return inner;
      default:
        if (BLOCK.has(tag) || CONTAINER.has(tag)) return block(node, ctx);
        return inner;
    }
  }

  function table(node, ctx) {
    const rows = Array.from(node.querySelectorAll("tr"));
    const lines = [];
    rows.forEach((tr, i) => {
      const cells = Array.from(tr.querySelectorAll("td,th")).map((td) => cleanText(td.textContent));
      if (!cells.length) return;
      lines.push("| " + cells.join(" | ") + " |");
      if (i === 0) lines.push("|" + cells.map(() => " --- ").join("|") + "|");
    });
    return lines.join("\n");
  }

  function block(node, ctx) {
    const tag = node.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      const level = +tag[1];
      const text = Array.from(node.childNodes).map((c) => inline(c, ctx)).join("").trim();
      return text ? "#".repeat(level) + " " + text : "";
    }
    if (tag === "p") {
      return Array.from(node.childNodes).map((c) => inline(c, ctx)).join("").trim();
    }
    if (tag === "ul" || tag === "ol") {
      const items = Array.from(node.children).filter((li) => li.tagName.toLowerCase() === "li");
      return items
        .map((li, i) => {
          const text = Array.from(li.childNodes).map((c) => inline(c, ctx)).join("").trim();
          if (!text) return "";
          return tag === "ol" ? `${i + 1}. ${text}` : `- ${text}`;
        })
        .filter(Boolean)
        .join("\n");
    }
    if (tag === "blockquote") {
      const text = Array.from(node.childNodes).map((c) => inline(c, ctx)).join("").trim();
      return text ? text.split("\n").map((l) => "> " + l).join("\n") : "";
    }
    if (tag === "pre") {
      const codeEl = node.querySelector("code");
      const code = (codeEl || node).textContent.replace(/^\n+|\n+$/g, "");
      let lang = "";
      if (codeEl && codeEl.className) {
        const m = codeEl.className.match(/language-([\w-]+)/);
        if (m) lang = m[1];
      }
      return "```" + lang + "\n" + code + "\n```";
    }
    if (tag === "table") return table(node, ctx);
    if (tag === "hr") return "---";
    // 容器：块级子元素用 block，行内用 inline，块与块之间空行
    const parts = Array.from(node.childNodes).map((c) => {
      if (c.nodeType === Node.ELEMENT_NODE) {
        const t = c.tagName.toLowerCase();
        if (BLOCK.has(t) || CONTAINER.has(t)) return block(c, ctx);
      }
      return inline(c, ctx);
    });
    return parts.filter((p) => p.trim()).join("\n\n");
  }

  function htmlToMarkdown(rootEl) {
    const ctx = { images: [] };
    let md = block(rootEl, ctx);
    md = md.replace(/\n{3,}/g, "\n\n").trim();
    return { markdown: md, images: ctx.images };
  }

  window.__wms_htmlToMarkdown = htmlToMarkdown;
})();
