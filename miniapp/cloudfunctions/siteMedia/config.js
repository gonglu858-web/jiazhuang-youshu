'use strict';
// siteMedia 窄 Event 函数——仅确认既有上传意图及只读核对其结果。
// 默认关闭；关键平台依据（存储规则归属、临时链接主机/地址格式、照片格式参数）缺失时
// 在装载 SDK、远端读写、启动检测之前一律 fail closed。真实配置一律不在此文件填写，
// 由受审执行配置在后续批准节点绑定；本地测试只注入明确标注的合成配置。
//
// 固定检测程序与参数沿用 miniapp/media-probe-check/config.js（受审结论，不重跑、不换二进制）：
// 140345192 字节 / c6263f3e… / n9.0.2-47-gb204e94e90-20261105，四样本真实检测已通过。
// 本业务包不复制 140MB 二进制，不执行媒体程序，不下载或生成真实素材。

const config = Object.freeze({
  enabled: false,                 // 独立媒体入口默认关闭
  rectificationProjectId: null,   // 默认关闭整改窗口；部署包可指定唯一项目
  rectificationTrial: null,       // 可由部署包绑定师傅、登记编号及施工维护 epoch
  envId: '',                     // 未锁定；真实运行时与环境级规则须经执行配置绑定
  bucket: '',                    // 未锁定；服务端确定的存储空间，与完整路径一起绑定，不接受事件自报
  tempPrefix: 'temp/site-records',
  finalPrefix: 'final/site-records',
  maxFileBytes: 20 * 1024 * 1024,
  readTotalTimeoutMs: 15000,
  readIdleTimeoutMs: 5000,
  probeBinaryPath: '',
  probeBinarySha256: '',          // 未锁定；真实固化启动前须核对实际程序摘要
  probeBinaryExpectedSize: 0,
  allowedFormatNames: Object.freeze(['mov,mp4,m4a,3gp,3g2,mj2']),
  videoCodecType: 'video',
  // 受审固定非 shell 参数（同源引用，不在本包重新解释或改写）。
  probeArgs: Object.freeze([
    '-v', 'error', '-of', 'json', '-show_format', '-show_streams',
    '-show_entries', 'stream=codec_type,duration:format=format_name,duration',
    '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2', '-i'
  ]),
  // 图片（仅当前客户端导出的 JPEG）固定参数与本地工程上限。
  // 官方依据（通用文档/源码，不等于锁定二进制已验证）：
  // - ffmpeg-formats §3.14 image2：pattern_type=none「video will only contain the specified image」；
  // - libavformat/img2dec.c：解复用器名 image2，单一输入文件的编码按内容探测（扩展名仅兜底）；
  // - libavcodec/codec_desc.c：AV_CODEC_ID_MJPEG 的 name="mjpeg"、type=VIDEO；
  // - ffprobe.xsd：stream 的 codec_type/codec_name/width/height 与 format 的 format_name；
  // - ffprobe.html：-show_entries 语法与 -of json。
  // 仍未验证：锁定二进制是否编入 image2、是否输出该形状、真机导出的 JPEG 是否恒走此路。
  imageFormatName: 'image2',
  imageCodecName: 'mjpeg',
  imageStreamCodecType: 'video',
  imageContentTypes: Object.freeze(['image/jpeg', 'image/jpg']),
  maxImageDimension: 8192,          // 每边上限（含等号）；本地保守接入值，非设备兼容范围
  maxImageTotalPixels: 32000000,    // 总像素上限（含等号）；同上
  imageProbeArgs: Object.freeze([
    '-v', 'error', '-of', 'json', '-show_format', '-show_streams',
    '-show_entries', 'stream=codec_type,codec_name,width,height:format=format_name',
    '-protocol_whitelist', 'file',
    '-format_whitelist', 'image2',
    '-f', 'image2', '-pattern_type', 'none', '-i'
  ]),
  // 环境级规则候选：独立存放、默认不生效。首次上传归属、知晓路径抢占、
  // 正式区客户端禁写/禁覆盖均待平台实测；不能以随机路径代替授权。
  rulesCandidate: Object.freeze({
    appliesTo: 'environment',
    enabled: false,
    tempClientWrite: 'owner-prefix-only (UNVERIFIED)',
    finalClientWrite: 'deny-all (UNVERIFIED)',
    firstUploadOwnership: 'UNVERIFIED',
    knownPathPreemption: 'UNVERIFIED',
    note: '环境级影响：会改变既有四样本与同桶其它文件的客户端访问；实施前须备份现状并核对其它用途。'
  }),
  platform: Object.freeze({
    rulesVerified: false,
    tempUrlHostVerified: false,
    imageParamsVerified: false,
    tempUrlHostAllowlist: Object.freeze([]),
    note: '官方 SDK 换链后的实际主机/路径、HTTPS/TLS 默认校验、无重定向、私有链接实际期限与图片格式参数'
  }),
  // 请求期限与平台返回、实际过期证据分列，不写「保证 10 分钟失效」。
  tempUrlMaxAgeSeconds: 600
});

module.exports = config;
