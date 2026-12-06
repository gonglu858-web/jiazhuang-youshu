// 问题登记与检查确认 MVP 测试入口配置：默认关闭，启用前须经管理端审查并填入允许项目。
// 与三个既有 proof（schedule-entry-proof / site-record-proof / schedule-mvp-check-proof）相互独立；
// 不保存账号标识、凭据或真实项目 ID；本地开发自测只注入合成配置。
// 会话参数复用 env-gate 的 AppID、显式目标环境与 develop/trial 门槛，不借旧会话缓存绕过。

module.exports = Object.freeze({
  enabled: false,
  appId: 'wxfb4db1615ac15531',
  envId: 'cloud1-d8gcq5ag39d847723',
  allowedVersions: Object.freeze(['develop', 'trial']),
  allowedProjectIds: Object.freeze([]),
  description: '问题文字登记、管家检查说明、当前主业主认可或退回与完整历史入口。'
});
