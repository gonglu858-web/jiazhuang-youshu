// 现场记录客户端：仅向已启用的目标环境发起云调用，失败不回落本机保存。
// 错误分类沿用施工安排客户端的「本地入口 / 传输未知 / 明确业务拒绝」三段式，
// 但业务码表独立，避免把新模块的拒绝误判成施工安排的可纠正错误。

const proof = require('../config/site-record-proof');
const { checkEnvGate } = require('./env-gate');
const { sha256Hex } = require('./sha256-hex');

function photoDigest(path) {
  return sha256Hex(new Uint8Array(wx.getFileSystemManager().readFileSync(path)));
}

const NETWORK_CODES = ['TIMEOUT', 'NETWORK', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED',
  'ERR_INTERNET_DISCONNECTED', 'REQUEST_FAIL', 'FAIL'];
const NETWORK_MESSAGE_RE = /超时|网络|timeout|network|abort|disconnected|offline|请求.*失败|request.*fail|connection/i;
// 媒体固化的确定性失败：只读核对原尝试，不换路径、不覆盖、不盲目重发。
const FINALIZATION_CODES = [
  'ENTRY_DISABLED', 'DEPENDENCY_NOT_LOCKED', 'ACTION_NOT_ALLOWED', 'EVENT_INPUT_FORBIDDEN',
  'IDENTITY_UNAVAILABLE', 'MEDIA_PLATFORM_NOT_VERIFIED', 'IMAGE_FORMAT_NOT_VERIFIED',
  'MEDIA_CONFIRM_UNAVAILABLE', 'MEDIA_TOOL_MISMATCH', 'MEDIA_DETECTION_FAILED',
  'MEDIA_FORMAT_NOT_ALLOWED', 'DURATION_INVALID', 'DURATION_EXCEEDS_60S',
  'TEMP_READ_INVALID', 'TEMP_BYTES_TOO_LARGE', 'MEDIA_READBACK_MISSING',
  'MEDIA_READBACK_MISMATCH', 'FINAL_WRITE_FAILED', 'FINAL_WRITE_COORD_MISMATCH',
  'FINALIZATION_UNCONFIRMED', 'READ_URL_INVALID', 'HTTP_STATUS_INVALID',
  'HTTP_LENGTH_INVALID', 'HTTP_LENGTH_MISMATCH', 'HTTP_ENCODING_INVALID',
  'BYTES_TOO_LARGE', 'STREAM_INVALID_CHUNK', 'STREAM_ERROR', 'TOTAL_TIMEOUT'
];
const RECOVERABLE_BUSINESS_CODES = [
  'BAD_INPUT', 'VERSION_MISMATCH', 'SCHEDULE_NOT_ACTIVE_TODAY', 'MEDIA_INTENT_EXPIRED',
  'MEDIA_NOT_CONFIRMED', 'MEDIA_DECLARATION_MISMATCH', 'MEDIA_FACT_MISMATCH',
  'MEDIA_FILE_MISMATCH', 'MEDIA_INTENT_STATE_INVALID', 'MEDIA_DUPLICATE',
  'REQUEST_ID_ALREADY_PUBLISHED'
];
const BLOCKING_BUSINESS_CODES = [
  'NO_ACCESS', 'SITE_RECORD_NOT_WRITABLE', 'SITE_RECORD_NOT_READY', 'WORKER_TRADE_MISMATCH',
  'MEDIA_OWNER_MISMATCH', 'MEDIA_OBJECT_MISSING', 'MEDIA_OBJECT_CHANGED',
  'MEDIA_INTENT_NOT_FOUND', 'MEDIA_INTENT_OWNER_MISMATCH', 'MEDIA_INTENT_BINDING_MISMATCH',
  'MEDIA_FILE_MISMATCH', 'MEDIA_FILE_ENV_MISMATCH', 'MEDIA_FACT_UNAVAILABLE',
  'STORAGE_UNAVAILABLE', 'STORAGE_CAPABILITY_INSUFFICIENT', 'DATASET_TOO_LARGE',
  'RECEIPT_OWNER_MISMATCH', 'SERVER_ERROR', 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD',
  ...FINALIZATION_CODES
];
// S3-a：核对「已发送未决请求」时，客户端不再提供按错误码证明「原提交未生效」的分类。
// publish 在事务外查询回执，随后才进入事务：两笔同号同负载请求可能都查到空回执，
// 原请求在其查询之后完成提交却丢失响应，核对请求随后在事务内被 MEDIA_NOT_CONFIRMED 等拒绝。
// 因此「回执查询之后」的准入/事务拒绝不能证明原提交未生效；NO_ACCESS 同样不能证明。
// 双端媒体/负载规则一致时，合法冻结负载也不会在回执查询前被 BAD_INPUT 拒绝，
// 无法为「同一冻结负载」构造可证明的解锁条件；任何页面内改写的负载都不得充当原请求证据。
// 保守口径：核对阶段任何显式拒绝都由页面保留原编号与冻结负载，稍后由用户主动同号核对；
// 首发阶段的可修复业务拒绝仍按既有三段式分类，在 submitCloud catch 内解锁为 failed。

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}
function shortText(value) { return typeof value === 'string' && value.length > 0 && value.length <= 300; }
function errorOf(message, code, kind) {
  const error = new Error(message);
  error.code = code;
  error.kind = kind;
  return error;
}
function classifyBusinessCode(code) {
  if (RECOVERABLE_BUSINESS_CODES.includes(code)) return 'business';
  // 未列举的业务码一律阻塞，不得让未知失败被当成可纠正错误。
  return 'entry';
}
function classifyError(error) {
  if (error && typeof error.kind === 'string') {
    return { kind: error.kind, code: error.code || error.kind.toUpperCase(), message: error.message || '' };
  }
  if (!error) return { kind: 'unknown', code: 'UNKNOWN', message: '提交结果未知，请核对后重试。' };
  const code = error.code;
  const message = String(error.message || '');
  if (typeof code === 'string' && (code === 'ENTRY_DISABLED' || code === 'ENV_DENIED' || code === 'IDENTITY_UNAVAILABLE')) {
    return { kind: 'entry', code, message };
  }
  if (typeof code === 'string' && NETWORK_CODES.includes(code)) {
    return { kind: 'unknown', code, message: message || '网络异常，提交结果未知。' };
  }
  if (NETWORK_MESSAGE_RE.test(message)) {
    return { kind: 'unknown', code: 'NETWORK', message: message || '网络异常，提交结果未知。' };
  }
  return { kind: 'unknown', code: 'UNKNOWN', message: message || '提交结果未知，请核对后重试。' };
}

function entryState(testProof) {
  const cfg = testProof || proof;
  const env = checkEnvGate(cfg.envId);
  if (!env.allowed) return { allowed: false, reason: env.reason, code: 'ENV_DENIED' };
  if (!cfg.enabled) return { allowed: false, reason: '现场记录入口未启用。', code: 'ENTRY_DISABLED' };
  if (!Array.isArray(cfg.allowedProjectIds) || cfg.allowedProjectIds.length === 0) {
    return { allowed: false, reason: '现场记录尚未配置允许项目。', code: 'ENTRY_DISABLED' };
  }
  return { allowed: true, cfg, envId: cfg.envId, appId: env.appId, envVersion: env.envVersion };
}

function checkEntry(projectId, testProof) {
  const state = entryState(testProof);
  if (!state.allowed) return state;
  if (!state.cfg.allowedProjectIds.includes(projectId)) {
    return { allowed: false, reason: '该项目不在现场记录入口列表中。', code: 'ENTRY_DISABLED' };
  }
  return state;
}

function validateSuccess(action, res, projectId, body) {
  if (action === 'getSiteRecordCorrections') {
    return res.projectId === projectId && res.record?.projectId === projectId && res.record.id === body.recordId &&
      res.record.kind === (body.recordKind ?? 'worker') &&
      (res.record.kind !== 'inspection' || !res.canConfirm || !!res.pending && res.pending.id === body.reviewCorrectionId) &&
      shortText(res.actorUserId) && Number.isSafeInteger(res.mediaVersion) && res.mediaVersion >= 0 &&
      Array.isArray(res.record.media) && Array.isArray(res.history) && typeof res.writable?.allowed === 'boolean' &&
      typeof res.canSubmit === 'boolean' && typeof res.canConfirm === 'boolean';
  }
  if (action === 'prepareSiteRecordCorrectionMedia') {
    return res.projectId === projectId && res.recordId === body.correctionRecordId &&
      (res.recordKind ?? 'worker') === (body.recordKind ?? 'worker') &&
      res.mediaVersion === body.mediaVersion && res.requestId === body.requestId &&
      shortText(res.uploadId) && shortText(res.cloudPath) && isPlainObject(res.declared) &&
      Number.isFinite(Date.parse(res.expiresAt)) &&
      (res.state === 'received' || res.state === 'ready' && typeof res.receiver?.url === 'string' &&
        /^https:\/\//.test(res.receiver.url) && shortText(res.receiver.ticket));
  }
  if (action === 'getSiteRecordCorrectionReceipt' || action === 'saveSiteRecordCorrection') {
    const rejected = res.rejection;
    const unsent = res.unsent;
    const priorUpload = body.checkUnsentUpload;
    const unsentValid = unsent === undefined || !rejected && priorUpload && body.recordKind === 'inspection' &&
      unsent?.uploadId === priorUpload.uploadId && unsent.mediaVersion === priorUpload.mediaVersion &&
      Number.isSafeInteger(unsent.currentVersion) &&
      (unsent.pendingCorrectionId === null || shortText(unsent.pendingCorrectionId)) &&
      (unsent.currentVersion > unsent.mediaVersion ||
        unsent.currentVersion === unsent.mediaVersion && shortText(unsent.pendingCorrectionId));
    const rejectionValid = rejected === undefined || shortText(rejected?.message) &&
      Number.isSafeInteger(rejected.mediaVersion) && rejected.mediaVersion >= 0 &&
      Number.isSafeInteger(res.currentVersion) && typeof res.retakeAllowed === 'boolean' && typeof res.endAllowed === 'boolean' &&
      (rejected.code === 'MEDIA_DUPLICATE' && shortText(rejected.replacedMediaId) ||
        rejected.code === 'SITE_CORRECTION_CONFLICT' && shortText(rejected.correctionId) && !res.retakeAllowed) &&
      (!res.endAllowed || res.currentVersion > rejected.mediaVersion) &&
      (!res.retakeAllowed || res.currentVersion === rejected.mediaVersion);
    return res.projectId === projectId && res.recordId === body.recordId && res.requestId === body.requestId &&
      (res.recordKind ?? 'worker') === (body.recordKind ?? 'worker') &&
      (action === 'getSiteRecordCorrectionReceipt' && res.found === false && rejectionValid && unsentValid ||
        rejected === undefined && unsent === undefined &&
        shortText(res.correctionId) && Number.isSafeInteger(res.mediaVersion) &&
        ['submit', 'confirm'].includes(res.operation) &&
        (action === 'getSiteRecordCorrectionReceipt' ? res.found === true :
          res.operation === body.operation && res.mediaVersion === body.mediaVersion + (body.operation === 'confirm' ? 1 : 0)));
  }
  if (action === 'prepareSiteMediaUpload') {
    return shortText(res.uploadId) && shortText(res.cloudPath);
  }
  if (action === 'receiveSiteRecordPhoto') {
    return res.projectId === projectId && res.uploadId === body.uploadId && shortText(res.fileID);
  }
  if (action === 'confirmSiteMediaUpload') {
    // 响应白名单不回显 fileID / 正式路径；文件坐标由客户端上传结果持有。
    return res.status === 'confirmed' && shortText(res.uploadId) && shortText(res.attemptId);
  }
  if (action === 'getSiteMediaUploadResult') {
    return typeof res.found === 'boolean' && res.readOnly === true &&
      typeof res.state === 'string' && shortText(res.uploadId);
  }
  if (action === 'publishSiteRecord') {
    return shortText(res.recordId) && shortText(res.publishedAt);
  }
  if (action === 'getSiteRecordReceipt') {
    return res.readOnly === true && res.recovered === true && res.kind === 'worker' &&
      res.projectId === projectId && res.requestId === body.requestId &&
      res.actorUserId === body.expectedActorUserId && res.scheduleVersion === body.scheduleVersion &&
      shortText(res.recordId) && shortText(res.publishedAt);
  }
  if (action === 'listSiteRecords') {
    return Array.isArray(res.records) && isPlainObject(res.pagination);
  }
  if (action === 'getSiteRecord') {
    return isPlainObject(res.record) && isPlainObject(res.record.scheduleSnapshot);
  }
  if (action === 'getSiteRecordMediaAccess') {
    // 请求期限与平台返回期限分列；平台未核实返回值为 null，不得要求具体到期时间。
    return shortText(res.url) && res.expiresAtVerified === false &&
      (body.mediaVersion === undefined || res.projectId === projectId && res.recordId === body.recordId &&
        (res.recordKind ?? 'worker') === (body.recordKind ?? 'worker') &&
        res.mediaVersion === body.mediaVersion && res.mediaId === body.mediaId && res.correctionId === body.correctionId) &&
      Number.isInteger(res.requestedMaxAgeSeconds) &&
      (res.platformMaxAgeSeconds === null || Number.isInteger(res.platformMaxAgeSeconds));
  }
  if (action === 'getTodayTradeReport') {
    // 只接受项目标识与显示名称、业务日期和汇总；不承诺其他字段存在。
    return isPlainObject(res.project) && shortText(res.project.id) && shortText(res.project.name) &&
      typeof res.today === 'string' && isPlainObject(res.todayReport);
  }
  if (action === 'getSiteRecordContext') {
    return isPlainObject(res.project) && typeof res.today === 'string' &&
      typeof res.actorUserId === 'string' && res.actorUserId.length > 0 &&
      Array.isArray(res.schedules) && isPlainObject(res.siteRecordWritable);
  }
  return false;
}

// 媒体固化由独立 siteMedia 窄 Event 函数承担（动作白名单 2 个）；其余现场记录动作
// 仍走 memberAccess。函数名与 env 由本客户端固定，不接受 event 自报函数或环境。
const SITE_MEDIA_ACTIONS = Object.freeze(['confirmSiteMediaUpload', 'getSiteMediaUploadResult']);
const PILOT_READ_ACTIONS = Object.freeze(['listSiteRecords', 'getTodayTradeReport', 'getSiteRecordMediaAccess']);
function functionOf(action) {
  return SITE_MEDIA_ACTIONS.includes(action) ? 'siteMedia' : 'memberAccess';
}

async function call(action, projectId, body, testProof) {
  const entry = checkEntry(projectId, testProof);
  if (!entry.allowed) throw errorOf(entry.reason, entry.code, 'entry');
  if (entry.cfg.pilotRecordReadOnly && !PILOT_READ_ACTIONS.includes(action)) {
    throw errorOf('日常体验版施工记录仅供回看。', 'PILOT_READ_ONLY', 'entry');
  }
  let response;
  try {
    response = await wx.cloud.callFunction({
      name: functionOf(action),
      config: { env: entry.envId },
      data: { action: entry.cfg.pilotRecord && functionOf(action) === 'memberAccess' ? 'pilot:' + action : action,
        projectId, ...body }
    });
  } catch (error) {
    const classified = classifyError(error);
    throw errorOf(classified.message, classified.code, classified.kind);
  }
  const res = response && response.result;
  if (!isPlainObject(res)) throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_UNKNOWN', 'unknown');
  if (res.ok === true) {
    if (!validateSuccess(action, res, projectId, body || {})) {
      throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_MALFORMED', 'unknown');
    }
    return res;
  }
  if (res.ok === false && typeof res.code === 'string' && res.code) {
    throw errorOf(typeof res.message === 'string' ? res.message : '操作失败',
      res.code, classifyBusinessCode(res.code));
  }
  throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_UNKNOWN', 'unknown');
}

const getContext = (projectId, testProof) => call('getSiteRecordContext', projectId, {}, testProof);
// 管家当日工种上报：单次只读动作，不进入媒体上下文、列表、取链或写入。
const todayReport = (projectId, testProof) => call('getTodayTradeReport', projectId, {}, testProof);
const prepareUpload = (projectId, body, testProof) => call('prepareSiteMediaUpload', projectId, body, testProof);
const confirmUpload = (projectId, body, testProof) => call('confirmSiteMediaUpload', projectId, body, testProof);
// 确认响应丢失：只读核对原尝试，不换路径、不覆盖、不重发。
const uploadResult = (projectId, body, testProof) =>
  call('getSiteMediaUploadResult', projectId, body, testProof);
const publish = (projectId, body, testProof) => call('publishSiteRecord', projectId, body, testProof);
const list = (projectId, filters, testProof) => call('listSiteRecords', projectId,
  { cursor: filters && filters.cursor, limit: filters && filters.limit,
    ...(filters?.correctionPending === true ? { correctionPending: true } : {}) }, testProof);
const getDetail = (projectId, recordId, testProof) => call('getSiteRecord', projectId, { recordId }, testProof);
const mediaAccess = (projectId, recordId, mediaId, testProof) =>
  call('getSiteRecordMediaAccess', projectId, { recordId, mediaId }, testProof);

module.exports = {
  entryState, checkEntry, call, classifyError, classifyBusinessCode, functionOf, photoDigest,
  SITE_MEDIA_ACTIONS, FINALIZATION_CODES,
  RECOVERABLE_BUSINESS_CODES, BLOCKING_BUSINESS_CODES,
  getContext, todayReport, prepareUpload, confirmUpload, uploadResult, publish, list, getDetail, mediaAccess
};
