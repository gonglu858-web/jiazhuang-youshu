'use strict';
// 外部边界：官方 SDK 换链后的原生 HTTPS 有界读取、正式候选单次写、有界回读、内容检测。
// 本文件只提供「可注入边界工厂」与确定性校验；真实平台依据（主机/地址格式/规则归属/
// 图片参数）缺证时由 config/preflight 在装载 SDK 之前阻断，本地测试注入合成外部边界。
//
// R2：URL 的 pathname 必须与服务端确定的 cloudPath 精确相等（不再用 includes 子串匹配），
//     fileID 完整绑定 env + bucket + path；SDK 返回坐标也按同一契约核对。
// R3：独立总 deadline 从操作开始计时，空闲时限在每次 data 重置；aborted/提前 close/error
//     都有终止出口，计时器与监听统一收尾，结算后不再累计或改变结果。
// 依据：方案 §4 —— CloudBase 存储 SDK（getTempFileURL/uploadFile）、Node 原生 https、
// 受审固定 FFprobe 参数与四样本真实检测结论。

const nodeCrypto = require('node:crypto');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}

// 精确解析 cloud://<env>[.<bucket>]/<path>，并绑定服务端确定的完整坐标。
function parseCoord(fileID) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://')) return null;
  const rest = fileID.slice('cloud://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const authority = rest.slice(0, slash);
  const cloudPath = rest.slice(slash + 1);
  const dot = authority.indexOf('.');
  const env = dot > 0 ? authority.slice(0, dot) : authority;
  const bucket = dot > 0 ? authority.slice(dot + 1) : '';
  if (!env || !cloudPath || !/^[A-Za-z0-9_-]+$/.test(env) ||
      (bucket && !/^[A-Za-z0-9_.-]+$/.test(bucket))) return null;
  return { env, bucket, cloudPath };
}
function assertCoord(fileID, { config, cloudPath, bucket }) {
  const parsed = parseCoord(fileID);
  if (!parsed) throw Object.assign(new Error('文件 ID 坐标不完整'), { code: 'MEDIA_FILE_MISMATCH' });
  if (parsed.env !== config.envId) {
    throw Object.assign(new Error('文件所在云环境与受审配置不一致'),
      { code: 'MEDIA_FILE_ENV_MISMATCH' });
  }
  const expectedBucket = bucket === undefined ? config.bucket : bucket;
  if (parsed.bucket !== expectedBucket) {
    throw Object.assign(new Error('文件所在存储空间与服务端确定值不一致'),
      { code: 'MEDIA_FILE_BUCKET_MISMATCH' });
  }
  if (parsed.cloudPath !== cloudPath) {
    throw Object.assign(new Error('文件路径与服务端确定的一次性路径不一致'),
      { code: 'MEDIA_FILE_MISMATCH' });
  }
  return parsed;
}
function coordOf({ config, cloudPath, bucket }) {
  const label = bucket === undefined ? config.bucket : bucket;
  return `cloud://${config.envId}${label ? '.' + label : ''}/${cloudPath}`;
}

// 有界读取请求计划：固定配置的主机 + 精确对象路径，不接受 event URL，不跟随重定向。
// prefix 由调用方给出（临时 temp/ 或正式 final/），两者都由服务端决定。
function buildReadPlan({ url, config, cloudPath, prefix }) {
  if (typeof url !== 'string' || !url) return null;
  const allowed = typeof prefix === 'string' ? prefix : config.tempPrefix;
  let parsed;
  try { parsed = new URL(url); } catch (error) { return null; }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (!config.platform.tempUrlHostAllowlist.includes(parsed.host)) return null;
  if (typeof cloudPath !== 'string' || !cloudPath.startsWith(`${allowed}/`)) return null;
  // 精确绑定：不允许 /other/<正确路径>.other 之类前后缀绕过；查询串不参与路径判定，
  // 也不写入日志或响应（签名/令牌只在服务端内存使用）。
  if (parsed.pathname !== `/${cloudPath}`) return null;
  return { url, host: parsed.host, path: parsed.pathname + parsed.search,
    maxBytes: config.maxFileBytes, totalTimeoutMs: config.readTotalTimeoutMs,
    idleTimeoutMs: config.readIdleTimeoutMs, redirect: 'manual', tlsVerify: true };
}

// 单块流校验：累计超过 20 MiB 立即停止（读取中限额，不是整块下载后检查）。
function acceptChunk({ state, chunk, plan }) {
  if (!Buffer.isBuffer(chunk)) return { ok: false, code: 'STREAM_INVALID_CHUNK' };
  if (state.bytes + chunk.length > plan.maxBytes) {
    return { ok: false, code: 'BYTES_TOO_LARGE' };
  }
  state.bytes += chunk.length;
  state.chunks.push(chunk);
  return { ok: true };
}
// 响应校验：状态、长度、编码；缺长度或编码异常均拒绝，不放行未知事实。
function checkResponse({ statusCode, headers, plan }) {
  if (statusCode !== 200) return { ok: false, code: 'HTTP_STATUS_INVALID' };
  const length = Number(headers && headers['content-length']);
  if (!Number.isInteger(length) || length <= 0 || length > plan.maxBytes) {
    return { ok: false, code: 'HTTP_LENGTH_INVALID' };
  }
  const encoding = String((headers && headers['content-encoding']) || 'identity').toLowerCase();
  if (encoding !== 'identity') return { ok: false, code: 'HTTP_ENCODING_INVALID' };
  return { ok: true, length };
}
function finishRead({ state, expectedLength, cryptoImpl }) {
  if (!Buffer.isBuffer(state.bytes ? Buffer.concat(state.chunks) : null)) {
    return { ok: false, code: 'STREAM_INVALID_CHUNK' };
  }
  const bytes = Buffer.concat(state.chunks);
  if (bytes.length !== expectedLength) return { ok: false, code: 'HTTP_LENGTH_MISMATCH' };
  return { ok: true, bytes, length: bytes.length,
    sha256: cryptoImpl.createHash('sha256').update(bytes).digest('hex') };
}

// COS GET 的对象缺失证据。普通回读和任何非原桶 COS 主机均继续只接受 200。
function provesMissingObject({ bytes, headers, host, cloudPath }) {
  const xml = bytes.toString('utf8').trim().replace(/^<\?xml\s+[^<>]*\?>\s*/, '');
  const body = /^<Error>\s*((?:<[A-Za-z]+>[^<]*<\/[A-Za-z]+>\s*)+)<\/Error>$/.exec(xml)?.[1];
  if (!body) return false;
  const fields = new Map();
  for (const [, name, value, closing] of body.matchAll(/<([A-Za-z]+)>([^<]*)<\/([A-Za-z]+)>/g)) {
    if (name !== closing || fields.has(name)) return false;
    fields.set(name, value);
  }
  const resource = fields.get('Resource');
  const requestId = headers['x-cos-request-id'];
  return fields.get('Code') === 'NoSuchKey' &&
    typeof requestId === 'string' && /^[\w+/=-]+$/.test(requestId) && requestId === fields.get('RequestId') &&
    [`/${cloudPath}`, `${host}/${cloudPath}`, `https://${host}/${cloudPath}`].includes(resource) &&
    (!fields.has('Key') || fields.get('Key') === cloudPath);
}

// 真实边界工厂：SDK/HTTPS/计时器/检测进程都是可注入的外部边界；本地测试只替换这些边界，
// 不改被测策略。readTemp/readBack 共用同一有界读取实现；writeFinal 单次写且不隐式重试。
function createCloudBoundaries({ cloud, https, config, detectProbe, cryptoImpl, timers, logger }) {
  if (!cloud || !https || typeof cloud.getTempFileURL !== 'function' ||
      typeof cloud.uploadFile !== 'function' || typeof detectProbe !== 'function') {
    throw Object.assign(new Error('siteMedia 边界缺少官方 SDK 或检测能力。'),
      { code: 'MEDIA_PLATFORM_NOT_VERIFIED' });
  }
  const cryptoApi = cryptoImpl || nodeCrypto;
  const clock = timers || { setTimeout, clearTimeout };

  const boundedGet = ({ url, cloudPath, prefix, pilotOriginalBytes }) => {
    const plan = buildReadPlan({ url, config, cloudPath, prefix });
    if (!plan) throw Object.assign(new Error('读取地址不在固定配置内'), { code: 'READ_URL_INVALID' });
    const pilotOriginal = pilotOriginalBytes !== undefined;
    const cosOrigin = `${config.bucket}.cos.ap-shanghai.myqcloud.com`; // 与试点照片 POST 的收件域一致。
    if (pilotOriginal) {
      if (/\.cos\.[a-z0-9-]+\.myqcloud\.com(?::\d+)?$/.test(plan.host) && plan.host !== cosOrigin) {
        throw Object.assign(new Error('原件读取域与收件桶不一致'), { code: 'READ_URL_INVALID' });
      }
      plan.maxBytes = Math.min(plan.maxBytes, pilotOriginalBytes);
    }
    return new Promise((resolve, reject) => {
      const state = { bytes: 0, chunks: [] };
      let settled = false;
      let ended = false;
      let totalTimer = null;
      let idleTimer = null;
      let req = null;
      let res = null;
      let checked = null;
      const cleanup = () => {
        if (totalTimer !== null) { clock.clearTimeout(totalTimer); totalTimer = null; }
        if (idleTimer !== null) { clock.clearTimeout(idleTimer); idleTimer = null; }
        // 只移除数据收集监听；error/aborted/close/req.error 保留「结算后守卫」，
        // 否则结算后迟到的 error 事件会成为未捕获异常（EventEmitter 无 error 监听即抛）。
        if (res) for (const name of ['data', 'end']) res.removeAllListeners(name);
      };
      const stop = code => {
        if (settled) return;
        settled = true;
        cleanup();
        try { if (res && typeof res.destroy === 'function') res.destroy(); } catch (error) { /* 已终止 */ }
        try { if (req && typeof req.destroy === 'function') req.destroy(); } catch (error) { /* 已终止 */ }
        reject(Object.assign(new Error(code), { code }));
      };
      const armIdle = () => {
        if (idleTimer !== null) clock.clearTimeout(idleTimer);
        idleTimer = clock.setTimeout(() => stop('IDLE_TIMEOUT'), plan.idleTimeoutMs);
      };
      // 独立总 deadline：从操作开始计时，与 socket 空闲计时器无关；持续慢包也不能越过上界。
      totalTimer = clock.setTimeout(() => stop('TOTAL_TIMEOUT'), plan.totalTimeoutMs);
      armIdle();
      try {
        req = https.get(plan.url, { rejectUnauthorized: true }, response => {
          res = response;
          const headers = res.headers || {};
          const cosMissing = pilotOriginal && res.statusCode === 404 &&
            /^[a-z0-9-]+-\d+$/.test(config.bucket) && plan.host === cosOrigin &&
            /^application\/xml(?:\s*;|$)/i.test(headers['content-type'] || '');
          const responsePlan = cosMissing ? { ...plan, maxBytes: 4096 } : plan;
          checked = checkResponse({ statusCode: cosMissing ? 200 : res.statusCode, headers, plan: responsePlan });
          // 先注册全部生命周期监听，再按校验结果终止（避免先 destroy 后注册 error）。
          res.on('data', chunk => {
            if (settled) return;                 // 结算后迟到 data 不再累计、不改变结果
            armIdle();
            const step = acceptChunk({ state, chunk, plan: responsePlan });
            if (!step.ok) return stop(step.code);
          });
          res.on('error', () => stop('STREAM_ERROR'));
          res.on('aborted', () => stop('STREAM_ABORTED'));
          res.on('close', () => { if (!settled && !ended) stop('STREAM_PREMATURE_CLOSE'); });
          res.on('end', () => {
            if (settled) return;
            ended = true;
            const result = finishRead({ state, expectedLength: checked.length, cryptoImpl: cryptoApi });
            if (!result.ok) return stop(result.code);
            if (cosMissing && !provesMissingObject({ bytes: result.bytes, headers, host: plan.host, cloudPath })) {
              return stop('HTTP_STATUS_INVALID');
            }
            settled = true;
            cleanup();
            resolve(cosMissing ? { missing: true } : result);
          });
          if (!checked.ok) return stop(checked.code);
        });
        req.on('error', () => stop('REQUEST_ERROR'));
        // socket 空闲计时只是辅助；req.setTimeout 不是总 deadline（本机 Node 委派给 setSocketTimeout）。
        if (typeof req.setTimeout === 'function') req.setTimeout(plan.idleTimeoutMs, () => {});
      } catch (error) {
        stop('REQUEST_ERROR');
      }
    });
  };

  const tempURL = async ({ fileID, verifyFileID = false }) => {
    const res = await cloud.getTempFileURL({ fileList: [{ fileID,
      maxAge: config.tempUrlMaxAgeSeconds }] });
    const row = res && Array.isArray(res.fileList) ? res.fileList[0] : null;
    if (!row || row.status !== 0 || typeof row.tempFileURL !== 'string' || !row.tempFileURL ||
        (verifyFileID && (res.fileList.length !== 1 || row.fileID !== fileID))) {
      throw Object.assign(new Error('私有临时链接换取失败'), { code: 'TEMP_URL_FAILED' });
    }
    // 地址只在服务端内存使用；不写日志、不回显签名或令牌。
    return row.tempFileURL;
  };

  return {
    async readTemp({ fileID, cloudPath }) {
      const url = await tempURL({ fileID });
      const read = await boundedGet({ url, cloudPath, prefix: config.tempPrefix });
      // 业务归属由数据库意图 + 当前访问权/写准入保证；内容类型由实际字节与检测核对。
      // 真实链接不提供物理创建者、版本或 MIME，此处绝不补造这些字段。
      return { bytes: read.bytes, length: read.length, sha256: read.sha256,
        factsAvailable: true, source: { fileID, cloudPath },
        note: '事实来源：有界读取的实际字节 + 数据库意图；不由链接自报归属、类型或版本。' };
    },
    async readPilotOriginal({ fileID, cloudPath, maxBytes }) {
      const coord = assertCoord(fileID, { config, cloudPath });
      const url = await tempURL({ fileID, verifyFileID: true });
      const read = await boundedGet({ url, cloudPath, prefix: config.tempPrefix, pilotOriginalBytes: maxBytes });
      if (read.missing) return { exists: false, factsAvailable: true, missingObject: coord };
      return { bytes: read.bytes, length: read.length, sha256: read.sha256,
        factsAvailable: true, source: { fileID, cloudPath } };
    },
    async detect(args) { return detectProbe({ ...args, config, cryptoImpl: cryptoApi, logger }); },
    async writeFinal({ cloudPath, bytes, contentType, expiresAt }) {
      if (config.release) {
        const start = Date.now();
        const end = Math.min(start + 60000, Date.parse(expiresAt));
        if (!(end > start) || !config.release.region || config.platform?.forbidOverwriteVerified !== true)
          throw Object.assign(new Error('正式存储防覆盖或有效期未核实。'), { code: 'FINAL_WRITE_FAILED' });
        const status = await require('./cos-photo-form').postPhoto({ bucket: config.bucket, key: cloudPath,
          bytes, start, end, contentType, region: config.release.region });
        if (status !== 204) throw Object.assign(new Error('正式影像未确认写入。'), { code: 'FINAL_WRITE_FAILED' });
        return { fileID: coordOf({ config, cloudPath }) };
      }
      const res = await cloud.uploadFile({ cloudPath, fileContent: bytes });
      if (!res || typeof res.fileID !== 'string' || !res.fileID) {
        throw Object.assign(new Error('正式候选写未返回文件 ID'), { code: 'FINAL_WRITE_FAILED' });
      }
      // 允许 SDK 返回 bucket-qualified 坐标；按服务端确定的 env+bucket+path 精确核对。
      assertCoord(res.fileID, { config, cloudPath });
      return { fileID: res.fileID };
    },
    async readBack({ fileID, cloudPath }) {
      const url = await tempURL({ fileID });
      return boundedGet({ url, cloudPath, prefix: config.finalPrefix });
    }
  };
}

module.exports = { buildReadPlan, checkResponse, acceptChunk, finishRead,
  parseCoord, assertCoord, coordOf, createCloudBoundaries, isPlainObject };
