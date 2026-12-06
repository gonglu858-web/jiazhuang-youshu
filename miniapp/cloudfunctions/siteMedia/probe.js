'use strict';
// 受审固定检测程序的包内执行边界（有限差分，不是通用 runner）。
//
// 来源与有限差分（原受审文件原字节保留、本轮不改写）：
// - miniapp/media-probe-check/index.js:readBinary —— 启动前实际二进制普通文件/大小/
//   增量 SHA-256、自有 fd 只关一次。
// - miniapp/media-probe-check/index.js:runProbeOnce —— lifecycle 事实、保留首错、
//   最多一次 kill、2 秒有界 close 等待、kill 返回不当退出证明、核心 error/close 监听
//   先于缺流与流订阅早退、先验证 Buffer 与剩余上限再累计、stderr 非空即拒绝、
//   结算后迟到事件不改冻结结果、计时器统一收尾。
// - miniapp/media-probe-check/policy.js:verifyProbeOutput（经 ./probe-policy.js 包内副本；
//   其中视频时长判定自 2026-11-14 起为有限差分：不再要求容器与视频流时长相等，
//   改为两者均为有限正数且均 ≤60 秒、返回最大值，见该文件头注释）。
// 差分：本函数直接返回检测结果而非 stdout 字符串；把「临时输入清理」作为独立、
// 可核对的收尾事实（CONFIRMED / PARTIAL_UNCONFIRMED / NOT_ATTEMPTED_CLOSE_UNKNOWN），
// 清理失败一律 verdict=fail，使上游无法据此写正式候选；不含通用调度或新框架。
//
// 本轮真实入口仍因平台缺证阻断；本地测试只替换 fs/进程/计时器等外部边界。

const { verifyProbeOutput, verifyImageProbeOutput } = require('./probe-policy');

const MAX_OUTPUT_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 10000;
const CLOSE_WAIT_MS = 2000;

// 固定参数按「数据库意图的 mediaType」选择：调用方只传类型，不传命令/参数/路径/格式。
// 未知类型在启动任何进程之前拒绝，不回落视频参数、不猜格式。
function probePlan({ config, mediaType }) {
  if (mediaType === 'video') return { supported: true, kind: 'video', args: config.probeArgs };
  if (mediaType === 'image') return { supported: true, kind: 'image', args: config.imageProbeArgs };
  return { supported: false, kind: 'unknown', args: null };
}

// 启动前核对实际可执行文件：普通文件、预期大小、增量 SHA-256、自有 fd 只关一次。
function readBinary({ fsImpl, cryptoImpl, binaryPath, expectedSize, expectedSha256 }) {
  const st = fsImpl.lstatSync(binaryPath);
  const isRegularFile = typeof st.isFile === 'function' && st.isFile() === true;
  const isSymbolicLink = typeof st.isSymbolicLink === 'function' && st.isSymbolicLink() === true;
  if (!isRegularFile || isSymbolicLink) return { ok: false, reason: 'BINARY_SHAPE_INVALID' };
  if (st.size !== expectedSize) return { ok: false, reason: 'BINARY_SIZE_MISMATCH' };
  const fd = fsImpl.openSync(binaryPath, 'r');
  try {
    const hash = cryptoImpl.createHash('sha256');
    const block = Buffer.alloc(131072);
    let total = 0;
    let n;
    while ((n = fsImpl.readSync(fd, block, 0, block.length, null)) !== 0) {
      if (n < 0 || total + n > expectedSize) return { ok: false, reason: 'BINARY_SIZE_MISMATCH' };
      hash.update(block.subarray(0, n));
      total += n;
    }
    if (total !== expectedSize || hash.digest('hex') !== expectedSha256) {
      return { ok: false, reason: 'BINARY_DIGEST_MISMATCH' };
    }
    return { ok: true, sha256: expectedSha256, size: total };
  } finally {
    fsImpl.closeSync(fd); // 只关一次；关闭异常不吞
  }
}

// 单次检测：只消费传入的同一份私有字节，不重新从可变临时路径 copy。
async function detectProbe(options) {
  const { bytes, config, mediaType, cryptoImpl = require('node:crypto'),
    fsImpl = require('node:fs'), osImpl = require('node:os'),
    pathImpl = require('node:path'), spawnImpl = require('node:child_process').spawn,
    timers = { setTimeout, clearTimeout } } = options;
  const plan = probePlan({ config, mediaType });
  // 参数摘要只覆盖本次真正选择的参数；未知类型没有选择，不借用视频摘要顶替。
  const argsSha256 = plan.supported
    ? cryptoImpl.createHash('sha256').update(Buffer.from(plan.args.join(' '))).digest('hex')
    : '';
  let toolSha256 = '';
  const idleLifecycle = () => ({ attempted: false, spawned: false, closed: false,
    closeUnknown: false, killRequested: false, killAccepted: null,
    exit: null, signal: null, stdoutBytes: null, stderrBytes: null });
  // cloudPath/uid 等一律不外带；cleanupFailure 是独立收尾事实，不覆盖检测首因；
  // detectionVerdict 记录「清理前」的检测判定，供上游把检测失败与清理失败分开归因。
  const result = (verdict, reason, cleanup, extra = {}) => {
    const out = { verdict, reason, cleanup,
      closeUnknown: cleanup === 'NOT_ATTEMPTED_CLOSE_UNKNOWN',
      cleanupFailure: extra.cleanupFailure === true,
      toolSha256, argsSha256, ...extra };
    if (out.detectionVerdict === undefined) out.detectionVerdict = verdict;
    return out;
  };
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    return result('fail', 'TEMP_READ_INVALID', 'NOT_APPLICABLE', { lifecycle: idleLifecycle() });
  }
  if (!plan.supported) {
    return result('fail', 'MEDIA_TYPE_NOT_SUPPORTED', 'NOT_APPLICABLE',
      { lifecycle: idleLifecycle() });
  }
  let binary;
  try {
    binary = readBinary({ fsImpl, cryptoImpl, binaryPath: config.probeBinaryPath,
      expectedSize: config.probeBinaryExpectedSize, expectedSha256: config.probeBinarySha256 });
  } catch (error) {
    return result('fail', 'BINARY_READ_FAILED', 'NOT_APPLICABLE', { lifecycle: idleLifecycle() });
  }
  if (!binary.ok) {
    return result('fail', binary.reason, 'NOT_APPLICABLE', { lifecycle: idleLifecycle() });
  }
  toolSha256 = binary.sha256;

  // 临时输入：取得目录即登记本次所有权；部分创建失败只清理自有固定文件/目录。
  let tempDir = null;
  let tempFile = null;
  try {
    tempDir = fsImpl.mkdtempSync(pathImpl.join(osImpl.tmpdir(), 'site-media-probe-'));
    tempFile = pathImpl.join(tempDir, 'input.bin');
    fsImpl.writeFileSync(tempFile, bytes);
  } catch (error) {
    let cleanup = 'PARTIAL_CONFIRMED';
    if (tempDir) {
      try { if (tempFile) fsImpl.unlinkSync(tempFile); } catch (ignored) { cleanup = 'PARTIAL_UNCONFIRMED'; }
      try { fsImpl.rmdirSync(tempDir); } catch (ignored) { cleanup = 'PARTIAL_UNCONFIRMED'; }
    }
    return result('fail', 'TEMP_WRITE_FAILED', cleanup, { lifecycle: idleLifecycle() });
  }

  const args = [...plan.args, tempFile];
  const outcome = await new Promise(resolve => {
    const lifecycle = idleLifecycle();
    let child;
    let settled = false;
    let firstFailure = null;
    let mainTimer = null;
    let reapTimer = null;
    let stdoutChunks = [];
    let stderrSeen = false;
    let totalBytes = 0;
    const finish = row => {
      if (settled) return;
      settled = true;
      if (mainTimer !== null) { timers.clearTimeout(mainTimer); mainTimer = null; }
      if (reapTimer !== null) { timers.clearTimeout(reapTimer); reapTimer = null; }
      lifecycle.closeUnknown = lifecycle.attempted && lifecycle.spawned && !lifecycle.closed;
      stdoutChunks = [];
      resolve({ ...row, lifecycle });
    };
    const stop = code => {
      if (settled) return;
      if (!firstFailure) firstFailure = code;               // 保留首错
      if (!lifecycle.spawned) return finish({ verdict: 'fail', reason: firstFailure });
      if (lifecycle.killRequested) return;                  // 最多一次终止
      lifecycle.killRequested = true;
      reapTimer = timers.setTimeout(() => finish({ verdict: 'unknown', reason: firstFailure }),
        CLOSE_WAIT_MS);
      try { lifecycle.killAccepted = child.kill('SIGKILL') === true; }
      catch (error) { lifecycle.killAccepted = false; }
    };
    lifecycle.attempted = true;
    try {
      child = spawnImpl(config.probeBinaryPath, args, { shell: false,
        stdio: ['ignore', 'pipe', 'pipe'], env: { LANG: 'C', LC_ALL: 'C' }, windowsHide: true });
    } catch (error) {
      return finish({ verdict: 'fail', reason: 'PROBE_SPAWN_FAILED' });
    }
    if (!child || typeof child.on !== 'function' || typeof child.kill !== 'function') {
      return finish({ verdict: 'fail', reason: 'PROBE_SPAWN_FAILED' });
    }
    lifecycle.spawned = true;
    // 核心 error 监听先于一切早退注册：终止期间与结算后晚到的 error 都不会逃逸。
    try { child.on('error', () => stop('PROBE_SPAWN_FAILED')); }
    catch (error) { return stop('PROBE_STREAM_SUBSCRIBE_FAILED'); }
    try { if (child.stdin && typeof child.stdin.end === 'function') child.stdin.end(); }
    catch (error) { /* stdio[0] 已为 ignore */ }

    const onData = (chunk, isStdout) => {
      if (settled || firstFailure) return;                 // 迟到 data 不改冻结结果
      if (!Buffer.isBuffer(chunk)) return stop('PROBE_OUTPUT_TYPE');
      if (chunk.length > MAX_OUTPUT_BYTES - totalBytes) return stop('PROBE_OUTPUT_TOO_LARGE');
      totalBytes += chunk.length;
      if (isStdout) {
        lifecycle.stdoutBytes += chunk.length;
        stdoutChunks.push(chunk);
      } else {
        lifecycle.stderrBytes = (lifecycle.stderrBytes || 0) + chunk.length;
        stderrSeen = true;
        return stop('PROBE_STDERR');                        // 错误流非空即拒绝
      }
    };
    const onClose = (code, signal) => {
      if (settled) return;
      lifecycle.closed = true;
      lifecycle.exit = Number.isInteger(code) ? code : null;
      lifecycle.signal = typeof signal === 'string' ? signal : null;
      if (firstFailure) return finish({ verdict: 'fail', reason: firstFailure });
      if (code !== 0 || (signal !== null && signal !== undefined)) {
        return finish({ verdict: 'fail', reason: 'PROBE_EXIT_UNKNOWN' });
      }
      if (stderrSeen) return finish({ verdict: 'fail', reason: 'PROBE_STDERR' });
      finish({ verdict: 'pass', reason: 'OK', stdout: Buffer.concat(stdoutChunks).toString('utf8') });
    };
    try { child.on('close', onClose); }
    catch (error) { return stop('PROBE_STREAM_SUBSCRIBE_FAILED'); }
    if (!child.stdout || !child.stderr) {
      return stop('PROBE_SPAWN_FAILED');                   // 已返回子进程但缺流：一次终止 + 有界确认
    }
    try {
      child.stdout.on('data', chunk => onData(chunk, true));
      child.stderr.on('data', chunk => onData(chunk, false));
      lifecycle.stdoutBytes = 0;
      lifecycle.stderrBytes = 0;
      child.stdout.on('error', () => stop('PROBE_STREAM_SUBSCRIBE_FAILED'));
      child.stderr.on('error', () => stop('PROBE_STREAM_SUBSCRIBE_FAILED'));
      mainTimer = timers.setTimeout(() => stop('PROBE_TIMEOUT'), PROBE_TIMEOUT_MS);
    } catch (error) {
      return stop('PROBE_STREAM_SUBSCRIBE_FAILED');        // 订阅抛错也必须有界收尾
    }
  });

  const lifecycle = outcome.lifecycle;
  const base = extra => result(extra.verdict, extra.reason, extra.cleanup,
    { measured: extra.measured, lifecycle, cleanupFailure: extra.cleanupFailure === true,
      detectionVerdict: extra.detectionVerdict });
  // 关闭未知：不清理可能仍被使用的临时输入，保持未决，禁止正式写。
  if (lifecycle.closeUnknown) {
    return base({ verdict: 'unknown', reason: outcome.reason,
      cleanup: 'NOT_ATTEMPTED_CLOSE_UNKNOWN' });
  }
  // R1-d：进程 exit 0 只说明「退出成功、输出收集完成」，不等于媒体内容通过。
  // 关闭已确认后一律对已完整收集的输出执行既有内容校验（同源 verifyProbeOutput），
  // 并把内容结论与清理事实分别保留；清理失败不得跳过校验、不得把未校验内容标成 pass。
  // 进程/输出层失败（超限、stderr、退出非 0）仍是首因，内容校验不覆盖它。
  let detection = { verdict: outcome.verdict, reason: outcome.reason, measured: undefined };
  if (outcome.verdict === 'pass') {
    // 视频走包内内容校验（补 maxDurationSeconds；时长判定为有限差分：
    // 容器与每个视频流均须有限正数且 ≤60，返回最大值）；图片走本轮新增的单图测量契约。
    const checked = plan.kind === 'image'
      ? verifyImageProbeOutput({ config, raw: outcome.stdout })
      : verifyProbeOutput({ config: { ...config, limits: { maxDurationSeconds: 60 } },
        raw: outcome.stdout });
    detection = checked.ok
      ? { verdict: 'pass', reason: 'OK', measured: checked.measured }
      : { verdict: 'fail', reason: checked.code, measured: undefined };
  }
  // 关闭已确认：清理自有文件/目录，失败事实独立且禁止正式写。
  let cleanup = 'CONFIRMED';
  try { fsImpl.unlinkSync(tempFile); } catch (error) { cleanup = 'PARTIAL_UNCONFIRMED'; }
  try { fsImpl.rmdirSync(tempDir); } catch (error) { cleanup = 'PARTIAL_UNCONFIRMED'; }
  if (cleanup !== 'CONFIRMED') {
    // R1-c/R1-d：已发生的内容/进程失败必须保留为首因（如时长超限、非法 JSON），
    // cleanup 独立记录实际失败；只有检测确实通过而清理失败时，清理失败才是主因。
    return base({ verdict: 'fail', cleanup, cleanupFailure: true,
      detectionVerdict: detection.verdict,
      reason: detection.verdict === 'pass' ? 'PROBE_CLEANUP_FAILED' : detection.reason });
  }
  if (detection.verdict !== 'pass') {
    return base({ verdict: 'fail', reason: detection.reason, cleanup,
      detectionVerdict: detection.verdict });
  }
  return base({ verdict: 'pass', reason: 'OK', cleanup, measured: detection.measured,
    detectionVerdict: 'pass' });
}

module.exports = { detectProbe, probePlan, readBinary, verifyProbeOutput,
  verifyImageProbeOutput, MAX_OUTPUT_BYTES };
