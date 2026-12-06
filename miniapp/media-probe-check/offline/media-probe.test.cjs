// 现场视频检测最小验证——唯一离线测试入口。
// 只用真实 exports.main / createHandler / policy，替身仅覆盖 SDK、文件、进程、计时器边界；
// 不在测试里另写一份业务算法。本轮不安装 SDK、不执行真实二进制、不读取真实素材。
//
// 分列：本地实测 = 下列断言；源码观察 = 明确标注 test；二进制实际执行 / 云端实际执行 = 本轮均未执行（见 README）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const Module = require('module');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const realIndex = require(path.join(ROOT, 'index.js'));
const realPolicy = require(path.join(ROOT, 'policy.js'));
const realConfig = require(path.join(ROOT, 'config.js'));
const realManifest = require(path.join(ROOT, 'manifest.js'));
const realCandidate = require(path.join(ROOT, 'candidate.js'));

// 合成字节：明确不是 MP4，只用于「同一份字节」与摘要边界；不冒充真实媒体。
const SAMPLE_BYTES = Buffer.from('synthetic-media-probe-bytes-not-a-real-video');
const SAMPLE_SHA = crypto.createHash('sha256').update(SAMPLE_BYTES).digest('hex');
// R2：合成「可执行文件」字节，只用于启动前大小/SHA-256 核对，不执行任何二进制。
const BINARY_BYTES = Buffer.from('synthetic-fixed-binary-bytes-not-executed');
const BINARY_SHA = crypto.createHash('sha256').update(BINARY_BYTES).digest('hex');
const BINARY_WRONG_DIGEST_BYTES = Buffer.alloc(BINARY_BYTES.length, 7);
const APPROVED = 'synthetic-openid-approved';
const ENV = 'synthetic-env-20261106';
const TEMP_FILE = '/synthetic/tmp/sample.bin';
const TEMP_DIR = '/synthetic/tmp';

// 离线替身的「已锁定」夹具：全部为合成值，只用于驱动产品逻辑，绝不表示真实依赖已锁定。
function lockedFixture() {
  const config = {
    ...realConfig,
    enabled: true,
    envId: ENV,
    approvedOpenids: [APPROVED],
    probeBinaryPath: '/synthetic/ffprobe',
    probeBinarySha256: BINARY_SHA,
    probeBinaryExpectedSize: BINARY_BYTES.length,
    probeBinaryLocked: true
  };
  const samples = {};
  for (const [id, row] of Object.entries(realManifest.samples)) {
    samples[id] = { ...row, locked: true, fileID: 'synthetic-fileID-' + id, sha256: SAMPLE_SHA };
  }
  const manifest = { ...realManifest, samples, allLocked: true };
  const candidate = { ...realCandidate,
    runtimeCompatibility: { ...realCandidate.runtimeCompatibility, verdict: 'VERIFIED' } };
  return { config, manifest, candidate };
}

function makeChild(behavior = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end() { child.stdinEnded = true; } };
  child.stdinEnded = false;
  child.killed = false;
  child.killCalls = 0;
  child.kill = () => {
    child.killed = true;
    child.killCalls += 1;
    if (behavior.killThrows) throw new Error('synthetic kill failure');
    if (behavior.killReturns === false) return false;
    // 默认：kill 之后子进程稍后确实 close；noCloseAfterKill 用于「close 不来」反例。
    if (!behavior.noCloseAfterKill) {
      setImmediate(() => child.emit('close', 0, null));
    }
    return true;
  };
  if (behavior.subscribeThrows) {
    const originalOn = child.stdout.on.bind(child.stdout);
    child.stdout.on = (name, fn) => {
      if (name === 'data') throw new Error('synthetic subscribe failure');
      return originalOn(name, fn);
    };
  }
  return child;
}

function probeJson(duration, opts = {}) {
  const streamDuration = opts.streamDuration !== undefined ? opts.streamDuration : duration;
  const streams = opts.noVideo
    ? [{ codec_type: 'audio' }]
    : [{ codec_type: 'video', duration: streamDuration }];
  const format = { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' };
  if (!opts.noFormatDuration) format.duration = duration;
  return JSON.stringify({ streams, format });
}

function makeDeps(behavior = {}) {
  const calls = { loadCloud: 0, download: 0, prepareTemp: 0, cleanup: 0, spawn: 0,
    readBinary: 0, fileIDs: [], prepared: [], spawnArgs: [], binaryPaths: [], cleanupArgs: [] };
  const children = [];
  const timers = [];
  const deps = {
    crypto: () => crypto,
    loadCloud: () => { calls.loadCloud += 1; return {}; },
    getWXContext: () => behavior.wxContext || { OPENID: APPROVED, ENV },
    download: async (cloud, fileID) => {
      calls.download += 1; calls.fileIDs.push(fileID);
      if (behavior.downloadThrow) throw new Error('synthetic download failure');
      return behavior.bytes !== undefined ? behavior.bytes : SAMPLE_BYTES;
    },
    // R2 替身：返回「实际读取到的字节」形状；默认与锁定夹具的合成摘要一致。
    // closed 是本次自有 fd 的关闭事实，不是配置字符串（真实默认函数由 fs.closeSync 决定）。
    readBinary: (binaryPath) => {
      calls.readBinary += 1; calls.binaryPaths.push(binaryPath);
      if (behavior.binaryReadFails) {
        return { ok: false, reason: behavior.binaryReason || 'BINARY_READ_FAILED',
          closed: null, size: null };
      }
      if (behavior.binaryShapeInvalid) {
        return { ok: true, isRegularFile: false, isSymbolicLink: true,
          size: 0, bytes: Buffer.alloc(0), closed: true };
      }
      const bytes = behavior.binaryBytes !== undefined ? behavior.binaryBytes : BINARY_BYTES;
      return { ok: true, isRegularFile: true, isSymbolicLink: false,
        size: bytes.length, bytes, closed: true, sha256: behavior.binarySha256 };
    },
    prepareTemp: (bytes) => {
      calls.prepareTemp += 1; calls.prepared.push(bytes);
      if (behavior.tempThrow) throw new Error('synthetic temp failure');
      return { tempDir: TEMP_DIR, tempFile: TEMP_FILE, owned: true };
    },
    cleanup: (tempDir, tempFile) => {
      calls.cleanup += 1; calls.cleanupArgs.push({ tempDir, tempFile });
      if (behavior.cleanupThrows) throw new Error('synthetic cleanup failure');
      return behavior.cleanupFails ? false : true;
    },
    spawn: (command, args, options) => {
      calls.spawn += 1; calls.spawnArgs.push({ command, args, options });
      if (behavior.spawnThrow) throw new Error('synthetic spawn failure');
      const child = makeChild(behavior); children.push(child);
      if (behavior.missingStderr) delete child.stderr;
      if (behavior.missingStdout) delete child.stdout;
      setImmediate(() => {
        if (behavior.probeError) return child.emit('error', new Error('synthetic child error'));
        if (behavior.timeout) { if (timers[0]) timers[0](); return; }
        // 替身适配真实 stdout/stderr 边界：Node 的 data 事件给 Buffer，不是字符串。
        const toChunk = c => Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        for (const chunk of behavior.stdoutChunks || []) child.stdout.emit('data', toChunk(chunk));
        for (const chunk of behavior.stderrChunks || []) child.stderr.emit('data', toChunk(chunk));
        if (!behavior.noCloseInSpawn && !behavior.missingStdout && !behavior.missingStderr) {
          child.emit('close', behavior.exitCode !== undefined ? behavior.exitCode : 0,
            behavior.exitSignal !== undefined ? behavior.exitSignal : null);
        }
      });
      return child;
    },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {}
  };
  return { deps, calls, children, timers };
}

async function run(behavior = {}, event = { sampleId: 'short-valid' }, fixture = lockedFixture()) {
  const { deps, calls, children, timers } = makeDeps(behavior);
  const handler = realIndex.createHandler({ ...fixture, deps });
  const result = await handler(event);
  return { result, calls, children, timers, fixture };
}

// 启动但不等待：用于「close 不来」等需要手动推进计时器的反例。
function start(behavior = {}, event = { sampleId: 'short-valid' }, fixture = lockedFixture()) {
  const { deps, calls, children, timers } = makeDeps(behavior);
  const handler = realIndex.createHandler({ ...fixture, deps });
  const promise = handler(event);
  return { promise, calls, children, timers, deps, fixture };
}

const tick = async () => {
  // 等两轮：先让 handler 的 await 链走到 spawn，再让 spawn 的 setImmediate 回调执行。
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

// ============ 1. 默认关闭：真实 exports.main 零副作用 ============

test('默认关闭：真实 exports.main 返回 ENTRY_DISABLED，SDK 零装载、event 自报字段不生效', async () => {
  const indexPath = path.join(ROOT, 'index.js');
  let sdkLoads = 0;
  const originalLoad = Module._load;
  let result;
  Module._load = function (request) {
    if (request === 'wx-server-sdk') { sdkLoads += 1; throw new Error('SDK_MUST_NOT_LOAD'); }
    return originalLoad.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve(indexPath)];
    const mod = require(indexPath);
    result = await mod.main({ sampleId: 'short-valid', openid: APPROVED,
      fileID: 'cloud://evil', url: 'https://evil', cmd: 'rm -rf' });
  } finally {
    Module._load = originalLoad;
  }
  assert.equal(result.code, 'ENTRY_DISABLED');
  assert.equal(sdkLoads, 0, '禁用分支不得装载 wx-server-sdk');
  // R1-b：默认关闭也带固定事实结构，未观察/未到达一律 null，不补造成功。
  assert.deepEqual(Object.keys(result).sort(), ['code', 'facts', 'message', 'ok']);
  assert.deepEqual(Object.keys(result.facts).sort(), [...realPolicy.FACT_KEYS].sort());
  for (const key of realPolicy.FACT_KEYS) {
    assert.equal(result.facts[key], null, '禁用分支不应有已观察事实：' + key);
  }
});

test('默认关闭：createHandler 全部边界调用计数为 0（零下载/零临时目录/零进程）', async () => {
  const { deps, calls } = makeDeps();
  const handler = realIndex.createHandler({
    config: { ...realConfig, enabled: false }, deps
  });
  const result = await handler({ sampleId: 'short-valid' });
  assert.equal(result.code, 'ENTRY_DISABLED');
  assert.deepEqual({ cloud: calls.loadCloud, dl: calls.download,
    tmp: calls.prepareTemp, spawn: calls.spawn },
    { cloud: 0, dl: 0, tmp: 0, spawn: 0 });
});

test('启用但依赖未锁定：真实配置恒为 DEPENDENCY_NOT_LOCKED，零下载零启动', async () => {
  const unLockedConfig = { ...realConfig, enabled: true };
  const { deps, calls } = makeDeps();
  const handler = realIndex.createHandler({ config: unLockedConfig, deps });
  const result = await handler({ sampleId: 'short-valid' });
  assert.equal(result.code, 'DEPENDENCY_NOT_LOCKED');
  assert.equal(calls.loadCloud, 0);
  assert.equal(calls.download, 0);
  assert.equal(calls.spawn, 0);
});

// ============ 2. 固定 sampleId / 身份 / 环境：授权前零下载零启动 ============

test('非法 sampleId 与未锁定样本：SAMPLE_NOT_APPROVED / SAMPLE_NOT_LOCKED，边界零调用', async () => {
  const bad = await run({}, { sampleId: 'arbitrary-id' });
  assert.equal(bad.result.code, 'SAMPLE_NOT_APPROVED');
  assert.equal(bad.calls.download, 0);
  assert.equal(bad.calls.spawn, 0);
  const fixture = lockedFixture();
  fixture.manifest = { ...fixture.manifest,
    samples: { ...fixture.manifest.samples,
      'short-valid': { ...fixture.manifest.samples['short-valid'], locked: false } } };
  const unlocked = await run({}, { sampleId: 'short-valid' }, fixture);
  assert.equal(unlocked.result.code, 'SAMPLE_NOT_LOCKED');
  assert.equal(unlocked.calls.download, 0);
});

test('event 自报身份不算：可信上下文未批准即 IDENTITY_NOT_APPROVED，零下载零启动', async () => {
  const r = await run({ wxContext: { OPENID: 'other-openid', ENV } },
    { sampleId: 'short-valid', openid: APPROVED, OPENID: APPROVED, approved: true });
  assert.equal(r.result.code, 'IDENTITY_NOT_APPROVED');
  assert.equal(r.calls.download, 0);
  assert.equal(r.calls.spawn, 0);
});

test('可信环境不一致：ENV_MISMATCH，零下载零启动', async () => {
  const r = await run({ wxContext: { OPENID: APPROVED, ENV: 'other-env' } });
  assert.equal(r.result.code, 'ENV_MISMATCH');
  assert.equal(r.calls.download, 0);
});

// ============ 3. 同一份字节：摘要/长度/临时文件/检测同源 ============

test('内容摘要不符：CONTENT_HASH_MISMATCH 且零临时文件、零启动', async () => {
  const r = await run({ bytes: Buffer.from('different-bytes') });
  assert.equal(r.result.code, 'CONTENT_HASH_MISMATCH');
  assert.equal(r.calls.prepareTemp, 0);
  assert.equal(r.calls.spawn, 0);
});

test('下载后字节超限：BYTES_TOO_LARGE 且零启动', async () => {
  const r = await run({ bytes: Buffer.alloc(realConfig.limits.maxSampleBytes + 1) });
  assert.equal(r.result.code, 'BYTES_TOO_LARGE');
  assert.equal(r.calls.spawn, 0);
});

test('downloadFile 未返回 Buffer 或下载抛错：DOWNLOAD_INVALID / DOWNLOAD_FAILED，不重试', async () => {
  const notBuffer = await run({ bytes: { fileContent: 'x' } });
  assert.equal(notBuffer.result.code, 'DOWNLOAD_INVALID');
  const failed = await run({ downloadThrow: true });
  assert.equal(failed.result.code, 'DOWNLOAD_FAILED');
  assert.equal(failed.calls.download, 1, '异常停止不重试');
  assert.equal(failed.calls.spawn, 0);
});

test('合法单次：下载/摘要/临时文件/检测同一份字节，固定非 shell 参数、stdin 关闭、清理后成功', async () => {
  const r = await run({ stdoutChunks: [probeJson('12.5')] });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.code, 'OK');
  assert.equal(r.calls.download, 1, '单次下载、不重试');
  assert.equal(r.calls.spawn, 1, '单次检测、不降级调用另一程序');
  assert.deepEqual(r.calls.fileIDs, ['synthetic-fileID-short-valid'], '只下载预先批准的 fileID');
  assert.strictEqual(r.calls.prepared[0], SAMPLE_BYTES, '临时文件使用下载的同一份字节对象');
  assert.equal(r.result.sha256, SAMPLE_SHA, '摘要来自同一份字节');
  assert.equal(r.result.bytes, SAMPLE_BYTES.length);
  const spawn = r.calls.spawnArgs[0];
  assert.equal(spawn.command, '/synthetic/ffprobe');
  assert.deepEqual(spawn.args.slice(0, -1), [...realConfig.probeArgs], '固定参数数组');
  assert.equal(spawn.args[spawn.args.length - 1], TEMP_FILE, '唯一本地临时文件');
  assert.equal(spawn.options.shell, false, '非 shell');
  assert.equal(spawn.options.stdio[0], 'ignore', '关闭标准输入');
  assert.equal(r.children[0].stdinEnded, true);
  assert.equal(r.calls.cleanup, 1, 'finally/成功后清理一次');
  assert.equal(r.result.durationSeconds, 12.5);
  assert.equal(r.result.videoStreams, 1);
  assert.equal(r.result.format, 'mov,mp4,m4a,3gp,3g2,mj2');
});

// 原断言曾同时带 stderr 且期待成功，属错误期待（R1：stderr 非空必须拒绝）。
// 白名单改由「无错误输出」的合法单次验证；另立 PROBE_STDERR 反例覆盖拒绝与不回显。
test('输出白名单：不含环境变量/凭据/签名链接/fileID/临时路径/文件正文/原始 stdout', async () => {
  const r = await run({ stdoutChunks: [probeJson('5')] });
  const text = JSON.stringify(r.result);
  for (const forbidden of [ENV, APPROVED, 'synthetic-fileID', TEMP_FILE, TEMP_DIR,
    'synthetic-stderr-must-not-leak', 'fileID', 'tempFile', 'event', 'context']) {
    assert.ok(!text.includes(forbidden), '不得回显：' + forbidden);
  }
  assert.deepEqual(Object.keys(r.result).sort(),
    ['bytes', 'code', 'durationSeconds', 'facts', 'format', 'ok', 'result', 'sampleId',
      'sha256', 'toolDigest', 'toolVersion', 'videoStreams'].sort());
  // R1-b：facts 只含固定白名单字段，均为布尔/整数/枚举/摘要，不含敏感正文。
  assert.deepEqual(Object.keys(r.result.facts).sort(), [...realPolicy.FACT_KEYS].sort());
  assert.equal(r.result.facts.attempted, true);
  assert.equal(r.result.facts.spawned, true);
  assert.equal(r.result.facts.closed, true);
  assert.equal(r.result.facts.cleanup, 'CONFIRMED');
  assert.equal(r.result.facts.binaryVerifiedSha256, BINARY_SHA);
});

// ============ 4. FFprobe 输出严格校验（真实 policy，经真实 handler） ============

const OUTPUT_CASES = [
  { name: '60 秒边界放行', raw: probeJson('60'), code: 'OK' },
  { name: '超过 60 秒拒绝', raw: probeJson('60.5'), code: 'DURATION_EXCEEDS_60S' },
  { name: '60.0001 秒不向下取整', raw: probeJson('60.0001'), code: 'DURATION_EXCEEDS_60S' },
  { name: '无视频流', raw: probeJson('5', { noVideo: true }), code: 'NO_VIDEO_STREAM' },
  { name: '缺容器时长', raw: probeJson('5', { noFormatDuration: true }), code: 'DURATION_INVALID' },
  { name: '非有限时长 N/A', raw: probeJson('N/A'), code: 'DURATION_INVALID' },
  { name: '非有限时长 Infinity', raw: '{"streams":[{"codec_type":"video","duration":1e999}],"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","duration":1e999}}', code: 'DURATION_INVALID' },
  { name: '负时长', raw: probeJson('-1'), code: 'DURATION_INVALID' },
  { name: '容器/流时长矛盾', raw: probeJson('5', { streamDuration: '6' }), code: 'DURATION_CONFLICT' },
  { name: '非法 JSON', raw: 'not-a-json', code: 'PROBE_OUTPUT_INVALID_JSON' },
  { name: '容器格式不在白名单', raw: '{"streams":[{"codec_type":"video","duration":"5"}],"format":{"format_name":"matroska","duration":"5"}}', code: 'FORMAT_NOT_ALLOWED' },
  { name: '输出为空', raw: '', code: 'PROBE_OUTPUT_EMPTY' }
];

for (const c of OUTPUT_CASES) {
  test('输出校验 · ' + c.name + ' → ' + c.code, async () => {
    const r = await run({ stdoutChunks: [c.raw] });
    assert.equal(r.result.code, c.code, JSON.stringify(r.result));
    assert.equal(r.result.ok, c.code === 'OK');
  });
}

test('parseDuration 纯策略：数字/纯数字字符串接受，NaN/Infinity/空/负数/0 拒绝', () => {
  assert.equal(realPolicy.parseDuration(12.5), 12.5);
  assert.equal(realPolicy.parseDuration('60'), 60);
  assert.equal(realPolicy.parseDuration('60.0001'), 60.0001);
  for (const bad of [NaN, Infinity, -Infinity, -1, 0, 'N/A', '', null, undefined,
    {}, '1e3', '5s', true]) {
    assert.equal(realPolicy.parseDuration(bad), null, '应拒绝：' + String(bad));
  }
});

test('checkEntry 组合入口：两阶段顺序与真实 main 一致（禁用优先于身份，样本锁定后才授权）', () => {
  const unlocked = { config: realConfig, manifest: realManifest, candidate: realCandidate };
  assert.equal(realPolicy.checkEntry({ ...unlocked, event: { sampleId: 'short-valid' },
    wxContext: { OPENID: APPROVED, ENV } }).code, 'ENTRY_DISABLED');
  const fixture = lockedFixture();
  assert.equal(realPolicy.preflight({ ...fixture, event: {} }).code, 'SAMPLE_NOT_APPROVED');
  assert.equal(realPolicy.checkEntry({ ...fixture, event: { sampleId: 'short-valid' },
    wxContext: { OPENID: 'other', ENV } }).code, 'IDENTITY_NOT_APPROVED');
  const ok = realPolicy.checkEntry({ ...fixture, event: { sampleId: 'short-valid' },
    wxContext: { OPENID: APPROVED, ENV } });
  assert.equal(ok.ok, true);
  assert.equal(ok.sample.sampleId, 'short-valid');
});

// ============ 5. 进程边界：失败即停、不重试、清理确认 ============

const PROCESS_CASES = [
  { name: '启动失败', behavior: { spawnThrow: true }, code: 'PROBE_SPAWN_FAILED' },
  { name: '进程 error', behavior: { probeError: true }, code: 'PROBE_SPAWN_FAILED' },
  { name: '超过 10 秒', behavior: { timeout: true }, code: 'PROBE_TIMEOUT' },
  { name: 'stdout+stderr 超 64 KiB', behavior: { stdoutChunks: [Buffer.alloc(64 * 1024 + 1)] }, code: 'PROBE_OUTPUT_TOO_LARGE' },
  { name: '退出码非 0', behavior: { exitCode: 1, stdoutChunks: [probeJson('5')] }, code: 'PROBE_EXIT_UNKNOWN' },
  { name: '被信号终止', behavior: { exitSignal: 'SIGKILL', stdoutChunks: [probeJson('5')] }, code: 'PROBE_EXIT_UNKNOWN' },
  { name: '临时文件写入失败', behavior: { tempThrow: true }, code: 'TEMP_WRITE_FAILED' },
  { name: '清理失败不得成功', behavior: { stdoutChunks: [probeJson('5')], cleanupFails: true }, code: 'CLEANUP_FAILED' }
];

for (const c of PROCESS_CASES) {
  test('进程边界 · ' + c.name + ' → ' + c.code, async () => {
    const r = await run(c.behavior);
    assert.equal(r.result.code, c.code, JSON.stringify(r.result));
    assert.equal(r.result.ok, false);
    assert.equal(r.calls.spawn <= 1, true, '不重试、不降级');
    assert.equal(r.calls.download, 1);
  });
}

test('超时与输出超限都调用 kill（真实 runProbeOnce 逻辑）', async () => {
  const timeout = await run({ timeout: true });
  assert.equal(timeout.result.code, 'PROBE_TIMEOUT');
  assert.equal(timeout.children[0].killed, true);
  const large = await run({ stdoutChunks: [Buffer.alloc(64 * 1024 + 1)] });
  assert.equal(large.result.code, 'PROBE_OUTPUT_TOO_LARGE');
  assert.equal(large.children[0].killed, true);
});

// ============ 6. 源码观察：默认关闭、锁定为空、无伪造依赖 ============

test('源码观察：默认关闭、清单未锁定、兼容结论 NOT_VERIFIED、固定 tag 非 latest', () => {
  assert.equal(realConfig.enabled, false);
  assert.equal(realConfig.probeBinaryLocked, false);
  assert.equal(realConfig.probeBinarySha256, '');
  assert.equal(realConfig.envId, '');
  assert.deepEqual(realConfig.approvedOpenids, []);
  assert.equal(realManifest.allLocked, false);
  assert.equal(realManifest.plan.maxSamples, 4);
  assert.ok(realManifest.plan.maxBytesPerSample <= 20 * 1024 * 1024);
  for (const row of Object.values(realManifest.samples)) {
    assert.equal(row.fileID, '', '不得填示例 fileID 冒充已锁定');
    assert.equal(row.sha256, '', '不得填示例摘要冒充已锁定');
    assert.equal(row.locked, false);
    assert.equal(row.expectedDurationSeconds, null, '预期时长须独立依据，不用待测工具自证');
  }
  assert.equal(realCandidate.runtimeCompatibility.verdict, 'NOT_VERIFIED');
  assert.equal(realCandidate.releasePolicy.noLatestBinding, true);
  assert.ok(/^autobuild-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(realCandidate.releaseTag));
  assert.equal(realCandidate.publishedSha256VerifiedLocally, false);
  assert.equal(realCandidate.actualDownloadSha256, '');
  assert.equal(realCandidate.actualBinarySha256, '');
});

test('源码观察：入口无 shell/exec、无 HTTP/定时/部署脚本、依赖不跨目录 require', () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.ok(!src.includes('shell: true'));
  assert.ok(!/child_process\)\.(exec|execSync|spawnSync)/.test(src));
  assert.ok(!/createServer|http\.request|setInterval|cron/.test(src));
  for (const rel of ['./config', './manifest', './candidate', './policy']) {
    assert.ok(src.includes("require('" + rel + "')"), '应为同目录相对引用：' + rel);
    assert.ok(fs.existsSync(path.join(ROOT, rel + '.js')));
  }
  assert.ok(!/\.\.\//.test(src), '不得跨目录 require');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['wx-server-sdk'], '3.0.1');
  assert.ok(!pkg.scripts, '不得携带部署/构建脚本');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('未验证'));
  assert.ok(readme.includes('阻断'));
  assert.ok(readme.includes('本地实测'));
});

// ============ 7. R1：有界关闭、输出限额与失败事实（真实 runProbeOnce） ============

function startProbe(behavior = {}) {
  const { deps, calls, children, timers } = makeDeps(behavior);
  const p = realIndex._internals.runProbeOnce({
    deps, cfg: lockedFixture().config, tempFile: TEMP_FILE,
    binaryFacts: { expectedSha256: BINARY_SHA, binarySha256: BINARY_SHA }
  });
  return { p, deps, calls, children, timers };
}

test('R1 普通成功：attempted/spawned/closed 与 exit/signal 齐全，kill 未请求、退出未知为假', async () => {
  const s = startProbe({ stdoutChunks: [probeJson('5')] });
  const probe = await s.p;
  assert.equal(probe.ok, true);
  assert.equal(probe.code, undefined);
  const l = probe.lifecycle;
  assert.equal(l.attempted, true);
  assert.equal(l.spawned, true);
  assert.equal(l.closed, true);
  assert.equal(l.closeUnknown, false);
  assert.equal(l.killRequested, false);
  assert.equal(l.killAccepted, null);
  assert.equal(l.exit, 0);
  assert.equal(l.signal, null);
  assert.equal(l.stdoutBytes, Buffer.byteLength(probeJson('5')));
  assert.equal(l.stderrBytes, 0);
  assert.equal(l.binaryVerifiedSha256, BINARY_SHA, '实际已验摘要与预期分列');
});

test('R1 close 不来：kill 返回 false 也不当退出证明，2 秒有界等待后报告退出未知', async () => {
  const s = start({ timeout: true, noCloseAfterKill: true, killReturns: false });
  await tick(); // 让 spawn 的 setImmediate 触发主超时
  assert.equal(s.children[0].killed, true, '仍请求一次终止');
  assert.equal(s.timers.length, 2, '主超时 + 有界 close 等待');
  s.timers[1]();
  const result = await s.promise;
  assert.equal(result.code, 'PROBE_TIMEOUT', '保留最早失败');
  assert.equal(result.ok, false);
  assert.equal(result.closeUnknown, true);
  assert.equal(result.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN', '不声称清理成功');
  assert.equal(s.calls.cleanup, 0, '未确认关闭不删除正在使用的临时文件');
});

test('R1 kill 抛错：生命周期记录 killAccepted=false，退出未知、零清理', async () => {
  const s = startProbe({ timeout: true, noCloseAfterKill: true, killThrows: true });
  await tick();
  s.timers[1]();
  const probe = await s.p;
  assert.equal(probe.code, 'PROBE_TIMEOUT');
  assert.equal(probe.lifecycle.killRequested, true);
  assert.equal(probe.lifecycle.killAccepted, false);
  assert.equal(probe.lifecycle.closed, false);
  assert.equal(probe.lifecycle.closeUnknown, true);
});

test('R1 失败后迟到 data/close 不改变已冻结结果，也不再转换输出', async () => {
  const s = startProbe({ stdoutChunks: [probeJson('5')] });
  const probe = await s.p;
  assert.equal(probe.ok, true);
  let conversions = 0;
  const late = Buffer.from('late');
  late.toString = () => { conversions += 1; return 'late'; };
  s.children[0].stdout.emit('data', late);
  s.children[0].emit('close', 1, 'SIGKILL');
  assert.equal(conversions, 0, '失败/结束后不再做字符串转换');
  assert.equal(probe.lifecycle.closed, true);
  assert.equal(probe.lifecycle.exit, 0, '迟到 close 不改写退出事实');
});

test('R1 stderr 非空即拒绝，不与合法 JSON 拼合判成功且不回显 stderr', async () => {
  const r = await run({ stdoutChunks: [probeJson('5')],
    stderrChunks: ['synthetic-stderr-must-not-leak'] });
  assert.equal(r.result.code, 'PROBE_STDERR');
  assert.equal(r.result.ok, false);
  assert.ok(!JSON.stringify(r.result).includes('synthetic-stderr-must-not-leak'));
  assert.equal(r.calls.cleanup, 1, '退出已确认后执行一次自有资源清理');
  assert.equal(r.result.cleanup, 'CONFIRMED');
});

test('R1 非 Buffer 输出与输出超限：先验证类型/剩余上限，不累积超限字节', async () => {
  const s = startProbe({});
  await tick(); // 让替身完成一次空输出 close
  const s2 = startProbe({ stdoutChunks: [Buffer.alloc(64 * 1024 + 1)] });
  const probe2 = await s2.p;
  assert.equal(probe2.code, 'PROBE_OUTPUT_TOO_LARGE');
  assert.equal(probe2.lifecycle.stdoutBytes, 0, '超限字节未保留');
  assert.equal(probe2.lifecycle.stderrBytes, 0);

  const s3 = startProbe({ noCloseInSpawn: true, noCloseAfterKill: true });
  await tick();
  s3.children[0].stdout.emit('data', 'not-a-buffer');
  await tick();
  s3.timers[1]();
  const probe3 = await s3.p;
  assert.equal(probe3.code, 'PROBE_OUTPUT_TYPE');
});

// R1-a：修正旧错误期待「缺流=未产生有效子进程可清理」。已返回子进程对象即须
// 记录归属、单次终止、订阅 close 并有界确认；关闭未知时零清理。
test('R1-a 缺流仍承担子进程归属：缺 stdout/stderr × 随后关闭/始终不关闭（完整入口）', async () => {
  for (const missing of ['stdout', 'stderr']) {
    for (const closes of [true, false]) {
      const behavior = { [missing === 'stdout' ? 'missingStdout' : 'missingStderr']: true };
      if (!closes) { behavior.noCloseAfterKill = true; behavior.noCloseInSpawn = true; }
      const p = start(behavior);
      await tick(); await tick();
      if (!closes) {
        // 缺流时主超时尚未注册，唯一计时器是终止后的有界 close 等待。
        assert.ok(p.timers.length >= 1, '有界 close 等待计时器');
        p.timers[p.timers.length - 1]();
      }
      const result = await p.promise;
      assert.equal(result.code, 'PROBE_SPAWN_FAILED', missing + '/' + closes);
      assert.equal(p.calls.spawn, 1, '启动一次');
      assert.equal(p.children[0].killCalls, 1, '只请求一次终止');
      assert.equal(p.children[0].listenerCount('close'), 1, 'close 订阅一次');
      assert.equal(result.facts.spawned, true, '已返回子进程对象');
      assert.equal(result.facts.killRequested, true);
      assert.equal(result.facts.closed, closes);
      assert.equal(result.facts.closeUnknown, !closes);
      assert.equal(result.facts.cleanup, closes ? 'CONFIRMED' : 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
      assert.equal(p.calls.cleanup, closes ? 1 : 0,
        closes ? '确认关闭后清理一次' : '关闭未知不删除可能在用的临时输入');
      assert.equal(result.closeUnknown, closes ? undefined : true);
    }
  }
});

test('R1-a spawn 同步抛错＝未返回子进程：零终止、退出未知为假、可清理', async () => {
  const r = await run({ spawnThrow: true });
  assert.equal(r.result.code, 'PROBE_SPAWN_FAILED');
  assert.equal(r.result.facts.spawned, false);
  assert.equal(r.result.facts.killRequested, false);
  assert.equal(r.result.facts.closeUnknown, false);
  assert.equal(r.result.facts.cleanup, 'CONFIRMED');
  assert.equal(r.calls.spawn, 1);
});

test('R1 订阅异常也进入适用收尾，不把坏句柄当成功', async () => {
  const s = startProbe({ subscribeThrows: true });
  const probe = await s.p;
  assert.equal(probe.code, 'PROBE_STREAM_SUBSCRIBE_FAILED');
  assert.equal(probe.lifecycle.killRequested, true);
  assert.equal(probe.lifecycle.closed, true);
});

// ============ 8. R2：实际二进制绑定、固定参数与输入限制 ============

const BINARY_CASES = [
  { name: '读取失败', behavior: { binaryReadFails: true }, code: 'BINARY_READ_FAILED' },
  { name: '非普通文件/符号链接', behavior: { binaryShapeInvalid: true }, code: 'BINARY_SHAPE_INVALID' },
  { name: '实际大小不符', behavior: { binaryBytes: Buffer.alloc(10) }, code: 'BINARY_SIZE_MISMATCH' },
  { name: '实际 SHA-256 不符', behavior: { binaryBytes: BINARY_WRONG_DIGEST_BYTES }, code: 'BINARY_DIGEST_MISMATCH' }
];

for (const c of BINARY_CASES) {
  test('R2 启动前二进制核对 · ' + c.name + ' → ' + c.code + '，零下载零启动', async () => {
    const r = await run(c.behavior);
    assert.equal(r.result.code, c.code, JSON.stringify(r.result));
    assert.equal(r.calls.readBinary, 1);
    assert.equal(r.calls.download, 0, '二进制不符先于下载');
    assert.equal(r.calls.spawn, 0, '零启动');
    assert.equal(r.calls.prepareTemp, 0);
  });
}

test('R2 成功回显实际已验摘要，不是配置声称值；verifyBinary 分列预期/实际', async () => {
  const r = await run({ stdoutChunks: [probeJson('5')] });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.toolDigest, BINARY_SHA);
  const policy = realIndex._internals.policy;
  const verified = policy.verifyBinary({ config: lockedFixture().config,
    read: { ok: true, isRegularFile: true, isSymbolicLink: false,
      size: BINARY_BYTES.length, bytes: BINARY_BYTES, closed: true }, crypto });
  assert.equal(verified.ok, true);
  assert.equal(verified.verified, true);
  assert.equal(verified.binaryClosed, true);
  assert.equal(verified.expectedSha256, BINARY_SHA);
  assert.equal(verified.binarySha256, BINARY_SHA, '实际计算值');
  assert.equal(verified.binarySize, BINARY_BYTES.length);
});

test('R2 不信任 event 自报命令/路径/摘要/身份，固定服务端参数与最小环境', async () => {
  const fixture = lockedFixture();
  const r = await run({ stdoutChunks: [probeJson('5')] },
    { sampleId: 'short-valid', openid: APPROVED, OPENID: APPROVED,
      probeBinaryPath: 'cloud://evil/ffprobe', probeBinarySha256: 'evil-digest',
      fileID: 'cloud://evil', url: 'https://evil', cmd: 'rm -rf' }, fixture);
  assert.equal(r.result.ok, true);
  assert.equal(r.calls.binaryPaths[0], fixture.config.probeBinaryPath);
  assert.deepEqual(r.calls.fileIDs, ['synthetic-fileID-short-valid']);
  const args = r.calls.spawnArgs[0].args;
  assert.equal(args[args.length - 1], TEMP_FILE, '唯一服务端临时路径');
  assert.ok(args.includes('-protocol_whitelist') && args.includes('file'));
  assert.ok(args.includes('-format_whitelist'));
  assert.ok(args.includes('-show_entries'));
  assert.ok(args.some(a => a.includes('format=format_name,duration')));
  const options = r.calls.spawnArgs[0].options;
  assert.equal(options.shell, false);
  assert.equal(options.stdio[0], 'ignore');
  assert.deepEqual(Object.keys(options.env).sort(), ['LANG', 'LC_ALL'], '不继承平台凭据');
  assert.ok(!JSON.stringify(options).includes('TCB_ENV') &&
    !JSON.stringify(options).includes('SECRET'));
});

// ============ 9. R3：部分创建/清理失败保留所有权与真实收尾事实 ============

function vmIndex(fakeFs) {
  const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  const exportsObject = {};
  vm.runInNewContext(source, { exports: exportsObject, Buffer, setTimeout, clearTimeout,
    require: name => {
      if (name === 'fs') return fakeFs;
      if (name === 'os') return { tmpdir: () => '/synthetic' };
      if (name === 'path') return path.posix;
      if (name.startsWith('./')) return require(path.join(ROOT, name));
      throw new Error('Unexpected dependency: ' + name);
    } }, { filename: 'media-probe-check-index.js' });
  return exportsObject;
}

test('R3 真实默认 prepareTemp：mkdtemp 成功/write 失败，部分资源被清理且保留所有权事实', async () => {
  const ledger = { made: 0, write: 0, unlink: 0, rmdir: 0 };
  const fakeFs = {
    mkdtempSync: () => { ledger.made += 1; return '/synthetic/created-dir'; },
    writeFileSync: () => { ledger.write += 1; throw new Error('synthetic partial write failure'); },
    unlinkSync: () => { ledger.unlink += 1; },
    rmdirSync: () => { ledger.rmdir += 1; }
  };
  const vmExports = vmIndex(fakeFs);
  const fixture = lockedFixture();
  const { deps, calls } = makeDeps();
  deps.prepareTemp = vmExports._internals.defaultDeps().prepareTemp;
  const handler = realIndex.createHandler({ ...fixture, deps });
  const result = await handler({ sampleId: 'short-valid' });
  assert.equal(result.code, 'TEMP_WRITE_FAILED');
  assert.equal(result.cleanup, 'PARTIAL_CONFIRMED', '部分清理事实分列保留');
  assert.equal(ledger.made, 1);
  assert.equal(ledger.write, 1);
  assert.equal(ledger.unlink, 1, '已创建的固定文件被清理');
  assert.equal(ledger.rmdir, 1, '已创建的固定目录被清理');
  assert.equal(calls.spawn, 0, '写失败零启动');
  assert.equal(calls.download, 1);
});

test('R3 真实默认 cleanup：unlink/rmdir 失败返回 false，不报告成功', async () => {
  const fakeFs = {
    unlinkSync: () => { throw new Error('synthetic unlink failure'); },
    rmdirSync: () => {}
  };
  const vmExports = vmIndex(fakeFs);
  const fixture = lockedFixture();
  const { deps } = makeDeps();
  deps.cleanup = vmExports._internals.defaultDeps().cleanup;
  const handler = realIndex.createHandler({ ...fixture, deps });
  const result = await handler({ sampleId: 'short-valid' });
  // 替身 spawn 无输出 → PROBE_OUTPUT_EMPTY 为最早失败；清理仍为未确认。
  assert.equal(result.ok, false);
  assert.equal(result.cleanup, 'UNCONFIRMED');
});

test('R3 失败路径清理返回 false/抛错：保留原失败并分列清理未确认', async () => {
  for (const behavior of [{ timeout: true, cleanupFails: true },
    { timeout: true, cleanupThrows: true }]) {
    const r = await run(behavior);
    assert.equal(r.result.code, 'PROBE_TIMEOUT', '原失败不被清理事实覆盖');
    assert.equal(r.result.cleanup, 'UNCONFIRMED');
    assert.equal(r.calls.cleanup, 1, '自有资源清理执行一次');
  }
});

// ============ 10. 源码观察：固定参数、真实版本事实、四样本计划与缺项 ============

test('源码观察：关闭配置、2 秒有界等待、解析前输入限制、真实版本启动事实', () => {
  assert.equal(realConfig.enabled, false);
  assert.equal(realConfig.probeBinaryLocked, false);
  assert.equal(realConfig.probeBinaryExpectedSize, 0);
  assert.equal(realConfig.limits.closeWaitMs, 2000);
  assert.equal(realConfig.limits.probeTimeoutMs, 10000);
  assert.equal(realConfig.limits.maxProbeOutputBytes, 64 * 1024);
  assert.ok(realConfig.probeArgs.includes('-protocol_whitelist'));
  assert.ok(realConfig.probeArgs.includes('-format_whitelist'));
  assert.equal(realCandidate.verifiedBinary.size, 140345192);
  assert.equal(realCandidate.verifiedBinary.sha256,
    'c6263f3e442ab83cbf0acbbae0d6c8e9cebde8cbcc6ee212fc70506d2378e889');
  assert.equal(realCandidate.verifiedBinary.verdict, 'VERSION_START_VERIFIED_MEDIA_UNVERIFIED');
  assert.equal(realCandidate.runtimeCompatibility.verdict, 'NOT_VERIFIED', '版本启动不等于全项兼容核实');
  assert.match(realCandidate.inputRestrictionEvidence.movExternalReference, /UNVERIFIED/);
  assert.match(realCandidate.inputRestrictionEvidence.officialPageRetry, /未取得正文/);
  assert.equal(realCandidate.inputRestrictionEvidence.notOsSandbox, true);
});

test('源码观察：四样本计划有具体取得方法与独立预期依据，实际文件字段仍全部未锁定', () => {
  for (const row of Object.values(realManifest.samples)) {
    assert.equal(row.fileID, '');
    assert.equal(row.sha256, '');
    assert.equal(row.locked, false);
    assert.equal(row.expectedDurationSeconds, null);
    assert.ok(row.acquisition && row.acquisition.length > 20, '具体取得方法');
    assert.ok(row.independentBasis && row.independentBasis.length > 20, '独立预期依据');
    assert.ok(row.expectedOutcome);
  }
  assert.equal(realManifest.samples['boundary-60'].acquisition.includes('1800'), true);
  assert.equal(realManifest.samples['over-60'].independentBasis.includes('1801'), true);
  assert.ok(realManifest.plan.executionBoundary.includes('不运行编码器'));
  assert.ok(realManifest.plan.independentBasisPolicy.includes('不用待测 FFprobe'));
});

test('源码观察：README 归并 R1–R3 结论、四样本计划、四分列与剩余阻断', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const marker of ['R1', 'R2', 'R3', '四样本', '源码观察', '替身', '真实版本启动',
    '尚未执行的视频检测', '剩余阻断', '本地收尾待']) {
    assert.ok(readme.includes(marker), 'README 缺少：' + marker);
  }
});

// ============ 11. R1-b：完整 createHandler 出口的固定执行事实 ============

test('R1-b 完整入口成功：最终报告含全部执行事实，未观察字段不补造', async () => {
  const r = await run({ stdoutChunks: [probeJson('12.5')] });
  assert.equal(r.result.ok, true);
  const f = r.result.facts;
  assert.deepEqual(Object.keys(f).sort(), [...realPolicy.FACT_KEYS].sort());
  assert.equal(f.attempted, true);
  assert.equal(f.spawned, true);
  assert.equal(f.closed, true);
  assert.equal(f.closeUnknown, false);
  assert.equal(f.killRequested, false);
  assert.equal(f.killAccepted, null, '未请求终止即未知');
  assert.equal(f.exit, 0);
  assert.equal(f.signal, null);
  assert.equal(f.stdoutBytes, Buffer.byteLength(probeJson('12.5')));
  assert.equal(f.stderrBytes, 0);
  assert.equal(f.cleanup, 'CONFIRMED');
  assert.equal(f.binaryExpectedSha256, BINARY_SHA);
  assert.equal(f.binaryVerifiedSha256, BINARY_SHA);
  assert.equal(f.binarySize, BINARY_BYTES.length);
  assert.equal(f.binaryClosed, true);
  assert.equal(r.result.toolDigest, BINARY_SHA, '成功回显实际已验摘要');
  for (const forbidden of ['path', 'env', 'stderr', 'fileID', 'error', 'tempFile', 'message']) {
    assert.ok(!Object.hasOwn(f, forbidden), 'facts 不得含：' + forbidden);
  }
});

test('R1-b 完整入口失败：超时/kill 抛错/读取失败/清理失败事实如实，未到达保持 null', async () => {
  // ① 超时 + 关闭未知（kill 返回 false）
  const p = start({ timeout: true, noCloseAfterKill: true, killReturns: false });
  await tick(); await tick();
  p.timers[p.timers.length - 1]();
  const t = await p.promise;
  assert.equal(t.code, 'PROBE_TIMEOUT');
  assert.equal(t.facts.attempted, true);
  assert.equal(t.facts.spawned, true);
  assert.equal(t.facts.closed, false);
  assert.equal(t.facts.closeUnknown, true);
  assert.equal(t.facts.killRequested, true);
  assert.equal(t.facts.killAccepted, false);
  assert.equal(t.facts.exit, null);
  assert.equal(t.facts.signal, null);
  assert.equal(t.facts.stdoutBytes, 0);
  assert.equal(t.facts.stderrBytes, 0);
  assert.equal(t.facts.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
  assert.equal(p.calls.cleanup, 0);
  assert.equal(t.facts.binaryVerifiedSha256, BINARY_SHA, '已取得的二进制事实不因进程失败丢失');

  // ② kill 抛错
  const p2 = start({ timeout: true, noCloseAfterKill: true, killThrows: true });
  await tick(); await tick();
  p2.timers[p2.timers.length - 1]();
  const t2 = await p2.promise;
  assert.equal(t2.facts.killRequested, true);
  assert.equal(t2.facts.killAccepted, false);
  assert.equal(t2.facts.closeUnknown, true);

  // ③ 读取失败：进程阶段未到达，相关事实保持 null，零下载零启动
  const readFail = await run({ binaryReadFails: true });
  assert.equal(readFail.result.code, 'BINARY_READ_FAILED');
  const rf = readFail.result.facts;
  assert.deepEqual(Object.keys(rf).sort(), [...realPolicy.FACT_KEYS].sort());
  for (const key of ['attempted', 'spawned', 'closed', 'closeUnknown',
    'killRequested', 'killAccepted', 'exit', 'signal', 'stdoutBytes', 'stderrBytes',
    'cleanup', 'binaryVerifiedSha256', 'binaryClosed', 'binarySize']) {
    assert.equal(rf[key], null, '未到达阶段应保持未知：' + key);
  }
  assert.equal(rf.binaryExpectedSha256, BINARY_SHA);
  assert.equal(readFail.calls.download, 0);
  assert.equal(readFail.calls.prepareTemp, 0);
  assert.equal(readFail.calls.spawn, 0);

  // ④ 清理失败：保留原事实，清理未确认
  const cleanFail = await run({ stdoutChunks: [probeJson('5')], cleanupFails: true });
  assert.equal(cleanFail.result.code, 'CLEANUP_FAILED');
  assert.equal(cleanFail.result.facts.cleanup, 'UNCONFIRMED');
  assert.equal(cleanFail.result.facts.closed, true);
  assert.equal(cleanFail.result.facts.binaryClosed, true);
});

// ============ 12. R2-a：真实默认 readBinary + 底层 fs 替身 ============

function vmReader(fakeFs, bufferImpl = Buffer) {
  const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  const exportsObject = {};
  vm.runInNewContext(source, { exports: exportsObject, Buffer: bufferImpl,
    setTimeout, clearTimeout,
    require: name => {
      if (name === 'fs') return fakeFs;
      if (name === 'crypto') return crypto;
      if (name === 'os') return { tmpdir: () => '/synthetic' };
      if (name === 'path') return path.posix;
      if (name.startsWith('./')) return require(path.join(ROOT, name));
      throw new Error('Unexpected dependency: ' + name);
    } }, { filename: 'media-probe-check-index.js' });
  return exportsObject._internals.defaultDeps().readBinary;
}

function readerFixture({ statSize, readSync, closeThrows = false }) {
  const ledger = { open: 0, close: 0, read: 0, concat: 0, readBytes: 0 };
  const fakeFs = {
    lstatSync: () => ({ size: statSize, isFile: () => true, isSymbolicLink: () => false }),
    openSync: () => { ledger.open += 1; return 71; },
    readSync: (fd, block, off, len) => {
      ledger.read += 1;
      const n = readSync(block, off, len, ledger);
      if (Number.isInteger(n) && n > 0) ledger.readBytes += n;
      return n;
    },
    closeSync: () => {
      ledger.close += 1;
      if (closeThrows) throw new Error('synthetic EIO on close');
    }
  };
  const wrappedBuffer = {
    alloc: (n) => Buffer.alloc(n),
    from: (x) => Buffer.from(x),
    concat: (chunks) => { ledger.concat += 1; return Buffer.concat(chunks); },
    isBuffer: Buffer.isBuffer,
    byteLength: Buffer.byteLength
  };
  return { reader: vmReader(fakeFs, wrappedBuffer), ledger };
}

async function runWithReader(cfgCase, behavior = {}) {
  const { reader, ledger } = readerFixture(cfgCase);
  const { deps, calls } = makeDeps(behavior);
  deps.readBinary = reader;
  const handler = realIndex.createHandler({ ...lockedFixture(), deps });
  const result = await handler({ sampleId: 'short-valid' });
  return { result, calls, ledger };
}

test('R2-a 合法对照：增量哈希、关闭一次、零 Buffer.concat，事实进入最终报告', async () => {
  const bin = BINARY_BYTES;
  const r = await runWithReader({
    statSize: bin.length,
    readSync: (block, off, len, ledger) => {
      const n = Math.min(len, bin.length - ledger.readBytes);
      if (n > 0) bin.copy(block, off, ledger.readBytes, ledger.readBytes + n);
      return n;
    }
  }, { stdoutChunks: [probeJson('5')] });
  assert.equal(r.result.ok, true, JSON.stringify(r.result));
  assert.equal(r.ledger.open, 1);
  assert.equal(r.ledger.close, 1, '关闭只尝试一次');
  assert.equal(r.ledger.concat, 0, '不保存整份 chunks 再拼接');
  assert.equal(r.ledger.readBytes, bin.length);
  assert.equal(r.result.facts.binaryClosed, true);
  assert.equal(r.result.facts.binarySize, bin.length);
  assert.equal(r.result.facts.binaryVerifiedSha256, BINARY_SHA);
  assert.equal(r.result.facts.binaryExpectedSha256, BINARY_SHA);
  assert.equal(r.result.toolDigest, BINARY_SHA);
  assert.equal(r.calls.spawn, 1);
});

test('R2-a 关闭自有 fd 失败：下载/临时目录/启动之前拒绝，关闭只一次', async () => {
  const bin = BINARY_BYTES;
  const r = await runWithReader({
    statSize: bin.length,
    closeThrows: true,
    readSync: (block, off, len, ledger) => {
      const n = Math.min(len, bin.length - ledger.readBytes);
      if (n > 0) bin.copy(block, off, ledger.readBytes, ledger.readBytes + n);
      return n;
    }
  }, { stdoutChunks: [probeJson('5')] });
  assert.equal(r.result.code, 'BINARY_CLOSE_FAILED');
  assert.equal(r.calls.download, 0, '关闭失败在下载之前');
  assert.equal(r.calls.prepareTemp, 0);
  assert.equal(r.calls.spawn, 0);
  assert.equal(r.ledger.close, 1);
  assert.equal(r.result.facts.binaryClosed, false);
  assert.equal(r.result.facts.binaryVerifiedSha256, null, '不得补造已验摘要');
  assert.equal(r.result.facts.attempted, null, '进程阶段未到达');
});

test('R2-a 读取前 stat 大小不符：不打开、不读取、不启动', async () => {
  const r = await runWithReader({
    statSize: BINARY_BYTES.length + 1,
    readSync: () => 0
  }, { stdoutChunks: [probeJson('5')] });
  assert.equal(r.result.code, 'BINARY_SIZE_MISMATCH');
  assert.equal(r.ledger.open, 0);
  assert.equal(r.ledger.read, 0);
  assert.equal(r.ledger.concat, 0);
  assert.equal(r.calls.download, 0);
  assert.equal(r.calls.spawn, 0);
  assert.equal(r.result.facts.binarySize, BINARY_BYTES.length + 1, '实际 stat 大小如实');
  assert.equal(r.result.facts.binaryClosed, null, '未打开 fd 即无关闭事实');
});

test('R2-a 短读与增长：都拒绝且不启动、不拼接整份二进制', async () => {
  const short = await runWithReader({
    statSize: BINARY_BYTES.length,
    readSync: (block, off, len, ledger) => ledger.read === 1 ? 5 : 0
  }, { stdoutChunks: [probeJson('5')] });
  assert.equal(short.result.code, 'BINARY_READ_FAILED');
  assert.equal(short.ledger.readBytes, 5);
  assert.equal(short.ledger.close, 1);
  assert.equal(short.calls.spawn, 0);
  assert.equal(short.result.facts.binarySize, 5, '短读实际大小如实');

  const growth = await runWithReader({
    statSize: BINARY_BYTES.length,
    readSync: (block, off, len) => { block.fill(7, off, off + len); return len; }
  }, { stdoutChunks: [probeJson('5')] });
  assert.equal(growth.result.code, 'BINARY_SIZE_MISMATCH');
  assert.equal(growth.ledger.read, 1, '增长立即停止读取');
  assert.equal(growth.ledger.concat, 0);
  assert.equal(growth.calls.spawn, 0);
  assert.ok(growth.result.facts.binarySize > BINARY_BYTES.length);
});

// ============ 13. 源码观察：事实白名单与流式读取边界 ============

test('源码观察：R1-b 固定事实白名单、R1-a 缺流归属、R2-a 无整份二进制缓存', () => {
  const policySrc = fs.readFileSync(path.join(ROOT, 'policy.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.ok(policySrc.includes('FACT_KEYS') && policySrc.includes('projectFacts'));
  assert.ok(policySrc.includes("'facts'"));
  assert.ok(realPolicy.FACT_KEYS.includes('binaryExpectedSha256'));
  assert.ok(realPolicy.FACT_KEYS.includes('binaryVerifiedSha256'));
  assert.ok(realPolicy.FACT_KEYS.includes('binaryClosed'));
  assert.ok(indexSrc.includes('lifecycle.spawned = true'));
  assert.ok(indexSrc.includes('已返回子进程但缺少输出流'));
  assert.ok(indexSrc.includes('hash.update(block.subarray(0, n))'), '常量内存增量哈希');
  assert.ok(!indexSrc.includes('chunks.push') && !indexSrc.includes('Buffer.concat(chunks)'),
    '不得保存整份 chunks 后再拼接');
  assert.ok(indexSrc.includes("reason: 'BINARY_CLOSE_FAILED'"));
});

test('源码观察：README 归并 R1-a/R1-b/R2-a 结论、四分列与剩余缺项', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const marker of ['R1-a', 'R1-b', 'R2-a', '四分列', '剩余缺项', '本地自测待']) {
    assert.ok(readme.includes(marker), 'README 缺少：' + marker);
  }
});

// ============ 14. R1-c：异步 error 收尾（完整 createHandler 入口） ============

test('R1-c 缺 stdout / 缺 stderr 后异步 error：不逃逸、保留首错、单次终止、未知关闭零清理', async () => {
  for (const missing of ['stdout', 'stderr']) {
    const behavior = { [missing === 'stdout' ? 'missingStdout' : 'missingStderr']: true,
      noCloseAfterKill: true, noCloseInSpawn: true };
    const p = start(behavior);
    await tick(); await tick();
    const child = p.children[0];
    assert.equal(child.listenerCount('error'), 1, '取得子进程后独立注册 error 监听');
    assert.equal(child.listenerCount('close'), 1, 'close 订阅一次');
    // 早退之后投递异步 error：有监听即不逃逸；stop 保留首错且不重复 kill。
    assert.doesNotThrow(() => child.emit('error', new Error('synthetic async error')));
    assert.equal(child.killCalls, 1, '单次终止请求');
    assert.equal(p.timers.length, 1, '只有有界 close 等待计时器');
    p.timers[p.timers.length - 1]();
    const result = await p.promise;
    assert.equal(result.code, 'PROBE_SPAWN_FAILED', '首错不被后续 error 改写');
    assert.equal(result.facts.spawned, true);
    assert.equal(result.facts.killRequested, true);
    assert.equal(result.facts.closeUnknown, true);
    assert.equal(result.facts.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assert.equal(p.calls.cleanup, 0, '关闭未知不清理临时输入');
    assert.equal(result.facts.stdoutBytes, null, '未建立收集保持未知');
    assert.equal(result.facts.stderrBytes, null);
    const frozen = JSON.stringify(result);
    // 结算后晚到 error 同样不逃逸、不改变冻结结果。
    assert.doesNotThrow(() => child.emit('error', new Error('synthetic late error')));
    assert.equal(JSON.stringify(result), frozen);
    assert.equal(child.killCalls, 1);
  }
});

test('R1-c 流订阅失败后异步 error：独立监听已就位、首错保留、关闭确认事实不变', async () => {
  const p = start({ subscribeThrows: true });
  await tick(); await tick();
  const child = p.children[0];
  assert.equal(child.listenerCount('error'), 1, 'error 监听早于流订阅失败');
  assert.doesNotThrow(() => child.emit('error', new Error('synthetic async error')));
  assert.equal(child.killCalls, 1, '不重复终止');
  const result = await p.promise;
  assert.equal(result.code, 'PROBE_STREAM_SUBSCRIBE_FAILED', '保留首错');
  assert.equal(result.facts.killRequested, true);
  assert.equal(result.facts.closed, true);
  assert.equal(result.facts.closeUnknown, false);
  assert.equal(result.facts.stdoutBytes, null, '收集未建立，字节数未知');
  assert.equal(result.facts.stderrBytes, null);
  assert.equal(p.calls.cleanup, 1, '确认关闭后清理一次');
  const frozen = JSON.stringify(result);
  assert.doesNotThrow(() => child.emit('error', new Error('synthetic late error')));
  assert.equal(JSON.stringify(result), frozen, '结算后晚到 error 不改变冻结结果');
});

test('R1-c 正常结算后晚到 error：无逃逸、结果不变、调用次数不增加', async () => {
  const r = await run({ stdoutChunks: [probeJson('5')] });
  assert.equal(r.result.ok, true);
  assert.equal(r.children[0].listenerCount('error'), 1);
  const frozen = JSON.stringify(r.result);
  const before = { kills: r.children[0].killCalls, cleanup: r.calls.cleanup };
  assert.doesNotThrow(() => r.children[0].emit('error', new Error('synthetic late error')));
  assert.equal(JSON.stringify(r.result), frozen);
  assert.equal(r.children[0].killCalls, before.kills);
  assert.equal(r.calls.cleanup, before.cleanup);
});

// ============ 15. R1-d：事实初始化与传递 ============

test('R1-d 受限收集字节口径：未建立收集为 null，建立后无数据为 0，有数据如实累计', async () => {
  // 未建立收集：缺流与订阅失败路径（完整入口最终事实）。
  const missing = await run({ missingStdout: true });
  assert.equal(missing.result.facts.stdoutBytes, null);
  assert.equal(missing.result.facts.stderrBytes, null);
  const subscribed = await run({ subscribeThrows: true });
  assert.equal(subscribed.result.facts.stdoutBytes, null);
  assert.equal(subscribed.result.facts.stderrBytes, null);

  // 建立收集但无任何输出：已知 0（不是 null）。
  const empty = startProbe({});
  const emptyProbe = await empty.p;
  assert.equal(emptyProbe.ok, true);
  assert.equal(emptyProbe.lifecycle.stdoutBytes, 0);
  assert.equal(emptyProbe.lifecycle.stderrBytes, 0);

  // 有输出：如实累计；失败/超限后的输出不补计（沿用上轮断言）。
  const normal = startProbe({ stdoutChunks: [probeJson('5')] });
  const normalProbe = await normal.p;
  assert.equal(normalProbe.lifecycle.stdoutBytes, Buffer.byteLength(probeJson('5')));
  assert.equal(normalProbe.lifecycle.stderrBytes, 0);
  const overflow = startProbe({ stdoutChunks: [Buffer.alloc(64 * 1024 + 1)] });
  const overflowProbe = await overflow.p;
  assert.equal(overflowProbe.code, 'PROBE_OUTPUT_TOO_LARGE');
  assert.equal(overflowProbe.lifecycle.stdoutBytes, 0, '超限字节不补计');
});

test('R1-d 真实默认 prepareTemp 部分失败：PARTIAL_CONFIRMED 进入 facts.cleanup 且与顶层一致', async () => {
  const ledger = { made: 0, write: 0, unlink: 0, rmdir: 0 };
  const fakeFs = {
    mkdtempSync: () => { ledger.made += 1; return '/synthetic/created-dir'; },
    writeFileSync: () => { ledger.write += 1; throw new Error('synthetic partial write failure'); },
    unlinkSync: () => { ledger.unlink += 1; },
    rmdirSync: () => { ledger.rmdir += 1; }
  };
  const vmExports = vmIndex(fakeFs);
  const { deps, calls } = makeDeps();
  deps.prepareTemp = vmExports._internals.defaultDeps().prepareTemp;
  const handler = realIndex.createHandler({ ...lockedFixture(), deps });
  const result = await handler({ sampleId: 'short-valid' });
  assert.equal(result.code, 'TEMP_WRITE_FAILED');
  assert.equal(result.cleanup, 'PARTIAL_CONFIRMED');
  assert.equal(result.facts.cleanup, 'PARTIAL_CONFIRMED', '已知清理事实不丢失');
  assert.equal(result.cleanup, result.facts.cleanup, '顶层与统一 facts 一致');
  assert.equal(ledger.made, 1);
  assert.equal(ledger.write, 1);
  assert.equal(ledger.unlink, 1);
  assert.equal(ledger.rmdir, 1);
  assert.equal(calls.cleanup, 0, 'handler 不重复清理已部分清理的自有资源');
  assert.equal(calls.spawn, 0, '零启动');
  assert.equal(result.facts.attempted, null, '进程阶段未到达');
});

test('R1-d 真实默认 prepareTemp rmdir 失败：PARTIAL_UNCONFIRMED 进入 facts.cleanup', async () => {
  const ledger = { made: 0, write: 0, unlink: 0, rmdir: 0 };
  const fakeFs = {
    mkdtempSync: () => { ledger.made += 1; return '/synthetic/created-dir'; },
    writeFileSync: () => { ledger.write += 1; throw new Error('synthetic partial write failure'); },
    unlinkSync: () => { ledger.unlink += 1; },
    rmdirSync: () => { ledger.rmdir += 1; throw new Error('synthetic rmdir failure'); }
  };
  const vmExports = vmIndex(fakeFs);
  const { deps, calls } = makeDeps();
  deps.prepareTemp = vmExports._internals.defaultDeps().prepareTemp;
  const handler = realIndex.createHandler({ ...lockedFixture(), deps });
  const result = await handler({ sampleId: 'short-valid' });
  assert.equal(result.code, 'TEMP_WRITE_FAILED');
  assert.equal(result.cleanup, 'PARTIAL_UNCONFIRMED');
  assert.equal(result.facts.cleanup, 'PARTIAL_UNCONFIRMED');
  assert.equal(result.cleanup, result.facts.cleanup);
  assert.equal(ledger.unlink, 1);
  assert.equal(ledger.rmdir, 1);
  assert.equal(calls.cleanup, 0);
  assert.equal(calls.spawn, 0);
});

// ============ 16. 源码观察：R1-c / R1-d 定点实现 ============

test('源码观察：error 监听先于缺流早退、字节数初始未知、部分清理事实同步', () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  const errorAt = src.indexOf("child.on('error', onError)");
  const missingAt = src.indexOf('已返回子进程但缺少输出流');
  assert.ok(errorAt > 0 && missingAt > errorAt, '独立 error 监听必须在缺流早退之前注册');
  assert.ok(!src.includes("child.on('error', () => stop('PROBE_SPAWN_FAILED'"),
    '不得在流订阅 try 里重复注册 error');
  assert.ok(src.includes('stdoutBytes: null, stderrBytes: null'));
  assert.ok(src.includes('lifecycle.stdoutBytes = 0'));
  assert.ok(src.includes('facts.cleanup = cleanupFact'));
});

test('源码观察：README 归并 R1-c / R1-d 结论与四类事实', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const marker of ['R1-c', 'R1-d', '源码观察', '替身测试', '沿用真实启动', '尚未执行']) {
    assert.ok(readme.includes(marker), 'README 缺少：' + marker);
  }
});
