'use strict';
// siteMedia 包内策略：动作白名单、可信身份/环境、事件输入隔离、固定错误分类与事实白名单。
// 纯函数；不含数据库、SDK、网络或进程边界（全部由 index.js 注入）。

const APPID = 'wxfb4db1615ac15531';
const ACTIONS = Object.freeze(['confirmSiteMediaUpload', 'getSiteMediaUploadResult']);
const { validTrial, demolitionConfigValid, demolitionPlan, trialStage, ownerDecisionTrial, pilotRecordWindow,
  singleDemolitionDeclared, pilotStageWindow } = require('./access');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function fail(code, message) { return { ok: false, code, message }; }
function pass() { return { ok: true }; }

// 身份只取 cloud.getWXContext() 的单份快照；ENV 必须与受审配置锁定值一致。
// event 自报身份/角色/env 一律忽略。缺 ENV 的错误环境不再被当作合法上下文。
function identityOf(wxContext, config) {
  if (!isPlainObject(wxContext) || wxContext.APPID !== APPID ||
      typeof wxContext.OPENID !== 'string' || !wxContext.OPENID) {
    return fail('IDENTITY_UNAVAILABLE', '无法确认当前小程序微信身份，已停止。');
  }
  const env = typeof wxContext.ENV === 'string' ? wxContext.ENV : '';
  if (!config || typeof config.envId !== 'string' || !config.envId || env !== config.envId) {
    return fail('IDENTITY_ENV_MISMATCH',
      '无法确认当前云环境与受审配置一致，已停止；不读取远端、不启动检测。');
  }
  return { ok: true, openid: wxContext.OPENID, appid: wxContext.APPID, env };
}

// 阶段一：关闭/清单/全局平台缺证/动作/事件输入，全部在装载 SDK 与任何远端读写之前完成。
// 全局缺证（规则、主机）与媒体类型无关，故放在这里，而不是读 asset 之后。
function preflight({ config, event }) {
  if (!config || config.enabled !== true) {
    return fail('ENTRY_DISABLED', '媒体固化入口默认关闭，零远端读写、零检测启动。');
  }
  const projectId = config.rectificationProjectId;
  const validProjectId = typeof projectId === 'string' && /^p_[A-Za-z0-9_-]{1,98}$/.test(projectId);
  if ((projectId != null && !validProjectId) ||
      (config.rectificationTrial != null && (!validProjectId || !validTrial(config.rectificationTrial)))) {
    return fail('ENTRY_DISABLED', '整改窗口配置无效，已停止。');
  }
  if (!config.envId || !config.bucket || !config.tempPrefix || !config.finalPrefix ||
      !config.probeBinarySha256 ||
      !Number.isInteger(config.probeBinaryExpectedSize) || config.probeBinaryExpectedSize <= 0 ||
      !config.platform || !Array.isArray(config.platform.tempUrlHostAllowlist) ||
      config.platform.tempUrlHostAllowlist.length === 0) {
    return fail('DEPENDENCY_NOT_LOCKED', '环境、桶、规则候选、固定程序摘要或主机白名单未锁定。');
  }
  if (config.platform.rulesVerified !== true || config.platform.tempUrlHostVerified !== true) {
    return fail('MEDIA_PLATFORM_NOT_VERIFIED',
      '规则归属/首次上传归属/抢占保护或临时链接主机未取得平台证明，真实入口继续阻断；零远端读写。');
  }
  if (!isPlainObject(event) || !ACTIONS.includes(event.action)) {
    return fail('ACTION_NOT_ALLOWED', '动作不在 siteMedia 白名单内，已停止。');
  }
  if (singleDemolitionDeclared(config) && (!pilotStageWindow(config) || event.projectId !== config.pilotAdmission.projectId ||
      event.mode !== 'stageAcceptance' || event.stage !== '拆改' || event.operation !== 'apply' || event.stageVersion !== 0)) {
    return fail('ENTRY_DISABLED', '影像不属于本批首笔拆改申请。');
  }
  if (Object.hasOwn(config.pilotAdmission || {}, 'siteRecord') &&
      (!pilotRecordWindow(config) || event.projectId !== config.pilotAdmission.projectId || event.mode !== undefined)) {
    return fail('ENTRY_DISABLED', '本窗只开放指定试点的拆改开工影像。');
  }
  if (config.demolitionTrial != null) {
    if (config.demolitionTrial.firstPhotoObjectState === 'unknown') return fail('ENTRY_DISABLED', '首图对象尚未核实。');
    if (ownerDecisionTrial(config.demolitionTrial)) return fail('ENTRY_DISABLED', '主业主决定无需上传影像。');
    const plan = demolitionConfigValid(config) && demolitionPlan(config.demolitionTrial, event.operation, event.stageVersion);
    if (!plan || event.projectId !== config.demolitionTrial.projectId || event.mode !== 'stageAcceptance' ||
        event.stage !== trialStage(config.demolitionTrial) ||
        event.stageVersion !== plan.version || event.requestId !== plan.requestId ||
        !plan.photos.some(p => p.uploadId === event.uploadId)) return fail('ENTRY_DISABLED', '影像不属于本批阶段验收。');
  }
  if (projectId != null && event.projectId !== projectId) {
    return fail('ENTRY_DISABLED', '本项目整改窗口未开放。');
  }
  // 事件自报的地址、路径、摘要、命令、身份、桶一律不作为权威事实。
  for (const forbidden of ['url', 'sha256', 'cloudPath', 'attemptId', 'command',
    'openid', 'OPENID', 'APPID', 'env', 'bucket', 'fileID']) {
    if (forbidden in event) {
      // 唯一例外：confirm 允许携带已签发临时 fileID 作一致性校验，但仍非权威来源。
      if (forbidden === 'fileID' && event.action === 'confirmSiteMediaUpload') continue;
      return fail('EVENT_INPUT_FORBIDDEN', `不接受事件自报 ${forbidden}。`);
    }
  }
  return pass();
}

// 平台依据按媒体类型分支：照片额外要求官方图片参数依据，真实入口继续阻断，不补造字段。
function platformGate({ config, mediaType }) {
  const p = config.platform || {};
  if (p.rulesVerified !== true || p.tempUrlHostVerified !== true) {
    return fail('MEDIA_PLATFORM_NOT_VERIFIED',
      '规则归属/首次上传归属/抢占保护或临时链接主机未取得平台证明，真实入口继续阻断。');
  }
  if (mediaType === 'image' && p.imageParamsVerified !== true) {
    return fail('IMAGE_FORMAT_NOT_VERIFIED', '固定程序照片格式参数缺官方依据，真实照片固化阻断。');
  }
  return pass();
}

// R2-a：错误码 → 固定公开提示的映射。外部 error.message 一律不参与对外输出
// （短文本、无 URL、无斜杠都不等于服务端固定文案，Windows 路径/内部正文同样可能泄漏）。
// 只有本文件内的常量文案可以出栈；facts 只从受控事实白名单投影。
const PUBLIC_MESSAGE = Object.freeze({
  SERVER_ERROR: '固化过程异常，已停止；原编号与原尝试已保留，请用原编号核对。',
  SDK_UNAVAILABLE: '官方 SDK 不可用，未装配真实运行组合；零远端读写、零检测启动。',
  ENTRY_DISABLED: '媒体固化入口未开放，已停止。',
  DEPENDENCY_NOT_LOCKED: '环境、桶或固定程序摘要未锁定，已停止。',
  MEDIA_PLATFORM_NOT_VERIFIED: '平台依据未取得证明，真实入口继续阻断。',
  IMAGE_FORMAT_NOT_VERIFIED: '固定程序照片格式参数缺官方依据，真实照片固化阻断。',
  ACTION_NOT_ALLOWED: '动作不在白名单内，已停止。',
  EVENT_INPUT_FORBIDDEN: '不接受事件自报的地址、路径、摘要、桶或身份，已停止。',
  IDENTITY_UNAVAILABLE: '无法确认当前微信身份，已停止。',
  IDENTITY_DISABLED: '当前微信账号无法使用此功能，已停止。',
  IDENTITY_ENV_MISMATCH: '无法确认当前云环境与受审配置一致，已停止。',
  NO_ACCESS: '当前账号无权访问该项目，已停止。',
  SITE_RECORD_NOT_WRITABLE: '现场记录入口已停止写入，已停止。',
  SITE_RECORD_NOT_READY: '现场记录写入尚未就绪，已停止。',
  SITE_CORRECTION_CONFLICT: '现场记录影像版本或待确认状态已变化，请重新读取。',
  SITE_CORRECTION_UPLOAD_UNCERTAIN: '原影像收件结果待核实，请保留原编号和文件。',
  ISSUE_NOT_WRITABLE: '问题整改暂不能写入，已停止。',
  ISSUE_STATE_CONFLICT: '问题整改轮次或状态已变化，已停止。',
  BAD_INPUT: '请求字段缺失或不合法，已停止。',
  VERSION_MISMATCH: '施工安排已调整，请重新拍摄后再提交。',
  WORKER_TRADE_MISMATCH: '本人获授权工种与该安排不一致，已停止。',
  SCHEDULE_NOT_ACTIVE_TODAY: '今天不是该安排的有效工作日，已停止。',
  MEDIA_INTENT_NOT_FOUND: '找不到本人该项目的上传意图，已停止。',
  MEDIA_INTENT_OWNER_MISMATCH: '上传意图不属于当前微信账号，已停止。',
  MEDIA_INTENT_BINDING_MISMATCH: '上传意图与当前安排、版本或工种不一致，已停止。',
  MEDIA_INTENT_EXPIRED: '上传许可已过期，请重新拍摄。',
  MEDIA_INTENT_STATE_INVALID: '上传意图状态已变化，已停止。',
  MEDIA_ATTEMPT_ALREADY_CLAIMED: '并发下另一处理已取得该意图，已停止。',
  FINALIZATION_UNCONFIRMED: '原写入结果未确认，已保留原尝试；只核对原候选，不换路径、不覆盖、不重发。',
  MEDIA_READBACK_UNAVAILABLE: '原候选只读回读失败，保持未决；查无结果不证明旧写未发生。',
  MEDIA_READBACK_MISSING: '未能可靠确认原候选对象状态，保持未决；不换路径、不覆盖、不自动接管。',
  MEDIA_READBACK_MISMATCH: '原候选回读内容与冻结快照不一致，保持未决，不覆盖。',
  MEDIA_TOOL_MISMATCH: '检测程序实际摘要与固定预期不符，已停止。',
  MEDIA_DETECTION_FAILED: '内容检测未通过，已停止固化。',
  MEDIA_DETECTION_CLOSE_UNKNOWN: '检测进程关闭未知，不提前清理临时输入；原尝试保留，只核对原候选。',
  MEDIA_DETECTION_CLEANUP_FAILED: '检测临时输入清理未确认，已停止，不写正式候选。',
  DURATION_INVALID: '视频时长缺失或非有限正数，已停止。',
  DURATION_EXCEEDS_60S: '视频超过 60 秒，已停止。',
  MEDIA_FORMAT_NOT_ALLOWED: '媒体容器或格式不受支持，已停止。',
  PHOTO_DIGEST_MISMATCH: '原照片内容与准备记录不符，请保留原笔。',
  MEDIA_FACT_MISMATCH: '实际字节数与声明不一致，已停止。',
  MEDIA_FACT_UNAVAILABLE: '临时对象来源或长度事实不可核实，已停止。',
  MEDIA_OWNER_MISMATCH: '临时对象不属于当前微信账号，已停止。',
  TEMP_READ_INVALID: '临时对象未返回合法字节流，已停止。',
  TEMP_BYTES_TOO_LARGE: '临时对象超过 20 MiB 上限，已停止。',
  FINAL_WRITE_FAILED: '正式候选写未返回文件 ID，已停止。',
  FINAL_WRITE_COORD_MISMATCH: '写返回坐标与冻结的正式候选路径不一致，已停止。',
  FINAL_WRITE_UNKNOWN: '正式候选写入结果未知，已保留原尝试。',
  MEDIA_FILE_MISMATCH: '文件 ID 格式或路径与服务端签发值不一致，已停止。',
  MEDIA_FILE_ENV_MISMATCH: '文件所在云环境与上传许可不一致，已停止。',
  MEDIA_FILE_BUCKET_MISMATCH: '文件所在存储空间与服务端确定值不一致，已停止。',
  READ_URL_INVALID: '读取地址不在固定配置内，已停止。',
  HTTP_STATUS_INVALID: '私有对象读取状态异常，已停止。',
  HTTP_LENGTH_INVALID: '私有对象读取长度异常，已停止。',
  HTTP_ENCODING_INVALID: '私有对象读取编码不受支持，已停止。',
  HTTP_LENGTH_MISMATCH: '私有对象读取长度不符，已停止。',
  STREAM_INVALID_CHUNK: '读取流不是合法字节块，已停止。',
  BYTES_TOO_LARGE: '读取字节超过上限，已停止。',
  STREAM_ERROR: '读取流异常，已停止。',
  STREAM_ABORTED: '读取流被提前中止，已停止。',
  STREAM_PREMATURE_CLOSE: '读取流提前关闭，已停止。',
  TOTAL_TIMEOUT: '读取超过总时限，已停止。',
  IDLE_TIMEOUT: '读取空闲超时，已停止。',
  REQUEST_ERROR: '私有对象读取请求异常，已停止。',
  TEMP_URL_FAILED: '私有临时链接换取失败，已停止。',
  DOCUMENT_CONFLICT: '同一意图已被另一处理提交，已停止并行落库。',
  MEDIA_CONFIRM_UNAVAILABLE: '正式固化服务未接入，已停止。',
  MEDIA_DETECTION_CLEANUP_FAILED: '检测临时输入清理未确认，已停止，不写正式候选。',
  PROBE_OUTPUT_TYPE: '检测输出不是合法字节块，已停止。',
  PROBE_STDERR: '检测进程产生错误输出，已停止。',
  PROBE_OUTPUT_TOO_LARGE: '检测输出超过限额，已停止。',
  PROBE_CLEANUP_FAILED: '检测临时输入清理失败，已停止。',
  PROBE_TIMEOUT: '检测进程超过时限，已停止。',
  PROBE_SPAWN_FAILED: '检测进程启动或句柄异常，已停止。',
  PROBE_STREAM_SUBSCRIBE_FAILED: '检测进程事件订阅异常，已停止。',
  PROBE_EXIT_UNKNOWN: '检测进程退出状态异常，已停止。',
  // R1-c：固定检测实现的其余内部失败码同样按固定文案出栈（不读外部正文）。
  BINARY_READ_FAILED: '固定检测程序无法读取，已停止。',
  BINARY_SHAPE_INVALID: '固定检测程序不是普通文件，已停止。',
  BINARY_SIZE_MISMATCH: '固定检测程序大小与锁定值不符，已停止。',
  BINARY_DIGEST_MISMATCH: '固定检测程序摘要与锁定值不符，已停止。',
  TEMP_WRITE_FAILED: '检测临时输入写入失败，已停止。',
  PROBE_OUTPUT_EMPTY: '检测输出为空，已停止。',
  PROBE_OUTPUT_INVALID_JSON: '检测输出不是合法 JSON，已停止。',
  FORMAT_MISSING: '检测输出缺少容器格式信息，已停止。',
  FORMAT_NOT_ALLOWED: '媒体容器格式不在固定白名单内，已停止。',
  NO_VIDEO_STREAM: '媒体不含可用的视频流，已停止。',
  DURATION_CONFLICT: '容器与视频流时长矛盾，已停止。',
  // 2026-11-11 图片（JPEG）检测接线：新增固定原因码，文案固定、不回显原始输出或路径。
  MEDIA_TYPE_NOT_SUPPORTED: '媒体类型不在固定参数范围内，未启动检测。',
  MEDIA_PROBE_PARAMS_MISMATCH: '检测参数摘要与本次媒体类型固定的参数不一致，已停止。',
  IMAGE_STREAM_INVALID: '图片流结构与单图固定预期不符，已停止。',
  IMAGE_CODEC_NOT_ALLOWED: '图片实际编码不是固定预期的 MJPEG，已停止。',
  IMAGE_DIMENSIONS_INVALID: '图片宽高不是正安全整数，已停止。',
  IMAGE_DIMENSION_EXCEEDS_LIMIT: '图片单边超过本地接入上限，已停止。',
  IMAGE_PIXELS_EXCEED_LIMIT: '图片总像素超过本地接入上限，已停止。'
});
const DEFAULT_PUBLIC_MESSAGE = '操作已停止；原编号与原尝试已保留，请用原编号核对，不回显内部错误。';
// 已知业务码由固定公开提示表的键唯一确定；未知码一律归 SERVER_ERROR。
const KNOWN_CODES = Object.freeze(Object.keys(PUBLIC_MESSAGE));
function classifyError(error, internalFacts = false) {
  const raw = error && typeof error.code === 'string' ? error.code : '';
  const code = KNOWN_CODES.includes(raw) ? raw : 'SERVER_ERROR';
  // 完全不读取 error.message：已知码与未知码都只回固定公开提示。
  // R2-b：外部异常即使携带同名 facts 也不构成可信内部事实——只有产品内部错误
  // （调用方以 instanceof AppError 判定后传入 internalFacts=true）才按契约投影。
  return { ok: false, code, message: PUBLIC_MESSAGE[code] || DEFAULT_PUBLIC_MESSAGE,
    facts: projectFacts(internalFacts === true && error ? error.facts : null) };
}

// R2-b：固化执行事实的固定契约——不仅过滤键名，还按类型/枚举/形状约束值。
// 未观察/未到达一律 null，不补造成功；非法值（对象、数组、任意长文本、非枚举原因、
// 非摘要形状、非服务端编号）一律归 null，绝不把外部异常正文原样回传。
const FACT_KEYS = Object.freeze([
  'attempted', 'readTemp', 'detected', 'frozen', 'written', 'readBack',
  'confirmed', 'closeUnknown', 'cleanup', 'attemptId', 'primaryFailure',
  'contentSha256', 'contentBytes', 'finalPathVerified', 'toolSha256', 'reason'
]);
// 清理事实只允许固定收尾枚举；与 probe/bounded-read 的实际取值一一对应。
const CLEANUP_STATES = Object.freeze(['CONFIRMED', 'PARTIAL_CONFIRMED', 'PARTIAL_UNCONFIRMED',
  'NOT_ATTEMPTED', 'NOT_ATTEMPTED_CLOSE_UNKNOWN', 'NOT_APPLICABLE']);
const FACT_MAX_BYTES = 20 * 1024 * 1024;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SERVER_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const factBoolean = value => (value === true || value === false ? value : null);
const factCode = value => (typeof value === 'string' && KNOWN_CODES.includes(value) ? value : null);
const factCleanup = value => (typeof value === 'string' && CLEANUP_STATES.includes(value) ? value : null);
const factDigest = value => (typeof value === 'string' && DIGEST_PATTERN.test(value) ? value : null);
const factBytes = value => (Number.isSafeInteger(value) && value >= 0 && value <= FACT_MAX_BYTES
  ? value : null);
const factServerId = value => (typeof value === 'string' && SERVER_ID_PATTERN.test(value) ? value : null);
const FACT_RULES = Object.freeze({
  attempted: factBoolean, readTemp: factBoolean, detected: factBoolean, frozen: factBoolean,
  written: factBoolean, readBack: factBoolean, confirmed: factBoolean,
  closeUnknown: factBoolean, finalPathVerified: factBoolean,
  cleanup: factCleanup, attemptId: factServerId, primaryFailure: factCode,
  contentSha256: factDigest, toolSha256: factDigest, contentBytes: factBytes, reason: factCode
});
function projectFacts(src) {
  const from = isPlainObject(src) ? src : {};
  const out = {};
  for (const key of FACT_KEYS) {
    out[key] = Object.prototype.hasOwnProperty.call(from, key) ? FACT_RULES[key](from[key]) : null;
  }
  return out;
}
// 输出白名单：不含环境变量、凭据、签名链接、临时/正式路径、fileID 正文、stderr。
function safeResponse(row) {
  const allow = ['ok', 'code', 'message', 'uploadId', 'requestId', 'status',
    'reused', 'readOnly', 'recovered', 'attemptId', 'state', 'found',
    'note', 'dbPatched', 'objectRead', 'reason', 'uploadFileID', 'facts'];
  const out = {};
  for (const key of allow) if (row && Object.prototype.hasOwnProperty.call(row, key)) out[key] = row[key];
  out.facts = projectFacts(row && row.facts);
  return out;
}

module.exports = { APPID, ACTIONS, isPlainObject, fail, pass, identityOf,
  preflight, platformGate, KNOWN_CODES, CLEANUP_STATES, classifyError,
  FACT_KEYS, projectFacts, safeResponse };
