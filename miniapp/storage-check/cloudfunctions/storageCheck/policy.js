// 服务端纯策略层（函数包内自包含，R1/R2/R3/R4 共用）。不调用任何 SDK、不读环境变量、不写文件。
// 所有对象事实来自固定清单与「同一次」官方快照；调用方不能声明归属、已可读取状态或已接受摘要。
'use strict';
const crypto = require('node:crypto');

function fail(code, message) { return { ok: false, code, message }; }
function pass(fields) { return { ok: true, ...(fields || {}) }; }
function shortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function isPlain(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function digestOf(contentBytes) {
  return crypto.createHash('sha256').update(Buffer.from(contentBytes)).digest('hex');
}

// 入口闸门：enabled 只取自配置；环境必须经可信运行时/平台上下文确认，
// 不接受客户端 envVersion 作为服务端授权依据（R4）。
function checkEntry(input, cfg) {
  const { enabled, appId, runtimeEnv, wxEnv, openid, action } = input || {};
  if (enabled !== true || cfg.enabled !== true) return fail('ENTRY_DISABLED', '验证入口默认关闭，零请求。');
  if (appId !== cfg.appId) return fail('APP_DENIED', '仅目标小程序可用。');
  const envValues = [runtimeEnv, wxEnv].filter(value => typeof value === 'string' && value.length > 0);
  if (!envValues.length) return fail('ENV_UNVERIFIED', '未取得可信运行环境，停止；不得据此签发执行页。');
  if (envValues.some(value => value !== cfg.envId)) {
    return fail('ENV_MISMATCH', '可信运行环境与显式目标环境不一致，停止。');
  }
  if (!shortText(openid, 100) || !cfg.approvedOpenids.includes(openid)) {
    return fail('IDENTITY_NOT_APPROVED', '调用身份未获执行页批准。');
  }
  if (!cfg.allowedActions.includes(action)) return fail('ACTION_DENIED', '动作不在固定白名单内。');
  return pass();
}

// 单次调用内「存储请求」尝试预占（S2）：只在确认远端方法存在后、真实调用前同步占位；
// 失败/拒绝照计不回滚；缺方法不调用本函数。不含数据库查询与本地接口。
// 不声称跨调用累计；跨调用总函数次数由受控执行页逐次人工记账。
function reserveStorageAttempt(attempt, cfg) {
  if (!attempt || !Number.isInteger(attempt.storageAttempts)) {
    return fail('ATTEMPT_STATE_INVALID', '存储尝试状态不可用，停止。');
  }
  if (attempt.storageAttempts >= cfg.maxStorageAttemptsPerInvocation) {
    return fail('STORAGE_ATTEMPT_BUDGET_EXCEEDED', '本次调用存储请求已达上限，停止。');
  }
  attempt.storageAttempts += 1;
  return pass({ storageAttempts: attempt.storageAttempts });
}

// 数据库请求尝试：在真实 get() 调用前同步计数，失败/抛错照计，不回滚。
// 只计实际远端读取次数；不是预算上限，也不计入 storageAttempts。
function noteDatabaseAttempt(attempt) {
  if (!attempt || !Number.isInteger(attempt.databaseAttempts)) {
    return fail('ATTEMPT_STATE_INVALID', '数据库尝试状态不可用，停止。');
  }
  attempt.databaseAttempts += 1;
  return pass({ databaseAttempts: attempt.databaseAttempts });
}

// 固定清单静态上限：数量、单文件、总量、格式、时长、路径、冻结摘要（R2）。
function checkManifest(manifest, cfg) {
  if (!manifest || manifest.envId !== cfg.envId || !Array.isArray(manifest.objects) ||
      manifest.objects.length === 0 || manifest.objects.length > cfg.maxObjects) {
    return fail('MANIFEST_INVALID', '固定清单不可用或对象数超出上限。');
  }
  let total = 0;
  for (const object of manifest.objects) {
    if (!isPlain(object) || !shortText(object.id, 100) || !shortText(object.projectId, 100) ||
        !Array.isArray(object.allowedOpenids) || object.allowedOpenids.length === 0 ||
        !Array.isArray(object.allowedActions) ||
        object.allowedActions.some(action => !cfg.allowedActions.includes(action))) {
      return fail('MANIFEST_INVALID', '清单项缺字段或含未批准动作。');
    }
    if (!Number.isInteger(object.bytes) || object.bytes <= 0 || object.bytes > cfg.maxFileBytes) {
      return fail('ASSET_TOO_LARGE', '清单项字节数无效或超过 20 MiB。');
    }
    if (!cfg.allowedMediaTypes.includes(object.mediaType) ||
        !cfg.allowedContentTypes[object.mediaType] ||
        !cfg.allowedContentTypes[object.mediaType].includes(object.contentType)) {
      return fail('CONTENT_TYPE_NOT_ALLOWED', '清单项媒体类型或格式不在白名单内。');
    }
    if (object.mediaType === 'video' &&
        (!Number.isFinite(object.durationSeconds) || object.durationSeconds <= 0 ||
         object.durationSeconds > cfg.maxVideoSeconds)) {
      return fail('MEDIA_TOO_LONG', '清单视频超过 60 秒或时长无效。');
    }
    if (object.zone !== 'temp' && object.zone !== 'final') return fail('MANIFEST_INVALID', '清单项分区无效。');
    const prefix = object.zone === 'temp' ? cfg.tempPrefix : cfg.finalPrefix;
    if (!object.cloudPath.startsWith(prefix) || object.cloudPath.includes('..') ||
        !object.fileID.startsWith(`cloud://${cfg.envId}/`)) {
      return fail('MANIFEST_INVALID', '清单项路径或 fileID 不在批准批次内。');
    }
    if (!Buffer.isBuffer(object.content) || object.bytes !== object.content.byteLength ||
        digestOf(object.content) !== object.digest || (object.verified && !shortText(object.digest, 100))) {
      return fail('MANIFEST_INVALID', '清单冻结内容与摘要不一致。');
    }
    total += object.bytes;
  }
  if (total > cfg.maxTotalBytes) return fail('BATCH_TOO_LARGE', '清单总字节超过 100 MiB。');
  return pass({ count: manifest.objects.length, totalBytes: total });
}

// event 只选择清单项；项目、路径、fileID、允许动作一概不取调用方声明（R1）。
function lookupObject(manifest, objectId, cfg) {
  if (!shortText(objectId, 100) || !manifest || !Array.isArray(manifest.objects)) {
    return fail('OBJECT_NOT_APPROVED', '对象标识无效。');
  }
  const object = manifest.objects.find(item => item.id === objectId);
  if (!object) return fail('OBJECT_NOT_APPROVED', '对象不在固定清单内。');
  if (object.envId !== cfg.envId ||
      object.fileID !== `cloud://${cfg.envId}/${object.cloudPath}`) {
    return fail('OBJECT_NOT_APPROVED', '对象环境或 fileID 与清单不一致。');
  }
  return pass({ object });
}

// 项目成员资格与同一对象记录联合核验（R1）：对象级允许参与人、清单项目、
// 真实成员关系、已核验状态、允许动作，缺一即拒绝。
function authorizeObject({ object, openid, action, user, project, member, admin }) {
  if (!isPlain(object) || object.verified !== true) {
    return fail('OBJECT_NOT_APPROVED', '对象未经核验，不得换链或执行动作。');
  }
  if (!object.allowedActions.includes(action) || !object.allowedOpenids.includes(openid)) {
    return fail('OBJECT_NOT_APPROVED', '对象不允许该参与人或该动作。');
  }
  if (!user || user.status !== 'active' || user.openid !== openid) {
    return fail('NO_ACCESS', '账号不可用或身份不匹配。');
  }
  if (!project || project._id !== object.projectId || project.scope !== 'identity-test' ||
      project.status !== 'active') {
    return fail('NO_ACCESS', '对象所属项目不可用。');
  }
  const isAdmin = !!(admin && admin.status === 'active' && admin.userId === user._id);
  const memberId = memberIdFor(object.projectId, user._id);
  const memberOk = isAdmin || !!(member && member._id === memberId &&
    member.projectId === object.projectId && member.userId === user._id &&
    member.status === 'active');
  if (!memberOk) return fail('NO_ACCESS', '成员关系与对象项目不一致或已移出。');
  return pass({ projectId: object.projectId });
}

function memberIdFor(projectId, userId) {
  return `m_${crypto.createHash('sha256').update(`${projectId}:${userId}`).digest('hex').slice(0, 40)}`;
}

// 同一对象事实核验（R3）：facts 与 contentBytes 必须来自同一次官方快照；
// expected（冻结摘要/字节/格式/时长/版本）只来自清单，调用方摘要不参与。
function verifySnapshot({ facts, contentBytes, expected }, cfg) {
  if (!isPlain(expected) || !shortText(expected.version, 100) || !shortText(expected.digest, 100)) {
    return fail('MANIFEST_INVALID', '缺少清单冻结期望值。');
  }
  if (!isPlain(facts) || !Number.isInteger(facts.bytes) || !shortText(facts.contentType, 100) ||
      !Number.isFinite(facts.durationSeconds) || !shortText(facts.version, 100) ||
      !shortText(facts.mediaType, 40)) {
    return fail('MEDIA_FACTS_UNAVAILABLE', '缺少官方同源快照事实，停止；不补造大小/格式/时长/版本。');
  }
  // 读取前上限（按清单冻结值），读取后还会按真实 Buffer 再核一次。
  if (expected.bytes > cfg.maxFileBytes || facts.bytes > cfg.maxFileBytes) {
    return fail('ASSET_TOO_LARGE', '对象字节超过 20 MiB。');
  }
  if (expected.durationSeconds > cfg.maxVideoSeconds || facts.durationSeconds > cfg.maxVideoSeconds) {
    return fail('MEDIA_TOO_LONG', '视频超过 60 秒。');
  }
  if (facts.version !== expected.version) {
    return fail('OBJECT_VERSION_CHANGED', '读取前后对象版本变化，停止。');
  }
  if (!cfg.allowedContentTypes[facts.mediaType] ||
      !cfg.allowedContentTypes[facts.mediaType].includes(facts.contentType)) {
    return fail('CONTENT_TYPE_NOT_ALLOWED', '对象格式不在白名单内。');
  }
  if (facts.bytes !== expected.bytes || facts.contentType !== expected.contentType ||
      facts.durationSeconds !== expected.durationSeconds || facts.mediaType !== expected.mediaType) {
    return fail('MEDIA_FACT_MISMATCH', '官方事实与清单冻结值不一致。');
  }
  if (!contentBytes || typeof contentBytes.byteLength !== 'number') {
    return fail('CONTENT_UNAVAILABLE', '缺少真实内容字节，停止；不把 ETag 或 metadata 当内容摘要。');
  }
  if (contentBytes.byteLength !== facts.bytes) {
    return fail('CONTENT_LENGTH_MISMATCH', '实际 Buffer 长度与官方事实字节数不符。');
  }
  if (contentBytes.byteLength > cfg.maxFileBytes) {
    return fail('ASSET_TOO_LARGE', '实际内容字节超过 20 MiB。');
  }
  const digest = digestOf(contentBytes);
  if (digest !== expected.digest) {
    return fail('CONTENT_CHANGED', '实际内容与清单冻结摘要不符；不改写已接受依据。');
  }
  return pass({ digest, bytes: facts.bytes, contentType: facts.contentType,
    durationSeconds: facts.durationSeconds, version: facts.version });
}

// 响应白名单：凭证形态字段、完整 event/context/env/headers 一律不回显、不落盘。
const UNSAFE_KEY = /secret|token|password|private|credential|header|event|context|^env$/i;
function safeResponse(fields) {
  const out = {};
  for (const [key, value] of Object.entries(isPlain(fields) ? fields : {})) {
    if (UNSAFE_KEY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

module.exports = {
  fail, pass, digestOf, checkEntry, reserveStorageAttempt, noteDatabaseAttempt,
  checkManifest, lookupObject,
  authorizeObject, memberIdFor, verifySnapshot, safeResponse
};
