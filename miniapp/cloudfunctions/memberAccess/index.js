const cloud = require('wx-server-sdk');
const { createService, AppError } = require('./service');
const { createCloudStorageAdapter } = require('./site-media-service');
const siteMediaRuntime = require('./site-media-runtime');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

exports.main = async event => {
  try {
    // 首次使用时用户或负责人记录可能尚不存在，由业务层处理空结果。
    const runtimeEnv = process.env.TCB_ENV || process.env.SCF_NAMESPACE || '';
    const db = cloud.database({ throwOnNotFound: false });
    const config = require('./media-config');
    const mediaConfig = { ...config, rectificationProjectId: config.rectificationProjectId ?? null };
    // R1-a：实际运行入口自己装配现场记录依赖，不再让 mediaPersist 恒为 null。
    // 配置默认关闭/平台缺证时，在业务动作之前固定拒绝；旧确认入口仍不保留
    // 可绕过正式固化的写路径，检测与正式候选单次写仍由 siteMedia 窄函数独占。
    const gate = siteMediaRuntime.siteMediaGate({ config: mediaConfig, event: event || {} });
    if (gate) return { ok: false, code: gate.code, message: gate.message };
    const mediaDeps = siteMediaRuntime.createSiteMediaDeps({ cloud, db, config: mediaConfig });
    const service = createService(db, {
      storage: createCloudStorageAdapter(cloud),
      envId: runtimeEnv,
      readArchiveMedia: async ({fileID})=>{
        if (!runtimeEnv || !fileID.startsWith('cloud://'+runtimeEnv+'.')) throw Error('archive source');
        return (await cloud.downloadFile({fileID})).fileContent;
      },
      sendSubscription: payload => cloud.openapi.subscribeMessage.send(payload),
      ...mediaDeps
    });
    const context = cloud.getWXContext();
    if (service.runReminders && !context.OPENID && !context.FROM_OPENID &&
        event?.Type === 'Timer' && event.TriggerName === 'releaseDailyReminders') {
      await service.runReminders();
      return { ok:true };
    }
    const result = await service.execute(event || {}, context);
    return { ok: true, ...result };
  } catch (error) {
    if (error instanceof AppError) return { ok: false, code: error.code, message: error.message };
    console.error('memberAccess failed');
    return { ok: false, code: 'SERVER_ERROR', message: '云端处理失败，请稍后重试。' };
  }
};
