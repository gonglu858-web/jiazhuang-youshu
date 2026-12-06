# 现场视频检测最小验证 · 本地准备（未放行）

2026-11-06。技术起点 `5d00f20`，任务提交 `0c6699c`。目标：保留现有 CloudBase 与桶，准备**独立、受限、默认关闭**的服务端视频检测验证包。本轮终点是可审查的本地准备与缺口清单，**不是可部署闭环**。真实媒体检测、云端执行、跨手机业务均未验证。

**交付状态：本地准备待 Codex 集中审查，真实执行未放行。** 默认 `enabled=false`；即使人工改为 `true`，只要发行版本/摘要、运行兼容结论、固定素材、测试身份或环境任一未锁定，入口即 `DEPENDENCY_NOT_LOCKED` 拒绝启动（零下载、零临时目录、零子进程）。本轮不安装或执行新二进制，不部署、不上传、不调用云端、不改规则权限费用、不开通 CI、不读取凭据或真实素材。

## 1. 文件清单（miniapp/media-probe-check/，共 7 文件）

| 文件 | 作用 |
|---|---|
| `config.js` | 默认关闭开关、固定进程参数、上限（20 MiB / 60 s / 10 s / 64 KiB）；环境/身份/二进制均留空未锁定 |
| `candidate.js` | 已核实的可信 FFprobe 发行候选、许可证、最低系统、发布校验方式、兼容结论与待核对项（只读依据，不下载） |
| `manifest.js` | 固定 4 类合成素材计划（正常短片 / 60 秒 / 超 60 秒 / 损坏），fileID、摘要、预期时长全部未锁定 |
| `policy.js` | 纯策略：两阶段入口闸门、摘要/字节校验、固定参数、FFprobe JSON 严格校验、输出白名单 |
| `index.js` | 薄 Event 入口（`createHandler` + `exports.main`）：两阶段闸门 → 单次下载 → 同一份字节 → 唯一临时文件 → 一次非 shell 进程 → 严格校验 → 清理确认 |
| `package.json` | 部署包依赖清单（只列不安装），无脚本、无网关、无定时配置 |
| `offline/media-probe.test.cjs` | 唯一离线测试入口：真实导出/真实策略 + SDK/文件/进程边界替身 |

## 2. 发行来源与兼容结论（先查依赖，不自建工具链）

- **来源（有官方依据）**：[FFmpeg 下载页](https://www.ffmpeg.org/download.html) 明确 "FFmpeg only provides source code"，其 **Linux Static Builds** 官方链接指向第三方发行 [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds/releases)。因此不能写"官方二进制"。
- **固定候选（不绑定 latest）**：tag `autobuild-2026-11-05-12-48`，9.0 分支 asset `ffmpeg-n9.0.2-47-gb204e94e90-linux64-lgpl-9.0.tar.xz`（发行页显示约 130 MB）。`latest` 是浮动标签；保留策略为月末构建 2 年、最近 14 个每日构建。固定 tag 提供 `checksums.sha256` 且对每个 asset 逐项公布 `sha256:` 行。发行页公布值本轮**未与本地产物核对**，不写入产品配置、不作锁定依据。
- **许可证**：[FFmpeg legal](https://www.ffmpeg.org/legal.html)：默认 LGPL v2.1+，含 GPL 组件（如 x264）则整体 GPL v2+，无其他商业授权。候选取 `linux64-lgpl` 变体（不含 GPL-only 库）；合规清单含源码对应、configure 说明、about/EULA 声明、移除反向工程禁止等，内部自用仍须逐项评估，**非法律意见**。
- **最低系统（候选要求，非本函数实测）**：BtbN README 明确 linux64 = x86_64、glibc ≥ 2.28、Linux ≥ 4.18（RHEL/CentOS 8 基线）；每日 12:00 UTC 自动构建。
- **运行兼容（无依据 → 本轮首要阻断）**：[CloudBase 运行时文档](https://docs.cloudbase.net/cloud-function/runtime-support) 只列 Node.js 版本与语言绝对路径，**未给出底层 OS/glibc 版本，也未说明自定义二进制/层的支持**；[SCF FFmpeg 实践](https://cloud.tencent.com/document/product/583/51451) 证明云函数可随包携带媒体工具，但官方明确警告"自行编译的 FFmpeg 环境与云函数运行环境如果不同，可能会导致 FFmpeg 权限问题"，并要求用官方镜像编译，其示例是 SCF 流式转码应用（Python3.6 / COS 触发器 / CLS / 运行角色），不是本 CloudBase Event 函数的可用性证明；[SCF 镜像文档](https://cloud.tencent.com/document/product/583/50826) 本次只读查阅未取得可读正文。工单 202611065506 人工答复未回应 FFprobe 运行环境问题。**Node 版本号不能推定 CPU/glibc 兼容**；本项目云函数底层 glibc/OS、代码包体积上限、`/tmp` 空间、子进程与执行权限均无实证。
- **SDK 契约**：微信官方文档 `cloud.downloadFile({ fileID })` → `{ fileContent: Buffer, statusCode }`（错误为 `errCode`/`errMsg`）；项目 `memberAccess` 锁定 `wx-server-sdk@3.0.1`，但**项目内未安装该包，本轮也不安装**，无法从"实际包"复核 3.0.1 的调用与返回契约，已列为待核对项。现有适配器注释明确 3.0.1 只声明 `getTempFileURL`，不据此臆造对象元数据能力。
- **ffprobe 参数依据**：[ffprobe.html](https://www.ffmpeg.org/ffprobe.html) 明确写出 `-v/-loglevel error`、`-of/-output_format json`、`-show_format`、`-show_streams`、`-show_entries`、`-select_streams v`、`-i input_url`、`-f format`。本包固定数组只用这些有依据的选项。**文档未明确写出** `-protocol_whitelist`、`duration`、`format_name`、`nb_frames` 等字段语义，因此不凭参数名断言已隔离网络或本机文件；JSON 字段名与真实候选版本输出的对应关系列为待核对。

## 3. 实现边界（源码观察）

- 禁用分支在装载 SDK、下载、建临时目录、启动子进程**之前**返回 `ENTRY_DISABLED`；`preflight`（禁用/锁定/固定 sampleId）与 `authorize`（可信 OPENID/ENV）分两阶段，event 自报身份、fileID、URL、路径、命令、参数一律忽略。
- 只接受固定清单内的 `sampleId`；单次只下载一个预先批准的 fileID；**同一份 Buffer** 用于长度、SHA-256、临时文件与检测；摘要不符零启动。
- 唯一临时目录只写一件本地输入；Node 原生 `spawn`（`shell:false`，`stdio[0]='ignore'` 且显式关闭 stdin），固定参数数组，10 秒超时，stdout+stderr 合计 64 KiB；异常即停、不重试、不降级调用另一程序；`finally` 清理，清理失败不得成功；退出码非 0 / 信号终止 / 超时 / 输出超限均判未知或失败。
- 输出白名单只含 sampleId、实测字节/摘要、格式/视频流数/时长、工具版本绑定与固定失败码；不回显环境变量、凭据、签名链接、fileID、临时路径、文件正文或 stderr。
- 严格校验 JSON、有限正时长、视频流存在、格式白名单、容器/流时长矛盾、>60 秒；60.0 放行、60.0001 拒绝，不向下取整、不放宽容差。**完整解码损坏检测不是 FFprobe 元信息检查的天然保证**，不宣称可证明任意恶意文件完整性；SDK 整块下载的大小检查是"下载后限额"，不宣称已解决任意用户上传的下载前资源限额。

## 3.1 逐项可审查清单（本轮只读，不申请变更）

| 项 | 本包口径 |
|---|---|
| 实际 API 依据 | `cloud.downloadFile({fileID})→{fileContent:Buffer}`（微信官方，3.0.1 实际包未复核）；Node 原生 `child_process.spawn`、`crypto.createHash('sha256')`、`fs.mkdtempSync/writeFileSync/unlinkSync/rmdirSync`；FFprobe `-v error -of json -show_format -show_streams -i`（均有 ffprobe.html 依据） |
| 最小权限 | 只读一个预先批准的私有 fileID；**不写/不删对象、不签发短链、不新增 CAM 权限、不开 CI、不改存储规则**。固定测试身份为服务端白名单 OPENID，不是业务成员角色，也不复用生产成员表写入 |
| 候选规则（非本包内容） | 本包不改任何存储规则；`storage-check` 旧候选规则与结论沿用、不复制、不改写 |
| 素材/调用上限 | 每次仅 1 个 fileID、1 份 Buffer、1 个临时目录 1 件文件、1 次进程；单件 ≤20 MiB；输出 ≤64 KiB / 10 秒；时长 ≤60 秒。总调用次数与费用由**受控执行页逐次人工记账**，本包不伪称跨调用硬保证 |
| 失败停止 | 禁用/未锁定/非法 sample/身份环境不符/摘要或长度不符 → 零下载零启动；下载失败/临时写入失败/进程启动失败/error/超时/输出超限/退出异常/JSON 或时长不合格/清理失败 → 固定失败码，异常即停、不重试、不降级调用另一程序 |
| 回退方法 | 禁用 `enabled`；恢复实施前配置；保留失败清单与临时对象由执行页决定清理，不遍历删桶；不改写历史证据与消费记录 |

## 4. 本地实测（Node v22.16.0，全部离线合成）

命令：`node --test miniapp/media-probe-check/offline/media-probe.test.cjs`。真实 `exports.main` / `createHandler` / `policy.js` 参与，替身只覆盖 SDK、文件、进程、计时器边界；测试中不另写业务算法。

覆盖：默认关闭零副作用（含 `Module._load` 拦截证明 SDK 零装载）、启用但依赖未锁定、非法/未锁定 sampleId、event 自报身份无效、可信环境不一致、内容摘要不符与字节超限零启动、下载非 Buffer/失败不重试、合法单次（同一份字节、固定非 shell 参数、stdin 关闭、清理后成功、输出白名单）、12 组 FFprobe 输出校验（60 秒/超长/60.0001/无视频流/缺时长/N/A/Infinity/负时长/时长矛盾/非法 JSON/格式白名单/空输出）、`parseDuration` 纯策略、8 组进程边界（启动失败/error/超时/输出超限/退出码非 0/信号终止/临时写入失败/清理失败）、超时与超限均触发 kill、源码观察（默认关闭、清单留空、NOT_VERIFIED、固定 tag、无 shell/exec/跨目录 require、无脚本）。

**实测：36/36 通过、0 失败、0 跳过**（另有 6 文件 `node --check`、`check-pages` 9 路由、生产 `git diff` 为空）。替身通过不等于二进制或平台可用。

## 5. 固定素材计划（本轮不生成、不读取）

至多 4 件：`short-valid`（正常短片）、`boundary-60`（60 秒边界）、`over-60`（超长）、`corrupt`（损坏/伪装），每件 ≤20 MiB。优先复用项目已获准合成素材；没有则在执行页记录生成/获取方法与编码参数。**不拿文本占位当 MP4、不自行执行新媒体程序**。每件的预期时长须由编码参数或人工独立核验给出，不用待测 FFprobe 给自己出标准答案；`manifest.js` 中 `expectedDurationSeconds` 全部为 `null` 并标注 `UNVERIFIED`。

## 6. 未验证 / 阻断（分列）

- **源码观察**（已证实）：本包默认关闭、锁定项留空、无 shell/exec/HTTP/定时/部署脚本、依赖不跨目录引用；生产 `memberAccess`、身份权限链、草稿恢复、`storage-check` 旧成果、三个 proof、`env-gate`、PS1/L2、历史报告/反例/证据/消费记录均零改动。
- **JS 替身实测**（已证实）：上述本地断言只证明本包策略逻辑与边界编排，不代表 FFprobe 二进制、CloudBase 运行时或私有存储可用。
- **二进制实际执行**：本轮**未执行**。未下载候选包、未核对实际 SHA-256 / 解压后 ffprobe 单文件体积 / `-version` / `ldd` 动态依赖 / 执行权限；未核实 `linux64` 候选所需的 glibc≥2.28、Linux≥4.18、x86_64 是否与本项目云函数镜像匹配；未核对 LGPL 合规义务与第三方依赖许可证。
- **云端实际执行**：本轮**未执行**。未部署函数、未上传代码/素材、未调用云端、未开通 CI、未改规则/权限/费用；512 MB / 30 秒为候选初稿，未配置、未批准。
- **其他阻断**：CloudBase 运行时底层 OS/glibc 与自定义二进制支持无依据；SCF 官方镜像具体版本未取得；工单未答 FFprobe 运行环境；`wx-server-sdk@3.0.1` 实际包未安装、契约未从实际包复核；`-protocol_whitelist` 等隔离参数与 `format_name`/`duration` 字段语义文档未确证；正式区固化、下载前资源限额、短链真实有效期、跨手机媒体流程、完整解码损坏检测均未验证。

## 7. 下一次云端验证清单（本包不含部署命令，不自动执行）

只有依赖与样本**实际锁定**后才具备形成执行页的条件；空清单或缺二进制不得报可部署。执行页须列明并另行批准：

1. 固定 tag / asset / `checksums.sha256` 实际下载与核对（**不是自算摘要当发行真实性证明**），解压后 ffprobe 版本字符串、动态依赖、执行权限、单文件体积。
2. 真实云函数镜像的 glibc/OS/CPU 架构、`/tmp` 空间、子进程与代码包体积上限；新函数运行时（候选 Nodejs18.15/20.19、512 MB、30 秒）与现有 `memberAccess`（Nodejs16.13/256 MB/3 秒）分离，不迁移业务函数。
3. LGPL 合规义务与第三方依赖许可证核对；工单 202611065506 对 FFprobe 运行环境限制的答复。
4. 4 件固定合成素材的 fileID、实际 SHA-256、字节数、独立核验的预期时长；固定测试身份（可信 OPENID）与环境绑定值。
5. 调用次数上限（建议按执行页逐次人工记账，不伪称代码跨调用硬保证）、费用与预算、失败停止条件与回退（禁用入口、恢复实施前配置、对象清理决定）。
6. 若兼容条件仍无依据，按 Codex 方案比较"普通私有 COS + CI"后备；不自行编译工具链、不迁平台、不删减视频需求。

沿用：三个 proof 关闭、A/B maintenance 保持、R1 平台能力阻断、L2 未恢复；`AGENTS.md` 与 `artifacts/mvp-readonly-20261104/` 既有差异排除。

## 8. 2026-11-08 本地必要收尾（R1–R3）与四样本计划

**交付状态：本地收尾待 Codex 集中审核，真实媒体未执行。** 本节为既有小验证包的一次成组本地收尾，历史 §1–§7 全文保留、不改写；不新增成套证据脚本/JSON，不生成执行批准。接手 HEAD `3071813`（该提交只更新状态文档），`miniapp/media-probe-check/` 产品最后提交仍为 `43b31e7`，本轮无其他执行者的未提交改动被覆盖。

### 8.1 实际差分（仅 6 个包内文件 + 本节）

| 文件 | 本轮改动 |
|---|---|
| `config.js` | 固定服务端参数补 `-show_entries` / `-protocol_whitelist file` / `-format_whitelist ...`；新增 `limits.closeWaitMs=2000` 与 `probeBinaryExpectedSize`（真实配置仍 0/未锁定）。 |
| `candidate.js` | 新增 `verifiedBinary`（真实版本启动的大小/摘要/版本/来源，结论 `VERSION_START_VERIFIED_MEDIA_UNVERIFIED`）与 `inputRestrictionEvidence`（官方页面本轮未取得正文、MOV 外部引用选项缺项、非 OS 沙箱）。原 `runtimeCompatibility.verdict` 仍 `NOT_VERIFIED`。 |
| `manifest.js` | 四样本各补 `acquisition`（具体取得方法）、`independentBasis`（独立预期依据）、`expectedOutcome`；plan 补取得/独立依据/执行边界。所有 fileID、sha256、预期时长、`locked` 仍全部未锁定。 |
| `policy.js` | preflight 增加二进制预期大小检查；新增 `verifyBinary`（普通文件/实际大小/实际 SHA-256，预期与实际摘要分列）；`safeResponse` 白名单只增加固定收尾事实 `closeUnknown` / `cleanup`，不回显路径或凭据。 |
| `index.js` | R1 有界关闭生命周期、R2 启动前实际二进制读取（原生 fs/crypto）、R3 临时资源所有权与部分/失败清理事实；仍为单一薄入口，不新增文件、不跨目录 require。 |
| `offline/media-probe.test.cjs` | 唯一离线套件：原 36 项中 **35 项原样保留**，1 项（"输出白名单"）因**错误期待**调整——原用例同时带 stderr 却期待成功，R1 要求 stderr 非空即拒绝；改为无错误输出的合法单次验证白名单，另立 `PROBE_STDERR` 反例。夹具把字符串输出转成 Buffer 以贴合 Node 真实 `data` 事件；新增第 7–10 组 19 项覆盖 R1–R3 与源码观察。 |

文档侧：本节；`docs/当前状态.md` 更新；`docs/进展与待办.md`、`docs/WorkBuddy开发交接.md` 字节前置短记录（历史后缀完整保留）。生产 `memberAccess`、身份权限、施工/问题/现场记录、草稿、storage-check、PS1/L2、历史报告/反例/证据、已锁定二进制与 ZIP 均零改动。

### 8.2 测试实数与旧断言口径

命令仅一条：`node --test miniapp/media-probe-check/offline/media-probe.test.cjs`（本机 Node v22.16.0，全部离线合成）。**55/55 通过、0 失败、0 跳过、0 取消**；另做 6 个受改文件 `node --check` 与 `git diff --check`。未机械重跑全仓、业务页面或已通过的版本启动套件。历史反例脚本 `docs/证据/Codex媒体准备43b31e7复核-20261106.cjs` 与 JSON 原字节保留、未修改断言造绿；其断言针对 43b31e7，本轮产品新增启动前二进制校验与有界关闭，旧脚本缺少新边界替身，重跑会因新闸门提前失败，**不能以旧脚本退出码当作本轮产品回归判据**。

### 8.3 R1–R3 结论

- **R1 闭合**：`runProbeOnce` 记录 `attempted/spawned/closed/closeUnknown/killRequested/killAccepted/exit/signal` 与输出字节，保留最早失败；失败后立即停止累积/转换，先验证 Buffer 与剩余上限再保留字节（合计 64 KiB），stderr 非空即拒绝，不与合法 JSON 拼合判成功。失败只请求一次终止，最多 2 秒有界等待 close；**kill 返回 true 不当退出证明**；迟到 data/close 不改已冻结结果。进程未确认关闭时不清理临时文件、不声称收尾成功（`cleanup=NOT_ATTEMPTED_CLOSE_UNKNOWN`）；已确认关闭或未产生有效子进程才执行一次自有资源清理。缺流、订阅异常、启动异常都有适用收尾。测试覆盖 kill=false/抛错、close 不来、迟到输出、缺流/订阅异常、stderr、非 Buffer/超限、普通成功。
- **R2 闭合**：启动前用原生 `lstatSync/openSync/readSync/closeSync` + `crypto.createHash` 读取**实际**可执行文件，核对普通文件/非链接、实际大小与实际 SHA-256；缺失、形状、大小、摘要不符一律零下载零启动。结果分列 `expectedSha256` 与 `binarySha256`，成功回显的是**实际已验摘要**，不回显配置声称值；哈希相等不声明为 OS 拒写锁或装载原子性。固定参数由服务端构造，event 自报命令/路径/摘要/身份/fileID/URL 均不生效；`env` 只给 `LANG/LC_ALL`，不继承平台凭据。已取得的真实版本启动事实写入候选信息，明确"版本启动通过、媒体解析未验证"。同一下载 Buffer 的大小/摘要/临时文件消费链、可信 OPENID/环境白名单闸门保持不变。
- **R3 闭合**：`mkdtempSync` 成功即登记本次所有权；写入失败时只清理本次生成的固定文件/目录（不递归共享目录），清理事实 `PARTIAL_CONFIRMED/PARTIAL_UNCONFIRMED` 附在错误上不丢失。`cleanup` 返回 false/抛错记 `UNCONFIRMED`，保留原失败并分列清理事实；成功必须在退出与清理均确认后形成。测试用**真实默认边界函数 + 底层 fs 替身**覆盖 mkdtemp 成功/write 失败、unlink/rmdir 失败，以及失败路径 cleanup false/抛错。

### 8.4 四样本计划（本轮只准备方法，不生成/下载/读取素材）

| 样本 | 具体取得方法 | 独立预期依据（不用待测 FFprobe 自证） | 预期 |
|---|---|---|---|
| `short-valid` | 优先复用已获准合成素材；否则由受控执行页用固定发行 ffmpeg 的 lavfi testsrc2 生成 5 秒 / 30fps / 无音轨 MP4，记录完整命令、编码参数、字节数与 SHA-256 | 150 帧 ÷ 30fps = 5.0 秒，由生成参数与另一次人工/独立播放器核验 | 通过 |
| `boundary-60` | 同一固定合成链改为 1800 帧 / 30fps，其余参数一致，记录时间基准与摘要 | 1800 ÷ 30 = 60.000 秒精确边界，不接受播放器取整或容差 | 60.0 放行 |
| `over-60` | 同一固定合成链改为 1801 帧 / 30fps，其余参数一致 | 1801 ÷ 30 = 60.0333… > 60，验证不向下取整 | 拒绝 `DURATION_EXCEEDS_60S` |
| `corrupt` | 取同一已锁定短片副本，按明确字节操作覆盖关键结构（记录偏移/原始字节/替换字节/长度），生成后立即计算 SHA-256 | 独立依据是字节操作记录与容器结构说明；只覆盖该文件对应的失败分支（非法 JSON/无视频流/探测失败），不外推所有损坏均可识别 | 拒绝探测失败 |

四件每件 ≤20 MiB、最多 4 件；所有实际 fileID、字节数、SHA-256、独立核验预期时长以及 `expectedDurationSeconds` 仍为空/`null`/`false`。`60.0001` 等纯策略边界只用本地合成 JSON 测试，不冒充真实 MP4。本轮**不运行编码器、不执行媒体二进制、不创建样本、不读取真实素材**。

### 8.5 四分列与剩余阻断

- **源码观察**（已证实）：默认关闭、锁定项留空、无 shell/exec/HTTP/定时/部署脚本、依赖不跨目录、失败响应只增固定收尾枚举；生产业务、四 proof、A/B/C 停写、历史证据、已锁定二进制/ZIP 零改动。
- **替身测试**（已证实）：55/55 本地断言只证明本包策略与边界编排；SDK/文件/进程/计时器均为替身，不代表真实 CloudBase 或真实 `$set`/FFprobe 行为。
- **已有真实版本启动**（沿用，不重测）：固定 FFprobe 在目标云环境 Nodejs22.21 一次 `-version` 启动成功，二进制 `140345192` 字节 / SHA-256 `c6263f3e…` / 版本 `n9.0.2-47-gb204e94e90-20261105`，exitCode=0、signal=null、stderr=0。该结论只覆盖版本启动，不覆盖视频解析、私有对象固化、短链或跨手机媒体；旧平台临时 ZIP 残留保留、不重复删除。
- **尚未执行的视频检测**（明确未执行）：未部署/上传/调用云端、未运行媒体二进制、未生成或读取任何样本、未做真机或跨手机验证；真实视频时长/损坏检测、正式区固化、完整解码安全证明均未验证。**本地通过不等于可部署，不生成真实执行批准。**

具体缺项（不补造事实、不扩大搜索、不继续搭框架）：
1. **官方参数**：本轮一次有界访问 `https://ffmpeg.org/ffprobe-all.html` 失败（fetch failed），未取得正文；`protocol_whitelist`/`format_whitelist` 依据沿用 43b31e7 复核报告 §2，未冒充本轮重新核实。MOV/MP4 demuxer 外部引用控制选项（如 `allowed_extensions`）的固定版本说明**未取得**，本轮不选定、不声称已限制外部引用；固定参数组合也未经真实媒体运行验证，`show_entries` 字段与真实版本输出对应关系待核对。这些选项不是 OS 沙箱。
2. **SDK**：`wx-server-sdk@3.0.1` 实际包本轮未安装、未从实际包复核 `downloadFile` 契约；不安装依赖。
3. **可信身份**：固定测试 OPENID 与环境白名单未锁定；管理端空事件版本启动成功**不证明**下载测试具备微信 OPENID，不能改为信任 event 自报身份。
4. **样本与执行页**：四件素材的实际 fileID/字节数/SHA-256/独立核验时长未锁定；未来执行页还缺固定包摘要、函数名、四件私有素材准确 fileID/摘要、可信调用身份、调用次数与费用上限、预期拒绝与异常停止的区别、客户端拒绝规则与收尾。样本锁定和身份链就绪前保持 `DEPENDENCY_NOT_LOCKED` 拒绝。
5. 正常超长/损坏样本得到预期拒绝属于测试结果；非预期超时/未知/清理失败立即停止后续样本、不重试。当前不生成执行批准，不直接恢复原部署包入口。

下一检查点：Codex 一次集中审核本轮本地收尾；音频/视频真实执行、样本生成与云端验证仍须另列具体恢复执行范围并批准。

## 9. 2026-11-08 R1-a / R1-b / R2-a 集中返修（本地自测待 Codex 复核，真实媒体未放行）

接手基线 `5161710`（受审 `f990a74`），依据 `docs/Codex复核-视频检测收尾f990a74-20261108.md` §2–§6 与原任务书。只修剩余三组，**R3 已关闭不重做**；固定参数、事件输入隔离、超时/输出限额、真实版本启动结论沿用。历史 §1–§8 全文保留，不新增执行器/框架/成套证据工具。

### 9.1 差分

| 文件 | 改动 |
|---|---|
| `index.js` | R1-a：分开「spawn 同步抛错/未返回子进程」与「已返回子进程但缺 stdout/stderr」；后者先记录 `spawned=true`、注册 close 监听，再执行单次终止与 2 秒有界关闭确认，关闭未知零清理。R1-b：完整入口维护固定 `facts` 表，所有出口经 `report` 投影；合并进程生命周期、清理与二进制事实。R2-a：默认 `readBinary` 改为读取前 stat 普通文件/预期大小校验、有界分块增量 SHA-256（`hash.update`，无 chunks 缓存与 `Buffer.concat`）、短读/增长/大小不符检测、自有 fd 只关闭一次且失败前置拒绝。 |
| `policy.js` | `verifyBinary` 改按实际 stat 大小、增量摘要与 `closed===true` 核对（配置字符串不替代）；新增 `FACT_KEYS` / `projectFacts` 固定白名单，`safeResponse` 输出统一 `facts` 结构（未观察/未到达为 null）。 |
| `offline/media-probe.test.cjs` | 修正缺流错误期待；新增第 11–13 组覆盖完整入口最终事实、四类缺流完整入口、真实默认读取函数 + 底层 fs 替身、源码观察。两处键集合断言因 `facts` 新增而调整（见 9.3）。 |
| `README.md` / `docs/当前状态.md` / 两份交接文档 | 本节归并；状态与交接短记录字节前置（历史后缀完整保留）。 |

生产 `memberAccess`、四 proof、身份权限、施工/问题/现场记录、storage-check、PS1/L2、历史报告/反例/证据、已锁定二进制与 ZIP、其他验证模块均零改动；AGENTS.md、三处 artifacts、既有未跟踪交接文本排除。

### 9.2 R1-a / R1-b / R2-a 结论

- **R1-a**：已返回带事件/终止接口的子进程对象即记录归属；缺 stdout 或缺 stderr 都走「一次 kill → 订阅 close → 有界等待」，后续 close 到达则清理一次，始终不关闭则 `closeUnknown=true` 且 `cleanup=NOT_ATTEMPTED_CLOSE_UNKNOWN`、清理 0 次。同步 spawn 抛错仍单列为未产生子进程。测试覆盖缺 stdout/缺 stderr × 随后关闭/始终不关闭四类**完整 createHandler** 结果，断言 spawn、kill、close 订阅与 cleanup 实际次数。
- **R1-b**：最终报告固定含 `facts`（`attempted/spawned/closed/closeUnknown/killRequested/killAccepted/exit/signal/stdoutBytes/stderrBytes/cleanup/binaryExpectedSha256/binaryVerifiedSha256/binarySize/binaryClosed`）。所有出口结构一致；未观察或未到达保持 `null`，不补造成功；不含原始错误、路径、环境变量、凭据、临时路径或 stderr 正文。完整 handler 的成功、超时、kill 失败、缺流、读取失败、清理失败、默认关闭均检查最终报告，不只查内部函数。
- **R2-a**：关闭自有 fd 失败在下载素材、准备临时目录与启动程序之前形成 `BINARY_CLOSE_FAILED`，`closeSync` 只调用一次且不吞异常；读取前核对普通文件与 stat 预期大小（不符不打开、不读取）；有界分块增量 SHA-256，检测短读/增长/大小不符；实际大小、摘要、关闭事实都由 fs 与增量哈希得出，不由配置字符串替代。测试用**真实默认 readBinary + 底层 fs 替身**覆盖合法对照、关闭异常、读取前大小拒绝、短读、增长，并断言 `Buffer.concat` 零调用。

### 9.3 测试实数与旧断言口径

唯一离线套件 `node --test miniapp/media-probe-check/offline/media-probe.test.cjs`（Node v22.16.0，全离线合成）：**65/65 通过、0 失败、0 跳过、0 取消**；受改文件 `node --check` 与 `git diff --check` 通过。未机械重跑全仓或已通过的版本启动套件。

原断言调整并说明原因：①「缺流=未产生有效子进程可清理」为错误期待，改为完整入口的 kill/close/cleanup 次数与关闭事实断言；②「默认关闭 3 键」「成功输出白名单 11 键」因 R1-b 要求所有出口带固定 `facts` 结构，分别改为 4 键 / 12 键并新增事实断言。其余断言（含超时、输出限额、stderr、迟到输出、R3 部分清理、四样本未锁定）正文保留。历史反例脚本 `docs/证据/Codex媒体收尾f990a74复核-20261108.cjs` 与 JSON 原字节保留、未改断言造绿；其夹具针对上一版边界，本轮不作为回归判据。

### 9.4 四分列与剩余缺项

- **源码观察**（已证实）：默认关闭、锁定项留空、无 shell/exec/HTTP/定时/部署脚本、依赖不跨目录；`facts` 只含固定布尔/整数/枚举/摘要；默认读取边界无整份二进制缓存；生产业务与历史证据零改动。
- **替身测试**（已证实）：65/65 只证明本包策略与边界编排；SDK/文件/进程/计时器均为替身，不代表真实 CloudBase、真实 FFprobe 或真实 `$set` 引擎行为。
- **沿用的真实启动事实**（不重测）：固定 FFprobe 在目标云环境 Nodejs22.21 一次 `-version` 启动成功（140345192 字节、SHA-256 `c6263f3e…`、版本 `n9.0.2-47-gb204e94e90-20261105`、exitCode=0、stderr=0）。只覆盖版本启动。
- **尚未执行的媒体检测**（明确未执行）：未部署/上传/调用云端、未运行媒体二进制、未生成或读取任何样本、未做真机或跨手机验证；真实视频时长/损坏检测、正式区固化、完整解码安全证明均未验证。

**剩余缺项**（不补造事实、不扩大搜索、不继续搭框架）：①官方 `ffprobe-all` 页面本轮未重查（上轮一次有界访问失败），`protocol_whitelist/format_whitelist` 依据沿用 43b31e7 复核报告 §2，MOV/MP4 demuxer 外部引用控制选项固定版本说明仍未取得、未选定；固定参数组合与 `show_entries` 字段对应关系未经真实媒体运行验证，且不构成 OS 沙箱。②`wx-server-sdk@3.0.1` 实际包未安装、`downloadFile` 契约未从实际包复核。③可信测试 OPENID 与环境白名单未锁定；管理端空事件版本启动不证明下载测试具备微信 OPENID。④四件样本的 fileID/字节数/SHA-256/独立核验时长仍全部未锁定，仍只是取得计划；执行页还缺固定包摘要、函数名、私有素材准确 fileID/摘要、可信调用身份、调用次数与费用上限、预期拒绝与异常停止区别、客户端拒绝规则与收尾。样本锁定与身份链就绪前保持 `DEPENDENCY_NOT_LOCKED` 拒绝；不生成真实执行批准。

### 9.5 保护与边界

A/B/C 保持停写、四业务 proof 关闭、九项生产存储能力 false、L2 未恢复；不安装依赖、不执行媒体二进制、不生成或读取真实素材、不部署/上传/调用云端、不改角色/规则/费用。四样本继续未锁定。本轮无临时文件。本地通过不等于可部署；下一检查点仅 Codex 集中复核，真实媒体执行须另列具体范围并批准。

## 10. 2026-11-08 R1-c / R1-d 最小集中收尾（本地自测待 Codex 复核，真实媒体未放行）

接手基线 `57d929d`（受审 `4f2fb3b`），依据 `docs/Codex复核-视频检测返修4f2fb3b-20261108.md` §2–§5。**R2-a、R3 已关闭，R1-a 原四类缺流场景已通过**；固定参数、输入隔离、真实 FFprobe 版本启动结论沿用，不重测、不扩建工具。历史 §1–§9 全文保留。

### 10.1 差分（仅既有小验证包与必要记录）

| 文件 | 改动 |
|---|---|
| `index.js` | R1-c：取得子进程对象后、缺流/流订阅等任何早退之前，独立注册 `child.on('error', onError)`；移除流订阅 try 内的重复注册。R1-d：`lifecycle.stdoutBytes/stderrBytes` 初始为 `null`，两条流 data 收集都建立成功后才记为 `0`；prepareTemp 部分失败时把已知清理结果同步进 `facts.cleanup`。 |
| `offline/media-probe.test.cjs` | 新增第 14–16 组 8 项；既有 65 项断言正文保留，未修改历史反例。 |
| `README.md` / `docs/当前状态.md` / 两份交接文档 | 本节归并；状态与交接记录按既有规则字节前置（历史后缀完整保留）。 |

`policy.js`、config/candidate/manifest、生产业务、配置、其他工具模块、历史报告/反例/JSON、已锁定二进制与 ZIP 均零改动；**不改已认可的 R3 资源清理算法**，只补事实传递。AGENTS.md、三处 artifacts、既有两个未跟踪交接文本排除，未清理或覆盖。

### 10.2 R1-c / R1-d 结论

- **R1-c**：`error` 与 `close` 同为核心生命周期事件，取得子进程后立即独立注册，早于缺流判断与流订阅 try。缺流、订阅失败、终止期间与结算后晚到的 error 都由同一处理接住：`stop` 保留首错、最多一次 kill、有界 close；`settled` 后直接返回，不改变冻结结果。完整入口测试覆盖缺 stdout / 缺 stderr 后异步 error、流订阅失败后 error、正常结算后晚到 error；断言 `listenerCount('error')===1`、emit 不逃逸、kill/close 订阅/cleanup 实际次数与最终 facts，关闭未知零清理。不新增进程封装。
- **R1-d**：字节数明确为**受限收集口径**（64 KiB 限额内实际保留的有效收集字节），不要求无限收集或统计失败后的输出；未建立输出收集时为 `null`，正常建立收集且未收到字节才为 `0`，有输出如实累计、超限不补计。`prepareTemp` 部分失败时 `PARTIAL_CONFIRMED` / `PARTIAL_UNCONFIRMED` 均同步进 `facts.cleanup`，与顶层兼容字段一致；测试用真实默认 `prepareTemp` + 底层 fs 替身，检查完整 handler 结果与 unlink/rmdir/handler-cleanup 实际次数（零启动）。

### 10.3 实测数字与验证边界

本机实际 Node **v22.16.0**（复核方上轮为 v24.22.1，分列不混用）：唯一离线套件 `node --test miniapp/media-probe-check/offline/media-probe.test.cjs` → **73/73 通过、0 失败、0 跳过、0 取消**；`index.js` 与唯一离线测试 `node --check`、`git diff --check` 通过；提交态复跑一致。未机械重跑全仓、业务页面或已通过的版本启动套件。本轮新增 8 项断言均为正确行为，**未调整任何既有断言**、未修改历史反例脚本/JSON 造绿。

### 10.4 四类事实（分列）

- **源码观察**（已证实）：error 监听位置早于缺流早退、无重复注册；字节数初始未知、建立收集后才记 0；部分清理事实同步；默认关闭与锁定项留空、无新增封装/框架、生产与历史证据零改动。
- **替身测试**（已证实）：73/73 只证明本包策略与边界编排；SDK/文件/进程/计时器均为替身，不代表真实 CloudBase、真实 FFprobe 或事件循环实际行为。
- **沿用真实启动事实**（不重测）：固定 FFprobe 在目标云环境 Nodejs22.21 一次 `-version` 启动成功（140345192 字节、SHA-256 `c6263f3e…`、版本 `n9.0.2-47-gb204e94e90-20261105`、exitCode=0、stderr=0）；只覆盖版本启动。
- **尚未执行的媒体检测**（明确未执行）：未部署/上传/调用云端、未运行媒体二进制、未生成或读取样本、未做真机或跨手机验证；真实时长/损坏检测、正式区固化、完整解码安全证明未验证。

剩余缺项沿用 §9.4：官方 `ffprobe-all` 正文/MOV 外部引用选项固定版本说明未取得、固定参数组合未经真实媒体运行验证；`wx-server-sdk@3.0.1` 实际包契约、可信 OPENID/环境、四件样本与执行页字段未锁定；四样本仍未锁定，不生成真实执行批准。

### 10.5 保护与边界

四业务 proof 关闭、A/B/C 停写保持、L2 未恢复；不安装依赖、不执行媒体二进制、不生成或读取真实素材、不部署上传、不调用云端、不改权限费用。本轮无临时文件。本地通过不等于可部署；下一检查点仅 Codex 集中复核，真实媒体执行须另列具体范围并批准。
