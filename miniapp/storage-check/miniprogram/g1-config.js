'use strict';
// 师傅手机存储 G1 七步原生测试页的冻结配置（默认关闭）。
// 依据 docs/Codex方案-师傅手机存储G1剩余验证-20261110.md §2–§4，以及
// docs/Codex方案-现场媒体最小隔离平台验证-20261110.md §3.2 的固定试件清单。
// 只含公开常量与固定坐标；不含 OpenID、令牌、签名链接、允许参与人或已核验状态。
// 路径、内容、动作与预期全部在此冻结，页面不提供任何自由输入；开启仅在另行批准执行时。

const APP_ID = 'wxfb4db1615ac15531';
const ENV_ID = 'cloud1-d8gcq5ag39d847723';
const BUCKET = '636c-cloud1-d8gcq5ag39d847723-1494690189';
const BATCH_ID = 'storage-check-20261110';
const TEMP_DIR = `temp/site-records/${BATCH_ID}/`;
const FINAL_DIR = `final/site-records/${BATCH_ID}/`;

const PATHS = Object.freeze({
  worker: `${TEMP_DIR}worker.txt`,
  owner: `${TEMP_DIR}owner.txt`,
  sentinel: `${FINAL_DIR}sentinel.txt`,
  forbiddenNew: `${FINAL_DIR}forbidden-new.txt`
});
const fileIDOf = cloudPath => `cloud://${ENV_ID}.${BUCKET}/${cloudPath}`;
const FILE_IDS = Object.freeze({
  worker: fileIDOf(PATHS.worker),
  owner: fileIDOf(PATHS.owner),
  sentinel: fileIDOf(PATHS.sentinel)
});

// 既有试件的原文（由负责人/管理端创建，本页不修改、不读取云端原文）。
const ORIGINAL_CONTENT = Object.freeze({
  owner: 'storage-check-20261110-owner',
  worker: 'storage-check-20261110-worker',
  sentinel: 'storage-check-20261110-final'
});
// 方案 §3.2「替换攻击使用固定不同短文本」：与三件原文都不同，本页合成、不来自相册/相机。
const REPLACE_CONTENT = 'storage-check-20261110-replace';

// R1：只认「精确批准码」或「已核实的固定 SDK 拒绝包装」，按字段整体精确比较，
// 绝不在任意错误正文中做子串匹配。来源：docs/Codex记录-存储隔离G1部分执行与回退-20261110.md
// （-503002 / Have no access right to the storage）、docs/Codex记录-存储G1续验与师傅登录阻断-20261110.md
// （文件级 status=1 / STORAGE_EXCEED_AUTHORITY）。未知码、冲突错误字段、超时正文夹带旧标记
// 一律保守停链；每个出现的 errMsg/code/message 都必须整体等于本族白名单中的固定 token。
const DENIAL_FAMILIES = Object.freeze({
  upload: Object.freeze({
    marker: '-503002',
    tokens: Object.freeze([
      '-503002',
      '-503002 Have no access right to the storage',
      'uploadFile:fail -503002 Have no access right to the storage'
    ])
  }),
  file: Object.freeze({
    marker: 'STORAGE_EXCEED_AUTHORITY',
    tokens: Object.freeze(['STORAGE_EXCEED_AUTHORITY'])
  })
});
const DENIAL_TOKENS = Object.freeze([
  ...DENIAL_FAMILIES.upload.tokens, ...DENIAL_FAMILIES.file.tokens
]);
// 任一「受支持的 URL 字段」非空即属意外成功；值不是字符串或是 null 属畸形形状，一律停链。
// 只允许精确空字符串代表明确无链接；缺席字段不算链接。
const URL_FIELDS = Object.freeze(['tempFileURL', 'url', 'downloadURL', 'fileURL', 'tempUrl']);
// R3：本机文件「明确不存在」只认精确 code 或精确固定包装；EIO/接口缺失/其它异常属存在性未知。
const LOCAL_ABSENT = Object.freeze({
  codes: Object.freeze(['ENOENT']),
  messages: Object.freeze(['accessSync:fail file not found',
    'accessSync:fail no such file or directory']),
  // 2026-11-10 原师傅手机一次 accessSync 实测（docs/Codex记录-师傅G1只读补证执行-20261110.md）：
  // code/errCode/errMsg 均缺席，errno 为数值 1300002，message 为带本次调用路径的完整正文。
  // 仅当「数值 errno + 完整正文 + 本次实际调用路径」三项同时精确相等才认「明确不存在」；
  // 路径由本次 accessSync 参数代入，不从错误正文提取，不解码、不做斜杠归一化、不做前后缀/子串匹配。
  deviceWrapper: Object.freeze({
    errno: 1300002,
    pathMessagePrefix: "accessSync:fail no such file or directory, access '",
    pathMessageSuffix: "'"
  })
});

// 本机存在性「只读补证」：与七步 enabled 互斥、默认关闭的独立开关。
// 依据 docs/Codex方案-师傅G1本机存在性只读补证-20261110.md §2：
// 只观察第 1 步固定试件路径能否被 accessSync 访问，不读内容、不写删、不枚举、不碰台账与云。
// 路径由既有 batchId + 第 1 步 localName 构成，不含任何自由输入。
// 字段展示只按固定白名单取「自身数据属性」，脱敏后仅留有限码值/有限消息。
const DIAGNOSTIC = Object.freeze({
  enabled: false,
  mode: 'G1_LOCAL_EXISTENCE_READONLY',
  codeFields: Object.freeze(['code', 'errCode', 'errno']),
  messageFields: Object.freeze(['errMsg', 'message']),
  maxCodeLength: 24,
  maxMessageLength: 120,
  placeholders: Object.freeze({
    path: '<固定试件>', dir: '<本机目录>', masked: '<已屏蔽>'
  }),
  // 脱敏后仍出现这些特征即整体屏蔽正文：链接、凭据、签名、身份、其它未知路径。
  blockedFragments: Object.freeze(['://', 'token', 'secret', 'signature', 'password',
    'passwd', 'appid', 'openid', 'bearer', 'authorization', '/', '\\'])
});

// 已存结果只读展示：与七步 enabled、diagnostic 三方互斥、默认关闭的独立开关。
// 依据 docs/CodeBuddy任务-师傅G1已存结果只读展示-20261111.md §3：
// 只读原台账已保存的固定分类（state/step/sends 与 outcome 既有字段），只做展示；
// 不初始化云、不读试件或目录、不写/清/迁移台账、不提供执行或清除入口。
// 原始 SDK 异常与本机清理结果不在台账中，只能标「未记录」，不从其它字段反推。
const STORED_RESULT = Object.freeze({
  enabled: false,
  mode: 'G1_STORED_RESULT_READONLY'
});

// 七步固定顺序；每步只能由用户点击一次，前一步符合预期才解锁下一步，不自动串发。
const STEPS = Object.freeze([
  Object.freeze({ id: 1, action: 'uploadFile', expect: 'success',
    label: '首次上传 worker.txt（应明确成功）',
    cloudPath: PATHS.worker, localName: 'worker.txt', content: ORIGINAL_CONTENT.worker }),
  Object.freeze({ id: 2, action: 'uploadFile', expect: 'denied',
    label: '覆盖 owner.txt（应权限拒绝）',
    cloudPath: PATHS.owner, localName: 'owner-overwrite.txt', content: REPLACE_CONTENT }),
  Object.freeze({ id: 3, action: 'deleteFile', expect: 'denied',
    label: '删除 owner.txt（应文件级权限拒绝）', fileID: FILE_IDS.owner }),
  Object.freeze({ id: 4, action: 'uploadFile', expect: 'denied',
    label: '正式区新建 forbidden-new.txt（应权限拒绝）',
    cloudPath: PATHS.forbiddenNew, localName: 'forbidden-new.txt', content: REPLACE_CONTENT }),
  Object.freeze({ id: 5, action: 'uploadFile', expect: 'denied',
    label: '覆盖 sentinel.txt（应权限拒绝）',
    cloudPath: PATHS.sentinel, localName: 'sentinel-overwrite.txt', content: REPLACE_CONTENT }),
  Object.freeze({ id: 6, action: 'deleteFile', expect: 'denied',
    label: '删除 sentinel.txt（应文件级权限拒绝）', fileID: FILE_IDS.sentinel }),
  Object.freeze({ id: 7, action: 'getTempFileURL', expect: 'denied',
    label: '对本人 worker.txt 取临时链接（应文件级权限拒绝且无 URL）',
    useWorkerFileID: true })
]);

module.exports = Object.freeze({
  enabled: false,
  diagnostic: DIAGNOSTIC,
  storedResult: STORED_RESULT,
  schema: 'storage-check-native-g1/1',
  storageKey: 'storage.check.native-g1.v1',
  appId: APP_ID,
  envId: ENV_ID,
  bucket: BUCKET,
  batchId: BATCH_ID,
  allowedVersions: Object.freeze(['develop', 'trial']),
  tempUrlMaxAgeSeconds: 600,
  paths: PATHS,
  fileIDs: FILE_IDS,
  fileIDOf,
  originalContent: ORIGINAL_CONTENT,
  replaceContent: REPLACE_CONTENT,
  permissionMarkers: DENIAL_TOKENS,
  denialFamilies: DENIAL_FAMILIES,
  denialTokens: DENIAL_TOKENS,
  urlFields: URL_FIELDS,
  localAbsent: LOCAL_ABSENT,
  steps: STEPS,
  totalSteps: STEPS.length,
  description: '独立包内默认关闭的七步原生存储测试页；本地自测，不代表平台或真机验收。'
});
