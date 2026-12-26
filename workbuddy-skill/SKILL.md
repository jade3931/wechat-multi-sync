---
name: wechat-multi-sync
version: 0.9.6
display_name: 公众号多平台同步助手
display_name_en: WeChat Multi Sync
description: "公众号多平台同步助手，公众号文章一键同步/多平台分发到 CSDN、知乎、掘金、简书、今日头条、百家号、小红书、抖音。当用户要求「同步公众号文章」「公众号一键分发」「多平台发布」「把文章发到知乎/掘金/CSDN/头条/百家号/小红书/抖音」时使用。抓取公众号文章转 Markdown + 浏览器自动化在各平台后台发布，默认先存草稿、经用户确认后正式发布。"
description_zh: "公众号多平台同步助手：把微信公众号文章一键同步/多平台分发到 CSDN、知乎、掘金、简书、今日头条、百家号、小红书、抖音。抓取公众号文章转 Markdown + 浏览器自动化在各平台后台发布，默认先存草稿、经用户确认后正式发布。"
description_en: "WeChat Multi Sync — sync a WeChat Official Account article to 8 platforms (CSDN, Zhihu, Juejin, Jianshu, Toutiao, Baijiahao, Xiaohongshu, Douyin) in one click. Fetches the article into Markdown with local images, then publishes via browser automation as drafts for confirmation."
examples_zh: ["把这篇公众号文章一键同步到 8 个平台", "公众号文章分发到知乎、掘金和 CSDN，先存草稿", "帮我把链接里的文章多发到几个自媒体平台"]
examples_en: ["Sync this WeChat article to 8 platforms", "Distribute the article to Zhihu, Juejin and CSDN as drafts", "Publish this link to multiple content platforms"]
agent_created: true
author: jade3931
author_email: 506246544@qq.com
author_profile: 黄公子论AI（公众号）｜https://github.com/jade3931
homepage: https://github.com/jade3931/wechat-multi-sync
---

# Wechat Multi Sync — 公众号文章多平台一键分发

## Overview

本技能把一篇微信公众号文章分发到多个内容平台。核心流程：

1. **抓取**：用脚本把公众号文章（URL）转为 Markdown + 本地图片 + 清洗后的富文本 HTML
2. **适配**：按目标平台改写内容形态（长文平台用 Markdown/富文本；小红书/抖音改写为短文案+配图）
3. **发布**：用浏览器自动化（WorkBuddy 内置浏览器或浏览器控制能力）在各平台创作后台操作，**默认存草稿**，汇总给用户确认后再发布

支持平台：CSDN、知乎、掘金、简书、今日头条、百家号、小红书、抖音。

## 前置条件

- 目标平台浏览器有登录态。发布前先检查各平台登录状态；未登录时提示用户在 WorkBuddy 内置浏览器或 Chrome 中手动登录一次，不要尝试代填账号密码。
- Python 依赖：`pip3 install requests beautifulsoup4`（抓取脚本需要）。

## Workflow

### Step 1: 抓取文章

```bash
python3 <skill-dir>/scripts/fetch_wechat_article.py "<公众号文章URL>" --output <工作目录>/<文章名>
```

- 输入支持公众号 URL（mp.weixin.qq.com/s/...）或本地保存的微信文章 HTML 文件。
- 输出：`article.md`（Markdown）、`article.html`（本地化图片的富文本）、`images/`（全部图片）、`meta.json`（标题/作者/字数/图片清单）。
- 检查返回的 `images_failed`：若图片下载失败，告知用户哪些图缺失；`word_count` 用于判断平台适配。
- 若用户给的是本地 Markdown/文本而非公众号链接，跳过抓取，直接以该文件为内容源，把图片复制到工作目录 `images/`。

### Step 2: 确定目标平台并适配内容

与用户确认本次要发的平台列表（用户说"一键同步"时默认全部 9 个平台，除非用户另有指定）。按平台类型分类处理：

**长文平台（Markdown 直接可用）**：CSDN、掘金、简书 —— 直接用 `article.md`（去掉一级标题行，标题单独填）。
**长文平台（需富文本或转换）**：知乎（可粘贴 Markdown）、今日头条、百家号 —— 用 `article.md` 或渲染后的 `article.html`，见各平台文档。
**短内容平台（必须改写）**：小红书、抖音 —— 重新提炼 ≤1000 字文案 + 选配图，**不能**直接贴长文。

读取对应平台文档 `references/platforms/<platform>.md` 获取入口 URL、发布步骤、限制与注意事项。小红书若用户环境中已启用专门的小红书运营类技能，则优先用该技能发布。

### Step 3: 发布（浏览器自动化，默认草稿优先）

使用浏览器自动化能力（WorkBuddy 内置浏览器或已连接的浏览器控制工具）执行各平台文档中的步骤：

1. 先打开平台后台，检测登录态；未登录 → 暂停该平台并告知用户。
2. 按平台文档逐步填标题、正文、图片、设置。
3. **先存草稿**（或停在发布确认前的状态），记录每一步结果。
4. 图片上传优先用平台的文件上传控件选择 `images/` 下文件；若自动化上传失败，记录缺图状态，先完成文字部分并告知用户人工补图。

### Step 4: 汇总确认与正式发布

草稿全部完成后，向用户输出一张汇总表：平台 / 状态（草稿已存/待登录/失败）/ 草稿位置 / 待确认事项（如小红书改写文案、待补图片）。用户确认后，逐平台点击「发布」，记录最终文章 URL，输出最终同步报告（平台 + 链接 + 备注）。

## 重要约束

- **导流内容清理**：发往小红书、抖音、百家号、知乎的内容必须提醒用户正文中的微信号/二维码/加群等导流信息可能被拒审或限流，建议在适配时删除（先问用户）。
- **图片防盗链**：微信图片必须用脚本下载到本地再上传，禁止在目标平台直接引用 mmbiz.qpic.cn 链接。
- **账号安全**：绝不代填账号密码；登录一律交给用户手动完成。
- **失败处理**：单个平台失败不阻塞其他平台；所有失败记录进汇总表，最后统一反馈。
- **频率限制**：百家号等平台对新号有每日发文条数限制，触发限制时记录并跳过。

## Resources

### scripts/

- `scripts/fetch_wechat_article.py` — 公众号文章抓取与转换（URL/本地 HTML → Markdown + 图片 + 富文本 + meta.json）

### references/

- `references/platforms/csdn.md` — CSDN 发布步骤
- `references/platforms/zhihu.md` — 知乎专栏发布步骤
- `references/platforms/juejin.md` — 掘金发布步骤
- `references/platforms/jianshu.md` — 简书发布步骤
- `references/platforms/toutiao.md` — 今日头条（头条号）发布步骤
- `references/platforms/baijiahao.md` — 百家号发布步骤
- `references/platforms/xiaohongshu.md` — 小红书图文笔记改写与发布
- `references/platforms/douyin.md` — 抖音图文发布与内容改写

仅加载本次目标平台的文档，不要一次全部读入。
