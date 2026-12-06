'use strict';
// memberAccess 现场记录「依赖注入接线」（R1-a）：只装配原任务书 §2 允许的三项依赖
// ——siteMediaConfig / siteMediaBoundaries / siteMediaSetField，不新增业务授权、
// 不改身份核心/通用 update，也不把整套检测器搬进 memberAccess。
//
// 真实 memberAccess 只需要：只读回读正式候选（发布前观察、结果恢复）与整字段 set；
// 检测、正式候选单次写仍由 siteMedia 窄函数独占。因此这里的边界工厂
// 对 detectProbe / uploadFile 一律 fail closed（正常情况下不会被调用）。
// 外部 SDK、HTTPS 是可注入边界：本地测试只替换它们，不替产品装配依赖。

const { createCloudBoundaries } = require('./media-bounded-read');

const WRITE_ACTIONS = Object.freeze([
  'getSiteRecordContext', 'prepareSiteMediaUpload', 'confirmSiteMediaUpload',
  'getSiteMediaUploadResult', 'publishSiteRecord'
]);

// 真实配置默认关闭且平台依据缺证：在装载 SDK 之外的业务动作前固定拒绝，
// 不因「依赖未装配」而永久封闭合法入口，也不因此放行未获批准的真实写入。
function siteMediaGate({ config, event, demolitionPrepare = false }) {
  const action = event && typeof event.action === 'string' ? event.action : '';
  if (!WRITE_ACTIONS.includes(action)) return null;
  if (!config || config.enabled !== true || (config.demolitionTrial != null && !demolitionPrepare) || config.rectificationProjectId != null ||
      config.rectificationTrial != null || config.originalReportTrial != null) {
    return { code: 'ENTRY_DISABLED', message: '现场记录媒体固化入口默认关闭，已停止；零远端读写、零检测启动。' };
  }
  const p = config.platform || {};
  if (!config.envId || !config.bucket || !config.probeBinarySha256 ||
      p.rulesVerified !== true || p.tempUrlHostVerified !== true) {
    return { code: 'MEDIA_PLATFORM_NOT_VERIFIED',
      message: '平台依据未取得证明，现场记录写动作继续阻断。' };
  }
  if (action === 'prepareSiteMediaUpload' && event.declared &&
      event.declared.mediaType === 'image' && p.imageParamsVerified !== true) {
    return { code: 'IMAGE_FORMAT_NOT_VERIFIED',
      message: '固定程序照片格式参数缺官方依据，真实照片固化阻断。' };
  }
  return null;
}

function createSiteMediaDeps({ cloud, db, config, https }) {
  const httpsImpl = https || (cloud && cloud.https) || require('node:https');
  // 真实 SDK 的整字段赋值命令；缺能力不伪造、不降级。
  const setField = value => {
    if (!db || !db.command || typeof db.command.set !== 'function') {
      throw Object.assign(new Error('数据库整字段赋值命令不可用'),
        { code: 'MEDIA_CONFIRM_UNAVAILABLE' });
    }
    return db.command.set(value);
  };
  const boundaries = createCloudBoundaries({
    cloud: {
      getTempFileURL: args => cloud.getTempFileURL(args),
      uploadFile: async () => {
        throw Object.assign(new Error('memberAccess 不写正式候选'),
          { code: 'MEDIA_PLATFORM_NOT_VERIFIED' });
      }
    },
    https: httpsImpl,
    config,
    detectProbe: async () => {
      throw Object.assign(new Error('memberAccess 不执行媒体检测'),
        { code: 'MEDIA_PLATFORM_NOT_VERIFIED' });
    }
  });
  return { siteMediaConfig: config, siteMediaBoundaries: boundaries,
    siteMediaSetField: setField };
}

module.exports = { createSiteMediaDeps, siteMediaGate, WRITE_ACTIONS };
