# wechat-multi-sync — 公众号文章多平台一键同步

把一篇微信公众号文章同步到 **CSDN、知乎、掘金、简书、今日头条、百家号、微博、小红书、抖音** 共 9 个平台。

包含两部分：

| 目录 | 内容 |
| --- | --- |
| `workbuddy-skill/` | WorkBuddy 技能包（对话式分发：抓取 → 适配 → 浏览器自动化发布，默认先存草稿） |
| `chrome-extension/` | Chrome 浏览器插件（MV3）：在公众号文章页一键同步到所有平台编辑器 |

## Chrome 插件安装与使用

1. 打开 Chrome → `chrome://extensions` → 开启右上角「开发者模式」
2. 「加载已解压的扩展程序」→ 选择 `chrome-extension/` 目录
3. 分别登录你常用的平台创作后台（CSDN、知乎、掘金、简书、头条号、百家号、微博、小红书创作者中心、抖音创作者中心），保证浏览器有登录态
4. 打开任意一篇公众号文章 → 点击插件图标
5. 确认提取结果 → 勾选目标平台 → 「一键同步所选平台」

### 工作原理

- 从文章页提取正文，转成 Markdown，并把微信 CDN 图片（防盗链）批量转存为可上传形式
- 逐个平台打开编辑器页签，注入适配器自动填写标题与正文：
  - Markdown 平台（CSDN / 掘金 / 知乎 / 简书）：直接插入 Markdown
  - 富文本平台（头条 / 百家号 / 微博）：以剪贴板 paste 事件插入富文本 HTML
  - 短内容平台（小红书 / 抖音）：截取前 1000 字 + 提示手动配图
- 任何平台选择器失效时自动降级：**内容复制到剪贴板 + 页面浮层提示手动粘贴**，保证流程不中断

### 已知限制

- 各平台编辑器选择器可能随改版失效（候选选择器已做多份，失效时走剪贴板降级）
- 图片上传依赖编辑器自身的粘贴上传能力；不支持的平台需要手动补图
- 不代填账号密码，登录始终由用户手动完成
- 请遵守各平台社区规范，导流内容（微信号/二维码）在多数平台会被拒审或限流

## WorkBuddy 技能安装与使用

1. 在 WorkBuddy 中导入 `dist/wechat-multi-sync.zip`（或把 `workbuddy-skill/` 放入 `~/.workbuddy/skills/wechat-multi-sync`）
2. 安装依赖：`pip3 install requests beautifulsoup4`
3. 对 WorkBuddy 说：
   - 「把这篇文章同步到知乎和掘金：<公众号链接>」
   - 「把公众号文章一键同步到所有平台：<公众号链接>」
4. 技能会先抓取转换 → 各平台存草稿 → 汇总确认 → 你确认后再正式发布

## 目录结构

```
wechat-multi-sync/
├── workbuddy-skill/            # WorkBuddy 技能包
│   ├── SKILL.md
│   ├── scripts/fetch_wechat_article.py   # 抓取 + Markdown 转换 + 图片本地化
│   └── references/platforms/*.md         # 9 个平台的发布步骤与注意事项
├── chrome-extension/           # Chrome 插件（MV3）
│   ├── manifest.json
│   ├── background.js           # 编排：图片转存 + 逐平台注入
│   ├── platforms.js            # 平台注册表
│   ├── lib/converter.js        # HTML → Markdown（与 Python 版逻辑对齐）
│   ├── content/wechat-extractor.js   # 公众号正文提取
│   ├── content/platform-adapter.js   # 9 平台编辑器适配器（含剪贴板降级）
│   └── popup.html/css/js
└── dist/                       # 构建产物（不入库）：WorkBuddy 技能打包 zip
```

> 技能 zip 可用 WorkBuddy 技能打包工具（或 `zip -r wechat-multi-sync.zip workbuddy-skill/`）生成后上传开发者平台。

## License

MIT
