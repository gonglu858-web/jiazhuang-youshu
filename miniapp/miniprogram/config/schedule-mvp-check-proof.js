// 施工安排三账号闭环「普通预览」测试配置。
// 默认关闭；mainProjectId / controlProjectId 留空，启用时必须由执行页填入
// 本轮新建的两个「虚构测试」项目 ID（不得填写既有项目或真实资料）。
// 本文件不保存账号标识、凭据、真实项目 ID；本地开发自测只注入合成配置。
// 与常规业务入口 config/schedule-entry-proof.js 相互独立：空项目 B 的停写
// 发生在常规施工入口开启之前，B 永不加入常规允许列表。

module.exports = Object.freeze({
  enabled: false,
  appId: 'wxfb4db1615ac15531',
  envId: 'cloud1-d8gcq5ag39d847723',
  allowedVersions: Object.freeze(['develop', 'trial']),
  batchId: 'mvp-preview-20261104',
  projectNamePrefix: '虚构测试 · 施工安排闭环',
  mainProjectId: '',
  controlProjectId: ''
});
