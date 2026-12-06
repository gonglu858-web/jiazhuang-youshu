// 检测策略：纯函数，不装载 SDK、不下载、不建临时目录、不启动进程。
// 所有边界（SDK/文件/进程）由 index.js 注入；本文件只做确定性判定与输出白名单。

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}

function fail(code, message) { return { ok: false, code, message }; }
function pass(extra) { return { ok: true, ...(extra || {}) }; }

// 严格有限正时长：只接受数字或纯数字字符串；不接受 NaN / Infinity / "N/A" / 空值 / 负数 / 0。
// 不向下取整、不放宽容差；60.0 边界放行，>60 拒绝。字符串字段语义须与真实候选版本输出核对（见 README 未验证项）。
function parseDuration(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(value.trim())) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

// 阶段一（禁用分支与固定清单）：在装载 SDK 之前执行，零副作用。
// event 中的自报身份、fileID、URL、路径、命令、参数一律忽略（不读取、不回显）。
function preflight({ config, manifest, candidate, event }) {
  if (!config || config.enabled !== true) {
    return fail('ENTRY_DISABLED', '验证入口默认关闭，未装载 SDK、未下载、未建临时目录、未启动进程。');
  }
  // 清单/二进制/素材未锁定即拒绝启动（本轮恒真，属诚实阻断，不是故障）。
  if (!manifest || manifest.allLocked !== true ||
      !candidate || candidate.runtimeCompatibility.verdict !== 'VERIFIED' ||
      config.probeBinaryLocked !== true || !config.probeBinaryPath ||
      !config.probeBinarySha256 || !Number.isInteger(config.probeBinaryExpectedSize) ||
      config.probeBinaryExpectedSize <= 0 ||
      typeof config.envId !== 'string' || !config.envId ||
      !Array.isArray(config.approvedOpenids) || config.approvedOpenids.length === 0) {
    return fail('DEPENDENCY_NOT_LOCKED',
      '发行版本/摘要、运行兼容结论、固定素材、测试身份或环境未锁定，拒绝启动；本轮不得称可部署。');
  }
  const sampleId = event && typeof event === 'object' ? event.sampleId : undefined;
  if (typeof sampleId !== 'string' || !manifest.sampleIds.includes(sampleId)) {
    return fail('SAMPLE_NOT_APPROVED', '只接受固定清单内的 sampleId。');
  }
  const sample = manifest.samples[sampleId];
  if (!sample || sample.locked !== true || !sample.fileID || !sample.sha256) {
    return fail('SAMPLE_NOT_LOCKED', '该固定素材的 fileID 与预期摘要未锁定，拒绝启动。');
  }
  return pass({ sample });
}

// 阶段二（授权）：装载 SDK 后，只取可信调用上下文的 OPENID / ENV，忽略 event 自报字段。
function authorize({ config, wxContext }) {
  const openid = wxContext && wxContext.OPENID;
  if (typeof openid !== 'string' || !config.approvedOpenids.includes(openid)) {
    return fail('IDENTITY_NOT_APPROVED', '固定测试身份未获批准。');
  }
  const runtimeEnv = wxContext && (wxContext.ENV || wxContext.TCB_ENV);
  if (typeof runtimeEnv !== 'string' || runtimeEnv !== config.envId) {
    return fail('ENV_MISMATCH', '可信运行时环境与固定环境不一致，停止。');
  }
  return pass();
}

// 组合入口（供单元测试与文档引用）；真实 main 分两阶段调用，保证禁用态零副作用。
function checkEntry({ config, manifest, candidate, event, wxContext }) {
  const first = preflight({ config, manifest, candidate, event });
  if (!first.ok) return first;
  const second = authorize({ config, wxContext });
  if (!second.ok) return second;
  return first;
}

function digestOf(crypto, buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// 同一份字节：下载得到的 Buffer 同时用于长度校验、摘要校验、临时文件与检测。
function verifyBytes({ config, sample, buffer, crypto }) {
  if (!Buffer.isBuffer(buffer)) return fail('DOWNLOAD_INVALID', '官方 downloadFile 未返回 Buffer。');
  if (buffer.length === 0) return fail('EMPTY_BYTES', '下载字节为空，停止。');
  if (buffer.length > sample.maxBytes || buffer.length > config.limits.maxSampleBytes) {
    return fail('BYTES_TOO_LARGE', '整块下载后检查超过固定上限；SDK 下载前硬限额未由本包解决。');
  }
  const sha256 = digestOf(crypto, buffer);
  if (sha256 !== sample.sha256) {
    return fail('CONTENT_HASH_MISMATCH', '实际字节摘要与固定清单不符，零启动。');
  }
  return pass({ bytes: buffer.length, sha256 });
}

// R2-a：启动前绑定实际可执行产物。read 来自注入的原生 fs 边界，必须提供本次
// 实际 stat 大小、增量 SHA-256 与自有 fd 关闭事实；三者都不能由配置字符串替代。
// 结果分列 expectedSha256（预期）与 binarySha256（本次实际计算，成功时才回显）。
// 哈希相等不等于 OS 拒写锁或装载原子性。
const BINARY_FAIL_CODES = Object.freeze([
  'BINARY_SHAPE_INVALID', 'BINARY_SIZE_MISMATCH', 'BINARY_READ_FAILED', 'BINARY_CLOSE_FAILED'
]);
function verifyBinary({ config, read, crypto }) {
  if (!read || read.ok !== true) {
    const code = read && BINARY_FAIL_CODES.includes(read.reason)
      ? read.reason : 'BINARY_READ_FAILED';
    return fail(code, '实际可执行文件核对未完成，零下载零启动。');
  }
  if (read.isRegularFile !== true || read.isSymbolicLink === true) {
    return fail('BINARY_SHAPE_INVALID', '实际可执行文件不是普通文件或为符号链接，零启动。');
  }
  if (read.closed !== true) {
    return fail('BINARY_CLOSE_FAILED', '自有文件描述符关闭未确认，零下载零启动。');
  }
  if (!Number.isInteger(read.size) || read.size !== config.probeBinaryExpectedSize) {
    return fail('BINARY_SIZE_MISMATCH', '实际二进制大小与固定预期不符，零启动。');
  }
  // 默认边界已在读取时完成增量哈希；合成替身可给 bytes，由本函数用真实 crypto 计算。
  const binarySha256 = typeof read.sha256 === 'string' && read.sha256
    ? read.sha256
    : (Buffer.isBuffer(read.bytes) ? digestOf(crypto, read.bytes) : null);
  if (!binarySha256) return fail('BINARY_READ_FAILED', '实际摘要不可用，零启动。');
  if (binarySha256 !== config.probeBinarySha256) {
    return fail('BINARY_DIGEST_MISMATCH', '实际 SHA-256 与固定预期不符，零启动。');
  }
  return pass({ binarySha256, binarySize: read.size,
    expectedSha256: config.probeBinarySha256, binaryClosed: read.closed, verified: true });
}

// 固定非 shell 参数：只把服务端生成的唯一本地临时文件追加到 -i 之后。
// 不接受播放清单、URL 或外部文件引用；不凭参数名断言已隔离网络或本机文件（见 README）。
function buildProbeArgs(config, tempFile) {
  if (typeof tempFile !== 'string' || !tempFile || /[\r\n\0]/.test(tempFile)) {
    return null;
  }
  return [...config.probeArgs, tempFile];
}

// 严格校验 FFprobe JSON：格式、视频流、有限正时长、容器/流时长矛盾、超长、非法 JSON。
// 完整解码损坏检测不是元信息检查的天然保证（见 README 分述）。
function verifyProbeOutput({ config, raw }) {
  if (typeof raw !== 'string' || !raw.trim()) return fail('PROBE_OUTPUT_EMPTY', '检测输出为空。');
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { return fail('PROBE_OUTPUT_INVALID_JSON', '检测输出不是合法 JSON。'); }
  if (!isPlainObject(parsed)) return fail('PROBE_OUTPUT_INVALID_JSON', '检测输出不是 JSON 对象。');

  const format = parsed.format;
  if (!isPlainObject(format)) return fail('FORMAT_MISSING', '缺少容器格式信息。');
  if (typeof format.format_name !== 'string' ||
      !config.allowedFormatNames.includes(format.format_name)) {
    return fail('FORMAT_NOT_ALLOWED', '容器格式不在固定白名单内。');
  }

  const streams = parsed.streams;
  if (!Array.isArray(streams) || streams.length === 0) {
    return fail('NO_VIDEO_STREAM', '无媒体流，停止。');
  }
  const videos = streams.filter(row => isPlainObject(row) && row.codec_type === config.videoCodecType);
  if (videos.length === 0) return fail('NO_VIDEO_STREAM', '无视频流，停止。');

  const formatDuration = parseDuration(format.duration);
  if (formatDuration === null) {
    return fail('DURATION_INVALID', '容器时长缺失或非有限正数；不把缺失当 0。');
  }
  for (const stream of videos) {
    const streamDuration = parseDuration(stream.duration);
    if (streamDuration === null) {
      return fail('DURATION_INVALID', '视频流时长缺失或非有限正数；不把缺失当 0。');
    }
    // 严格一致，不静默容差放宽；真实候选版本字段可用性须核对。
    if (streamDuration !== formatDuration) {
      return fail('DURATION_CONFLICT', '容器与视频流时长矛盾，停止。');
    }
  }
  if (formatDuration > config.limits.maxDurationSeconds) {
    return fail('DURATION_EXCEEDS_60S', '时长超过 60 秒，不放行；边界不向下取整、不放宽容差。');
  }
  return pass({
    measured: {
      format: format.format_name,
      videoStreams: videos.length,
      durationSeconds: formatDuration
    }
  });
}

// R1-b：对外执行事实的固定白名单投影。所有出口都带同一结构；未观察或未到达的
// 事实保持 null，不补造成功。字段只含布尔/整数/枚举/摘要，不含原始错误、路径、
// 环境变量、凭据、临时路径或 stderr 正文。
const FACT_KEYS = Object.freeze([
  'attempted', 'spawned', 'closed', 'closeUnknown',
  'killRequested', 'killAccepted', 'exit', 'signal',
  'stdoutBytes', 'stderrBytes', 'cleanup',
  'binaryExpectedSha256', 'binaryVerifiedSha256', 'binarySize', 'binaryClosed'
]);
function projectFacts(row) {
  const src = row && row.facts && typeof row.facts === 'object' ? row.facts : {};
  const out = {};
  for (const key of FACT_KEYS) {
    out[key] = Object.prototype.hasOwnProperty.call(src, key) ? src[key] : null;
  }
  return out;
}

// 输出白名单：只回显 sampleId、实测字节/摘要、格式/视频流/时长、工具版本绑定、结果与固定失败码。
// 不输出环境变量、凭据、签名链接、fileID、临时路径、文件正文或原始 stderr。
// R1/R3：失败响应另可带固定的收尾事实（closeUnknown / cleanup 枚举），仍不含敏感信息。
function safeResponse(row) {
  const allow = ['ok', 'code', 'message', 'sampleId', 'bytes', 'sha256',
    'format', 'videoStreams', 'durationSeconds', 'toolVersion', 'toolDigest', 'result',
    'closeUnknown', 'cleanup', 'facts'];
  const out = {};
  for (const key of allow) {
    if (row && Object.prototype.hasOwnProperty.call(row, key)) out[key] = row[key];
  }
  out.facts = projectFacts(row);
  return out;
}

module.exports = {
  isPlainObject, fail, pass, parseDuration, preflight, authorize, checkEntry,
  digestOf, verifyBytes, verifyBinary, buildProbeArgs, verifyProbeOutput, safeResponse,
  projectFacts, FACT_KEYS, BINARY_FAIL_CODES
};
