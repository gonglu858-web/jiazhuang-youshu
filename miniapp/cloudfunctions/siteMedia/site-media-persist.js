'use strict';
// 现场记录媒体「固化」服务——memberAccess 与 siteMedia 两个云函数包的同源单一真源。
// 本文件不 require 任何其它 memberAccess 模块（只依赖 node 内置 + deps 注入），
// 由 scripts/assemble-site-media.cjs 逐字节复制为 cloudfunctions/siteMedia/site-media-persist.js。
//
// 契约（任务书 §3.2）：
// - media_assets 只存意图、完整作用域、临时坐标、attemptId、正式候选、冻结摘要/长度/
//   检测结果与写入/回读「元数据」；媒体 Buffer 只在内存中供检测、单次写与有界回读消费，
//   绝不写入数据库文档（R4）。
// - 临时 temp/site-records/ 与正式 final/site-records/ 由服务端决定，env+bucket+完整路径
//   逐项精确绑定；URL pathname 与 SDK 返回坐标同样精确校验（R2）。
// - 唯一尝试抢占只使用 media_assets 的 finalization 事务状态，不新增集合（R4）。
// - 结果核对与恢复共用同一路径：本人与当前访问权必验、只回读原候选、必要时原子补齐
//   完整落库事实（如实标记 dbPatched），不重新写对象、不换路径；补齐后即可正常发布（R5）。
// - 检测与正式上传消费同一份私有字节，绝不按可变临时路径再次 copy。

const crypto = require('node:crypto');

const MEDIA_RULES = Object.freeze({
  MIN_IMAGES: 3, MAX_IMAGES: 9, MAX_VIDEO_SECONDS: 60,
  MAX_FILE_BYTES: 20 * 1024 * 1024,
  IMAGE_CONTENT_TYPES: Object.freeze(['image/jpeg', 'image/jpg', 'image/png']),
  VIDEO_CONTENT_TYPES: Object.freeze(['video/mp4']),
  TEMP_URL_MAX_AGE_SECONDS: 600, UPLOAD_INTENT_TTL_SECONDS: 30 * 60
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function sha256Of(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }
function shortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

// 完整解析 cloud://<env>[.<bucket>]/<path>；来源必须逐项匹配服务端签发值。
function parseFileID(fileID) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://')) return null;
  const rest = fileID.slice('cloud://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const authority = rest.slice(0, slash);
  const cloudPath = rest.slice(slash + 1);
  if (!cloudPath || authority.includes('/')) return null;
  const dot = authority.indexOf('.');
  const env = dot > 0 ? authority.slice(0, dot) : authority;
  const bucket = dot > 0 ? authority.slice(dot + 1) : '';
  if (!env || !/^[A-Za-z0-9_-]+$/.test(env) ||
      (bucket && !/^[A-Za-z0-9_.-]+$/.test(bucket))) return null;
  return { env, bucket, cloudPath };
}

// env + bucket + path 逐项精确绑定；expectedBucket 省略时按「无桶」严格校验。
function assertSource(fileID, { expectedEnv, expectedBucket = '', expectedCloudPath, check }) {
  const parsed = parseFileID(fileID);
  check(!!parsed, 'MEDIA_FILE_MISMATCH', '文件 ID 格式或来源不完整。');
  check(parsed.env === expectedEnv, 'MEDIA_FILE_ENV_MISMATCH', '文件所在云环境与上传许可不一致。');
  check(parsed.bucket === expectedBucket, 'MEDIA_FILE_BUCKET_MISMATCH',
    '文件所在存储空间与服务端确定值不一致。');
  check(parsed.cloudPath === expectedCloudPath, 'MEDIA_FILE_MISMATCH',
    '文件路径与服务端签发的一次性路径不一致。');
  return parsed;
}
function coordOf(config, cloudPath) {
  return `cloud://${config.envId}${config.bucket ? '.' + config.bucket : ''}/${cloudPath}`;
}

function receivedInTime(receipt, asset, config, instant) {
  return receipt?.bucket === config.bucket && receipt.cloudPath === asset.cloudPath &&
    receipt.uploadId === asset._id && receipt.ownerOpenid === asset.ownerOpenid &&
    Number.isSafeInteger(receipt.receivedAtMs) && receipt.receivedAtMs >= Date.parse(asset.permitIssuedAt || asset.createdAt) &&
    receipt.receivedAtMs < Date.parse(asset.expiresAt) && receipt.receivedAtMs <= instant.getTime();
}

// 服务端决定两段路径；客户端不可指定。attemptId 是业务尝试号，不是存储版本。
function tempCloudPath(config, projectId, requestId, uploadId, mediaType) {
  return `${config.tempPrefix}/${projectId}/${requestId}/${uploadId}.${mediaType === 'video' ? 'mp4' : 'jpg'}`;
}
function finalCloudPath(config, projectId, requestId, attemptId, mediaType) {
  return `${config.finalPrefix}/${projectId}/${requestId}/${attemptId}.${mediaType === 'video' ? 'mp4' : 'jpg'}`;
}

// 有界读取的确定性校验：返回「内存字节」与「可持久化快照」两个分离对象。
// 只有 snapshot 会进入数据库；bytes 仅用于检测/单次写/回读消费（R4）。
function verifyTempBytes({ bytes, declared, mediaType, config, check }) {
  check(Buffer.isBuffer(bytes), 'TEMP_READ_INVALID', '临时对象未返回字节流。');
  check(bytes.length > 0, 'TEMP_READ_INVALID', '临时对象字节为空。');
  check(bytes.length <= MEDIA_RULES.MAX_FILE_BYTES && bytes.length <= config.maxFileBytes,
    'TEMP_BYTES_TOO_LARGE', '临时对象超过 20 MiB 上限，已停止。');
  check(bytes.length === declared.bytes, 'MEDIA_FACT_MISMATCH', '实际字节数与声明不一致。');
  const sha256 = sha256Of(bytes);
  return { bytes, snapshot: { length: bytes.length, sha256,
    contentType: declared.contentType, mediaType } };
}

// 严格有限正时长（沿用受审 media-probe-check/policy.js parseDuration 口径）。
function parseDuration(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(value.trim())) {
    const n = Number(value); return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

// 检测结果核对：视频沿用受审固定参数得出的 format/duration；照片只接受固定程序可证明的格式。
// 业务归属来自数据库意图与写准入；内容类型以声明与检测共同核对，不由链接自报。
// 2026-11-11：照片改为逐项复核实际测量（image2 容器 / mjpeg 编码 / 正安全整数宽高 / 本地工程上限），
// 不再把任何布尔 verified 当作通过条件；参数摘要必须对应本次 mediaType 实际选择的固定参数。
function verifyDetection({ detection, snapshot, declaredDurationSeconds, config, check }) {
  check(isPlainObject(detection) && detection.verdict === 'pass', 'MEDIA_DETECTION_FAILED',
    '内容检测未通过，已停止固化。');
  check(typeof detection.toolSha256 === 'string' && detection.toolSha256 === config.probeBinarySha256,
    'MEDIA_TOOL_MISMATCH', '检测程序实际摘要与固定预期不符，已停止。');
  check(isPlainObject(detection.measured), 'MEDIA_DETECTION_FAILED', '检测未返回可核对结果。');
  // 参数摘要对应本次媒体类型真实选择的参数：不拿视频摘要给图片背书，也不接受空摘要。
  const expectedArgs = snapshot.mediaType === 'image' ? config.imageProbeArgs : config.probeArgs;
  check(Array.isArray(expectedArgs) && expectedArgs.length > 0 &&
    typeof detection.argsSha256 === 'string' &&
    detection.argsSha256 === sha256Of(Buffer.from(expectedArgs.join(' '))),
  'MEDIA_PROBE_PARAMS_MISMATCH', '检测参数摘要与本次媒体类型固定的参数不一致，已停止。');
  const declaredContentType = snapshot.contentType;
  if (snapshot.mediaType === 'video') {
    check(MEDIA_RULES.VIDEO_CONTENT_TYPES.includes(declaredContentType),
      'MEDIA_FORMAT_NOT_ALLOWED', '视频容器不受支持。');
    check(config.allowedFormatNames.includes(detection.measured.format),
      'MEDIA_FORMAT_NOT_ALLOWED', '检测容器格式不在固定白名单内。');
    const duration = parseDuration(detection.measured.durationSeconds);
    check(duration !== null, 'DURATION_INVALID', '视频时长缺失或非有限正数。');
    check(duration <= MEDIA_RULES.MAX_VIDEO_SECONDS, 'DURATION_EXCEEDS_60S', '视频超过 60 秒。');
    check(Math.abs(duration - declaredDurationSeconds) <= 1, 'MEDIA_FACT_MISMATCH',
      '检测时长与声明不一致。');
    return { format: detection.measured.format, videoStreams: detection.measured.videoStreams,
      durationSeconds: duration };
  }
  // 照片：声明类型仍须在既有白名单内，且必须同时是本轮只接的 JPEG。
  check(MEDIA_RULES.IMAGE_CONTENT_TYPES.includes(declaredContentType) &&
    config.imageContentTypes.includes(declaredContentType),
  'MEDIA_FORMAT_NOT_ALLOWED', '照片声明类型不受支持（本轮只接 JPEG）。');
  check(detection.measured.mediaType === 'image' &&
    detection.measured.format === config.imageFormatName &&
    detection.measured.codecName === config.imageCodecName,
  'MEDIA_FORMAT_NOT_ALLOWED', '照片实际容器或编码与 JPEG 固定预期不一致。');
  const width = detection.measured.width;
  const height = detection.measured.height;
  check(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0,
    'IMAGE_DIMENSIONS_INVALID', '照片宽高不是正安全整数。');
  check(width <= config.maxImageDimension && height <= config.maxImageDimension,
    'IMAGE_DIMENSION_EXCEEDS_LIMIT', '照片单边超过本地接入上限。');
  check(width * height <= config.maxImageTotalPixels,
    'IMAGE_PIXELS_EXCEED_LIMIT', '照片总像素超过本地接入上限。');
  // 图片不套用视频正时长规则：durationSeconds 只是业务兼容占位 0，明确标注不适用；
  // videoStreams 不伪造（image2 的流只是图片承载，不是视频内容）。
  return { mediaType: 'image', format: config.imageFormatName, codecName: config.imageCodecName,
    width, height, pixels: width * height, videoStreams: null,
    durationSeconds: 0, durationSecondsNote: 'NOT_APPLICABLE' };
}

// 回读事实：长度与摘要必须与冻结快照完全一致（检测与上传的同一份字节）。
function verifyReadBack({ readBack, snapshot, fileID, config, expectedCloudPath, check }) {
  check(isPlainObject(readBack) && Buffer.isBuffer(readBack.bytes),
    'MEDIA_READBACK_MISSING', '正式候选回读未返回字节流。');
  check(readBack.length === snapshot.length && readBack.sha256 === snapshot.sha256 &&
    sha256Of(readBack.bytes) === snapshot.sha256,
  'MEDIA_READBACK_MISMATCH', '回读内容与冻结快照不一致，不能确认。');
  if (fileID) assertSource(fileID, { expectedEnv: config.envId,
    expectedBucket: config.bucket, expectedCloudPath, check });
  return { verified: true, bytes: readBack.length, sha256: readBack.sha256 };
}

function createMediaPersist(deps) {
  const {
    get, find, update, transaction, now, at, nextId, check, AppError,
    projectAccess, assertWriteAdmission, assertTrialAsset, assertOriginalReportTrialAsset, assertSingleDemolitionAsset,
    setField, config, boundaries
  } = deps;

  // 闸门：默认关闭 + 关键平台依据缺失一律在远端读写/启动前拒绝（零副作用）。
  function assertPlatformReady(mediaType) {
    check(config && config.enabled === true, 'ENTRY_DISABLED',
      '媒体固化入口默认关闭，未装载 SDK、未读取远端、未启动检测。');
    check(config.envId && config.bucket && config.tempPrefix && config.finalPrefix &&
      config.probeBinarySha256, 'DEPENDENCY_NOT_LOCKED',
    '环境、桶、正式/临时路径或固定程序摘要未锁定。');
    const p = config.platform || {};
    check(p.rulesVerified === true, 'MEDIA_PLATFORM_NOT_VERIFIED',
      '存储规则归属/首次上传归属/抢占保护未取得平台证明，真实入口继续阻断。');
    check(p.tempUrlHostVerified === true, 'MEDIA_PLATFORM_NOT_VERIFIED',
      '私有临时链接实际主机与地址格式未取得平台证明，真实入口继续阻断。');
    if (mediaType === 'image') {
      check(p.imageParamsVerified === true, 'IMAGE_FORMAT_NOT_VERIFIED',
        '固定程序照片格式参数未取得官方依据，真实照片固化继续阻断。');
      // 图片固定参数与本地工程上限必须齐备；缺失即拒绝，不回落到视频参数或默认值。
      check(typeof config.imageFormatName === 'string' && config.imageFormatName &&
        typeof config.imageCodecName === 'string' && config.imageCodecName &&
        Array.isArray(config.imageProbeArgs) && config.imageProbeArgs.length > 0 &&
        Array.isArray(config.imageContentTypes) && config.imageContentTypes.length > 0 &&
        Number.isSafeInteger(config.maxImageDimension) && config.maxImageDimension > 0 &&
        Number.isSafeInteger(config.maxImageTotalPixels) && config.maxImageTotalPixels > 0,
      'DEPENDENCY_NOT_LOCKED', '照片固定参数或本地接入上限未锁定。');
    }
  }

  function scopeOf(asset) {
    return { projectId: asset.projectId, ownerUserId: asset.ownerUserId,
      ownerOpenid: asset.ownerOpenid, scheduleId: asset.scheduleId,
      scheduleVersion: asset.scheduleVersion, trade: asset.trade,
      ...(asset.businessDate === undefined ? {} : { businessDate: asset.businessDate }),
      ...(asset.mode === 'siteRecordCorrection' ? { mode: asset.mode, requestId: asset.requestId,
        correctionRecordId: asset.correctionRecordId, mediaVersion: asset.mediaVersion,
        replacedMediaId: asset.replacedMediaId,
        ...(asset.recordKind ? { recordKind: asset.recordKind } : {}) } : {}),
      ...(['materialBatch', 'extraWork'].includes(asset.mode) ? { mode: asset.mode, batchId: asset.batchId,
        materialVersion: asset.materialVersion, operation: asset.operation, requestId: asset.requestId } : {}),
      ...(asset.mode === 'stageAcceptance' ? { mode: asset.mode, stage: asset.stage, stageVersion: asset.stageVersion, operation: asset.operation } : {}),
      ...(asset.mode === 'inspection' ? { mode: 'inspection', stage: asset.stage } : {}),
      ...(asset.mode === 'issueReport' ? { mode: 'issueReport',
        submissionRequestId: asset.submissionRequestId } : {}),
      ...(asset.mode === 'warrantyReport' ? { mode: asset.mode, requestId: asset.requestId } : {}),
      ...(asset.mode === 'rectification' ? { mode: 'rectification', issueId: asset.issueId,
        round: asset.round } : {}) };
  }
  // 意图绑定：巡检按类别＋阶段＋工种，师傅记录按安排＋版本＋工种。
  function sameIntentBinding(asset, scope) {
    if (asset.mode === 'siteRecordCorrection' || scope.mode === 'siteRecordCorrection') {
      return asset.mode === scope.mode && asset.requestId === scope.requestId &&
        asset.correctionRecordId === scope.correctionRecordId && asset.mediaVersion === scope.mediaVersion &&
        asset.replacedMediaId === scope.replacedMediaId &&
        (asset.recordKind ?? 'worker') === (scope.recordKind ?? 'worker');
    }
    if (asset.mode === 'warrantyReport' || scope.mode === 'warrantyReport') {
      return asset.mode === scope.mode && asset.requestId === scope.requestId;
    }
    if (['materialBatch', 'extraWork'].includes(asset.mode) || ['materialBatch', 'extraWork'].includes(scope.mode)) {
      return asset.mode === scope.mode && asset.batchId === scope.batchId && asset.materialVersion === scope.materialVersion &&
        asset.operation === scope.operation && asset.requestId === scope.requestId;
    }
    if (asset.mode === 'stageAcceptance' || scope.mode === 'stageAcceptance') {
      return asset.mode === scope.mode && asset.stage === scope.stage && asset.operation === scope.operation && asset.stageVersion === scope.stageVersion;
    }
    if (asset.mode === 'issueReport' || scope.mode === 'issueReport') {
      return asset.mode === scope.mode && asset.submissionRequestId === scope.submissionRequestId;
    }
    if (scope.mode === 'rectification') {
      return asset.mode === 'rectification' && asset.issueId === scope.issueId &&
        asset.round === scope.round;
    }
    if (scope.mode === 'inspection') {
      return asset.mode === 'inspection' && asset.stage === scope.stage &&
        asset.trade === scope.trade;
    }
    return asset.scheduleId === scope.scheduleId &&
      asset.scheduleVersion === scope.scheduleVersion && asset.trade === scope.trade &&
      asset.businessDate === scope.businessDate;
  }
  // 本次确认请求声明的绑定与既有意图是否一致。只比对事实，不读停写/到期状态，
  // 因此「正确原意图」在停写或意图到期后仍能核对既有结果；不一致则在复用前拒绝。
  // 师傅原接口只要求安排编号与版本，工种可省略——省略时以已保存意图（取自服务端安排）
  // 为准；显式传入不一致的工种仍拒绝。巡检继续严格核对类别、阶段与工种。
  function sameDeclaredBinding(event, asset) {
    if (asset.mode === 'siteRecordCorrection' || event.mode === 'siteRecordCorrection') {
      return sameIntentBinding(asset, event) &&
        (asset.receiverRequired !== true || event.permitPath === asset.cloudPath);
    }
    if (asset.mode === 'warrantyReport' || event.mode === 'warrantyReport') {
      return sameIntentBinding(asset, event) &&
        (event.permitPath === asset.cloudPath || event.permitPath === undefined && !asset.permitGeneration);
    }
    if (['materialBatch', 'extraWork'].includes(asset.mode) || ['materialBatch', 'extraWork'].includes(event.mode)) return sameIntentBinding(asset, event);
    if (asset.mode === 'stageAcceptance' || event.mode === 'stageAcceptance') return sameIntentBinding(asset, event);
    if (asset.mode === 'issueReport' || event.mode === 'issueReport') {
      return event.mode === asset.mode && event.submissionRequestId === asset.submissionRequestId &&
        event.issueId === undefined && event.round === undefined;
    }
    const kind = value => value.mode === 'inspection' ? 'inspection'
      : (value.mode === 'rectification' ? 'rectification' : 'worker');
    if (kind(event) !== kind(asset)) return false;
    if (kind(asset) === 'rectification') {
      return event.issueId === asset.issueId && event.round === asset.round;
    }
    const assetInspection = kind(asset) === 'inspection';
    const eventInspection = kind(event) === 'inspection';
    if (assetInspection) return event.stage === asset.stage && event.trade === asset.trade;
    return event.scheduleId === asset.scheduleId && event.scheduleVersion === asset.scheduleVersion &&
      event.businessDate === asset.businessDate &&
      (event.trade === undefined || event.trade === asset.trade);
  }
  // 上传响应丢失时客户端没有 fileID：只由服务端从已保存的意图事实回传上传坐标，
  // 不凭空构造、不接受 event 自报，也不回显正式候选私有坐标。
  function uploadFileIDOf(asset) {
    return (asset && (asset.fileID || (asset.tempSource && asset.tempSource.fileID))) || null;
  }

  // 正式候选的「业务对象指纹」：objectVersion 是业务尝试号，不冒充 COS 原生版本；
  // contentHash 是实际字节 SHA-256。发布前观察与落库事实共用同一公式。
  function objectFactsOf({ asset, snapshot, attemptId, fileID, finalCloudPath }) {
    const version = `att:${attemptId}`;
    return {
      exists: true, bytesVerified: true, durationVerified: true,
      contentTypeVerified: true, objectVersion: version,
      contentHash: snapshot.sha256, sourceEnv: config.envId,
      sourceCloudPath: finalCloudPath,
      fingerprint: `${version}:${snapshot.sha256}:${snapshot.length}:${snapshot.contentType}`,
      finalCloudPath, attemptId, finalFileID: fileID
    };
  }

  // 原候选「只读」核对：区分缺对象、读取异常、摘要不符与无坐标；绝不把查无结果当未发生。
  async function readCandidate(asset) {
    const expectedPath = asset.finalCloudPath;
    const coord = asset.finalFileID ||
      (asset.tempSource && asset.tempSource.env && expectedPath
        ? coordOf(config, expectedPath) : null);
    if (!coord || !expectedPath) {
      return { ok: false, code: 'FINALIZATION_UNCONFIRMED', objectRead: false,
        message: '原写入尝试结果未知且无确定坐标，保持未决；不换路径、不覆盖、不接管。' };
    }
    let readBack;
    try {
      readBack = await boundaries.readBack({ fileID: coord, cloudPath: expectedPath,
        maxBytes: config.maxFileBytes, totalTimeoutMs: config.readTotalTimeoutMs,
        idleTimeoutMs: config.readIdleTimeoutMs });
    } catch (error) {
      return { ok: false, code: 'MEDIA_READBACK_UNAVAILABLE', objectRead: false,
        message: '原候选只读回读失败，保持未决；查无结果不证明旧写未发生。' };
    }
    // R5-a：真实 readBack 成功必返回 Buffer、失败必抛错；不存在「空字节=对象缺失」的
    // 可靠底层事实。HTTP 404、权限失败、换链失败一律保守归为「回读不可用」，
    // 缺对象分类尚未取得平台证据，不得把查无结果当对象不存在或旧写未发生。
    if (!readBack || !Buffer.isBuffer(readBack.bytes)) {
      return { ok: false, code: 'MEDIA_READBACK_UNAVAILABLE', objectRead: false,
        message: '原候选只读回读未返回可核对字节流，保持未决；缺对象分类尚未取得平台证据，不换路径、不覆盖、不自动接管。' };
    }
    const snapshot = asset.frozen;
    if (!snapshot || readBack.length !== snapshot.length ||
        readBack.sha256 !== snapshot.sha256 || sha256Of(readBack.bytes) !== snapshot.sha256) {
      return { ok: false, code: 'MEDIA_READBACK_MISMATCH', objectRead: true,
        message: '原候选回读内容与冻结快照不一致，保持未决，不覆盖。' };
    }
    return { ok: true, objectRead: true, readBack, coord };
  }

  // 原子补齐完整落库事实（不是新的对象写或业务发布）：finalization/fileID/finalFileID/
  // readBack/objectFacts/writeAttempt/status 一次写齐，与正常确认完全同构（R5）。
  // 如实返回 dbPatched，不能声称「恢复绝无数据库写」。
  async function settleFacts({ asset, actor, readBack, coord, reason }) {
    let patched = false;
    try {
      await transaction(async tx => {
        const live = await get('media_assets', asset._id, tx);
        check(live && live.attemptId === asset.attemptId &&
          (!live.finalization || live.finalization.state !== 'confirmed'),
        'MEDIA_INTENT_STATE_INVALID', '固化状态已变化，停止并行落库。');
        await checkTrialAsset(live, actor, tx);
        const patch = setField({ state: 'confirmed', reason });
        const snapshot = live.frozen;
        const tempFileID = (live.tempSource && live.tempSource.fileID) || live.fileID ||
          coordOf(config, live.tempSource ? live.tempSource.cloudPath : '');
        await update('media_assets', asset._id, {
          status: 'confirmed', finalization: patch,
          fileID: tempFileID,
          finalFileID: coord, confirmedAt: at(),
          readBack: { verified: true, bytes: readBack.length, sha256: readBack.sha256, at: at() },
          objectFacts: objectFactsOf({ asset: live, snapshot, attemptId: live.attemptId,
            fileID: coord, finalCloudPath: live.finalCloudPath }),
          writeAttempt: { ...(live.writeAttempt || {}), state: 'succeeded', fileID: coord }
        }, tx);
        patched = true;
      });
    } catch (error) {
      // 并发下另一处理已提交同一意图：不再重复补写，交由 restore 只读复用已确认事实。
      const conflict = error && (error.code === 'DOCUMENT_CONFLICT' ||
        error.code === 'MEDIA_INTENT_STATE_INVALID' ||
        error.code === 'MEDIA_ATTEMPT_ALREADY_CLAIMED');
      if (!conflict) throw error;
    }
    return patched;
  }

  // 统一恢复入口：本人 + 当前访问权必验；只读核对原候选，必要时原子补落库完整事实。
  // 不检查新写准入或意图 TTL（已写候选到期/停写时仍可核对），也不产生新对象写。
  async function restore(asset, actor, reason) {
    await checkTrialAsset(asset, actor);
    const observed = await readCandidate(asset);
    if (!observed.ok) {
      return { settled: false, uploadId: asset._id, status: 'unknown', found: false,
        state: asset.finalization ? asset.finalization.state : 'pending',
        readOnly: true, objectRead: observed.objectRead, dbPatched: false,
        attemptId: asset.attemptId || null, reason: observed.code,
        message: observed.message,
        note: '孤立候选保留在 media_assets 待受控处理，不删除、不换路径。' };
    }
    const dbPatched = await settleFacts({ asset, actor, readBack: observed.readBack,
      coord: observed.coord, reason });
    if (!dbPatched) {
      // 补落库被并发提交抢先：只有确认另一处理已落库 confirmed 才只读复用，否则保持未决。
      const latest = await get('media_assets', asset._id);
      if (!latest || !latest.finalization || latest.finalization.state !== 'confirmed') {
        return { settled: false, uploadId: asset._id, status: 'unknown', found: false,
          state: 'frozen', readOnly: true, objectRead: true, dbPatched: false,
          attemptId: asset.attemptId || null, reason: 'FINALIZATION_UNCONFIRMED',
          message: '并行落库未确认，保持未决；只核对原候选，不换路径、不覆盖。',
          note: '孤立候选保留在 media_assets 待受控处理，不删除、不换路径。' };
      }
      await checkTrialAsset(latest, actor);
    }
    return { settled: true, uploadId: asset._id, status: 'confirmed', found: true,
      reused: true, recovered: true, readOnly: true, objectRead: true, dbPatched,
      uploadFileID: uploadFileIDOf(asset), attemptId: asset.attemptId, state: 'confirmed' };
  }

  async function checkTrialAsset(asset, actor, source) {
    if (asset.photoSlot !== undefined && config.pilotAdmission?.siteRecord?.dailyPhotos === true) {
      await assertWriteAdmission(asset, actor, source);
      check(Date.parse(asset.expiresAt) > now().getTime(), 'MEDIA_INTENT_EXPIRED', '原照片许可已到期。');
      return;
    }
    if (asset.pilotStage === true) {
      await assertWriteAdmission(asset, actor, source);
      check(asset.pilotPhotoReceived === true, 'MEDIA_INTENT_STATE_INVALID', '请先核实原照片收件。');
      return;
    }
    if (asset.mode === 'warrantyReport' && !asset.recordId) {
      await assertWriteAdmission(asset, actor, source);
      return;
    }
    if (['utilitiesResume', 'tilingResume', 'carpentryResume', 'waterproofResume'].includes(config.demolitionTrial?.route)) {
      await assertWriteAdmission(asset, actor, source);
      return;
    }
    if (config.originalReportTrial != null || asset.originalReportTrial === true) {
      check(config.originalReportTrial != null && typeof assertOriginalReportTrialAsset === 'function',
        'ENTRY_DISABLED', '问题原始照片试件窗口未开放。');
      await assertOriginalReportTrialAsset(asset, actor, source);
      const tempCoord = coordOf(config, asset.cloudPath);
      check([asset.fileID, asset.tempFileID].every(value => value == null || value === tempCoord) &&
        (!asset.tempSource || (asset.tempSource.fileID === tempCoord &&
          asset.tempSource.cloudPath === asset.cloudPath && asset.tempSource.env === config.envId &&
          asset.tempSource.bucket === config.bucket)),
      'MEDIA_INTENT_BINDING_MISMATCH', '试件的临时对象与签发坐标不一致。');
      if (asset.attemptId || asset.finalCloudPath || asset.finalFileID ||
          (asset.finalization && asset.finalization.state !== 'pending')) {
        const path = finalCloudPath(config, asset.projectId, asset.requestId, asset.attemptId, 'image');
        check(typeof asset.attemptId === 'string' && /^att_[A-Za-z0-9_-]{1,156}$/.test(asset.attemptId) &&
          asset.finalCloudPath === path &&
          (asset.finalFileID == null || asset.finalFileID === coordOf(config, path)) &&
          (asset.finalization?.state !== 'confirmed' || (asset.finalFileID && asset.fileID)),
        'MEDIA_INTENT_BINDING_MISMATCH', '试件的正式对象与原固化坐标不一致。');
      }
      return;
    }
    if (config.rectificationTrial == null) return;
    check(asset.projectId === config.rectificationProjectId && typeof assertTrialAsset === 'function',
      'ENTRY_DISABLED', '试件媒体范围未开放。');
    await assertTrialAsset(asset, actor, source);
  }

  async function assertRectificationWindow(asset, actor) {
    if (asset.mode === 'siteRecordCorrection') {
      check(config.enabled === true && config.demolitionTrial == null && config.rectificationProjectId == null &&
        config.rectificationTrial == null && config.originalReportTrial == null,
      'ENTRY_DISABLED', '当前窗口未开放现场记录更正。');
      return;
    }
    if (asset.mode === 'warrantyReport') {
      await checkTrialAsset(asset, actor);
      return;
    }
    if (['utilitiesResume', 'tilingResume', 'carpentryResume', 'waterproofResume'].includes(config.demolitionTrial?.route) || config.originalReportTrial != null || asset.originalReportTrial === true) {
      await checkTrialAsset(asset, actor);
      return;
    }
    const projectId = config.rectificationProjectId;
    if (projectId === undefined || (projectId === null && asset.mode !== 'rectification')) return;
    check(typeof projectId === 'string' && /^p_[A-Za-z0-9_-]{1,98}$/.test(projectId) &&
      asset.projectId === projectId && asset.mode === 'rectification' && asset.mediaType === 'image',
    'ENTRY_DISABLED', '本次媒体窗口仅接受指定项目的整改照片。');
    check(shortText(asset.issueId, 160) && Number.isSafeInteger(asset.round) && asset.round >= 1,
      'MEDIA_INTENT_BINDING_MISMATCH', '整改照片缺少有效的问题或轮次。');
    if (config.rectificationTrial != null) {
      await checkTrialAsset(asset, actor);
      return;
    }
    const issue = await get('issues', asset.issueId);
    const round = await get('issue_rectifications', `${asset.issueId}:r${asset.round}`);
    check(issue && issue.projectId === projectId && issue.currentRound === asset.round &&
      round && round.projectId === projectId && round.issueId === asset.issueId &&
      round.round === asset.round && round.workerUserId === actor.user._id,
    'MEDIA_INTENT_BINDING_MISMATCH', '照片与当前整改轮次或责任人不一致。');
  }

  // 只读结果核对：查无结果不证明旧请求没有提交；现在统一走 restore，可补齐完整事实。
  async function result(event, actor) {
    await projectAccess(event.projectId, actor, undefined, event.mode === 'warrantyReport',
      event.mode === 'stageAcceptance' ? event.stage : '');
    check(shortText(event.uploadId, 160) && shortText(event.requestId, 160),
      'BAD_INPUT', '结果核对字段缺失。');
    const asset = await get('media_assets', event.uploadId);
    check(asset && asset.projectId === event.projectId &&
      asset.ownerUserId === actor.user._id && asset.ownerOpenid === actor.user.openid &&
      asset.requestId === event.requestId,
    'MEDIA_INTENT_NOT_FOUND', '找不到本人该项目的上传意图。');
    assertSingleDemolitionAsset?.(asset);
    check(event.businessDate === asset.businessDate, 'MEDIA_INTENT_BINDING_MISMATCH', '照片核对日期与原意图不一致。');
    await assertRectificationWindow(asset, actor);
    const boundModes = ['stageAcceptance', 'materialBatch', 'extraWork', 'warrantyReport', 'siteRecordCorrection'];
    if (config.release || config.originalReportTrial != null || boundModes.includes(asset.mode) || boundModes.includes(event.mode)) {
      check(sameDeclaredBinding(event, asset), 'MEDIA_INTENT_BINDING_MISMATCH',
        '本次核对与原始照片登记编号不一致。');
    }
    const f = asset.finalization || null;
    if (f && f.state === 'confirmed') {
      return { found: true, readOnly: true, objectRead: false, dbPatched: false,
        uploadId: asset._id, requestId: asset.requestId, attemptId: asset.attemptId || null,
        uploadFileID: uploadFileIDOf(asset), state: 'confirmed', status: 'confirmed',
        note: '原尝试已确认；只读结果，不重复写入。' };
    }
    if (!f || f.state === 'pending') {
      // 手机已发但没收到上传响应。仅核对原意图坐标和字节，不在查询时固化或重传。
      if (config.release && (!asset.mode || asset.mode === 'inspection') && event.checkDelivery === true &&
          asset.contentDigest && Date.parse(asset.expiresAt) > now().getTime()) {
        const uploadFileID = coordOf(config, asset.cloudPath);
        const fact = await boundaries.readTemp({ fileID: uploadFileID, cloudPath: asset.cloudPath });
        if (Buffer.isBuffer(fact?.bytes) && fact.bytes.length === asset.declared.bytes &&
            sha256Of(fact.bytes) === asset.contentDigest && Date.parse(asset.expiresAt) > now().getTime()) {
          await assertWriteAdmission(event, actor);
          return { found: true, readOnly: true, objectRead: true, dbPatched: false, state: 'received',
            uploadId: asset._id, requestId: asset.requestId, uploadFileID };
        }
      }
      return { found: false, readOnly: true, objectRead: false, dbPatched: false,
        uploadId: asset._id, requestId: asset.requestId, attemptId: asset.attemptId || null,
        state: f ? f.state : 'pending', reason: 'FINALIZATION_UNCONFIRMED',
        note: '查无结果不证明旧写未发生；原尝试保留，只核对原候选，不换路径、不覆盖。' };
    }
    // frozen/unknown：只读回读原候选并原子补齐完整事实，随后即可正常发布。
    const restored = await restore(asset, actor, '原尝试经只读结果核对一致，未重复写入。');
    return { ...restored, uploadId: asset._id, requestId: asset.requestId,
      readOnly: true,       note: restored.settled
        ? '原候选只读核对一致，已原子补齐落库事实（dbPatched 如实标记），未重新写对象。'
        : '查无结果不证明旧写未发生；' + restored.note +
          ' 具体原因：' + restored.reason + '。原尝试保留，只核对原候选，不换路径、不覆盖。' };
  }

  // 发布事务外的正式候选「只读观察」：替换旧 headObject/九项能力假设，
  // 事实来源是有界回读的实际字节摘要与冻结快照，不是存储元数据自证。
  async function observeFinal(asset) {
    const observed = await readCandidate(asset);
    if (!observed.ok) {
      const error = new AppError(observed.code, observed.message);
      error.facts = { primaryFailure: observed.code, readBack: null };
      throw error;
    }
    const snapshot = asset.frozen;
    return { verified: true, sha256: observed.readBack.sha256,
      objectFingerprint: `att:${asset.attemptId}:${snapshot.sha256}:${snapshot.length}:${snapshot.contentType}` };
  }

  // 主入口：确认既有上传意图 → 同一份字节检测 → 事务冻结 → 单次正式写 → 有界回读 → confirmed。
  async function confirm(event, actor) {
    check(shortText(event.uploadId, 160) && shortText(event.requestId, 160) &&
      shortText(event.projectId, 100), 'BAD_INPUT', '确认意图字段缺失。');
    for (const forbidden of ['url', 'sha256', 'cloudPath', 'attemptId', 'command', 'openid', 'OPENID']) {
      check(!(forbidden in event), 'BAD_INPUT', '不接受事件自报的地址、摘要、路径、身份或命令。');
    }
    const asset = await get('media_assets', event.uploadId);
    check(asset && asset.projectId === event.projectId &&
      asset.requestId === event.requestId, 'MEDIA_INTENT_NOT_FOUND',
    '找不到本人该项目的上传意图。');
    assertPlatformReady(asset.mediaType);
    // 本人 + 当前访问权必验（只读恢复同样要求，不因 maintenance 误触新写）。
    await projectAccess(event.projectId, actor, undefined, asset.mode === 'warrantyReport' && event.mode === 'warrantyReport',
      event.mode === 'stageAcceptance' ? event.stage : '');
    check(asset.ownerUserId === actor.user._id && asset.ownerOpenid === actor.user.openid,
      'MEDIA_INTENT_OWNER_MISMATCH', '上传意图不属于当前微信账号。');
    assertSingleDemolitionAsset?.(asset);
    const single = asset.stagePhotoSlot !== undefined;
    await assertRectificationWindow(asset, actor);
    // 复用已确认结果或恢复冻结结果之前，先核对本次声明的绑定与既有意图：
    // 同一张影像换阶段／工种／安排时，重复确认不得把它当作「已确认」返回。
    check(sameDeclaredBinding(event, asset), 'MEDIA_INTENT_BINDING_MISMATCH',
      '本次确认的类别、阶段、工种或安排与上传意图不一致。');
    if (asset.pilotStage === true) check(asset.pilotPhotoReceived === true,
      'MEDIA_INTENT_STATE_INVALID', '请先按原编号完成试点照片收件。');
    if (asset.photoSlot !== undefined || config.pilotAdmission?.siteRecord?.controlledPhotos === true) {
      check(asset.photoDelivery === 'received', 'MEDIA_INTENT_STATE_INVALID', '请先核实本笔照片收件。');
    }
    if (config.originalReportTrial != null && event.fileID !== undefined) {
      assertSource(event.fileID, { expectedEnv: config.envId, expectedBucket: config.bucket,
        expectedCloudPath: asset.cloudPath, check });
    }
    const f = asset.finalization || null;
    if (f && f.state === 'confirmed') {
      return { uploadId: asset._id, fileID: asset.finalFileID || asset.fileID,
        uploadFileID: uploadFileIDOf(asset), status: 'confirmed', reused: true, readOnly: true,
        objectRead: false, dbPatched: false, attemptId: asset.attemptId || null };
    }
    // R5：已有冻结尝试的恢复路径前移到新写准入与意图 TTL 之前。
    if (f && f.state !== 'pending') {
      const restored = await restore(asset, actor, '原尝试经只读回读核对一致，未重复写入。');
      if (restored.settled) return restored;
      const error = new AppError(restored.reason, restored.message);
      error.facts = { primaryFailure: restored.reason, readBack: null,
        cleanup: 'NOT_ATTEMPTED' };
      throw error;
    }

    const admitted = await assertWriteAdmission(event, actor);
    const scope = admitted.scope;
    check(sameIntentBinding(asset, scope), 'MEDIA_INTENT_BINDING_MISMATCH',
    '上传意图与本次提交的类别、安排或工种不一致。');
    const correctionReceiver = asset.mode === 'siteRecordCorrection' && asset.receiverRequired === true;
    check(asset.pilotStage === true || correctionReceiver || asset.mode === 'warrantyReport' && asset.receiverRequired === true ||
      Date.parse(asset.expiresAt) > now().getTime(), 'MEDIA_INTENT_EXPIRED',
      '上传许可已过期，请重新拍摄。');
    check(!asset.recordId, 'MEDIA_INTENT_STATE_INVALID', '该影像已绑定发布记录。');

    // 事务外有界读取：临时坐标由服务端意图与受审配置确定，不接受 event 地址。
    const expectedTempPath = asset.tempCloudPath || asset.cloudPath;
    const tempFileID = asset.tempFileID || coordOf(config, expectedTempPath);
    if (event.fileID !== undefined) {
      assertSource(event.fileID, { expectedEnv: config.envId, expectedBucket: config.bucket,
        expectedCloudPath: expectedTempPath, check });
    }
    const temp = await boundaries.readTemp({ fileID: tempFileID,
      cloudPath: expectedTempPath, maxBytes: config.maxFileBytes,
      totalTimeoutMs: config.readTotalTimeoutMs, idleTimeoutMs: config.readIdleTimeoutMs });
    if (correctionReceiver) {
      check(config.release ? Date.parse(asset.expiresAt) > now().getTime()
        : receivedInTime(temp?.correctionReceipt, asset, config, now()),
        'SITE_CORRECTION_UPLOAD_UNCERTAIN', '未能核实原影像的收件凭据。');
      check(Buffer.isBuffer(temp?.bytes) && sha256Of(temp.bytes) === asset.contentDigest,
        'MEDIA_DECLARATION_MISMATCH', '收件内容与补拍原文件不一致。');
    }
    if (asset.mode === 'warrantyReport' && asset.receiverRequired === true) {
      const receipt = temp?.warrantyReceipt;
      check(receipt?.bucket === config.bucket && receipt.cloudPath === expectedTempPath &&
        receipt.uploadId === asset._id && receipt.ownerOpenid === actor.user.openid &&
        Number.isSafeInteger(receipt.receivedAtMs) && receipt.receivedAtMs >= Date.parse(asset.createdAt) &&
        receipt.receivedAtMs < Date.parse(asset.expiresAt) && receipt.receivedAtMs <= now().getTime(),
      'WARRANTY_RECEIPT_UNVERIFIED', '报修影像的原收件结果尚未核实。');
    }
    // 真实边界只提供实际字节与长度/摘要；业务归属由数据库意图 + 当前访问权/写准入保证，
    // 内容类型由声明与实际检测共同核对，绝不要求链接自报创建者/MIME/版本。
    check(temp && temp.factsAvailable === true, 'MEDIA_FACT_UNAVAILABLE',
      '临时对象来源或长度事实不可核实，已停止。');
    if (config.release && (!asset.mode || asset.mode === 'inspection')) {
      check(Buffer.isBuffer(temp?.bytes) && sha256Of(temp.bytes) === asset.contentDigest,
        'MEDIA_DECLARATION_MISMATCH', '临时影像与本次拍摄内容不符。');
    }
    const frozen = verifyTempBytes({ bytes: temp.bytes, declared: asset.declared,
      mediaType: asset.mediaType, config, check });

    if (asset.photoSlot !== undefined) check(asset.photoDigest === frozen.snapshot.sha256,
      'PHOTO_DIGEST_MISMATCH', '开工照片内容与本笔原件不符。');
    if (asset.photoSha256 !== undefined || config.demolitionTrial?.route === 'carpentryResume') {
      check(asset.photoSha256 === frozen.snapshot.sha256, 'PHOTO_DIGEST_MISMATCH', '原照片内容与准备记录不符。');
    }
    const detection = await boundaries.detect({ bytes: frozen.bytes,
      mediaType: asset.mediaType, declared: asset.declared, config });
    if (detection && detection.closeUnknown === true) {
      const failure = new AppError('MEDIA_DETECTION_CLOSE_UNKNOWN',
        '检测进程关闭未知，不提前清理临时输入；原尝试保留，只核对原候选。');
      failure.facts = { primaryFailure: 'MEDIA_DETECTION_CLOSE_UNKNOWN',
        closeUnknown: true, cleanup: 'NOT_ATTEMPTED_CLOSE_UNKNOWN',
        attemptId: null, readBack: null };
      throw failure;
    }
    // R1-b：检测收尾事实必须已确认；清理失败/流异常/输出异常一律在写正式候选前停止。
    // R1-c：检测失败与清理失败分列——已有检测失败保留为首因，cleanup 独立记录实际失败；
    // 只有原检测本身通过而清理未确认时，清理失败才作为主因。完整出口不丢任何一项。
    if (!detection || detection.verdict !== 'pass' || detection.cleanup !== 'CONFIRMED') {
      const firstReason = detection && typeof detection.reason === 'string' && detection.reason
        ? detection.reason : 'MEDIA_DETECTION_FAILED';
      const cleanupFact = detection && typeof detection.cleanup === 'string' && detection.cleanup
        ? detection.cleanup : 'UNKNOWN';
      // 清理前检测已通过（probe 以 detectionVerdict 如实上报）时，清理失败才是主因；
      // 其余情况一律保留检测首因，cleanup 只作独立收尾事实。
      const detectionPassed = !!detection && (detection.verdict === 'pass' ||
        detection.detectionVerdict === 'pass');
      const code = detectionPassed ? 'MEDIA_DETECTION_CLEANUP_FAILED' : firstReason;
      const failure = new AppError(code,
        '内容检测或检测收尾未通过，已停止，不写正式候选。');
      failure.facts = { primaryFailure: code, cleanup: cleanupFact,
        closeUnknown: false, attemptId: null, readBack: null };
      throw failure;
    }
    const measured = verifyDetection({ detection, snapshot: frozen.snapshot,
      declaredDurationSeconds: asset.declared.durationSeconds, config, check });
    // 只把必要元数据写入数据库，不含媒体 Buffer/数组（R4）。
    const snapshot = { ...frozen.snapshot, detection: { verdict: 'pass', measured,
      toolSha256: detection.toolSha256, argsSha256: detection.argsSha256 || '' } };

    const attemptId = nextId('att');
    const finalPath = finalCloudPath(config, asset.projectId, asset.requestId, attemptId,
      asset.mediaType);
    const expectedFinalFileID = coordOf(config, finalPath);
    check(!(await find('media_assets', { finalCloudPath: finalPath })).length,
      'SERVER_ERROR', '正式候选路径冲突，已停止。');
    const frozenPatch = setField({ state: 'frozen', reason: '预期内容快照已冻结。' });
    let claimed = false;
    try {
      await transaction(async tx => {
        // 唯一抢占点：media_assets 的 finalization 事务状态，不新增集合、不额外创建资源。
        // 事务回调零网络/上传/检测；并发下由文档状态与提交冲突共同保证只有一个冻结者。
        await assertWriteAdmission(event, actor, tx);
        const live = await get('media_assets', asset._id, tx);
        check(live && !live.recordId && live.status === 'pending' &&
          (!live.finalization || live.finalization.state === 'pending'),
        'MEDIA_ATTEMPT_ALREADY_CLAIMED', '并发下另一处理已取得该意图。');
        if (asset.mode === 'warrantyReport') check(live.cloudPath === expectedTempPath && live.expiresAt === asset.expiresAt &&
          live.receiverRequired === asset.receiverRequired && (live.receiverRequired === true || Date.parse(live.expiresAt) > now().getTime()),
          'MEDIA_INTENT_EXPIRED', '原上传许可已变化或已到期。');
        if (config.release && asset.mode !== 'stageAcceptance') {
          check(live.expiresAt === asset.expiresAt && Date.parse(live.expiresAt) > now().getTime() &&
            live.contentDigest === asset.contentDigest, 'MEDIA_INTENT_EXPIRED', '影像许可已变化或到期，请核对原笔。');
        }
        if (correctionReceiver) check(live.cloudPath === expectedTempPath && live.expiresAt === asset.expiresAt &&
          live.permitGeneration === asset.permitGeneration && live.contentDigest === asset.contentDigest,
        'MEDIA_INTENT_BINDING_MISMATCH', '原收件许可已变化，请重新核对。');
        await checkTrialAsset(live, actor, tx);
        await update('media_assets', asset._id, {
          attemptId, finalCloudPath: finalPath, frozen: snapshot,
          finalization: frozenPatch,
          writeAttempt: { state: 'not_attempted', at: at() },
          tempSource: { env: config.envId, bucket: config.bucket,
            cloudPath: expectedTempPath, fileID: tempFileID }
        }, tx);
      });
      claimed = true;
    } catch (error) {
      const conflict = error && (error.code === 'MEDIA_ATTEMPT_ALREADY_CLAIMED' ||
        error.code === 'DOCUMENT_CONFLICT' || /duplicate document/i.test(String(error.message || '')));
      if (!conflict) throw error;
    }
    if (!claimed) {
      const latest = await get('media_assets', asset._id);
      if (latest && latest.finalization && latest.finalization.state === 'confirmed') {
        await checkTrialAsset(latest, actor);
        return { uploadId: asset._id, fileID: latest.finalFileID || latest.fileID,
          status: 'confirmed', reused: true, readOnly: true,
          objectRead: false, dbPatched: false, attemptId: latest.attemptId };
      }
      if (latest && latest.finalization && latest.finalization.state !== 'pending') {
        const settled = await restore(latest, actor, '并发下原尝试经只读回读核对一致，未重复写入。');
        if (settled.settled) return settled;
      }
      const failure = new AppError('FINALIZATION_UNCONFIRMED',
        '原冻结尝试结果未确认，保持未决；只核对原候选，不换路径、不覆盖、不自动接管。');
      failure.facts = { primaryFailure: 'MEDIA_ATTEMPT_ALREADY_CLAIMED',
        cleanup: 'NOT_ATTEMPTED', attemptId: null, readBack: null };
      throw failure;
    }

    // 只执行「一次」正式候选写；SDK/适配器不得隐式重试。
    let write;
    const trial = config.demolitionTrial;
    const tilingRecovery = trial?.route === 'tilingResume' && asset.tilingObjectState !== undefined;
    if (asset.businessDate !== undefined || single) await checkTrialAsset(asset, actor);
    if (tilingRecovery || ['paintingTrial', 'groutingTrial', 'installationTrial', 'cleaningTrial'].includes(trial?.route)) await assertWriteAdmission(asset, actor);
    try {
      if (tilingRecovery || single) {
        const start = now().getTime();
        // 专项原图已经受控收件；临时投递许可过期不影响窗口内固化这张原图。
        const end = single ? config.pilotAdmission.stages.endsAtMs
          : Math.min(Date.parse(asset.expiresAt), trial.evidenceWindow.endsAtMs);
        check(start < end, 'MEDIA_INTENT_EXPIRED', '原上传已到期。');
        const status = await boundaries.postWindowPhoto({ bucket: config.bucket, key: finalPath, bytes: frozen.bytes, start, end });
        check(status === 204, 'FINAL_WRITE_FAILED', '正式照片写入未获确认。');
        write = { fileID: expectedFinalFileID };
      } else {
        write = await boundaries.writeFinal({ cloudPath: finalPath, attemptId,
          bytes: frozen.bytes, contentType: frozen.snapshot.contentType, expiresAt: asset.expiresAt,
          declared: asset.declared, measured, ownerOpenid: asset.ownerOpenid });
      }
    } catch (error) {
      await transaction(async tx => {
        const live = await get('media_assets', asset._id, tx);
        if (live && live.attemptId === attemptId)
          await update('media_assets', asset._id, {
            writeAttempt: { state: 'unknown', at: at() } }, tx);
      });
      throw Object.assign(new AppError('FINALIZATION_UNCONFIRMED',
        '正式候选写入结果未知，已保留原尝试；只核对原候选，不换路径、不覆盖、不重发。'),
      { facts: { primaryFailure: 'FINAL_WRITE_UNKNOWN', cleanup: 'NOT_ATTEMPTED',
        attemptId, readBack: null, closeUnknown: false } });
    }
    check(write && shortText(write.fileID, 300), 'FINAL_WRITE_FAILED', '正式候选写未返回文件 ID。');
    assertSource(write.fileID, { expectedEnv: config.envId, expectedBucket: config.bucket,
      expectedCloudPath: finalPath, check });
    check(write.fileID === expectedFinalFileID, 'FINAL_WRITE_COORD_MISMATCH',
      '写返回坐标与冻结的正式候选路径不一致。');

    const readBack = await boundaries.readBack({ fileID: write.fileID,
      cloudPath: finalPath, maxBytes: config.maxFileBytes,
      totalTimeoutMs: config.readTotalTimeoutMs, idleTimeoutMs: config.readIdleTimeoutMs });
    const confirmedFacts = verifyReadBack({ readBack, snapshot, fileID: write.fileID,
      config, expectedCloudPath: finalPath, check });
    // 与恢复路径共用同一完整落库事实，避免「恢复后仍不能发布」。
    const current = await get('media_assets', asset._id);
    const dbPatched = await settleFacts({ asset: { ...current, attemptId }, actor,
      readBack, coord: write.fileID, reason: '正式候选回读一致。' });
    return { uploadId: asset._id, status: 'confirmed', reused: false,
      readOnly: false, objectRead: true, dbPatched, attemptId,
      uploadFileID: tempFileID,
      finalization: { state: 'confirmed', readBack: confirmedFacts } };
  }

  return { confirm, result, observeFinal, MEDIA_RULES, parseFileID, assertSource,
    coordOf, tempCloudPath, finalCloudPath, verifyTempBytes, verifyDetection,
    verifyReadBack, parseDuration, assertPlatformReady, scopeOf, objectFactsOf };
}

module.exports = { createMediaPersist, MEDIA_RULES, parseFileID, assertSource,
  coordOf, receivedInTime, tempCloudPath, finalCloudPath, verifyTempBytes, verifyDetection,
  verifyReadBack, parseDuration, sha256Of, isPlainObject };
