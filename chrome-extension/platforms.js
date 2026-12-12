// platforms.js — 平台注册表：编辑器入口 URL 与元信息
// 与 content/platform-adapter.js 中的 fill 逻辑一一对应（key 必须一致）

const PLATFORMS = {
  csdn: {
    name: "CSDN",
    editorUrl: "https://editor.csdn.net/md",
    mode: "markdown",
    notes: "自动填标题+Markdown；图片由编辑器粘贴机制处理，失败时自动复制到剪贴板",
  },
  juejin: {
    name: "掘金",
    editorUrl: "https://juejin.cn/editor/drafts/new",
    mode: "markdown",
    notes: "技术社区，非技术类文章建议不勾选",
  },
  zhihu: {
    name: "知乎专栏",
    editorUrl: "https://zhuanlan.zhihu.com/write",
    mode: "markdown",
    notes: "粘贴 Markdown 后知乎自动转富文本",
  },
  jianshu: {
    name: "简书",
    editorUrl: "https://www.jianshu.com/writer#/",
    mode: "markdown",
    notes: "Markdown 编辑器",
  },
  toutiao: {
    name: "今日头条",
    editorUrl: "https://mp.toutiao.com/profile_v4/graph/publish?page_type=article",
    mode: "richtext",
    notes: "头条号后台，需登录态",
  },
  baijiahao: {
    name: "百家号",
    editorUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=news",
    mode: "graphic",
    notes: "小红书同款：标题(≤40字)+短导语+全文长图；图片上传失败退回富文本",
  },
  weibo: {
    name: "微博",
    editorUrl: "https://card.weibo.com/article/h5/editor#/",
    mode: "richtext",
    notes: "长文走头条文章（编辑器直连）；不支持时降级为复制短文案",
  },
  xiaohongshu: {
    name: "小红书",
    editorUrl: "https://creator.xiaohongshu.com/publish/publish",
    mode: "graphic",
    notes: "封面图 + 全文长图（自动分页）+ 精简文案，完整内容不截断，直接发布",
  },
  douyin: {
    name: "抖音",
    editorUrl: "https://creator.douyin.com/creator-micro/content/publish",
    mode: "graphic",
    notes: "封面+全文长图自动串成短视频上传（页签会切到前台）；视频不可用时降级图文",
  },
};

if (typeof module !== "undefined") module.exports = { PLATFORMS };
