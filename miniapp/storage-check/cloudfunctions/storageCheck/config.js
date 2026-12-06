// 服务端权威配置：专用窄用途测试函数的**包内自包含**配置（R4）。
// 默认关闭；不保存凭据、真实项目编号或账号标识；批准参与人白名单由执行页填合成值。
// 项目归属与允许动作不再来自独立数组，一律由固定对象清单 + 真实成员关系联合决定（R1）。
'use strict';

module.exports = Object.freeze({
  enabled: false,
  appId: 'wxfb4db1615ac15531',
  envId: 'cloud1-d8gcq5ag39d847723',
  allowedVersions: Object.freeze(['develop', 'trial']),
  batchId: '20261105',
  tempPrefix: 'temp/site-storage-check/20261105/',
  finalPrefix: 'final/site-storage-check/20261105/',
  // 固定清单静态上限：每次调用都按清单核验，不声称跨调用累计。
  maxObjects: 12,
  maxTotalBytes: 100 * 1024 * 1024,
  maxFileBytes: 20 * 1024 * 1024,
  maxVideoSeconds: 60,
  // 受控人工执行次数上限：由执行页逐次记账。云函数入口不能阻止平台对到达请求计费，
  // 也不能在无可信原子状态时跨调用强制累计；本配置不伪称代码硬上限（R2）。
  controlledExecutionCallLimit: 30,
  // 单次调用内「存储请求」尝试预占（getTempFileURL / 官方同源快照）：
  // 仅在确认方法存在后、真实远端调用前同步占位；缺方法不计，真实抛错照计。
  // 不含数据库查询、cloud.init / getWXContext 等本地接口；数据库尝试另行如实计数。
  maxStorageAttemptsPerInvocation: 2,
  tempUrlMaxAgeSeconds: 600,
  allowedActions: Object.freeze(['issueTempUpload', 'verifyMedia', 'authorizeRead']),
  allowedMediaTypes: Object.freeze(['image', 'video']),
  allowedContentTypes: Object.freeze({ image: Object.freeze(['image/jpeg', 'image/png']),
    video: Object.freeze(['video/mp4']) }),
  approvedOpenids: Object.freeze([]),
  description: '存储最小隔离验证：服务端固定清单、默认关闭、真实执行未放行。'
});
