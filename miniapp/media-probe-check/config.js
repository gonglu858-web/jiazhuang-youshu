// 现场视频检测最小验证——关闭配置与固定进程参数。
// 本文件不含任何凭据、素材正文或可漂移的 latest 绑定；只记录已核实的公开候选信息与锁定状态。
// 本轮终点是本地可审查准备，不是可部署闭环：manifestLocked=false、envId/approvedOpenids/素材摘要均未锁定。

const config = Object.freeze({
  // 默认关闭。false 时 exports.main 在装载 wx-server-sdk、下载、建临时目录、启动子进程之前返回。
  enabled: false,

  // 服务端固定环境（未锁定）。不写具体资源标识，避免把真实环境扩散到独立验证包。
  // 真实执行页须填入与托管桶一致的环境并核对可信调用上下文；不回显环境变量值。
  envId: '',

  // 固定测试身份（未锁定）。只信 cloud.getWXContext() 的 OPENID，忽略 event 自报身份。
  approvedOpenids: Object.freeze([]),

  // 清单不齐或候选摘要未锁定即拒绝启动；本轮保持 false。
  manifestLocked: false,

  // 单次验证上限（沿用需求主文档 §4 与已关闭结论；均为服务端固定值，不接受 event 覆盖）。
  limits: Object.freeze({
    maxSampleBytes: 20 * 1024 * 1024,   // 单件合成素材 ≤20 MiB；SDK 整块下载属"下载后限额"
    maxDurationSeconds: 60,            // 超过 60 秒不放行；60.0 边界放行，不向下取整、不放宽容差
    probeTimeoutMs: 10 * 1000,          // 检测子进程最多 10 秒
    closeWaitMs: 2 * 1000,             // 终止请求后最多等 2 秒 close，超时即报告退出未知
    maxProbeOutputBytes: 64 * 1024     // stdout + stderr 合计 64 KiB
  }),

  // 固定非 shell 参数数组（服务端构造；event 不能提供命令/参数/路径/URL）。
  // 依据：ffmpeg.org/ffprobe.html 的 -v/-of/-show_format/-show_streams/-show_entries/-i；
  // 43b31e7 复核报告 §2 记录的 ffprobe-all Protocol/Format Options 中确有
  // protocol_whitelist / format_whitelist（本轮再次访问官方页面未取得正文，不冒充已重新核实）。
  // show_entries 只请求策略实际需要的字段；解析前的协议/容器限制不替代 policy 事后 format_name 校验，
  // 也不构成 OS 沙箱。MOV 外部引用控制的固定版本选项未核实，不选定（见 README 缺项）。
  probeArgs: Object.freeze([
    '-v', 'error', '-of', 'json', '-show_format', '-show_streams',
    '-show_entries', 'stream=codec_type,duration:format=format_name,duration',
    '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2',
    '-i'
  ]),

  // 允许的容器格式与视频流标识（字段语义见 policy.js 与 README 的未确证说明）。
  allowedFormatNames: Object.freeze(['mov,mp4,m4a,3gp,3g2,mj2']),
  videoCodecType: 'video',

  // FFprobe 二进制路径（未锁定）。本轮不下载、不安装、不执行、不填示例版本摘要。
  // R2：启动前必须读取实际文件，核对普通文件/非链接、实际大小与实际 SHA-256；
  // 配置字符串非空不算验证，预期值与实际已验摘要在结果中分列。
  probeBinaryPath: '',
  probeBinaryExpectedSize: 0,
  probeBinarySha256: '',
  probeBinaryLocked: false
});

module.exports = config;
