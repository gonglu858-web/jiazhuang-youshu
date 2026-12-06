// 现场记录 MVP 测试入口配置：默认关闭，启用前须经管理端审查并填入允许项目。
// 与常规施工入口 schedule-entry-proof、普通预览 schedule-mvp-check-proof 相互独立；
// 不保存账号标识、凭据或真实项目 ID；本地开发自测只注入合成配置。

module.exports = Object.freeze({
  enabled: false,
  appId: 'wxfb4db1615ac15531',
  envId: 'cloud1-d8gcq5ag39d847723',
  allowedVersions: Object.freeze(['develop', 'trial']),
  allowedProjectIds: Object.freeze([]),
  description: '师傅现场记录云端发布、同项目成员读取与私有影像授权入口。'
});
