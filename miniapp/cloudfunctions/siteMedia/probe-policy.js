'use strict';
// 受审检测判定的「有限差分」包内副本。
// 来源：miniapp/media-probe-check/policy.js 的 parseDuration / isPlainObject /
// fail / pass / verifyProbeOutput，由 scripts/assemble-site-media.cjs 校验来源锚点；
// 原受审文件原字节保留、不改写。
// 差分：
// 1. 调用方补 config.limits.maxDurationSeconds（受审配置里同名上限），
//    不重新解释固定参数、不放宽容差、不把缺失时长当 0。
// 2. 2026-11-14 视频时长判定（相对旧校验的有限差分，**此函数不再与旧工具逐行同源**）：
//    旧规则在容器与任一视频流时长不相等时返回 DURATION_CONFLICT；本包改为
//    「容器与每个视频流都须经 parseDuration 为有限正数，且均 ≤60 秒，返回其中最大值」。
//    不定容差、不取整、不四舍五入：任一个 60.0001 也拒绝。旧工具、其样本与冻结证据
//    保持原字节，未随之修改；锚点存在不等于语义相同，行为由产品回归验证。
// 3. 2026-11-11 追加：文件末尾新增 verifyImageProbeOutput（单 JPEG 图片测量），
//    属包内新增、不在受审同源集合内；上述受审函数除第 2 项外未改。

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function fail(code, message) { return { ok: false, code, message }; }
function pass(value) { return { ok: true, ...value }; }

function parseDuration(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(value.trim())) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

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
  // 2026-11-14 有限差分：容器与每个视频流各自判为有限正数（缺失/非法/非有限/非正数仍拒绝），
  // 但不再要求两者逐小数相等（旧规则在此返回 DURATION_CONFLICT）。
  const formatDuration = parseDuration(format.duration);
  if (formatDuration === null) {
    return fail('DURATION_INVALID', '容器时长缺失或非有限正数；不把缺失当 0。');
  }
  let longest = formatDuration;
  for (const stream of videos) {
    const streamDuration = parseDuration(stream.duration);
    if (streamDuration === null) {
      return fail('DURATION_INVALID', '视频流时长缺失或非有限正数；不把缺失当 0。');
    }
    if (streamDuration > longest) longest = streamDuration;
  }
  // 上限对容器与每一个视频流同时生效：最大者超过 60 秒即拒绝；边界含等号（60 通过），
  // 不向下取整、不四舍五入、不加容差，因此任何一个 60.0001 也拒绝。
  if (longest > config.limits.maxDurationSeconds) {
    return fail('DURATION_EXCEEDS_60S', '时长超过 60 秒，不放行；边界不向下取整、不放宽容差。');
  }
  return pass({ measured: { format: format.format_name,
    videoStreams: videos.length, durationSeconds: longest } });
}

// 本轮新增（不属于受审同源集合，仅在包内使用；parseDuration/isPlainObject/fail/pass 与受审同源，
// verifyProbeOutput 的视频时长判定见文件头第 2 项有限差分）：
// 单 JPEG 图片的测量契约。依据见 config.js 的 image* 注释（官方格式/源码依据）。
// 与视频的差别：不套用正时长规则、不伪造 videoStreams；只认 image2 容器 + mjpeg 编码 + 正安全整数宽高，
// 且宽高必须来自本次输出，不从现有 image/mjpeg 假定反推。
function verifyImageProbeOutput({ config, raw }) {
  if (typeof raw !== 'string' || !raw.trim()) return fail('PROBE_OUTPUT_EMPTY', '检测输出为空。');
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { return fail('PROBE_OUTPUT_INVALID_JSON', '检测输出不是合法 JSON。'); }
  if (!isPlainObject(parsed)) return fail('PROBE_OUTPUT_INVALID_JSON', '检测输出不是 JSON 对象。');

  const format = parsed.format;
  if (!isPlainObject(format)) return fail('FORMAT_MISSING', '缺少容器格式信息。');
  if (typeof format.format_name !== 'string' || format.format_name !== config.imageFormatName) {
    return fail('FORMAT_NOT_ALLOWED', '图片容器格式不是固定的 image2，停止。');
  }
  const streams = parsed.streams;
  if (!Array.isArray(streams) || streams.length === 0) {
    return fail('IMAGE_STREAM_INVALID', '图片没有任何流，停止。');
  }
  // 单张图片必须恰好一个流：多流意味着序列或额外内容，参数按单图固定，不再解释。
  if (streams.length !== 1) return fail('IMAGE_STREAM_INVALID', '图片流数量与单图固定预期不符，停止。');
  const stream = streams[0];
  if (!isPlainObject(stream)) return fail('IMAGE_STREAM_INVALID', '图片流结构不是对象，停止。');
  if (stream.codec_type !== config.imageStreamCodecType) {
    return fail('IMAGE_STREAM_INVALID', '图片流类型与固定预期不符，停止。');
  }
  if (stream.codec_name !== config.imageCodecName) {
    return fail('IMAGE_CODEC_NOT_ALLOWED', '图片实际编码不是 mjpeg，停止。');
  }
  const width = stream.width;
  const height = stream.height;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    return fail('IMAGE_DIMENSIONS_INVALID', '图片宽高不是正安全整数，停止。');
  }
  if (width > config.maxImageDimension || height > config.maxImageDimension) {
    return fail('IMAGE_DIMENSION_EXCEEDS_LIMIT', '图片单边超过本地接入上限，停止。');
  }
  if (width * height > config.maxImageTotalPixels) {
    return fail('IMAGE_PIXELS_EXCEED_LIMIT', '图片总像素超过本地接入上限，停止。');
  }
  // 图片没有正时长概念：不产出 durationSeconds 测量，也不产出 videoStreams。
  return pass({ measured: { mediaType: 'image', format: format.format_name,
    codecName: stream.codec_name, width, height, pixels: width * height } });
}

module.exports = { isPlainObject, fail, pass, parseDuration, verifyProbeOutput,
  verifyImageProbeOutput };
