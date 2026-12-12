#!/usr/bin/env python3
"""
fetch_wechat_article.py — 抓取微信公众号文章并转换为 Markdown + 本地图片。

用法:
  python3 fetch_wechat_article.py <公众号文章URL或本地HTML路径> --output <输出目录>

输出:
  <output>/article.md      转换后的 Markdown（图片引用已重写为本地相对路径）
  <output>/article.html    清洗后的富文本 HTML（图片指向本地文件，供不支持 Markdown 的编辑器粘贴使用）
  <output>/images/         全部下载的图片
  <output>/meta.json       标题、作者、发布时间、图片清单等元信息

说明:
  - 微信图片 CDN (mmbiz.qpic.cn) 有防盗链，脚本以合法 Referer 下载到本地，
    发布到其他平台时必须用本地文件重新上传，不能直接热链。
  - 微信文章正文图片普遍使用 data-src 懒加载，脚本已处理。
  - 依赖: requests, beautifulsoup4 (pip3 install requests beautifulsoup4)
"""

import argparse
import json
import os
import re
import sys
from urllib.parse import urlparse, parse_qs

import requests
from bs4 import BeautifulSoup, NavigableString, Tag

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
    "Referer": "https://mp.weixin.qq.com/",
}

BLOCK_TAGS = {"p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "blockquote",
              "pre", "table", "hr", "li", "tr", "figure", "figcaption"}
# 块级容器：必须按块处理（块与块之间加空行），否则换行会丢失
CONTAINER_TAGS = {"div", "section", "article", "main", "body"}


def fetch_html(source: str) -> str:
    if re.match(r"^https?://", source):
        resp = requests.get(source, headers=HEADERS, timeout=30)
        resp.raise_for_status()
        resp.encoding = "utf-8"
        return resp.text
    with open(source, "r", encoding="utf-8") as f:
        return f.read()


def pick_ext(img_url: str, fallback="jpg") -> str:
    q = parse_qs(urlparse(img_url).query)
    fmt = (q.get("wx_fmt") or [None])[0]
    if fmt:
        fmt = fmt.lower()
        if fmt in ("jpeg",):
            fmt = "jpg"
        if fmt in ("jpg", "png", "gif", "webp", "svg"):
            return fmt
    path = urlparse(img_url).path.lower()
    for ext in ("jpg", "png", "gif", "webp"):
        if path.endswith("." + ext):
            return ext
    return fallback


def download_image(img_url: str, images_dir: str, index: int) -> str | None:
    if img_url.startswith("//"):
        img_url = "https:" + img_url
    if not img_url.startswith("http"):
        return None
    ext = pick_ext(img_url)
    filename = f"img_{index:03d}.{ext}"
    filepath = os.path.join(images_dir, filename)
    if os.path.exists(filepath) and os.path.getsize(filepath) > 0:
        return filename
    try:
        resp = requests.get(img_url, headers=HEADERS, timeout=30)
        resp.raise_for_status()
        with open(filepath, "wb") as f:
            f.write(resp.content)
        return filename
    except Exception as e:
        print(f"  [warn] 图片下载失败 {img_url[:80]}...: {e}", file=sys.stderr)
        return None


def clean_text(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def inline_md(node, ctx) -> str:
    """把节点转成行内 markdown（不含块级换行）。"""
    if isinstance(node, NavigableString):
        return clean_text(str(node)) if str(node).strip() else ""
    if not isinstance(node, Tag):
        return ""
    name = node.name.lower()
    inner = "".join(inline_md(c, ctx) for c in node.children)
    if name in ("strong", "b"):
        return f"**{inner.strip()}**" if inner.strip() else ""
    if name in ("em", "i"):
        return f"*{inner.strip()}*" if inner.strip() else ""
    if name == "a":
        href = node.get("href", "")
        if href.startswith("javascript") or not inner.strip():
            return inner
        return f"[{inner.strip()}]({href})"
    if name == "img":
        return render_img(node, ctx)
    if name == "br":
        return "\n"
    if name == "span":
        return inner
    if name in CONTAINER_TAGS or name in BLOCK_TAGS:
        return block_md(node, ctx)
    return inner


def render_img(node: Tag, ctx) -> str:
    src = node.get("data-src") or node.get("src") or ""
    if not src:
        return ""
    # 同一 URL 只下载一次
    cached = ctx["downloaded"].get(src)
    if cached is not None:
        return cached
    ctx["downloaded"][src] = ""  # 先占位，避免重入时重复下载
    ctx["img_index"] += 1
    idx = ctx["img_index"]
    filename = download_image(src, ctx["images_dir"], idx)
    if not filename:
        ctx["failed_imgs"].append(src)
        return ""
    ctx["images"].append({"index": idx, "file": filename, "url": src})
    alt = clean_text(node.get("alt", "") or "")
    result = f"![{alt}](images/{filename})"
    ctx["downloaded"][src] = result
    return result


def block_md(node: Tag, ctx) -> str:
    name = node.name.lower()
    if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
        level = int(name[1])
        text = "".join(inline_md(c, ctx) for c in node.children).strip()
        return f"{'#' * level} {text}" if text else ""
    if name == "p":
        text = "".join(inline_md(c, ctx) for c in node.children)
        return text.strip()
    if name == "ul":
        items = []
        for li in node.find_all("li", recursive=False):
            text = "".join(inline_md(c, ctx) for c in li.children).strip()
            if text:
                items.append(f"- {text}")
        return "\n".join(items)
    if name == "ol":
        items = []
        n = 0
        for li in node.find_all("li", recursive=False):
            text = "".join(inline_md(c, ctx) for c in li.children).strip()
            if text:
                n += 1
                items.append(f"{n}. {text}")
        return "\n".join(items)
    if name == "blockquote":
        text = "".join(inline_md(c, ctx) for c in node.children).strip()
        if not text:
            return ""
        return "\n".join("> " + line for line in text.split("\n"))
    if name in ("pre",):
        code = node.get_text().strip("\n")
        lang = ""
        code_tag = node.find("code")
        if code_tag and code_tag.get("class"):
            for cls in code_tag.get("class"):
                if cls.startswith("language-"):
                    lang = cls.replace("language-", "")
        return f"```{lang}\n{code}\n```"
    if name == "table":
        return table_md(node, ctx)
    if name == "hr":
        return "---"
    # section / div / figure 等容器：逐块拼接
    parts = []
    for child in node.children:
        if isinstance(child, Tag) and child.name.lower() in BLOCK_TAGS:
            parts.append(block_md(child, ctx))
        else:
            parts.append(inline_md(child, ctx))
    return "\n\n".join(p for p in parts if p.strip())


def table_md(node: Tag, ctx) -> str:
    rows = node.find_all("tr")
    if not rows:
        return ""
    lines = []
    for i, tr in enumerate(rows):
        cells = [clean_text(td.get_text()) for td in tr.find_all(["td", "th"])]
        if not cells:
            continue
        lines.append("| " + " | ".join(cells) + " |")
        if i == 0:
            lines.append("|" + "|".join([" --- "] * len(cells)) + "|")
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="抓取微信公众号文章转 Markdown")
    parser.add_argument("source", help="公众号文章 URL 或本地 HTML 文件路径")
    parser.add_argument("--output", "-o", default="article_out", help="输出目录")
    args = parser.parse_args()

    os.makedirs(args.output, exist_ok=True)
    images_dir = os.path.join(args.output, "images")
    os.makedirs(images_dir, exist_ok=True)

    html = fetch_html(args.source)
    soup = BeautifulSoup(html, "html.parser")

    title_el = soup.find(id="activity-name") or soup.find("meta", property="og:title")
    title = ""
    if title_el:
        title = clean_text(title_el.get_text()) if title_el.name != "meta" else title_el.get("content", "")
    author_el = soup.find(id="js_name") or soup.find("meta", property="og:article:author")
    author = ""
    if author_el:
        author = clean_text(author_el.get_text()) if author_el.name != "meta" else author_el.get("content", "")
    # 发布时间优先取 JS 变量里的 createTime（毫秒时间戳）
    publish_time = ""
    m = re.search(r'createTime\s*[:=]\s*[\'"]?(\d{13})', html)
    if m:
        import datetime
        publish_time = datetime.datetime.fromtimestamp(
            int(m.group(1)) / 1000).strftime("%Y-%m-%d %H:%M")

    content = soup.find(id="js_content")
    if content is None:
        print("[error] 未找到正文节点 #js_content，请确认是公众号文章页（mp.weixin.qq.com）且无需登录即可查看。", file=sys.stderr)
        sys.exit(1)
    # 解除懒加载：把 data-src 同步到 src（渲染用），转换时优先 data-src
    for img in content.find_all("img"):
        if img.get("data-src"):
            img["src"] = img["data-src"]

    ctx = {"images_dir": images_dir, "img_index": 0, "images": [], "failed_imgs": [], "downloaded": {}}
    md_body = block_md(content, ctx)
    md_body = re.sub(r"\n{3,}", "\n\n", md_body).strip()

    md = f"# {title}\n\n"
    if author or publish_time:
        md += f"> 作者：{author or '未知'}　发布时间：{publish_time or '未知'}\n\n"
    md += md_body + "\n"

    md_path = os.path.join(args.output, "article.md")
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(md)

    # 清洗后的富文本 HTML（图片指向本地 images/，供富文本编辑器粘贴）
    content["style"] = ""
    for tag in content.find_all(["style", "script", "svg", "video", "iframe"]):
        tag.decompose()
    html_path = os.path.join(args.output, "article.html")
    with open(html_path, "w", encoding="utf-8") as f:
        f.write(str(content))

    meta = {
        "title": title,
        "author": author,
        "publish_time": publish_time,
        "source": args.source,
        "word_count": len(re.sub(r"\s", "", md_body)),
        "images": ctx["images"],
        "failed_images": ctx["failed_imgs"],
        "output_dir": os.path.abspath(args.output),
    }
    meta_path = os.path.join(args.output, "meta.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    print(json.dumps({
        "title": title,
        "author": author,
        "word_count": meta["word_count"],
        "images_ok": len(ctx["images"]),
        "images_failed": len(ctx["failed_imgs"]),
        "markdown": md_path,
        "html": html_path,
        "meta": meta_path,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
