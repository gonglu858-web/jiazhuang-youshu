'use strict';
// siteMedia 云函数入口：窄 Event 函数，动作白名单仅 2 个，不加载 memberAccess 完整管理接口。
// 真实运行时默认关闭且关键平台依据缺证，故在装载 SDK/远端读写/检测启动之前一律拒绝；
// 本地测试由 createMain 注入明确标注的合成外部边界（SDK/HTTPS/fs/进程/DB），走完整调用链。
//
// R1：exports.main 不再是「预检通过后无条件返回未实现」的占位入口，而是由 defaultRuntime
// 组合真实 SDK、数据库整字段 set、createCloudBoundaries 边界工厂与受审固定检测实现，
// 再交给与 memberAccess 同源的 createHandler。平台未证实分支仍由 preflight/platformGate
// 在装载 SDK 之前阻断；SDK 缺失或组合失败也只回固定错误分类，不回显内部信息。
// 复用：site-media-persist.js / access.js 与 memberAccess 包内同名文件逐字节同源，
// 由 scripts/assemble-site-media.cjs 复制并校验摘要；包内 require 不跨目录。

const policy = require('./policy');
const { createMediaAccess, originalReportTrialConfigValid, originalReportTrialUploadId, isTilingRecovery,
  singleDemolitionDeclared } = require('./access');
const { createMediaPersist } = require('./site-media-persist');
const { demolitionPlan, sameIssueConfigValid, originalPhaseConfig, threePersonTrial, threePersonWindowMatches, threePersonActor } = require('./access');
const { createCloudBoundaries } = require('./bounded-read');

class MediaAppError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const mediaCheck = (condition, code, message) => { if (!condition) throw new MediaAppError(code, message); };

function originalReportEventAllowed(config, event) {
  if (config.originalReportTrial == null) return true;
  const trial = config.originalReportTrial;
  return originalReportTrialConfigValid(config) && event && event.projectId === trial.projectId &&
    event.mode === 'issueReport' && event.requestId === trial.reportRequestId &&
    event.submissionRequestId === trial.reportRequestId && event.issueId === undefined &&
    event.round === undefined && event.uploadId === originalReportTrialUploadId(trial);
}

function dbHelpers(db) {
  const one = response => {
    if (!response || !response.data) return null;
    return Array.isArray(response.data) ? response.data[0] || null : response.data;
  };
  const many = response => response && Array.isArray(response.data) ? response.data : [];
  return {
    get: async (name, key, source = db) => one(await source.collection(name).doc(key).get()),
    find: async (name, where, source = db) => many(await source.collection(name).where(where).get()),
    add: async (name, value, source = db) => source.collection(name).add({ data: value }),
    update: async (name, key, value, source = db) =>
      source.collection(name).doc(key).update({ data: value }),
    transaction: async work => db.runTransaction(work)
  };
}

// 可注入处理器：本地产品回归直接调用它（真实页面→客户端→本处理器的同一服务逻辑）。
// 外部边界（SDK/HTTPS/fs/进程/DB）由 runtime 注入；被测策略与恢复逻辑不重写。
function createHandler({ config, db, boundaries, getWXContext, now, setField, nextId,
  AppError = MediaAppError, check = mediaCheck }) {
  const helpers = dbHelpers(db);
  const at = () => now().toISOString();
  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  const access = createMediaAccess({ get: helpers.get, find: helpers.find, check, AppError, now, config });
  const persist = createMediaPersist({
    ...helpers, now, at, nextId, hash, check, AppError,
    projectAccess: access.projectAccess,
    assertWriteAdmission: access.assertWriteAdmission,
    assertTrialAsset: access.assertTrialAsset,
    assertOriginalReportTrialAsset: access.assertOriginalReportTrialAsset,
    assertSingleDemolitionAsset: access.assertSingleDemolitionAsset,
    setField, config, boundaries
  });

  return async function main(event, wxSnapshot) {
    const trial = config.rectificationTrial;
    if (trial?.sameIssuePhotos !== undefined) {
      if (!sameIssueConfigValid(config) || config.enabled !== true || event?.projectId !== trial.projectId ||
          !['confirmSiteMediaUpload', 'getSiteMediaUploadResult'].includes(event.action)) {
        return policy.safeResponse({ ok: false, code: 'ENTRY_DISABLED' });
      }
      if (event.mode === 'issueReport') {
        const original = originalPhaseConfig(config);
        if (!originalReportEventAllowed(original, event)) return policy.safeResponse({ ok: false, code: 'NO_ACCESS' });
        return createHandler({ config: original, db, boundaries, getWXContext, now, setField, nextId,
          AppError, check })(event, wxSnapshot);
      }
      if (event.mode !== 'rectification' || event.requestId !== trial.rectRequestId ||
          (event.submissionRequestId !== undefined && event.submissionRequestId !== trial.rectRequestId) || event.round !== 1) {
        return policy.safeResponse({ ok: false, code: 'NO_ACCESS' });
      }
    }
    // ① 身份只取一份可信 WX 上下文快照：ENV 与受审配置一致，event 自报身份已被拒绝。
    const wx = wxSnapshot || getWXContext();
    const who = policy.identityOf(wx, config);
    if (!who.ok) return policy.safeResponse(who);
    // ② 全局平台缺证（与媒体类型无关）先于任何远端查询拒绝，零远端读写。
    const globalGate = policy.platformGate({ config, mediaType: null });
    if (!globalGate.ok) return policy.safeResponse(globalGate);
    try {
      check(originalReportEventAllowed(config, event), 'ENTRY_DISABLED', '问题原始照片试件窗口未开放。');
      const actor = await access.identity(wx);
      let mediaType = null;
      if (config.demolitionTrial != null) {
        const trial = config.demolitionTrial;
        const plan = demolitionPlan(trial, event.operation, event.stageVersion);
        const photo = plan?.photos.find(p => p.uploadId === event.uploadId);
        check(photo && actor.user._id === plan.userId, 'NO_ACCESS', '照片与本人取证范围不符。');
        if (threePersonTrial(trial)) {
          const { project, member } = await access.projectAccess(event.projectId, actor);
          check(threePersonActor(trial, member, actor.user._id), 'NO_ACCESS', '当前岗位或工种不属于本批验收。');
          check(threePersonWindowMatches(project, trial, now().getTime()), 'SITE_RECORD_NOT_WRITABLE', '本批验收已到期或项目基线已变化。');
        }
        const asset = await helpers.get('media_assets', photo.uploadId);
        check(asset?.mode === 'stageAcceptance' && asset.projectId === event.projectId &&
          asset.ownerUserId === plan.userId && asset.ownerOpenid === wx.OPENID && asset.stage === event.stage &&
          asset.stageVersion === plan.version && asset.operation === plan.operation && asset.requestId === plan.requestId &&
          asset.mediaType === 'image' && asset.source === 'camera' && asset.cloudPath === photo.cloudPath,
        'NO_ACCESS', '验收照片的签发记录不符。');
        mediaType = asset.mediaType;
      }
      check(config.originalReportTrial == null || actor.user._id === config.originalReportTrial.workerUserId,
        'NO_ACCESS', '当前账号不是指定登记师傅。');
      if (!mediaType && typeof event.uploadId === 'string' && event.uploadId) {
        const asset = await helpers.get('media_assets', event.uploadId);
        mediaType = asset ? asset.mediaType : null;
      }
      // ③ 照片等按媒体类型的额外依据缺证时，在远端读取/检测启动前阻断。
      if (mediaType) {
        const gate = policy.platformGate({ config, mediaType });
        if (!gate.ok) return policy.safeResponse(gate);
      }
      const result = event.action === 'getSiteMediaUploadResult'
        ? await persist.result(event, actor)
        : await persist.confirm(event, actor);
      return policy.safeResponse({ ok: true, ...result });
    } catch (error) {
      // 固定错误分类：不回显外部异常正文、私有地址、路径、签名或原始错误对象。
      // R2-b：只有产品内部错误（AppError）才允许投影受控事实；外部边界异常的同名 facts 一律丢弃。
      return policy.safeResponse(policy.classifyError(error, error instanceof AppError));
    }
  };
}

// 真实运行时组合：SDK 与数据库整字段 set、原生 HTTPS 边界、受审固定检测实现。
// 只有在 preflight 通过（受保护开关开启且平台依据齐备）后才可能被调用；本轮配置恒关闭。
function defaultRuntime(config) {
  let cloud;
  try { cloud = require('wx-server-sdk'); }
  catch (error) {
    throw Object.assign(new Error('官方 SDK 不可用，未装配真实运行组合。'),
      { code: 'SDK_UNAVAILABLE' });
  }
  cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
  const db = cloud.database({ throwOnNotFound: false });
  // HTTPS 与检测进程的 fs/spawn/计时器都是外部边界：真实运行时用 Node 内置实现，
  // 本地回归可由 SDK 替身注入合成边界，产品装配与被测策略不变。
  const https = cloud.https || require('node:https');
  const probeDeps = cloud.probeDeps || null;
  const detectProbe = args => require('./probe').detectProbe(
    probeDeps ? { ...args, ...probeDeps } : args);
  const boundaries = createCloudBoundaries({ cloud, https, config, detectProbe });
  if (isTilingRecovery(config.demolitionTrial) || singleDemolitionDeclared(config)) {
    boundaries.postWindowPhoto = require('./cos-photo-form').postPhoto;
  }
  return {
    db, boundaries,
    getWXContext: () => cloud.getWXContext(),
    setField: value => db.command.set(value),
    now: () => new Date(),
    nextId: prefix => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    AppError: MediaAppError, check: mediaCheck
  };
}

// 受保护的导出入口：createMain 让本地测试注入合成 runtime/config，但走的仍是真实 main 代码。
function deploymentConfig() {
  const config = require('./config');
  return { ...config, rectificationProjectId: config.rectificationProjectId ?? null };
}

function createMain(runtimeFactory = defaultRuntime, configOf = deploymentConfig) {
  return async event => {
    const config = configOf();
    const first = policy.preflight({ config, event });
    if (!first.ok) return policy.safeResponse(first);
    if (!originalReportEventAllowed(config, event)) {
      return policy.safeResponse({ ok: false, code: 'ENTRY_DISABLED', message: '问题原始照片试件窗口未开放。' });
    }
    let runtime;
    try { runtime = runtimeFactory(config); }
    catch (error) { return policy.safeResponse(policy.classifyError(error, error instanceof MediaAppError)); }
    return createHandler({ ...runtime, config })(event);
  };
}

exports.main = createMain();
exports.createMain = createMain;
exports.createHandler = createHandler;
exports.defaultRuntime = defaultRuntime;
exports.policy = policy;
exports.AppError = MediaAppError;
exports.check = mediaCheck;
