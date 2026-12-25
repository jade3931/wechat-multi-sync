# wechat-multi-sync — 公众号文章多平台一键同步

把一篇微信公众号文章同步到 **CSDN、知乎、掘金、简书、今日头条、百家号、小红书、抖音** 共 8 个平台。

包含两部分：

| 目录 | 内容 |
| --- | --- |
| `workbuddy-skill/` | WorkBuddy 技能包（对话式分发：抓取 → 适配 → 浏览器自动化发布，默认先存草稿） |
| `chrome-extension/` | Chrome 浏览器插件（MV3）：在公众号文章页一键同步到所有平台编辑器 |

## Chrome 插件安装与使用

1. 打开 Chrome → `chrome://extensions` → 开启右上角「开发者模式」
2. 「加载已解压的扩展程序」→ 选择 `chrome-extension/` 目录
3. 分别登录你常用的平台创作后台（CSDN、知乎、掘金、简书、头条号、百家号、小红书创作者中心、抖音创作者中心），保证浏览器有登录态
4. 打开任意一篇公众号文章 → 点击插件图标
5. 确认提取结果 → 勾选目标平台 → 「一键同步所选平台」

### 工作原理

- 从文章页提取正文，转成 Markdown，并把微信 CDN 图片（防盗链）批量转存为可上传形式
- 逐个平台打开编辑器页签，注入适配器自动填写标题与正文：
  - Markdown 平台（CSDN / 掘金 / 简书）：通过剪贴板 paste 事件插入 Markdown（保留换行与格式）
  - 富文本平台（知乎 / 头条 / 百家号）：粘贴富文本 HTML，表格自动转为文本
  - 小红书：自动切「写长文」形态填充
  - 抖音：自动切「图文」形态 + 上传图片（首图为封面）+ 纯文本描述
- 需要先点界面入口的平台（简书新建文章、头条创作→文章、百家号发布作品→图文）会自动点击导航
- 任何平台自动填充失败时，降级为**内容复制到剪贴板 + 页面浮层提示手动粘贴**，保证流程不中断

### 更新记录

- v0.2.0：修复 contenteditable 换行丢失导致的格式错乱；补齐掘金/简书/头条/百家号的进入流程；微博改为头条文章两段式自动填充；小红书改用写长文；抖音改用图文并自动上传封面图
- v0.1.0：首个可用版本


### 已知限制

- 各平台编辑器选择器可能随改版失效（候选选择器已做多份，失效时走剪贴板降级）
- 图片上传依赖编辑器自身的粘贴上传能力；不支持的平台需要手动补图
- 不代填账号密码，登录始终由用户手动完成
- 请遵守各平台社区规范，导流内容（微信号/二维码）在多数平台会被拒审或限流

## WorkBuddy 技能安装与使用

1. 在 WorkBuddy 中导入 `dist/wechat-multi-sync-skill.zip`（技能包；`dist/wechat-multi-sync.zip` 是 Chrome 插件包，勿混用；或把 `workbuddy-skill/` 放入 `~/.workbuddy/skills/wechat-multi-sync`）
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

> 技能 zip 可用 WorkBuddy 技能打包工具（或 `zip -r wechat-multi-sync-skill.zip workbuddy-skill/`）生成后上传开发者平台。

## License

MIT © 2026 jade3931

## 开发者信息

- **作者**: jade3931（黄公子论AI）
- **邮箱**: 506246544@qq.com
- **GitHub**: https://github.com/jade3931
- **仓库**: https://github.com/jade3931/wechat-multi-sync

## 支持我的创作

我在公众号「黄公子论AI」持续分享 AI 效率与企业效能实践，也在 GitHub 开源实用工具、独立开发微信小程序「拾音」。

欢迎通过爱发电支持后续开发与内容创作：**https://afdian.com/a/jade666**
