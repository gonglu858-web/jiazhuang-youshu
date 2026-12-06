// 固定合成素材清单（服务端冻结；event 只可提交 sampleId，不能提交 fileID/URL/路径/命令/参数）。
// 本轮不生成、不读取、不执行任何真实媒体：所有 fileID、预期摘要、预期时长均未锁定。
// manifestLocked=false 时启用态也拒绝启动；只有审查后由受控执行页填入实际值与独立时长依据，才可解锁。

const MAX_SAMPLE_BYTES = 20 * 1024 * 1024;

// 四件样本计划：只写「取得方法」与「独立预期依据」，不写占位文件、不运行编码器、不下载素材。
// 独立依据一律来自生成参数/字节操作记录或另一次人工核验，不用待测 FFprobe 的同一次输出自证。
const samples = Object.freeze({
  'short-valid': Object.freeze({
    sampleId: 'short-valid',
    category: '正常短片',
    fileID: '',                    // 未锁定：私有云存储 fileID 待受控执行页填入
    sha256: '',                    // 未锁定：实际字节摘要待核对；禁止填示例值
    maxBytes: MAX_SAMPLE_BYTES,
    expectedDurationSeconds: null,
    durationBasis: 'UNVERIFIED: 需由素材生成参数或人工独立核验给出，不用待测工具自证',
    acquisition: '优先复用项目已获准的合成素材；没有则由受控执行页用固定发行 ffmpeg 的 lavfi testsrc2 生成 5 秒 / 30fps / 无音轨 MP4，记录完整命令、编码参数、输出字节数与 SHA-256 后填入清单。本轮不运行编码器、不生成或下载素材。',
    independentBasis: '150 帧 ÷ 30fps = 5.0 秒；由生成参数与另一次人工/独立播放器核验给出，不用待测 FFprobe 自证。',
    expectedOutcome: 'PASS',
    expectVideoStream: true,
    expectValid: true,
    locked: false
  }),
  'boundary-60': Object.freeze({
    sampleId: 'boundary-60',
    category: '60 秒边界片',
    fileID: '',
    sha256: '',
    maxBytes: MAX_SAMPLE_BYTES,
    expectedDurationSeconds: null,
    durationBasis: 'UNVERIFIED: 60 秒边界须独立核验，不接受四舍五入或容差放宽',
    acquisition: '同 short-valid 的固定合成链，帧数改为 1800 帧 / 30fps / 无音轨；记录完整命令、时间基准、字节数与 SHA-256。本轮不运行编码器。',
    independentBasis: '1800 帧 ÷ 30fps = 60.000 秒（精确边界）；须核对时间基准与帧数，由生成参数与另一次独立核验给出，不接受播放器取整或容差。',
    expectedOutcome: 'PASS_AT_60S',
    expectVideoStream: true,
    expectValid: true,
    locked: false
  }),
  'over-60': Object.freeze({
    sampleId: 'over-60',
    category: '超过 60 秒片',
    fileID: '',
    sha256: '',
    maxBytes: MAX_SAMPLE_BYTES,
    expectedDurationSeconds: null,
    durationBasis: 'UNVERIFIED: 超长样本须独立核验，用于确认拒绝分支',
    acquisition: '同固定合成链，帧数改为 1801 帧 / 30fps / 无音轨；保留与 boundary-60 相同的其余编码参数，记录字节数与 SHA-256。本轮不运行编码器。',
    independentBasis: '1801 帧 ÷ 30fps = 60.0333… 秒，严格大于 60；由生成参数与另一次独立核验给出，用于验证不向下取整放行。',
    expectedOutcome: 'REJECT_DURATION_EXCEEDS_60S',
    expectVideoStream: true,
    expectValid: false,
    locked: false
  }),
  'corrupt': Object.freeze({
    sampleId: 'corrupt',
    category: '损坏/伪装文件',
    fileID: '',
    sha256: '',
    maxBytes: MAX_SAMPLE_BYTES,
    expectedDurationSeconds: null,
    durationBasis: 'UNVERIFIED: 损坏样本无固定时长，用异常/无视频流/非法 JSON 分支验证',
    acquisition: '取同一已锁定短片副本，按明确字节操作覆盖关键结构（记录文件偏移、原始字节、替换字节与长度），生成后立即计算 SHA-256 并填入清单；本轮不执行任何字节操作。',
    independentBasis: '独立依据为字节操作记录与容器结构说明；预期只覆盖该文件对应的失败分支（非法 JSON / 无视频流 / 探测失败），不外推所有损坏均可识别，也不宣称完整解码验证。',
    expectedOutcome: 'REJECT_PROBE_FAILURE',
    expectVideoStream: false,
    expectValid: false,
    locked: false
  })
});

const manifest = Object.freeze({
  version: 'media-probe-check-20261106-draft',
  // 素材计划：至多 4 件，每件 ≤20 MiB；优先复用已获准合成素材。
  plan: Object.freeze({
    maxSamples: 4,
    maxBytesPerSample: MAX_SAMPLE_BYTES,
    preferred: '优先复用项目已获准的合成素材',
    generationNote: '本轮不生成、不下载、不读取真实素材；生成/获取方法与编码参数待执行页记录',
    acquisitionPolicy: '只由受控执行页用固定发行工具按上表参数生成，或从已获准素材取得；不从随机网站取片、不手写容器/编解码器、不搭编译工具链。',
    independentBasisPolicy: '每件的预期时长/预期拒绝须由生成参数、字节操作记录或另一次人工独立核验给出，不用待测 FFprobe 的同一次输出自证；60.0001 等纯策略边界只用本地合成 JSON 测试，不冒充真实 MP4。',
    executionBoundary: '本轮只准备方法：不运行编码器或媒体程序、不创建样本、不读取真实素材；样本锁定与 SDK/身份链就绪后才可装配新检测包。'
  }),
  samples,
  sampleIds: Object.freeze(Object.keys(samples)),
  // 全部锁定后才能进入下载/启动；当前任何一项缺失都使入口拒绝。
  allLocked: false
});

module.exports = manifest;
