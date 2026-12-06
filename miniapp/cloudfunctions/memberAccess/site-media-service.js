// 现场记录媒体规则、可信对象事实契约与云存储适配工厂。
// 本文件不含业务授权判断：媒体归属由 site-record-service 在事务内绑定本人/项目/上传意图。
//
// R1 返修要点（Codex 复核 4dab819 §2）：
// 1) 运行时对象存储边界必须显式声明能力；缺任一必要能力时 prepare/confirm/publish 保持技术阻断。
// 2) 对象事实改为强制校验，不再「字段存在时才查」；缺失即 MEDIA_FACT_UNAVAILABLE。
// 3) fileID 解析保留环境/存储空间部分，防止跨环境或跨空间借用。
// 4) 冻结对象版本与内容指纹，发布前重新核验，防确认后换内容。
// 真实运行时 wx-server-sdk 3.0.1 只有 getTempFileURL（返回 fileID/tempFileURL/status/errMsg），
// 没有对象元数据接口、没有条件写/只写一次、不返回创建者 openid 或版本/内容指纹；
// 因此 createCloudStorageAdapter 明确声明能力不足，不补造事实，不把替身能力当平台能力。

const MEDIA_RULES = Object.freeze({
  MIN_IMAGES: 3,
  MAX_IMAGES: 9,
  MAX_VIDEO_SECONDS: 60,
  MAX_FILE_BYTES: 20 * 1024 * 1024,
  IMAGE_CONTENT_TYPES: Object.freeze(['image/jpeg', 'image/jpg', 'image/png']),
  VIDEO_CONTENT_TYPES: Object.freeze(['video/mp4']),
  TEMP_URL_MAX_AGE_SECONDS: 600,
  UPLOAD_INTENT_TTL_SECONDS: 30 * 60,
  COMPRESSED_IMAGE_QUALITY: 80
});

// 服务端确认/发布必须具备的能力；缺一即技术阻断（不是业务拒绝，也不能靠前端开关放行）。
const REQUIRED_CAPABILITIES = Object.freeze([
  'objectExists', 'ownerVerified', 'bytes', 'contentType', 'duration',
  'objectVersion', 'contentHash', 'overwriteGuard', 'sourceProvenance'
]);

// 一次对象读取必须同时返回的事实；任何一项缺失都不能算「已确认」。
const REQUIRED_OBJECT_FACTS = Object.freeze([
  'factsAvailable', 'exists', 'openid', 'bytes', 'contentType', 'objectVersion', 'contentHash', 'source'
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}

// 只接受严格字段集；任何自称 saved / source=camera 的客户端标志都不作为服务端证据。
function validDeclaredMedia(item) {
  if (!isPlainObject(item)) return false;
  if (item.mediaType !== 'image' && item.mediaType !== 'video') return false;
  if (typeof item.contentType !== 'string') return false;
  if (item.mediaType === 'image' && !MEDIA_RULES.IMAGE_CONTENT_TYPES.includes(item.contentType)) return false;
  if (item.mediaType === 'video' && !MEDIA_RULES.VIDEO_CONTENT_TYPES.includes(item.contentType)) return false;
  if (!Number.isInteger(item.bytes) || item.bytes <= 0 || item.bytes > MEDIA_RULES.MAX_FILE_BYTES) return false;
  if (typeof item.capturedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(item.capturedAt)) return false;
  if (item.mediaType === 'video') {
    if (!Number.isFinite(item.durationSeconds) || item.durationSeconds <= 0 ||
        item.durationSeconds > MEDIA_RULES.MAX_VIDEO_SECONDS) return false;
  } else if (item.durationSeconds !== 0 && item.durationSeconds !== undefined) {
    return false;
  }
  return true;
}

function mediaListError(list) {
  if (!Array.isArray(list) || list.length === 0) return '请先拍摄现场影像。';
  if (!list.every(validDeclaredMedia)) return '影像声明不完整或不符合照片／视频规则。';
  const images = list.filter(item => item.mediaType === 'image');
  const videos = list.filter(item => item.mediaType === 'video');
  if (images.length > MEDIA_RULES.MAX_IMAGES) return `每次最多 ${MEDIA_RULES.MAX_IMAGES} 张照片。`;
  if (images.length < MEDIA_RULES.MIN_IMAGES && videos.length < 1) {
    return `至少拍摄 ${MEDIA_RULES.MIN_IMAGES} 张照片或录制 1 段视频。`;
  }
  return '';
}

// 路径完全由服务端生成：projectId/requestId/一次性 uploadId，客户端不能指定。
// 临时区 temp/site-records/ 与正式区 final/site-records/ 分离；正式候选由 siteMedia
// 固化服务在同一份字节上生成，客户端对正式区无写权限（规则归属待平台实测）。
function buildCloudPath(projectId, requestId, uploadId, mediaType) {
  return `temp/site-records/${projectId}/${requestId}/${uploadId}.${mediaType === 'video' ? 'mp4' : 'jpg'}`;
}

// 完整解析 cloud://<env>[.<bucket>]/<path>：保留环境/存储空间，不再只切出路径。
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
  if (!env || !/^[A-Za-z0-9_-]+$/.test(env) || (bucket && !/^[A-Za-z0-9_.-]+$/.test(bucket))) return null;
  return { env, bucket, cloudPath };
}

// 兼容旧调用点；只返回路径，完整来源校验请用 parseFileID/assertFileIDSource。
function cloudPathOfFileID(fileID) {
  const parsed = parseFileID(fileID);
  return parsed ? parsed.cloudPath : '';
}

function assertFileIDSource(fileID, { expectedEnv, expectedBucket, expectedCloudPath }) {
  const parsed = parseFileID(fileID);
  if (!parsed) return { ok: false, code: 'MEDIA_FILE_MISMATCH', reason: '文件 ID 格式或来源不完整。' };
  if (expectedEnv && parsed.env !== expectedEnv) {
    return { ok: false, code: 'MEDIA_FILE_ENV_MISMATCH', reason: '文件所在云环境与本次上传许可不一致。' };
  }
  // 存储空间由服务端意图确定；传入 expectedBucket 时逐项精确绑定，不能省略或临时猜。
  if (expectedBucket !== undefined && parsed.bucket !== expectedBucket) {
    return { ok: false, code: 'MEDIA_FILE_BUCKET_MISMATCH',
      reason: '文件所在存储空间与服务端确定值不一致。' };
  }
  if (parsed.cloudPath !== expectedCloudPath) {
    return { ok: false, code: 'MEDIA_FILE_MISMATCH', reason: '文件路径与服务端签发的一次性路径不一致。' };
  }
  return { ok: true, parsed };
}

// 能力声明：真实适配器必须返回 false 项，测试替身必须返回全 true 且自称替身。
function capabilityCheck(capabilities) {
  if (!isPlainObject(capabilities)) {
    return { sufficient: false, missing: [...REQUIRED_CAPABILITIES], syntheticSubstitute: false };
  }
  const missing = REQUIRED_CAPABILITIES.filter(key => capabilities[key] !== true);
  return { sufficient: missing.length === 0, missing, syntheticSubstitute: capabilities.syntheticSubstitute === true };
}

// 强制事实校验：缺任一必要事实即技术阻断；存在但与声明不符则是明确业务拒绝。
function assertObjectFacts(object, { declared, mediaType, expectedOpenid, expectedEnv, expectedCloudPath }) {
  if (!isPlainObject(object)) {
    return { ok: false, code: 'MEDIA_FACT_UNAVAILABLE', reason: '对象存储边界未返回任何事实，已停止。' };
  }
  for (const key of REQUIRED_OBJECT_FACTS) {
    if (object[key] === undefined || object[key] === null) {
      return { ok: false, code: 'MEDIA_FACT_UNAVAILABLE',
        reason: `运行时对象存储无法核实 ${key}，按技术阻断拒绝；不补造元数据。` };
    }
  }
  if (object.factsAvailable !== true) {
    return { ok: false, code: 'MEDIA_FACT_UNAVAILABLE', reason: '运行时对象存储不提供可信对象事实，已停止。' };
  }
  if (object.exists !== true) return { ok: false, code: 'MEDIA_OBJECT_MISSING', reason: '云端对象不存在。' };
  if (typeof object.openid !== 'string' || !object.openid || object.openid !== expectedOpenid) {
    return { ok: false, code: 'MEDIA_OWNER_MISMATCH', reason: '云端对象不属于当前微信账号。' };
  }
  if (!Number.isInteger(object.bytes) || object.bytes !== declared.bytes) {
    return { ok: false, code: 'MEDIA_FACT_MISMATCH', reason: '云端对象大小与声明不一致。' };
  }
  if (object.contentType !== declared.contentType) {
    return { ok: false, code: 'MEDIA_FACT_MISMATCH', reason: '云端对象类型与声明不一致。' };
  }
  if (typeof object.objectVersion !== 'string' || !object.objectVersion ||
      typeof object.contentHash !== 'string' || !object.contentHash) {
    return { ok: false, code: 'MEDIA_FACT_UNAVAILABLE', reason: '对象版本或内容指纹不可核实，已停止。' };
  }
  // 视频时长必须来自可信事实，且不超过 60 秒、与声明一致；照片必须明确为 0。
  const duration = object.durationSeconds;
  if (!Number.isFinite(duration)) {
    return { ok: false, code: 'MEDIA_FACT_UNAVAILABLE', reason: '媒体时长不可核实，已停止。' };
  }
  if (mediaType === 'video') {
    if (duration <= 0 || duration > MEDIA_RULES.MAX_VIDEO_SECONDS ||
        Math.abs(duration - declared.durationSeconds) > 1) {
      return { ok: false, code: 'MEDIA_FACT_MISMATCH', reason: '视频时长超过 60 秒或与声明不一致。' };
    }
  } else if (duration !== 0) {
    return { ok: false, code: 'MEDIA_FACT_MISMATCH', reason: '照片不应带视频时长。' };
  }
  const source = object.source;
  if (!isPlainObject(source) || !source.env || !source.cloudPath) {
    return { ok: false, code: 'MEDIA_FACT_UNAVAILABLE', reason: '对象来源不可核实，已停止。' };
  }
  if (expectedEnv && source.env !== expectedEnv) {
    return { ok: false, code: 'MEDIA_FILE_ENV_MISMATCH', reason: '对象所在云环境与上传许可不一致。' };
  }
  if (source.cloudPath !== expectedCloudPath) {
    return { ok: false, code: 'MEDIA_FILE_MISMATCH', reason: '对象路径与服务端签发的一次性路径不一致。' };
  }
  const fingerprint = `${object.objectVersion}:${object.contentHash}:${object.bytes}:${object.contentType}`;
  return { ok: true, fingerprint, facts: {
    exists: true, openidVerified: true, bytesVerified: true,
    durationVerified: true, contentTypeVerified: true,
    objectVersion: object.objectVersion, contentHash: object.contentHash,
    sourceEnv: source.env, sourceCloudPath: source.cloudPath
  } };
}

function objectFactsFingerprint(object) {
  if (!isPlainObject(object)) return '';
  return `${object.objectVersion}:${object.contentHash}:${object.bytes}:${object.contentType}`;
}

// 展示层：拍摄时间文字标记。照片像素水印由小程序端原生 Canvas 烧入导出文件（见 utils/site-media.js）；
// 视频只展示录制时间，不烧入画面。
function photoWatermarkText(capturedAt) { return `拍摄时间 ${capturedAt}`; }
function videoTimeText(capturedAt, durationSeconds) {
  return `录制时间 ${capturedAt} · ${durationSeconds} 秒`;
}

// 真实运行时适配：wx-server-sdk 3.0.1 的云函数端始终具有全部文件读写权限，
// 私有文件由云函数换取短期链接；小程序端不直接 downloadFile/deleteFile。
// 该 SDK 没有对象元数据接口（字节数/类型/时长/创建者 openid/版本/内容指纹），
// 也没有条件写或只写一次；因此这里明确声明能力不足，headObject 只返回「链接可读」，
// 绝不补造事实。未核实平台规则前，服务端据此保持技术阻断。
function createCloudStorageAdapter(cloud) {
  if (!cloud || typeof cloud.getTempFileURL !== 'function') {
    throw new Error('云存储适配缺少 getTempFileURL 能力。');
  }
  return {
    capabilities: () => ({
      objectExists: false, ownerVerified: false, bytes: false, contentType: false,
      duration: false, objectVersion: false, contentHash: false,
      overwriteGuard: false, sourceProvenance: false,
      syntheticSubstitute: false,
      note: 'wx-server-sdk 3.0.1：getTempFileURL 仅返回 fileID/tempFileURL/status/errMsg；无对象元数据、无条件写、无创建者归属与版本指纹。'
    }),
    async headObject({ fileID }) {
      const result = await cloud.getTempFileURL({ fileList: [{ fileID, maxAge: 60 }] });
      const row = result && Array.isArray(result.fileList) ? result.fileList[0] : null;
      const parsed = parseFileID(fileID);
      return {
        exists: !!(row && row.status === 0 && row.tempFileURL),
        factsAvailable: false,
        source: parsed ? { env: parsed.env, bucket: parsed.bucket, cloudPath: parsed.cloudPath } : null,
        probe: 'getTempFileURL',
        note: '链接换取结果不能证明对象大小、类型、时长、创建者、版本或内容；不可覆盖也未核实。'
      };
    },
    // maxAge 是请求参数，不代表平台已核实实际过期时间；签名链接有效期继续列平台待验。
    async readExtraEvidence({ fileID, maxBytes }) {
      if (typeof cloud.downloadFile !== 'function') return null;
      const result = await cloud.downloadFile({ fileID });
      return Buffer.isBuffer(result?.fileContent) && result.fileContent.length <= maxBytes ? result.fileContent : null;
    },
    async createTempURL({ fileID, maxAgeSeconds }) {
      const maxAge = Math.max(60, Math.min(Number(maxAgeSeconds) || 600, 3600));
      const result = await cloud.getTempFileURL({ fileList: [{ fileID, maxAge }] });
      const row = result && Array.isArray(result.fileList) ? result.fileList[0] : null;
      if (!row || row.status !== 0 || !row.tempFileURL) throw new Error('私有文件临时链接换取失败。');
      // maxAge 只是请求参数；真实适配器不提供「平台已核实的实际期限」，故不回传该字段。
      return { url: row.tempFileURL, requestedMaxAgeSeconds: maxAge };
    }
  };
}

module.exports = {
  MEDIA_RULES, REQUIRED_CAPABILITIES, REQUIRED_OBJECT_FACTS,
  validDeclaredMedia, mediaListError, buildCloudPath, parseFileID, cloudPathOfFileID,
  assertFileIDSource, capabilityCheck, assertObjectFacts, objectFactsFingerprint,
  photoWatermarkText, videoTimeText, createCloudStorageAdapter
};
