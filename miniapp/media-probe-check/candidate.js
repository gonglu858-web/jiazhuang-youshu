// 已核实的可信 FFprobe 发行候选（只读依据记录，不下载、不安装、不执行、不锁定）。
// 来源均为 2026-11-06 实际查阅的公开页面；"待核对"项明确留空，不填示例摘要冒充已锁定。
//
// 关键结论：FFmpeg 官方只提供源码；官方下载页把 Linux 静态构建链接到第三方发行 BtbN。
// 因此不能写"官方二进制"。固定 tag 可避免 latest 漂移，且发行页提供 checksums.sha256。
// 但 CloudBase 运行时文档未给出底层 OS/glibc，SCF 官方明确警告二进制必须匹配运行环境；
// 本候选能否在本项目云函数运行尚无依据，属本轮首要阻断（见 README §"阻断"）。

const candidate = Object.freeze({
  publisher: 'BtbN/FFmpeg-Builds (FFmpeg Static Auto-Builds)',
  officialSourcePage: 'https://www.ffmpeg.org/download.html',
  officialSourceStatement: 'FFmpeg only provides source code; Linux Static Builds 链接到 BtbN/FFmpeg-Builds/releases',
  repository: 'https://github.com/BtbN/FFmpeg-Builds',
  releaseTag: 'autobuild-2026-11-05-12-48',      // 固定 tag，格式 autobuild-YYYY-MM-DD-HH-MM
  releasePage: 'https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-05-12-48',
  branch: '9.0 release 分支 (n9.0.2-47-gb204e94e90)',
  asset: 'ffmpeg-n9.0.2-47-gb204e94e90-linux64-lgpl-9.0.tar.xz', // LGPL 变体，不含 GPL-only 库（如 x264/x265）
  assetApproxSize: '约 130 MB（发行页显示 130 MB / 129.9 MiB）；解压后 ffprobe 单文件大小未核对',
  checksumFile: 'checksums.sha256',              // 发行页对每个 asset 逐项公布 sha256 行
  checksumPageStatement: 'See checksums.sha256 for checksums.',
  // 发行页公布的该 asset 摘要在本轮仅作"发布校验信息存在"的依据，未与本地产物核对，
  // 不作为已锁定摘要、不写入产品配置、不用于启动放行。
  publishedSha256VerifiedLocally: false,
  actualDownloadSha256: '',
  actualBinarySha256: '',

  license: Object.freeze({
    ffmpegDefault: 'LGPL v2.1 or later',
    withGplParts: 'GPL v2 or later',
    noOtherTerms: true,
    candidateVariant: 'linux64-lgpl (LGPL)',
    source: 'https://www.ffmpeg.org/legal.html',
    obligationNote: '合规清单含源码对应、configure 说明、about/EULA 声明、移除反向工程禁止等；内部自用亦须逐项评估，非法律意见。'
  }),

  minSystem: Object.freeze({
    target: 'linux64 = x86_64 Linux',
    glibc: '>= 2.28',
    linuxKernel: '>= 4.18',
    baseline: 'RHEL/CentOS 8 and anything more recent',
    source: 'https://github.com/BtbN/FFmpeg-Builds README (Targets, Variants and Addins)'
  }),

  releasePolicy: Object.freeze({
    builds: '每日 12:00 UTC 自动构建，成功即发布',
    retention: '每月最后一个构建保留 2 年；最近 14 个每日构建保留；latest 为浮动标签',
    noLatestBinding: true
  }),

  runtimeCompatibility: Object.freeze({
    // 只读事实：现有 memberAccess 为 Event/Nodejs16.13/256 MB/3 秒；本验证函数运行时单列候选，未配置、未批准。
    cloudbaseRuntimeDoc: 'https://docs.cloudbase.net/cloud-function/runtime-support',
    cloudbaseDocFinding: '列出 Node.js 26/24/22/20/18/16 版本与语言绝对路径，未给出底层 OS/glibc 版本，也未说明自定义二进制/层的支持',
    scfPractice: 'https://cloud.tencent.com/document/product/583/51451',
    scfPracticeFinding: '云函数可随代码包携带 FFmpeg；官方明确警告「自行编译的 FFmpeg 环境与云函数运行环境如果不同，可能会导致 FFmpeg 权限问题」，要求用官方镜像环境编译。示例为 SCF 流式转码应用（Python3.6/COS 触发器/CLS/运行角色），不是本 CloudBase Event 函数的可用性证明。',
    scfImageDoc: 'https://cloud.tencent.com/document/product/583/50826',
    scfImageDocFinding: '本次只读查阅未取得可读正文，镜像的 OS/glibc 具体版本未核实',
    verdict: 'NOT_VERIFIED',
    verdictNote: 'Node 版本号不能推定 CPU/glibc 兼容；本项目云函数底层 glibc/OS、代码包体积上限、/tmp 空间、子进程与执行权限均无实证。不得据此称可部署。'
  }),

  // R2：已取得的真实版本启动事实（沿用，不重测版本、不换发行、不执行媒体二进制）。
  // 来源：docs/Codex记录-FFprobe规则修正与真实启动通过-20261107.md §2 及其结果 JSON。
  // 注意：这是平台侧一次 -version 启动的核验事实，不是本包本地读取文件的摘要，
  // 也不是 OS 拒写锁或装载原子性；本包启动前仍须自行 lstat/读取实际文件核对大小与 SHA-256。
  verifiedBinary: Object.freeze({
    size: 140345192,
    sha256: 'c6263f3e442ab83cbf0acbbae0d6c8e9cebde8cbcc6ee212fc70506d2378e889',
    version: 'n9.0.2-47-gb204e94e90-20261105',
    source: 'docs/Codex记录-FFprobe规则修正与真实启动通过-20261107.md §2 / docs/证据/CodexFFprobe规则修正单次启动结果-20261107.json',
    startup: '真实云端固定诊断函数一次空事件调用：InvokeResult=0，exitCode=0，signal=null，stdout=2390 字节，stderr=0',
    verdict: 'VERSION_START_VERIFIED_MEDIA_UNVERIFIED',
    note: '只证明该固定二进制/环境/版本启动；视频解析、损坏检测、正式区固化、短链与跨手机媒体均未验证。'
  }),

  // R2：解析前输入限制的官方依据与具体缺项（本轮不扩大搜索、不补造事实）。
  inputRestrictionEvidence: Object.freeze({
    carriedFromReview: 'docs/Codex复核-媒体验证准备43b31e7-20261106.md §2：ffprobe-all 的 Protocol Options 列有 protocol_whitelist，Format Options 列有 format_whitelist',
    officialPageRetry: '本轮一次有界访问 https://ffmpeg.org/ffprobe-all.html 失败（fetch failed），未取得正文，不冒充重新核实',
    movExternalReference: 'UNVERIFIED: MOV/MP4 demuxer 外部引用控制选项（如 allowed_extensions）的固定版本说明未取得，本轮不选定、不声称已限制外部引用',
    notOsSandbox: true,
    runtimeNotVerified: '候选参数组合未经真实媒体运行验证；字段与真实版本输出的对应关系仍待核对'
  }),

  // 产物获取与实际核对列为审查后的具体动作，本轮一律不执行。
  nextChecks: Object.freeze([
    '选定固定 tag 与具体 asset 后下载，用发行页 checksums.sha256 核对实际包摘要（不是自算摘要当发行真实性证明）',
    '解压取出 ffprobe，核对实际版本字符串 -version、动态依赖 ldd、执行权限与单文件体积',
    '在真实云函数镜像内核对 glibc/OS/CPU 架构、/tmp 空间、子进程与代码包体积上限',
    '核对 LGPL 合规义务（源码对应、configure 说明、声明）与第三方依赖许可证',
    '由受控执行页固定素材、调用次数与预算后另行批准执行'
  ])
});

module.exports = candidate;
