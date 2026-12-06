// 专用窄用途 Event Function（本地准备件，默认关闭，未部署、未运行）。
// 包内自包含：./config.js、./policy.js、./manifest.js 均在本函数目录内（R4）。
// R1：event 只选 objectId；项目/路径/fileID/允许参与人/动作/已核验状态全来自固定清单。
// S2：数据库请求与存储请求分别如实计数；存储预算只覆盖真实远端存储调用，缺方法不计。
// R3：verifyMedia 只接受“同一次”官方同源快照；G2 官方能力缺失即明确未实现/阻断。
// 不做：对象复制/固化、删除/覆盖、任意路径或 URL 代理、定时器、HTTP 入口、凭据读取或回显、自动重试、业务集合写入。
'use strict';
const config = require('./config.js');
const policy = require('./policy.js');
const manifest = require('./manifest.js');

function readDoc(result) {
  const data = result && result.data;
  if (Array.isArray(data)) return data[0] || null;
  return data && typeof data === 'object' ? data : null;
}

// 依赖注入入口：离线测试注入内存 SDK/DB/快照替身，绝不加载真实 SDK。
function createHandler({ cfg = config, cloud, db, objects = manifest,
  snapshotReader = null, runtimeEnv = '', now = () => Date.now() } = {}) {
  return async function main(event) {
    const input = event || {};
    // 计数在任何远端请求之前建立；所有响应都带实际数据库/存储尝试次数（S2）。
    const attempt = { storageAttempts: 0, databaseAttempts: 0 };
    const reply = fields => policy.safeResponse({ ...fields,
      databaseAttempts: attempt.databaseAttempts,
      storageAttempts: attempt.storageAttempts });

    // 默认关闭：在加载任何 SDK 之前返回，零云请求、零副作用。
    if (cfg.enabled !== true) {
      return reply({ ok: false, code: 'ENTRY_DISABLED',
        message: '存储隔离验证入口默认关闭；本地准备包不自动执行。' });
    }
    if (!cloud || typeof cloud.getWXContext !== 'function') {
      return reply({ ok: false, code: 'IDENTITY_UNAVAILABLE',
        message: '无法取得可信调用上下文，已停止。' });
    }
    const wxContext = cloud.getWXContext() || {};
    // 可信 OPENID/APPID/ENV 只取平台上下文（本地接口，不计远端尝试）；event 自报字段一律忽略。
    const gate = policy.checkEntry({ enabled: cfg.enabled, appId: wxContext.APPID,
      runtimeEnv, wxEnv: wxContext.ENV, openid: wxContext.OPENID,
      action: input.action }, cfg);
    if (!gate.ok) return reply(gate);

    const manifestCheck = policy.checkManifest(objects, cfg);
    if (!manifestCheck.ok) return reply(manifestCheck);
    const found = policy.lookupObject(objects, input.objectId, cfg);
    if (!found.ok) return reply(found);
    const object = found.object;

    // 项目、成员关系与同一对象记录联合核验；不按调用者声明的项目/布尔授权。
    // 每次数据库 get() 前同步计数，真实失败/抛错照计、不回滚（只计实际尝试次数）。
    let authorized;
    const dbGet = work => {
      const noted = policy.noteDatabaseAttempt(attempt);
      if (!noted.ok) throw new Error('attempt-state-invalid');
      return work();
    };
    try {
      const user = readDoc(await dbGet(() => db.collection('users')
        .where({ openid: wxContext.OPENID }).get()));
      const project = readDoc(await dbGet(() => db.collection('projects')
        .doc(object.projectId).get()));
      const member = readDoc(await dbGet(() => db.collection('project_members')
        .doc(policy.memberIdFor(object.projectId, user ? user._id : '')).get()));
      const admin = readDoc(await dbGet(() => db.collection('app_admins').doc('primary').get()));
      authorized = policy.authorizeObject({ object, openid: wxContext.OPENID,
        action: input.action, user, project, member, admin });
    } catch (error) {
      return reply({ ok: false, code: 'MEMBER_LOOKUP_FAILED',
        message: '成员只读核验未完成，已停止；数据库尝试次数按实际计。' });
    }
    if (!authorized.ok) return reply(authorized);

    if (input.action === 'issueTempUpload') {
      // 不调用任何存储 SDK；只返回清单冻结路径。候选规则可绕过函数直接上传，
      // 因此这不是一次性上传凭证，也不代表批次许可。
      return reply({ ok: true, action: 'issueTempUpload',
        objectId: object.id, projectId: object.projectId, cloudPath: object.cloudPath,
        bytes: object.bytes, mediaType: object.mediaType,
        note: '路径来自固定清单；对象归属、不可覆盖与规则生效需平台验证。跨调用批次许可由执行页人工记账。' });
    }

    if (input.action === 'verifyMedia') {
      // 先确认官方同源快照能力存在；缺方法直接标未实现，不计存储尝试（S2）。
      // G2：wx-server-sdk 3.0.1 无对象事实/同源快照/条件写能力，真实入口不注入快照读取器。
      if (typeof snapshotReader !== 'function') {
        return reply({ ok: false, code: 'STEP_NOT_IMPLEMENTED',
          message: 'G2 未实现：缺少官方同源对象快照 API，停止；不补造事实、不手写解析或签名。' });
      }
      const reserved = policy.reserveStorageAttempt(attempt, cfg);
      if (!reserved.ok) return reply(reserved);
      let snapshot;
      try { snapshot = await snapshotReader({ fileID: object.fileID }); }
      catch (error) {
        return reply({ ok: false, code: 'SNAPSHOT_UNAVAILABLE',
          message: '同源快照读取失败，已停止；真实抛错照计。' });
      }
      const checked = policy.verifySnapshot({ facts: snapshot && snapshot.facts,
        contentBytes: snapshot && snapshot.contentBytes, expected: object }, cfg);
      if (!checked.ok) return reply(checked);
      return reply({ ok: true, action: 'verifyMedia', objectId: object.id,
        digest: checked.digest, bytes: checked.bytes, contentType: checked.contentType,
        durationSeconds: checked.durationSeconds, version: checked.version,
        note: '替身快照仅验证策略；官方同源快照 API 与本桶平台行为未验证。' });
    }

    if (input.action === 'authorizeRead') {
      // 先确认官方方法存在；缺方法不计存储尝试，再在真实调用前同步预占。
      if (!cloud || typeof cloud.getTempFileURL !== 'function') {
        return reply({ ok: false, code: 'SDK_METHOD_MISSING',
          message: '官方 SDK 缺少 getTempFileURL，停止换取短链；缺方法不计已调用。' });
      }
      const reserved = policy.reserveStorageAttempt(attempt, cfg);
      if (!reserved.ok) return reply(reserved);
      const maxAge = Math.max(60, Math.min(cfg.tempUrlMaxAgeSeconds, 3600));
      let result;
      // fileID 只取清单冻结值；不解析、不接受调用方 fileID。
      try { result = await cloud.getTempFileURL({ fileList: [{ fileID: object.fileID, maxAge }] }); }
      catch (error) {
        return reply({ ok: false, code: 'TEMP_URL_UNAVAILABLE',
          message: '短链换取失败；真实抛错照计，不回退公开链接。' });
      }
      const row = result && Array.isArray(result.fileList) ? result.fileList[0] : null;
      if (!row || row.status !== 0 || !row.tempFileURL) {
        return reply({ ok: false, code: 'TEMP_URL_UNAVAILABLE',
          message: '短链换取失败；不回退公开链接。' });
      }
      return reply({ ok: true, action: 'authorizeRead', objectId: object.id,
        projectId: object.projectId, url: row.tempFileURL, maxAgeSeconds: maxAge,
        expiresAt: new Date(now() + maxAge * 1000).toISOString(),
        note: 'fileID 完整格式（可能含 env.bucket）与短链实际过期均未由平台验证；G4 不构成可部署闭环。' });
    }
    return reply({ ok: false, code: 'ACTION_DENIED', message: '动作不在固定白名单内。' });
  };
}

// 真实入口：显式目标环境；可信运行时环境只用于比对、不回显；不注入快照能力（G2 未实现）。
exports.main = async (event) => {
  if (config.enabled !== true) {
    return policy.safeResponse({ ok: false, code: 'ENTRY_DISABLED',
      message: '存储隔离验证入口默认关闭；本地准备包不自动执行。',
      databaseAttempts: 0, storageAttempts: 0 });
  }
  const cloud = require('wx-server-sdk');
  cloud.init({ env: config.envId });
  // 与生产 memberAccess/index.js 同口径取运行时环境名（非凭据，只比对不回显）。
  const runtimeEnv = typeof process !== 'undefined' && process.env
    ? (process.env.TCB_ENV || process.env.SCF_NAMESPACE || '') : '';
  return createHandler({ cfg: config, cloud,
    db: cloud.database({ throwOnNotFound: false }), runtimeEnv })(event);
};

exports.createHandler = createHandler;
