// 现场视频检测最小验证——薄 Event 入口。
// 本轮只做本地准备：默认关闭、锁定项留空即拒绝启动；不安装/不执行新二进制、不部署、不调用云端。
//
// 边界（SDK / 文件 / 进程 / 计时器）全部通过 createHandler(deps) 注入，
// 离线测试可用真实 exports.main + 边界替身覆盖，不在测试里另写一份业务算法。
// 真实运行时的依赖契约见 README「API 依据」；wx-server-sdk 3.0.1 本轮未安装，不从跨目录 require。
//
// R1：进程生命周期借鉴已审 docs/证据/CodexFFprobe固定版本启动入口-20261106.cjs 的小型做法
// （不导入、不改写）：失败冻结最早结果 → 最多一次终止请求 → 最多 2 秒有界等待 close；
// kill 成功不等于进程已关闭；未确认关闭时不清理临时文件、不声称收尾成功。
// R2：启动前用原生 fs/crypto 读取实际可执行文件核对普通文件/大小/SHA-256；配置字符串不算验证。
// R3：临时目录取得时即记录本次所有权；部分写入失败也清理已创建部分；清理事实分列、失败不丢弃。

const config = require('./config');
const manifest = require('./manifest');
const candidate = require('./candidate');
const policy = require('./policy');

const { fail, pass, preflight, authorize, verifyBytes, verifyBinary, buildProbeArgs,
  verifyProbeOutput, safeResponse } = policy;

// 默认边界只持有函数引用，不装载 SDK、不下载、不建目录、不启动进程。
function defaultDeps() {
  return {
    crypto: () => require('crypto'),
    loadCloud: () => {
      const cloud = require('wx-server-sdk'); // 惰性：禁用/未锁定分支绝不执行到这里
      cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
      return cloud;
    },
    getWXContext: cloud => cloud.getWXContext(),
    // 官方契约：cloud.downloadFile({ fileID }) → { fileContent: Buffer, statusCode }
    download: async (cloud, fileID) => {
      const result = await cloud.downloadFile({ fileID });
      return result && result.fileContent;
    },
    // R2-a：读取前先核对普通文件与实际 stat 大小；用有界分块增量 SHA-256，
    // 不保存整份二进制、不做 Buffer.concat；检测短读/增长/大小不符；
    // 自有 fd 只关闭一次，关闭失败必须在下载/临时目录/启动之前形成失败，不吞异常。
    readBinary: (binaryPath, expectedSize, cryptoImpl) => {
      const fs = require('fs');
      const c = cryptoImpl || require('crypto');
      const expected = Number.isInteger(expectedSize) && expectedSize > 0 ? expectedSize : null;
      const st = fs.lstatSync(binaryPath);
      const isRegularFile = typeof st.isFile === 'function' && st.isFile() === true;
      const isSymbolicLink = typeof st.isSymbolicLink === 'function' && st.isSymbolicLink() === true;
      if (!isRegularFile || isSymbolicLink) {
        return { ok: false, reason: 'BINARY_SHAPE_INVALID', isRegularFile, isSymbolicLink,
          size: null, sha256: null, closed: null };
      }
      const statSize = st.size;
      if (expected === null || !Number.isInteger(statSize) || statSize !== expected) {
        return { ok: false, reason: 'BINARY_SIZE_MISMATCH', isRegularFile, isSymbolicLink,
          size: statSize, sha256: null, closed: null };
      }
      let fd;
      try { fd = fs.openSync(binaryPath, 'r'); }
      catch (error) {
        return { ok: false, reason: 'BINARY_READ_FAILED', isRegularFile, isSymbolicLink,
          size: statSize, sha256: null, closed: null };
      }
      let result = null;
      try {
        const hash = c.createHash('sha256');
        const block = Buffer.alloc(131072);
        let total = 0;
        for (;;) {
          const n = fs.readSync(fd, block, 0, block.length, null);
          if (n === 0) break;
          if (!Number.isInteger(n) || n < 0 || n > block.length) {
            result = { ok: false, reason: 'BINARY_READ_FAILED', size: total,
              sha256: null, closed: null };
            break;
          }
          total += n;
          if (total > expected) { // 增长：立即停止，不继续读入
            result = { ok: false, reason: 'BINARY_SIZE_MISMATCH', size: total,
              sha256: null, closed: null };
            break;
          }
          hash.update(block.subarray(0, n)); // 常量内存增量哈希
        }
        if (!result) {
          result = total !== expected
            ? { ok: false, reason: 'BINARY_READ_FAILED', size: total,
              sha256: null, closed: null } // 短读
            : { ok: true, isRegularFile, isSymbolicLink, size: total,
              sha256: hash.digest('hex'), closed: null };
        }
      } catch (error) {
        result = { ok: false, reason: 'BINARY_READ_FAILED', size: null,
          sha256: null, closed: null };
      } finally {
        // 关闭只尝试一次；失败直接把本次结果改成失败，不能当作已关闭继续启动。
        try { fs.closeSync(fd); result.closed = true; }
        catch (error) {
          result = { ok: false, reason: 'BINARY_CLOSE_FAILED',
            size: result ? result.size : null, sha256: null, closed: false };
        }
      }
      return result;
    },
    // R3：临时目录取得时即登记本次所有权；写文件失败也清理本次已创建的固定文件/目录。
    // 只处理本次生成的路径，不递归清理共享目录；清理事实附在抛出的错误上，不丢失。
    prepareTemp: (bytes) => {
      const fs = require('fs');
      const os = require('os');
      const path = require('path');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-probe-check-'));
      const file = path.join(dir, 'sample.bin');
      const owned = { tempDir: dir, tempFile: file, owned: true };
      try {
        fs.writeFileSync(file, bytes);
      } catch (error) {
        let fileRemoved = false;
        let dirRemoved = false;
        try { fs.unlinkSync(file); fileRemoved = true; } catch (cleanupError) { /* 记录未确认 */ }
        try { fs.rmdirSync(dir); dirRemoved = true; } catch (cleanupError) { /* 记录未确认 */ }
        const wrapped = new Error('TEMP_WRITE_FAILED');
        wrapped.owned = owned;
        wrapped.cleanupFacts = fileRemoved && dirRemoved ? 'PARTIAL_CONFIRMED' : 'PARTIAL_UNCONFIRMED';
        throw wrapped;
      }
      return owned;
    },
    cleanup: (tempDir, tempFile) => {
      const fs = require('fs');
      try {
        fs.unlinkSync(tempFile);
        fs.rmdirSync(tempDir);
        return true;
      } catch (error) { return false; }
    },
    spawn: (command, args, options) => require('child_process').spawn(command, args, options),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (timer) => clearTimeout(timer)
  };
}

// 单次检测：固定非 shell 参数、关闭 stdin、最小子进程环境、10 秒检测超时、
// 最多一次终止请求、最多 2 秒有界等待 close、stdout+stderr 合计 64 KiB。
// 异常即停，不重试、不降级调用另一程序；退出状态无法确认不得报告成功。
function runProbeOnce({ deps, cfg, tempFile, binaryFacts }) {
  const args = buildProbeArgs(cfg, tempFile);
  if (!args) return Promise.resolve(fail('PROBE_ARGS_INVALID', '临时文件路径非法，停止。'));

  const lifecycle = {
    attempted: false, spawned: false, closed: false, closeUnknown: false,
    killRequested: false, killAccepted: null, exit: null, signal: null,
    // R1-d：只在两条流的收集均已建立后才记为已知 0；未建立收集保持 null。
    // 口径为 64 KiB 限额内实际保留的有效收集字节，不统计失败/超限后的输出。
    stdoutBytes: null, stderrBytes: null,
    binaryExpectedSha256: binaryFacts ? binaryFacts.expectedSha256 : '',
    binaryVerifiedSha256: binaryFacts ? binaryFacts.binarySha256 : ''
  };

  return new Promise(resolve => {
    let child;
    let settled = false;
    let stdoutChunks = [];
    let totalBytes = 0;
    let timer = null;
    let reapTimer = null;
    let outcome = null;

    const finish = (row) => {
      if (settled) return;
      settled = true;
      if (timer !== null) deps.clearTimeout(timer);
      if (reapTimer !== null) deps.clearTimeout(reapTimer);
      stdoutChunks = [];
      lifecycle.closeUnknown = lifecycle.attempted && lifecycle.spawned && !lifecycle.closed;
      resolve({ ...row, lifecycle });
    };
    // 保留最早失败；失败后立即停止输出累积与转换。kill 请求最多一次，
    // 必须等 close 或 2 秒有界等待到点，绝不把 kill 返回值当退出证明。
    const stop = (code, message) => {
      if (settled) return;
      if (!outcome) outcome = fail(code, message);
      if (!lifecycle.spawned) return finish(outcome); // 未产生子进程：无退出未知
      if (lifecycle.killRequested) return;
      lifecycle.killRequested = true;
      reapTimer = deps.setTimeout(() => finish(outcome), cfg.limits.closeWaitMs);
      try { lifecycle.killAccepted = child.kill('SIGKILL') === true; }
      catch (error) { lifecycle.killAccepted = false; }
    };

    lifecycle.attempted = true;
    try {
      child = deps.spawn(cfg.probeBinaryPath, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'], // 关闭标准输入
        env: { LANG: 'C', LC_ALL: 'C' },   // 最小环境：不继承平台凭据
        windowsHide: true
      });
    } catch (error) {
      return finish(fail('PROBE_SPAWN_FAILED', '启动检测进程失败，停止；不重试、不降级。'));
    }
    // R1-a：spawn 同步抛错或未返回子进程对象，才算"未产生子进程"；
    // 只要已返回带事件/终止接口的对象，即使缺 stdout/stderr 也须记录归属并有界收尾。
    if (!child || typeof child.on !== 'function' || typeof child.kill !== 'function') {
      return finish(fail('PROBE_SPAWN_FAILED', '启动未返回可用子进程对象，停止。'));
    }
    lifecycle.spawned = true;
    // R1-c：error 是核心生命周期事件，取得子进程后立刻独立注册，早于缺流、
    // 流订阅等一切早退路径。终止期间或结算后晚到的 error 也由此接住：stop
    // 保留首错、最多一次终止，settled 后直接返回，不改变已冻结结果。
    const onError = () => stop('PROBE_SPAWN_FAILED', '检测进程异常，停止。');
    try { child.on('error', onError); }
    catch (error) {
      return stop('PROBE_STREAM_SUBSCRIBE_FAILED', '进程事件订阅异常，停止。');
    }
    // 显式关闭 stdin（即使 stdio[0] 已为 ignore，仍对替身边界保持确定性）。
    try { if (child.stdin && typeof child.stdin.end === 'function') child.stdin.end(); } catch (error) { /* 忽略 */ }

    // 先验证 Buffer 与剩余上限，再保留字节；失败后不再转换/累积。
    const onData = (chunk, isStdout) => {
      if (settled || outcome) return; // 迟到 data 不改变已冻结结果
      if (!Buffer.isBuffer(chunk)) {
        return stop('PROBE_OUTPUT_TYPE', '检测输出不是 Buffer，停止。');
      }
      const remaining = cfg.limits.maxProbeOutputBytes - totalBytes;
      if (chunk.length > remaining) {
        return stop('PROBE_OUTPUT_TOO_LARGE', 'stdout+stderr 超过 64 KiB，停止。');
      }
      totalBytes += chunk.length;
      if (isStdout) {
        lifecycle.stdoutBytes += chunk.length;
        stdoutChunks.push(chunk);
      } else {
        lifecycle.stderrBytes += chunk.length;
        // stderr 非空即拒绝，不与合法 JSON 拼合后判成功。
        return stop('PROBE_STDERR', '检测进程产生错误输出，停止。');
      }
    };

    // close 是核心生命周期事实，先单独注册；流/错误订阅失败时仍可确认退出或报告未知。
    const onClose = (code, signal) => {
      if (settled) return; // 迟到 close 不改变已冻结结果
      lifecycle.closed = true;
      lifecycle.exit = Number.isInteger(code) ? code : null;
      lifecycle.signal = typeof signal === 'string' ? signal : null;
      if (outcome) return finish(outcome); // 保留最早失败
      if (code !== 0 || (signal !== null && signal !== undefined) || !lifecycle.spawned) {
        return finish(fail('PROBE_EXIT_UNKNOWN', '检测进程退出状态异常，无法确认结果，停止。'));
      }
      return finish(pass({ stdout: Buffer.concat(stdoutChunks).toString('utf8') }));
    };
    try { child.on('close', onClose); }
    catch (error) {
      return stop('PROBE_STREAM_SUBSCRIBE_FAILED', '进程事件订阅异常，停止。');
    }
    if (!child.stdout || !child.stderr) {
      // 已取得子进程但缺流：一次终止 + 有界 close 确认；关闭未知即不清理临时输入。
      return stop('PROBE_SPAWN_FAILED', '已返回子进程但缺少输出流，停止。');
    }
    try {
      child.stdout.on('data', chunk => onData(chunk, true));
      child.stderr.on('data', chunk => onData(chunk, false));
      // R1-d：两条流的 data 收集都建立成功后，才把字节数记为已知 0；
      // 未建立收集或订阅中途失败时保持 null。
      lifecycle.stdoutBytes = 0;
      lifecycle.stderrBytes = 0;
      child.stdout.on('error', () => stop('PROBE_STREAM_SUBSCRIBE_FAILED', '输出流异常，停止。'));
      child.stderr.on('error', () => stop('PROBE_STREAM_SUBSCRIBE_FAILED', '错误流异常，停止。'));
      timer = deps.setTimeout(() => stop('PROBE_TIMEOUT', '检测进程超过 10 秒，停止。'),
        cfg.limits.probeTimeoutMs);
    } catch (error) {
      return stop('PROBE_STREAM_SUBSCRIBE_FAILED', '进程事件订阅异常，停止。');
    }
  });
}

function createHandler(overrides) {
  const deps = { ...defaultDeps(), ...(overrides && overrides.deps) };
  const cfg = (overrides && overrides.config) || config;
  const mf = (overrides && overrides.manifest) || manifest;
  const cand = (overrides && overrides.candidate) || candidate;

  return async function main(event) {
    // R1-b：固定执行事实表。所有出口都通过 report 投影同一结构；
    // 未观察/未到达的字段保持 null，不补造成功，也不含路径/环境/错误原文。
    const facts = { binaryExpectedSha256: cfg.probeBinarySha256 || null };
    const report = (row) => safeResponse({ ...row, facts: { ...facts } });

    // ① 禁用分支与固定清单：在装载 SDK、下载、建临时目录、启动进程之前，零副作用。
    const entry = preflight({ config: cfg, manifest: mf, candidate: cand, event });
    if (!entry.ok) {
      return report({ ok: false, code: entry.code, message: entry.message });
    }
    const sample = entry.sample;

    let cloud;
    let temp = null;
    let closeUnknown = false;
    let cleanupFact = null;
    // 只在本次自有资源上执行一次清理；进程未确认关闭时不删除、不声称清理成功。
    const settleCleanup = () => {
      if (!temp) return cleanupFact;
      const owned = temp;
      temp = null;
      if (closeUnknown) {
        cleanupFact = 'NOT_ATTEMPTED_CLOSE_UNKNOWN';
      } else {
        try {
          cleanupFact = deps.cleanup(owned.tempDir, owned.tempFile) === true
            ? 'CONFIRMED' : 'UNCONFIRMED';
        } catch (error) { cleanupFact = 'UNCONFIRMED'; }
      }
      facts.cleanup = cleanupFact;
      return cleanupFact;
    };
    const withFacts = (row) => report({
      ...row, ...(closeUnknown ? { closeUnknown: true } : {}),
      ...(cleanupFact ? { cleanup: cleanupFact } : {})
    });

    try {
      // ② 装载 SDK 后取可信调用上下文（忽略 event 自报身份/环境）。
      cloud = deps.loadCloud();
      const authorized = authorize({ config: cfg, wxContext: deps.getWXContext(cloud) });
      if (!authorized.ok) {
        return report({ ok: false, code: authorized.code, message: authorized.message });
      }

      // ③ R2：启动前核对实际可执行文件的普通文件/大小/SHA-256/fd 关闭；不符零下载零启动。
      let read;
      try {
        read = deps.readBinary(cfg.probeBinaryPath, cfg.probeBinaryExpectedSize, deps.crypto());
      } catch (error) { read = { ok: false, reason: 'BINARY_READ_FAILED' }; }
      const seen = read || {};
      facts.binaryClosed = typeof seen.closed === 'boolean' ? seen.closed : null;
      facts.binarySize = Number.isInteger(seen.size) ? seen.size : null;
      const binary = verifyBinary({ config: cfg, read, crypto: deps.crypto() });
      if (!binary.ok) return report(binary);
      facts.binaryVerifiedSha256 = binary.binarySha256;

      // ④ 单次下载一个预先批准的 fileID，取得同一份字节。
      let buffer;
      try { buffer = await deps.download(cloud, sample.fileID); }
      catch (error) { return report(fail('DOWNLOAD_FAILED', '官方下载失败，停止；不重试。')); }
      const bytes = verifyBytes({ config: cfg, sample, buffer, crypto: deps.crypto() });
      if (!bytes.ok) return report(bytes); // 摘要不符零启动

      // ⑤ 同一份字节写入唯一临时目录的一件本地输入；部分创建失败也保留所有权与清理事实。
      try {
        temp = deps.prepareTemp(buffer);
      } catch (error) {
        cleanupFact = (error && error.cleanupFacts) || 'UNCONFIRMED';
        // R1-d：部分创建失败时已知清理结果必须同步进统一 facts；顶层兼容字段
        // 由 withFacts 取同一 cleanupFact，两者一致。不改 R3 清理算法。
        facts.cleanup = cleanupFact;
        return withFacts(fail('TEMP_WRITE_FAILED', '临时文件写入失败，停止。'));
      }

      // ⑥ 固定参数、非 shell、有界关闭的一次检测；异常即停，不重试。
      const probe = await runProbeOnce({ deps, cfg, tempFile: temp.tempFile, binaryFacts: binary });
      closeUnknown = !!(probe.lifecycle && probe.lifecycle.closeUnknown);
      if (probe.lifecycle) {
        // 只投影进程生命周期事实；二进制/清理事实由入口各自维护。
        for (const key of ['attempted', 'spawned', 'closed', 'closeUnknown',
          'killRequested', 'killAccepted', 'exit', 'signal', 'stdoutBytes', 'stderrBytes']) {
          facts[key] = probe.lifecycle[key];
        }
      }
      let primary = null;
      let checked = null;
      if (!probe.ok) {
        primary = fail(probe.code, probe.message);
      } else {
        checked = verifyProbeOutput({ config: cfg, raw: probe.stdout });
        if (!checked.ok) primary = checked;
      }

      // ⑦ 清理确认后才可报告成功；保留最早失败并分列退出/清理事实。
      const fact = settleCleanup();
      if (closeUnknown || primary) {
        return withFacts(primary || fail('PROBE_EXIT_UNKNOWN', '检测未完成，停止。'));
      }
      if (fact !== 'CONFIRMED') {
        return withFacts(fail('CLEANUP_FAILED', '临时文件清理未完成，不报告成功。'));
      }
      return report({
        ok: true, code: 'OK', result: 'PASS', sampleId: sample.sampleId,
        bytes: bytes.bytes, sha256: bytes.sha256,
        format: checked.measured.format,
        videoStreams: checked.measured.videoStreams,
        durationSeconds: checked.measured.durationSeconds,
        toolVersion: cand.releaseTag + ' / ' + cand.asset,
        toolDigest: binary.binarySha256 // 实际已验摘要，不回显配置声称值
      });
    } catch (error) {
      // 未预期异常：一律停止，不重试、不降级、不回显错误对象。
      settleCleanup();
      return withFacts(fail('UNEXPECTED_FAILURE', '验证过程异常，已停止。'));
    } finally {
      // 兜底：若异常路径尚未取得所有权清理，且进程已确认可清理，再执行一次。
      if (temp && !closeUnknown) settleCleanup();
    }
  };
}

exports.createHandler = createHandler;
exports.main = createHandler();
exports._internals = { runProbeOnce, defaultDeps, config, manifest, candidate, policy };
