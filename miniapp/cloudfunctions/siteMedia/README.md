# siteMedia 窄 Event 函数（现场记录媒体固化）

2026-11-09。状态：**本地开发自测完成待 Codex 审核；真实媒体与云端执行未放行。**

## 1. 职责与动作白名单

本包只处理「确认既有上传意图」与「只读核对其结果」两个动作，不加载 memberAccess 的完整管理接口：

| 动作 | 语义 |
|---|---|
| `confirmSiteMediaUpload` | 读取服务端签发的临时坐标 → 有界读取同一份私有字节 → 内容检测 → 事务冻结唯一尝试 → 正式候选单次写 → 有界回读 → `confirmed` |
| `getSiteMediaUploadResult` | 只读返回原尝试状态；查无结果不证明旧写未发生，不换路径、不覆盖、不重发 |

可信身份只取 `cloud.getWXContext()` 的 APPID/OPENID；event 自报 URL/摘要/路径/命令/身份/桶/env 一律拒绝（confirm 只允许 `fileID` 作一致性校验，不作权威来源）。`memberAccess` 保留准备上传、发布、上下文/列表/详情/授权查看；旧确认入口**收敛到同一固化服务**，不再保留 headObject 自证后直接写 `confirmed` 的旁路。

小程序端 `utils/site-record-client.js` 对这两个动作直接原生调用 `wx.cloud.callFunction({ name: 'siteMedia', config: { env } })`，其余动作仍走 `memberAccess`。

## 2. 文件与同源

| 文件 | 职责 |
|---|---|
| `index.js` | 云函数入口；动作白名单/身份/平台闸门/依赖注入；输出固定 facts 白名单 |
| `config.js` | **默认关闭**；固定检测参数与已验版本摘要占位；规则候选独立存放、默认不生效 |
| `policy.js` | 纯策略：预检、身份、平台闸门、事实白名单投影 |
| `bounded-read.js` | 官方 SDK 换链后的原生 HTTPS 有界读取策略与边界工厂（本轮不执行） |
| `site-media-persist.js` | 固化服务核心，与 `memberAccess/site-media-persist.js` **逐字节同源** |
| `access.js` | 最小身份/项目/写准入复核，与 `memberAccess/site-media-access.js` **逐字节同源** |
| `package.json` | `wx-server-sdk@3.0.1`，不安装、不部署 |

`scripts/assemble-site-media.cjs` 从受审真源复制这两个文件并校验 sha256，保证「两个包源码同源、自包含可解析」；包内 `require` 只允许包内相对路径或 `node:crypto`/`wx-server-sdk`，不产生运行时跨目录依赖，不把旧完整管理接口作为可调用面。

## 3. 数据契约（`media_assets`）

- 完整作用域：projectId / ownerUserId / ownerOpenid / scheduleId / scheduleVersion / trade / requestId。
- 临时区 `temp/site-records/` 与正式候选区 `final/site-records/` 由服务端决定，env/bucket/完整路径逐项校验。
- `attemptId` 是**业务固化尝试号**，不是 COS 原生版本；不伪造物理创建者，不把九项能力填 true。
- `frozen`：同一份私有字节的长度、SHA-256、类型、检测结果（工具实际摘要、固定参数）。
- `finalization`：`pending → frozen → confirmed`；从 null→对象一律用整字段 `db.command.set`（R5 教训）。
- `writeAttempt` / `readBack`：写入尝试状态与回读事实；错误可区分（写入未知 / 回读缺失 / 内容不符 / 工具不符 / 时长超限 / 格式不允许 / close 未知）。

## 4. 失败与并发

- 正式候选写前先在**事务内**冻结预期内容与唯一尝试；事务回调内只有数据库读写，零网络/上传/检测。
- 唯一抢占点：同一 uploadId 的 `media_finalization_attempts` 文档 `_id` 唯一；并发第二个处理只读恢复，不重复写。
- 写返回核对 fileID 坐标，再有界回读长度/摘要一致才 confirmed；保存后的字节与检测字节一致才可发布。
- 响应丢失/写后落库失败/查询缺对象：保留原尝试，只核对原候选；**查无对象不等于旧写未发生**，不换路径、不覆盖、不按租约自动接管，孤立候选只列清单不删除。
- 检测进程 close 未知时不提前清理临时输入；原失败与收尾事实在 `facts` 中分列，不补造成功。

## 5. 受审检测复用与有限差分

固定 FFprobe 参数、允许容器白名单、视频流字段与 60 秒严格门槛沿用 `miniapp/media-probe-check/config.js` / `policy.js` 的受审口径；已验版本摘要 `c6263f3e…`（140345192 字节、`n9.0.2-47-gb204e94e90-20261105`）与四样本真实检测 4/4 结论沿用，**不重跑、不更换二进制、不复制 140MB 程序入 Git**。原文件原字节保留；新包只抽取纯策略判定，不自建 runner。

## 6. 剩余阻断（真实入口继续 fail closed）

1. **存储规则**：`config.rulesCandidate.enabled=false`，环境级影响（既有四样本与同桶其它文件的客户端访问都会受影响）；首次上传归属、知晓路径抢占/覆盖、正式区客户端禁写均**未平台实测**。实施前须备份现状、核对其它用途。
2. **私有链接**：`platform.tempUrlHostVerified=false`，实际主机/地址格式、HTTPS/TLS 默认校验、无重定向、真实到期时间均未验证；请求 600 秒与平台返回值、实际过期证据在 `mediaAccess` 三分列，不写「保证 10 分钟失效」。
3. **图片参数**：`platform.imageParamsVerified=false`，固定程序对压缩后真实照片的格式能力缺官方依据，真实照片固化继续阻断；视频沿用已通过的四样本结论，但不外推手机压缩后的容器/流时长一致性。
4. **真实执行**：未部署、未上传、未调用云端、未生成/读取真实素材、未执行媒体二进制、未做真机/跨手机验证；MemoryDb 为整库 clone，不等于真实 CloudBase 文档级并发。

## 7. 本地验证口径

`node --test tests/site-record-mvp.test.cjs` 66/66（R1–R6 返修后，见 §8）；受影响 9 套件 382/382；`check-pages` 11 路由；`node --check`、`git diff --check`、`assemble --verify` 通过。SDK/HTTPS/fs/子进程/规则全部为合成替身，明确自称 `syntheticSubstitute`，**不冒充平台可用**。真实媒体与云端执行须另列隔离执行页、规则备份、预算与批准后再进行。

## 8. 2026-11-09 R1–R6 集中返修（本地自测待 Codex 复核，云端与真机未放行）

接手 `4ae5fa9`（受审 `8b9672d`），依据 `docs/Codex复核-现场媒体接线8b9672d-20261109.md` §2–§9 一次成组返修。历史 §1–§7 全文保留；真实配置仍默认关闭、平台依据缺证仍 fail closed。完整交付见 `docs/CodeBuddy返修-现场媒体接线R1R6-20261109.md`。

| 组 | 代码 | 本包差分要点 |
|---|---|---|
| R1 | `index.js` / `probe.js` / `probe-policy.js` / `bounded-read.js` / `memberAccess/site-record-service.js` | `exports.main` 不再是占位返回：`createMain(defaultRuntime)` 组合 SDK、数据库整字段 `db.command.set`、真实 `createCloudBoundaries` 与受审固定检测；`probe-policy.js` 与 `media-probe-check/policy.js` 同源判定，`probe.js` 复用受审 `readBinary`/`runProbeOnce` 生命周期（有限差分，不新建通用 runner）。旧 `requireStorage()` 九项能力与 `headObject` 物理事实假设从写路径移除，改为「同源固化服务 + 同一份字节检测 + 正式候选有界回读」。 |
| R2 | `policy.js` / `config.js` / `bounded-read.js` / `site-media-persist.js` / `site-record-service.js` | 单份 WX 上下文快照且 ENV 与配置比对；全局缺证在 DB 查询之前拒绝；`env+bucket+path` 逐项精确绑定；URL `pathname` 精确相等（不接受前后缀绕过）；SDK 返回 bucket-qualified 坐标按同一契约核对；`classifyError` 固定分类不回显外部异常正文；请求 600 秒、平台返回 `null`、实际到期未验证三分列。 |
| R3 | `bounded-read.js` | 独立总 deadline（从操作开始）+ 空闲计时（每次 data 重置）+ `aborted`/提前 `close`/`error` 出口 + 计时/监听收尾 + 结算后守卫；结算后保留 error 监听避免迟到事件变成未捕获异常；真实默认读取函数由底层 HTTPS/计时替身验证。 |
| R4 | `site-media-persist.js` | 内存 Buffer 只供检测/单次写/回读；数据库只存 `length/sha256/contentType/mediaType/detection` 元数据；唯一抢占只用 `media_assets.finalization` 事务状态，移除 `media_finalization_attempts` 集合；文档大小不随媒体字节线性增长。 |
| R5 | `site-media-persist.js` / `pages/record/record.js` | `result()`、`confirm()` 恢复、`observeFinal()` 统一到 `readCandidate`/`settleFacts`：本人与当前访问权必验，只回读原候选，必要时原子补齐 `status/fileID/finalFileID/readBack/objectFacts/writeAttempt/finalization` 完整事实并如实标记 `dbPatched`；补齐后可正常发布。区分缺对象/读取异常/摘要不符/到期与仍未决；停写下允许结果恢复、不允许新发布。 |
| R6 | `pages/record/record.js` / `utils/site-record-draft.js` | prepare 返回后、发送上传之前先落盘 `uploadId/cloudPath/status='prepared'`（写盘失败零发送）；上传未知保留原意图，重建先只读核对再按**原路径**继续，不重新 prepare、不换号；每个异步返回到下一远端动作前核对页面世代与完整作用域；离页晚回只保存落盘事实、不发起新固化。 |

**真实默认组合**：`exports.main = createMain()` 使用 `defaultRuntime(config)`（wx-server-sdk → `cloud.database().command.set` → `node:https` → `createCloudBoundaries` → `probe.detectProbe`）。本机未安装 SDK，故组合阶段固定返回 `SDK_UNAVAILABLE`（零远端读写），不再是 `MEDIA_PLATFORM_NOT_VERIFIED` 占位；本地测试用 `createMain(() => syntheticRuntime, () => syntheticConfig)` 穿过同一 main 代码，只替换 SDK/HTTPS/fs/进程/DB 边界。`assemble-site-media.cjs` 逐字节同源复制两个真源并校验 7 处受审检测来源锚点。

**四分列**：源码观察、本地替身（66/66 + 382/382）、沿用固定 FFprobe 版本启动与四样本 4/4 真实检测（不重跑、不换程序）、平台与真机未验证（未部署/上传/云调用/媒体执行/真实素材）。剩余缺项：存储规则归属与首次上传归属/抢占证明、私有临时链接实际主机与真实到期、固定程序照片格式参数官方依据、`wx-server-sdk@3.0.1` 实际包契约与可信 OPENID/环境、真实文档级并发与 SDK 重试策略、四样本真实素材与执行页字段。

**保护**：四 proof 关闭、A/B/C 停写、L2 未恢复；身份/成员/管理员核心、施工/问题服务、通用 update、env-gate、历史报告/反例/JSON、锁定 SDK/程序/ZIP/素材零改动。AGENTS.md、五处 artifacts、三个既有未跟踪交接文本排除。不生成真实执行批准。

## 9. 2026-11-09 剩余五组集中返修（本地自测完成待 Codex 复核，云端未放行）

接手 `df858dc`（受审 `060795d`），依据 `docs/Codex复核-现场媒体返修060795d-20261109.md` §3/§4/§5 一次成组修复 R1-a、R1-b、R2-a、R5-a、R6-a。历史 §1–§8 全文保留；R3 有界读取、R4 元数据/唯一抢占等已关闭项沿用不重做。完整交付见 `docs/CodeBuddy返修-现场媒体接线五组-20261109.md`。

| 组 | 本包差分 |
|---|---|
| R1-a | `memberAccess/index.js` 现在由 `site-media-runtime.js` 装配 `siteMediaConfig / siteMediaBoundaries / siteMediaSetField`；`media-config.js`、`media-bounded-read.js` 是本包 `config.js`、`bounded-read.js` 的逐字节同源副本（assemble 复制校验，共 4 对同源），只复用受审配置与有界只读，不搬检测器。`siteMediaGate` 在默认关闭/缺证时对写动作固定拒绝。本包 `defaultRuntime` 支持 `cloud.https` 与 `cloud.probeDeps` 外部边界注入。 |
| R1-b | `probe.js` 按受审 `runProbeOnce` 生命周期重写：保留首错、最多一次 kill、2 秒有界 close、核心 error/close 先于订阅早退、非 Buffer/超限/stderr 拒绝、结算守卫与计时器收尾；新增独立清理事实（CONFIRMED / PARTIAL_UNCONFIRMED / NOT_ATTEMPTED_CLOSE_UNKNOWN），清理失败或关闭未知一律禁止正式写，固化出口新增 `cleanup === 'CONFIRMED'` 门槛。有限差分来源在文件头列明，原受审文件原字节保留。 |
| R2-a | `policy.js` 的 `classifyError` 改为「错误码 → 固定公开提示表」，完全不读取 `error.message`；facts 只从受控白名单投影。 |
| R5-a | 缺对象分类诚实收敛：真实 `readBack` 无「空字节＝对象不存在」的可靠事实，HTTP 404/换链失败/权限失败/空形状统一保守 `MEDIA_READBACK_UNAVAILABLE`，明确**缺对象分类尚未取得平台证据**；不编造空 Buffer 凑码，恢复补齐后发布主路径不重构。 |
| R6-a | `pages/record/record.js` 区分 `prepared`（明确未发送）/ `upload_unknown`（已发送结果未知）/ `uploaded` / `confirmed`；未知阶段只核对原意图与可确认事实，固化查无结果不证明上传未完成，因此不重传、不换号、不换路径、不覆盖；发送前明确失败修复后仍可发送。 |

**验证**：`site-record-mvp` 71/71（基线 66 + 第 14 组 5 项：两包实际 exports.main 正例、真实新 probe 五模式 + 真实固化出口、固定错误映射、缺对象分类、上传阶段与调用次数）、受影响 9 套件 387/387、check-pages 11 路由、`assemble --verify` 4 对同源 + 锚点 7/7、语法与 diff 检查通过。历史定点脚本不带 `--out` 重跑 `exit=1`（R1-a 首例不复现），证据目录零改动。

**四分列**：源码观察与本地替身已证实；固定 FFprobe 版本启动与四样本 4/4 沿用不重测；平台/真机未验证（未部署/上传/云调用/媒体执行/真实素材）。缺对象分类的官方依据、规则归属、临时链接主机与实际到期、照片参数、SDK 实际契约与可信身份、真实并发与重试、四样本执行页字段仍缺。真实配置默认关闭且 fail closed。

**保护**：四 proof 关闭、A/B/C 停写、L2 未恢复；AGENTS.md、五处 artifacts、四份既有未跟踪交接文本排除；`docs/CodeBuddy开发交接.md` 本轮不动。不生成真实执行批准。

## 10. 2026-11-10 三组收尾（本地自测完成待 Codex 复核，云端未放行）

接手 `06ea5e1`（受审 `29a6336`），依据 `docs/Codex复核-现场媒体五组29a6336-20261109.md` §3–§5 一次成组修复 R6-b、R2-b、R1-c。历史 §1–§9 全文保留；R1-a 实际入口、R5-a 保守分类、R3/R4 等已关闭项沿用不重做。完整交付见 `docs/CodeBuddy返修-现场媒体接线三组收尾-20261110.md`。

| 组 | 本包差分 |
|---|---|
| R6-b | 页面（不在本包，记录在此便于对照）在 `siteMedia.upload` 之前先落盘 `sending` 并回读核对完整作用域/编号/路径/阶段，失败零发送；回调落盘失败停在 `sending`，不可重发；草稿 `save/finish` 增加阶段单调守卫（拒绝降级、改号改路径、丢弃已发送进度）。`prepared` 仅表示确证未发送。 |
| R2-b | `policy.js` 的 `projectFacts` 由键白名单升级为「键 + 类型/枚举/形状」值契约（布尔、`cleanup` 枚举、固定原因码、64 位小写摘要、`0..20 MiB` 安全整数、服务端编号形状），非法值归 `null`；`classifyError(error, internalFacts)` 只在产品内部错误（`error instanceof AppError`）时投影事实，外部边界异常的同名 facts 一律丢弃。补齐检测内部失败码到固定文案表。 |
| R1-c | `probe.js` 在清理失败时保留检测首因（`reason`）、把清理失败记为独立 `cleanup/cleanupFailure`，并新增 `detectionVerdict`（清理前判定）；只有检测本身通过而清理失败时 `reason=PROBE_CLEANUP_FAILED`。`site-media-persist.js` 门槛据此分列主因与收尾事实，`cleanup !== CONFIRMED` 与检测未通过仍一律禁止正式写。 |

**验证**：`site-record-mvp` 75/75（基线 71 + 第 15 组 4 项）、受影响 9 套件 391/391、check-pages 11 路由、`assemble --verify` 4 对同源（31770/5466/2991/12065）+ 锚点 7/7、语法与 diff 检查通过；历史定点脚本不带 `--out` 重跑 `exit=1`（R2-b 首例不复现），证据目录零改动。三个历史上传窗口反例由 `upload=2` 收敛为 `upload=1`。

**四分列**：源码观察与本地替身已证实；固定 FFprobe 与四样本 4/4 沿用不重测；平台/真机未验证（未部署/上传/云调用/媒体执行/真实素材/弱网时序）。剩余阻断同 §9，另加真机上传回调在弱网/切后台/杀进程下的时序与临时文件跨会话失效后的补拍体验。真实配置默认关闭且 fail closed。

**保护**：四 proof 关闭、A/B/C 停写、L2 暂停；AGENTS.md、五处 artifacts、五份既有未跟踪交接文本排除；`docs/CodeBuddy开发交接.md` 本轮不动。不生成真实执行批准。

## 11. 2026-11-10 R6-c/R1-d 集中返修（本地自测完成待 Codex 复核，云端未放行）

接手 `eb7ac32`（受审实现 `d387b54`），依据 `docs/Codex复核-现场媒体三组d387b54-20261110.md` §3–§5 只修两处，不扩建工具或恢复框架。历史 §1–§10 全文保留；R2-b、R6-b 三窗口、R1-c 超限叠加、R1-a、R5-a、R3/R4 等已关闭项沿用不重做。完整交付见 `docs/CodeBuddy返修-现场媒体R6cR1d-20261110.md`。

| 组 | 本包差分 |
|---|---|
| R1-d | `probe.js` 改为「关闭确认后先做内容校验、再清理」：进程 `exit 0` 只代表退出与输出收集完成，完整输出一律交同源 `verifyProbeOutput`（门槛仍 60 秒），结果记为独立 `detection{verdict,reason,measured}`；清理失败时内容失败保留为首因（`reason=<内容码>`、`cleanupFailure=true`、`detectionVerdict=fail`、不带 `measured`），只有内容确实通过而清理失败才是 `PROBE_CLEANUP_FAILED`。关闭未知仍不清理、进程失败仍优先、清理失败仍禁止正式写。`site-media-persist.js` 无需改动即已按 `verdict/detectionVerdict` 分列 `primaryFailure` 与 `cleanup`。 |
| R6-c | 页面（不在本包，记录在此便于对照）：`occupySend` 在写 `sending` 前，于同一同步操作内按完整作用域与「原意图」（`mediaId/uploadId/cloudPath`）读磁盘确认该行仍为 `prepared`，通过才占用；已在 `sending/upload_unknown/uploaded/confirmed` 或坐标不符的调用抛 `occupied`，零发送且不改写磁盘。两个页面各持 `prepared` 并等待只读核对时，同阶段重写不再能换取发送资格。 |

**验证**：`site-record-mvp` 77/77（基线 75 + 第 16 组 2 项）、受影响 9 套件 393/393、check-pages 11 路由、`assemble --verify` 4 对同源（31770/5466/2991/12065）+ 锚点 7/7、语法与 diff 检查通过；反向对照证明两条新用例在旧实现上首断即复核症状；历史定点脚本不带 `--out` 重跑在 R6-c 屏障停住（第二次上传不再发生），证据目录零改动。

**四分列**：源码观察与本地替身已证实；固定 FFprobe 与四样本 4/4 沿用不重测；平台/真机未验证（未部署/上传/云调用/媒体执行/真实素材/弱网时序）。剩余阻断同 §10；两个页面在测试进程内共享单线程，对应小程序语义，但不等于平台并发或对象覆盖规则证据。真实配置默认关闭且 fail closed。

**保护**：四 proof 关闭、A/B/C 停写、L2 暂停；AGENTS.md、五处 artifacts、六份既有未跟踪交接文本排除；`docs/CodeBuddy开发交接.md` 本轮不动。不生成真实执行批准。

## 12. 2026-11-11 现场照片 JPEG 检测本地接线（本地自测完成待 Codex 复核，真实执行未放行）

接手 `491cb60`（技术基线 `7661599`），按 `docs/CodeBuddy任务-现场照片JPEG检测本地接线-20261111.md` §2–§6 一次完成。历史 §1–§11 全文保留；视频 60 秒规则、同份字节、摘要、正式回读、事务/权限/回执/版本/epoch、未决保护逐条沿用，受审检测函数未改写。完整交付见 `docs/CodeBuddy交付-现场照片JPEG检测本地接线-20261111.md`。

**官方依据（本轮取到；只证明参数与字段语义，不证明锁定二进制行为）**

| 来源 | 结论 |
|---|---|
| `ffmpeg-formats` §3.14 `image2` | `-pattern_type none` 时「the video will only contain the specified image」；pattern 可省略 `%d`，单张 `img.jpeg` 合法 |
| `libavformat/img2dec.c` | 解复用器名 `image2`；单一输入文件的编码优先按**内容探测**，失败才按扩展名兜底 |
| `libavcodec/codec_desc.c` | `AV_CODEC_ID_MJPEG` → `.name = "mjpeg"`、`.type = AVMEDIA_TYPE_VIDEO` |
| `ffprobe.xsd` | stream 的 `codec_type`/`codec_name`/`width`/`height` 与 format 的 `format_name` 均为属性 |
| `ffprobe.html` | `-show_entries` 的 `SECTION_ENTRY_NAME[,...]`、`SECTION=LOCAL`、`:` 分隔语法与 `-of json` |

由此确定：`image2` 是**解复用器名**、`mjpeg` 是**编码名**，二者都不是业务 `contentType`；`codec_type` 对静态图仍为 `video`，不能据此判断「含视频内容」。

**本包差分**

| 文件 | 差分 |
|---|---|
| `config.js`（真源，复制到 `memberAccess/media-config.js`） | 新增 `imageFormatName`/`imageCodecName`/`imageStreamCodecType`/`imageContentTypes`、`maxImageDimension=8192`、`maxImageTotalPixels=32000000`、`imageProbeArgs`（`-f image2 -pattern_type none`、`-format_whitelist image2`、`-show_entries` 只取所需字段）。上限为**本地工程限制、含等号**，不声称设备兼容或解码内存保障。`platform.imageParamsVerified` 仍为 `false`。 |
| `probe.js` | 新增 `probePlan({config, mediaType})`：视频→`probeArgs`、图片→`imageProbeArgs`、**未知类型不启动进程**直接 `MEDIA_TYPE_NOT_SUPPORTED`（`NOT_APPLICABLE` + 空操作生命周期）；`argsSha256` 只覆盖本次实际选择的参数，未知类型为空串而非借用视频摘要；检测参数由 `plan.args` 拼临时文件；内容校验按 `plan.kind` 分流。 |
| `probe-policy.js` | 末尾新增 `verifyImageProbeOutput`：合法 JSON 对象 → `format.format_name === 'image2'` → 流非空且**恰好 1 条** → `codec_type` 固定 → `codec_name === 'mjpeg'` → 正安全整数宽高 → 单边 ≤8192 → 总像素 ≤32,000,000；**不产出** `durationSeconds`/`videoStreams`。受审 `verifyProbeOutput`/`parseDuration` 逐行未改。 |
| `site-media-persist.js`（真源，两包同源） | `verifyDetection` 照片分支改为逐项复核实际测量，**不再以任何布尔 `verified` 作为通过条件**；先核对 `argsSha256` 对应本次 `mediaType` 的固定参数（`MEDIA_PROBE_PARAMS_MISMATCH`）；声明类型须同时命中既有 `MEDIA_RULES.IMAGE_CONTENT_TYPES` 与 `config.imageContentTypes`（本轮只接 JPEG）；返回 `{mediaType:'image', format, codecName, width, height, pixels, videoStreams:null, durationSeconds:0, durationSecondsNote:'NOT_APPLICABLE'}`。`assertPlatformReady` 增加图片固定参数与上限齐备校验，缺失即 `DEPENDENCY_NOT_LOCKED`。 |
| `policy.js` | 固定文案表新增 7 个原因码：`MEDIA_TYPE_NOT_SUPPORTED`、`MEDIA_PROBE_PARAMS_MISMATCH`、`IMAGE_STREAM_INVALID`、`IMAGE_CODEC_NOT_ALLOWED`、`IMAGE_DIMENSIONS_INVALID`、`IMAGE_DIMENSION_EXCEEDS_LIMIT`、`IMAGE_PIXELS_EXCEED_LIMIT`；文案不回显原始输出、路径或尺寸。 |

**验证**（Node v22.22.2，未切换、未安装）：`site-record-mvp` **82/82**（基线 77 + 第 23 组 5 项：真实入口→真实 probe 图片参数→固化→发布的正向接线、按类型选参与未知类型零启动、只认 image2+mjpeg+正安全整数宽高与含等号上限、内容失败/清理失败/关闭未知三类零正式写、同号恢复与视频 60/61 不退化）；`assemble --verify` 4 对同源（34308/5466/4416/12065）+ 锚点 7/7；受影响 8 个 JS `node --check` 与 `git diff --check` 通过。

**反向对照**（每次按 sha256 逐字节恢复）：A 图片复用视频参数 → 3 项失败（78/79/82）；B 去掉单边上限 → 1 项失败（80）；C 不校验实际编码 → 3 项失败（79/80/81）；D 固化层放宽格式 → 2 项失败（52 同源/80）；E 合法内容忽略清理失败 → 4 项失败（68/75/77/81）。

**四分列**：源码与官方依据已核对（上表）；本地合成与真实产品代码链路已证实（真实 `detectProbe` + 真实固化/发布，仅替换 SDK/进程/文件/网络/DB 边界，未在测试重写业务算法）；固定 FFprobe 版本与四样本 4/4 沿用不重测；**未验证**：锁定二进制是否编入 `image2` 解复用器、是否输出上述字段形状、真机导出的 JPEG 是否恒走此路、真实解码内存与超大图表现、平台权限与存储规则。

**保护**：四 proof 关闭、G1 三模式关闭、A/B/C 停写、L2 暂停；`AGENTS.md`、六处 `artifacts/`、十五份既有未跟踪交接文本与 private 配置排除；`docs/CodeBuddy开发交接.md` 本轮不改。不生成真实执行批准，不声称真机或云端可用。

## 2026-11-14 视频最大时长判定：容器与每个视频流均 ≤60 秒，返回最大值（相对旧校验的有限差分）

原受审规则要求容器时长与每个视频流时长**逐小数相等**，否则返回 `DURATION_CONFLICT`。真实单视频发布即在此被拒（声明 9.8 秒、清理 CONFIRMED），容器与视频流各自时长未留存，因此不能证明素材损坏，也不能把「精确相等」当作所有合法容器/视频轨的通用前提（FFmpeg `AVFormatContext.duration` 用 `AV_TIME_BASE`、`AVStream.duration` 用该流 `time_base`；MP4 写头按最长轨道换算到 `movie_timescale`）。

**唯一行为变化**（`probe-policy.js` 的 `verifyProbeOutput`）：

1. 保留合法 JSON 对象、容器格式白名单、流非空且含视频流等既有前置校验；容器与**每一个视频流**时长仍须经既有 `parseDuration` 判为有限正数，缺失/非法/非有限/非正数继续 `DURATION_INVALID`。
2. 不再因容器与视频流数值不相等本身拒绝（旧 `DURATION_CONFLICT` 分支已从本包移除；`policy.js` 固定文案表保留该码以兼容历史回包）。
3. 容器与全部视频流的实测时长均须 ≤60 秒，任一 60.0001 或 61 都返回 `DURATION_EXCEEDS_60S`；不取整、不四舍五入、不加容差。
4. `measured.durationSeconds` 返回上述时长的**最大值**（不返回容器值、不返回较短值），`format`/`videoStreams` 等字段不变，不新增公共测量协议或持久字段。

**未改**：`site-media-persist.js` 的检测成功、固定程序摘要、参数摘要、清理确认、≤60 与「声明与检测差 ≤1 秒」检查；该 1 秒仍是声明核对，不搬作容器/流容差。`probe.js` 只更新来源注释，生命周期未动。

**有限差分声明**：本包 `verifyProbeOutput` **不再与** `media-probe-check/policy.js` 逐行同源；`assemble --verify` 的锚点只证明来源函数存在，不证明语义相同。旧工具、四样本、历史报告/JSON、程序与 ZIP 保持原字节，未随之修改。

**验证**（Node v22.22.2，未安装未切换）：`site-record-mvp` + `pages` **121/121**（基线 117 + 第 24 组 4 项）；第 24 组覆盖等值与两种差值方向、多视频流最大值在首/中/非首项、60/59.97 双向、60.0001/61 任一项超限、缺失/非法时长、声明差 >1 秒仍拒绝与恰为 1 秒通过、内容超限叠加清理失败／合法内容清理失败／关闭未知三类零正式写；其中一组穿真实 `detectProbe` → 真实固化处理器并断言最大值被写入候选。`assemble --verify` 4 对同源 + 锚点 7/7。

**反向对照**（每次按 sha256 `53831e9d…` 逐字节恢复）：A 恢复旧精确相等判定 → 4 项失败；B 改取最小值 → 3 项失败；C 只查容器超限 → 2 项失败。

**未验证**：锁定 n9.0.2-47 二进制对本次真实视频的实际输出、真实视频容器与视频轨各自时长、真机录制的时长分布、其它容器/多轨组合；本规则不认证元信息真伪，也不证明完整解码。真实手机发布与跨手机播放仍未执行。
