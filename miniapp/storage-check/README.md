## 2026-11-10 Codex集中复核：27e28ca只读补证R1/R2本地关闭

R1-a码值共用敏感名单、R1-b两消息独立投影、R2实际调用计数通过。指定两套件49/49（26+23），Codex实际Node v24.22.1；开发者v22.22.2结果单列。历史三项缺陷复现均false，旧脚本/JSON不改。PREPARE_FAILED为固定失败标签；配置getter注入仅覆盖异常出口，不代表真机行为。无产品改动，不为README数字另开返修。手机故障原因仍未知，七步未通过，G1/diagnostic及四proof保持关闭；本轮未预览、未手机、未云调用、不生成执行批准。下一步仅准备另行批准的一次手机只读检查，本节点无需转发CodeBuddy。

详见[本轮报告](../../docs/Codex复核-师傅G1只读返修27e28ca-20261110.md)。下方保留各历史时点原文，包括46/46与旧消息描述；现行输出为errMsg/message分别投影。

# 现场记录存储最小隔离验证 · 本地准备包（R1–R4 返修后）

**状态：默认关闭，真实执行未放行。** 依据[方案 §2–§4](../../docs/Codex方案-现场记录存储最小隔离验证-20261105.md)与[复核 §2–§3](../../docs/Codex复核-存储准备4ac6e36-20261105.md)。本目录只做最小隔离验证的本地准备，不扩建通用工具；不部署、不上传、不运行云函数、不开通 CI、不安装依赖、不读取凭据、不改权限规则或费用、不创建或读取真实素材。

## 包边界（R4：自包含、可实际解析）

| 路径 | 作用 |
| --- | --- |
| `cloudfunctions/storageCheck/index.js` | 真实 `exports.main` 与 `createHandler`；**只 require 包内** `./config.js`、`./policy.js`、`./manifest.js` |
| `cloudfunctions/storageCheck/config.js` | 服务端权威配置（默认关闭、显式目标环境、上限、动作白名单） |
| `cloudfunctions/storageCheck/policy.js` | 服务端纯策略（入口、清单、授权、同源快照、响应白名单） |
| `cloudfunctions/storageCheck/manifest.js` | **服务端固定测试对象清单**（冻结） |
| `cloudfunctions/storageCheck/package.json` | 仅声明现有 `wx-server-sdk@3.0.1`，不安装 |
| `miniprogram/app.json` | 独立测试小程序包：只注册隔离测试页，不接生产首页 |
| `miniprogram/project.config.json` | 独立项目配置（`appid` 为方案 §2 固定目标小程序项目配置，非凭据/身份） |
| `miniprogram/config.js` | 客户端公开常量与清单 id 投影，**不含** fileID、摘要、允许参与人、已核验状态 |
| `miniprogram/pages/storage-check/*` | 隔离测试页（js/wxml/json），关闭时零请求、零云环境初始化 |
| `candidate-rule.json` | 候选规则全文、客服原文对照、有限模型说明、备份/回退、未验证项 |
| `offline/storage-check.test.cjs` | 唯一离线测试入口：真实模块/真实导出入口 + 内存边界替身 |
| 根 `config.js` / `policy.js` | **仅为历史复核脚本保留的兼容再导出**，真实包完全不引用 |

函数 `cloud.init({env: config.envId})` 显式绑定目标环境；服务端还核对可信运行时环境名（`TCB_ENV` / `SCF_NAMESPACE`，与生产 `memberAccess/index.js` 同口径，只读不回显）与平台上下文 `ENV`，任一不一致或都缺失即阻断。客户端 `envVersion` 只是本地版本门槛，**不是服务端可信版本证明**。G4 使用的 fileID 是清单冻结字符串，官方完整格式（可能含 `env.bucket`）未验证，函数不解析、不接受调用方 fileID。

## R1–R4 修复摘要

- **R1 固定清单绑定**：`event` 只选择 `objectId`。项目、cloudPath、fileID、允许参与人、允许动作、已核验状态、冻结字节/格式/时长/摘要/版本全部来自清单；调用方自报 `projectId` / `fileID` / `readBeforePublish` / `openid` 一律忽略。授权必须同时满足：清单对象级允许、清单项目与真实 `projects` 同源、真实成员关系（`users`/`project_members`/`app_admins` 只读）、`verified`、`allowedActions`。三个动作都走同一联合核验；未授权者不返回 URL 或 fileID。G4 是测试素材授权，不伪造业务"已发布"记录。
- **R2 预算口径 + S2 计数**：不再声称云函数入口能阻止平台对到达请求计费，也不跨调用累计。`controlledExecutionCallLimit=30` 是**受控执行页逐次人工记账**上限，代码不强制。单次调用内区分两类**实际远端尝试**：四次必要数据库 `get()` 在真实调用前逐次记 `databaseAttempts`（失败/抛错照计，不是预算上限）；存储请求（`getTempFileURL` / 官方同源快照）在**确认方法存在后、真实调用前**才同步预占 `storageAttempts`，预算 `maxStorageAttemptsPerInvocation=2`，真实抛错照计、**缺方法不计**。`cloud.init` / `getWXContext` 等本地接口不计远端请求；响应如实返回两个计数。人工总函数次数仍不等于所有计费请求数。素材数量/大小由固定清单静态限制（`checkManifest`）。页面会话动作数只是**本地节流**，页面重新打开不代表新批次许可，也不等于人工总预算。`issueTempUpload` 返回清单路径，不是一次性上传凭证——候选规则可绕过函数直接上传。
- **R3 同一对象事实**：`verifyMedia` 只接受**同一次**官方同源快照（`facts` + `contentBytes` + `version`）；比对实际 Buffer 长度与 `facts.bytes`、读取前后字节上限、允许格式、时长、版本，以及**清单冻结摘要**。`acceptedDigest` / `declared` 等调用方声明不参与；真实处理函数覆盖大小错配、内容变化、缺字段、超量反例。官方能力缺失时真实入口返回 `STEP_NOT_IMPLEMENTED`（G2 未实现/执行阻断），不补造事实、不手写解析或签名，也不留 `headObject` 占位执行路线。替身快照只验证策略，不证明平台幂等。
- **R4 可运行边界 + S1 上传发送器**：两个包各自自包含、真实模块 require 可解析；独立 `app.json` / `project.config.json` 注册测试页；页面参数链路 `chooseMedia(tempFilePath)` → `issueTempUpload(objectId)` → `wx.cloud.uploadFile(清单 cloudPath, tempFilePath)`，显式 `wx.cloud.init({env})`、本地版本门槛、只传 `objectId/action/envVersion`。**上传入口与动作入口共用会话动作上限**（WXML 按钮同闸门）；每次发送冻结本次 `objectId`、素材 `tempFilePath` 与返回的 `cloudPath`，在每个异步后续发送点核对页面世代/有效性与冻结对应关系——离页不继续上传、对象或素材变化不串用。上传失败或结果未知后 `uploadBlocked` 停住同路径重发，不自动清除/换号；跨页面重新进入的约束交人工执行清单，不建持久恢复框架。成功回调如实记录实际返回（fileID 存在性、对象、路径），不再写"本地未执行"。**G2 未实现**、**G3 未实现**，按钮如实禁用并标注；G4 短链与媒体查看标注格式/期限未验证。只有准备，不把按钮或替身通过当作可部署闭环。

## 实际 API / 依赖依据（逐项）

| 能力 | 依据 | 状态 |
| --- | --- | --- |
| `exports.main(event)`、`cloud.init({env})`、`cloud.database()`、`cloud.getWXContext()` | 生产 `memberAccess/index.js:1,5,7,15`；官方 `cloud-functions`、`auth-wechat-miniprogram` 技能文档 | 项目已在用；本包显式绑定环境，未部署 |
| 成员只读口径 `users/projects/project_members/app_admins`、memberId = `m_${sha256(projectId:userId).slice(0,40)}` | 生产 `service.js:8,108,113–119` | 复用现有集合与字段，不新建身份系统、不调用 identify |
| `cloud.getTempFileURL({fileList:[{fileID,maxAge}]})` | 生产 `site-media-service.js:210,224` | 唯一已确认存储 API；`maxAge` 是请求参数，实际过期未核实 |
| `wx.cloud.uploadFile({cloudPath,filePath})`、`wx.cloud.callFunction({name,config,data})` | 官方[安全规则文档](https://docs.cloudbase.net/storage/security-rules)示例、项目 `site-record-client.js` | 官方文档/项目用法；本桶归属与覆盖语义未实测 |
| 存储安全规则 `read/write`、`resource.openid`、`resource.path`、`auth.openid/uid` | 官方[安全规则文档](https://docs.cloudbase.net/storage/security-rules) | 文档已核对；**规则仅约束客户端，控制台与服务端始终可读写** |
| 对象同源快照／条件写／只写一次／内容 SHA-256 | 本环境 `site-media-service.js:197–228` 真实适配器九项能力全 false | **G2 未实现**：`wx-server-sdk@3.0.1` 无对应方法；不手写签名或媒体解析器 |
| 运行时临时凭证字段 | 官方 [SCF 环境变量](https://cloud.tencent.com/document/product/583/30228) | 仅文档；本包不读取或回显凭据，只比对非凭据环境名 |
| 媒体处理/CI 费用 | 官方[媒体处理费用](https://cloud.tencent.com/document/product/460/58120) | 单价与额度未核实，不开通、不预估 |

现有依赖 `wx-server-sdk@3.0.1`（不安装、不上传 `node_modules`）。确需新依赖仅可能为 COS 官方 Node SDK（GetMediainfo／条件写／对象事实），**版本未取得官方确证，不写死、不安装**；执行页按官方发布页核对后另行批准。

## 最小权限、上限、失败停止与回退

- 最小权限：函数仅读上述四个集合、读批准批次对象、调用 `getTempFileURL`；无写业务集合、无建集合、无规则变更、无删除、无定时器/HTTP 入口/任意 URL 代理/自动重试。
- 上限：单文件 20 MiB（双端 `MEDIA_RULES.MAX_FILE_BYTES`）、清单 ≤12 个对象/≤100 MiB、单次调用**存储请求** `storageAttempts ≤2`（数据库 `databaseAttempts` 另行如实计数、不塞进该上限）、页面 ≤5 动作/会话（本地节流）、短链 `maxAge` ≤600 s；`controlledExecutionCallLimit=30` 由**受控执行页**逐次人工记账，不等于所有计费请求数。
- 失败停止：按方案 §3 G0→G5，前一门槛失败即停；预期拒绝才算通过，网络错误/未知不冒充权限拒绝；任一意外成功即停。缺官方同源快照/条件写即 G2 阻断，不用 `HEAD` 后 `PUT` 冒充原子保护；未通过校验的候选对象只记待处置，不自动删除。
- G5 回退：禁用测试入口与函数写操作 → 恢复实施前保存的完整规则（不盲目覆盖他人中途改动）→ 回读确认 → 列新增对象精确清单、字节数与保留/清理决定 → 确认无正式记录；不遍历删桶。

## 分列：本地实测 / 源码观察 / 平台未验证

- **本地实测**（`offline/storage-check.test.cjs`）：真实 `require` 解析两个自包含包、真实 `exports.main` 与 `createHandler` + 内存 SDK/DB/快照替身；默认关闭零请求；R1 跨项目/未验证对象/自报布尔/移出成员零换链与合法对照；R2 真实导出连续调用、清单上限；R3 大小错配/替换摘要/读间变化/缺字段/超量与合法快照、G2 阻断；R4 环境绑定与页面参数链路；**S1** 真实页面方法下满 5 次零发送、超时后再点零重发、离页晚回零上传、选择变化不串素材、合法单次成功与如实结果；**S2** 真实 handler 与实际替身调用记录对照（正常换链 4 DB+1 存储、缺快照 4 DB+0 存储、存储抛错 1、中途 DB 失败只计实际、预算用尽新增存储 0）。替身只提供边界返回值，业务判定全部在产品模块内。
- **源码观察**：生产九项能力仍全 false、三个 proof 关闭、`site-records/` 未改、页面不注册生产首页、函数不含 `headObject` 占位、响应白名单剔除凭证形态键、候选规则有限模型说明（不覆盖 `auth.uid` 分支与实际平台语义）。
- **平台未验证**：本桶 `resource.openid` 首次赋值、`auth.uid` 分支、规则生效时间、客户端上传/删除实际拒绝、正式区服务端写保护、对象不可覆盖/版本控制/条件写、同源快照 API、视频时长事实、短链实际过期与旧链失效、CI/CAMRole、费用单价、真机与跨手机读取。

## 可执行范围（不自动执行）

Codex 集中审查后另形成一次云端执行页：G0 备份完整规则、确证角色/CI 状态与权限费用变更单、填合成白名单并置 `enabled:true`、确认官方 fileID 格式与同源快照 API 依据、列对象清单/字节/调用上限/预估费用与用户批准额度。人工按已批准执行页部署函数与测试页并按 G1→G5 执行；**G2/G3 当前未实现，缺官方 API 依据时该依赖步骤必须停止并单列，不得生成执行页或靠替身通过冒充闭环**。本包不含部署命令，不自动调用任何云资源。

**交付状态：本地准备待 Codex 审查，真实执行未放行。**

## 师傅手机 G1 七步原生页（2026-11-10，默认关闭）

依据[已批准方案](../../docs/Codex方案-师傅手机存储G1剩余验证-20261110.md)§2–§4 新增，完整交付见[交付说明](../../docs/CodeBuddy交付-师傅手机存储G1最小本地接线-20261110.md)。**状态：本地自测待 Codex 审核；云端与真机未放行。**

- 新增 `miniprogram/app.js`（最小 `App({})`）、`miniprogram/g1-config.js`（默认关闭、七步与固定坐标/内容/权限标记冻结）、`miniprogram/pages/native-g1/index.{js,wxml,json}`、`offline/native-g1.test.cjs`。`app.json` 以 `subPackages` 注册路由 `pages/native-g1/index`，主包 `pages` 与旧隔离页/旧配置/旧云函数/旧离线套件全部保持不变；分包可 require 主包 JS 见官方[使用分包](https://developers.weixin.qq.com/miniprogram/dev/framework/subpackages/basic.html)引用原则。
- 七步固定顺序：首次上传 `worker.txt` 必须成功且返回精确 fileID → 覆盖 `owner.txt` → 删除 `owner.txt` → 正式区新建 `forbidden-new.txt` → 覆盖 `sentinel.txt` → 删除 `sentinel.txt` → 对本人 `worker.txt` 取临时链接。后六项只有命中已实测固定权限拒绝信息才算预期拒绝；删除/取链逐文件核对 `fileList`，网络错误、超时、空链接、意外成功、畸形结果一律停链。每步人工点击一次，不自动串发。
- 单一专用本地键在发送前写 `pending` 占位并回读一致才发原生调用；双击、刷新重建、挂起、回调写盘失败都不重发；离页晚回只留痕不启动下一步。无清除/重置/重试入口，不声称跨设备硬上限。
- 原生调用只用 `wx.cloud.uploadFile / deleteFile / getTempFileURL` 并显式 `config:{env}`，不调用业务函数、不伪造身份；页面只显示步骤、实际发送次数、结果码、权限分类、文件级状态码、fileID 是否匹配、hasURL 与本机清理事实，不显示完整身份、签名链接或原始异常。
- 合成文字试件只写 `wx.env.USER_DATA_PATH` 下固定路径并回读内容；回调后只删除本页创建的那一个准确路径，本机清理与云操作分列，云端不清理。
- 本地实测：新套件 `offline/native-g1.test.cjs` 13/13、原套件 `offline/storage-check.test.cjs` 23/23（旧测试零改动）、JS/JSON 语法与 WXML 结构检查通过；三处定向变异反向对照均被断言抓出。平台/真机仍未验证：本页未编译、未预览、师傅未扫码，规则与实际拒绝形态、fileID/status/errMsg 真机表现、分包页打开方式均须另批执行页核对。

## 师傅手机 G1 本机存在性只读补证（2026-11-10，默认关闭）

依据[已确认方案](../../docs/Codex方案-师傅G1本机存在性只读补证-20261110.md)§2 新增，完整交付见[交付说明](../../docs/CodeBuddy交付-师傅G1本机存在性只读补证-20261110.md)。**状态：本地自测待 Codex 审核，真机未执行。**

- 复用现有 `pages/native-g1`，新增与七步互斥、默认关闭的只读模式（`g1-config.js` 的 `diagnostic`，`enabled:false`）。`g1.enabled` 仍 `false`；两者同时开启视为配置冲突，零云调用、零本机访问、零台账读写。
- 分流位置在 `wx.cloud.init` 与旧台账 `restore()` 之前；`onStep` 在只读模式或配置冲突下于方法入口直接返回（不只隐藏按钮），因此直接调用旧发送方法也零云请求。目标 AppID 与 `develop/trial` 门槛保留。
- 只检查配置第 1 步对应的固定路径 `USER_DATA_PATH/storage-check-20261110-worker.txt`（由 `batchId` + 第 1 步 `localName` 构成，无输入框）：每次点击先同步占用，随后最多一次 `accessSync`；双击、重入、页面重建、离页后都不再调用；接口不可用时 `accessCalls=0` 且不重试。
- 结果分三类：接口不可用 / 正常返回（只表示本次可访问，不推断普通文件、可删除或可上传）/ 抛错（不推断文件不存在）。错误字段只按 `code`/`errCode`/`errno`/`errMsg`/`message` 读取**自身数据属性描述符**，不触发 getter、不调用 `toString`/`toJSON`、不展开 `stack`/`cause`；码值限有限整数或短安全 token，消息封顶 120 字符并把固定路径/`USER_DATA_PATH` 替换为 `<固定试件>`/`<本机目录>`，含链接、凭据或未知路径即整体 `<已屏蔽>`。
- 零副作用：不读文件内容、不枚举目录、不创建/覆盖/删除、不读写旧台账或业务缓存、不写任何持久键、不发起云或网络请求；结果仅内存展示，离页后零更新。无清除、重置、重试入口。
- 本地实测：`offline/native-g1.test.cjs` **23/23**（原 17 + 第 18 组 6）、原 `offline/storage-check.test.cjs` **23/23**（零改动），合计 **46/46**；五处定向变异反向对照均被断言抓出；JS/JSON/WXML 与 `git diff --check` 通过。未编译、未预览、师傅未扫码，真机 `accessSync` 错误形态与 `USER_DATA_PATH` 实际取值仍未验证。

## 师傅手机 G1 真机缺失包装最小适配（2026-11-10，本地自测待 Codex 复核）

依据[最小适配任务](../../docs/CodeBuddy任务-师傅G1真机缺失包装最小适配-20261110.md)与[真机执行记录](../../docs/Codex记录-师傅G1只读补证执行-20261110.md)，完整交付见[交付说明](../../docs/CodeBuddy交付-师傅G1真机缺失包装适配-20261110.md)。**状态：本地自测待 Codex 复核，真机未复验。**

- 真机已观察：`code`/`errCode`/`errMsg` 缺席，`errno` 为数值 `1300002`，`message` 为 `accessSync:fail no such file or directory, access '<本次调用路径>'`。旧判定只读 `code` 与两条不带路径的固定消息，故同形错误被判 `unknown`，第 1 步停在本机缺失检查。
- 现判定：仅当「`errno` 严格等于数值 `1300002` + `message` 严格等于以本次 `probeLocal` 参数构造的完整正文 + `code`/`errCode`/`errMsg` 三者均缺席」同时成立才认 `absent`；路径取自本次调用参数，不从正文提取，不解码、不做斜杠归一化、不做前后缀/子串匹配。
- 字段仍只读**自身数据属性描述符**，不触发 getter、不调用 `toString`/`toJSON`；访问器、描述符读取抛错、额外冲突码值、第二条冲突消息、错路径、附加尾文、`13000020`、字符串 `'1300002'`、缺 `errno`、`EIO` 与权限码一律 `unknown`，创建前零写入、零云调用、不写台账。
- 既有对照不放宽：精确 `ENOENT`、`accessSync:fail file not found`、`accessSync:fail no such file or directory` 仍认缺失；现存文件仍 `present`（零覆盖零删除）；所有权丢失、清理前读失败、删除失败仍 `confirmed=false`。七步参数、权限判定、台账协议未改，G1 与 diagnostic 仍 `false`。
- 本地实测：`offline/native-g1.test.cjs` **29/29**（原 26 + 第 20 组 3）、原 `offline/storage-check.test.cjs` **23/23**（零改动），合计 **52/52**（Node v22.22.2）；旧实现反向对照 3 项失败，三处定向变异各 1 项失败；JS/JSON/WXML 与 `git diff --check` 通过。
- 未验证：本轮只由合成替身与截图字段驱动，**真机未复验**；`USER_DATA_PATH` 实际取值、微信官方完整错误契约、是否还有其它包装形态、上传权限与正式区禁写均未知。上方 46/46 与 49/49 段落为历史时点记录，不回写。

## 缺失接受范围返修复核（2026-11-11）

`003b4a6` 的 R1-a/R1-b **本地项已通过Codex复核**：errCode只核对一致性、自身undefined不混同缺席。Codex实际Node v24.22.1指定两套件55/55；历史反例只读复跑两项均不复现，完整七步替身仍通过。详见[集中复核](../../docs/Codex复核-师傅G1缺失收紧003b4a6-20261111.md)。旧数字保留为历史。G1/diagnostic仍关闭，真机未复验、七步未通过、执行未批准；本节点无需继续本地返修。

## 已存结果只读展示（2026-11-11，本地自测待 Codex 审核；手机未执行）

依据[只读展示任务](../../docs/CodeBuddy任务-师傅G1已存结果只读展示-20261111.md)，完整交付见[交付说明](../../docs/CodeBuddy交付-师傅G1已存结果只读展示-20261111.md)。**状态：本地自测待 Codex 审核，手机未执行。**

- 新增默认关闭的第三模式 `storedResult.enabled`（`mode` 仅作标识），与 `enabled`、`diagnostic.enabled` 三方互斥：任意两个以上同开即配置冲突，零云请求、零本机访问、零台账读写。三开关全关时行为与此前一致。
- 只读分支在 `wx.cloud.init`、旧 `restore()` 与任何文件接口之前返回；沿用 `appId` 与 `develop`/`trial` 门槛，门槛不满足时零台账读取。
- 只读一次原台账键（`config.storageKey`），复用既有 `readRecord`/`validRecord`；不写、不清、不迁移、不读其它键、不碰本机试件或目录、不调身份/云/网络。
- 投影固定白名单：`category`/`state`/`step`/`sends` 与 `outcome` 的 `code`/`kind`/`permissionClass`/`statusCode`/`marker`/`hasURL`/`fileIDMatched`；记录里的附加字段（身份、fileID、路径、链接、原始异常）一律不进页面。原始 SDK 异常与本机清理结果台账未保存，固定显示 `NOT_RECORDED`（无法恢复）。
- 分述：`none`/`corrupt`/`pending`/`settled`/`stopped` 各自成文；`unknown`/`malformed`/`unexpected_success` 照原分类显示、不改判权限拒绝；`settled` 只表示当步历史分类，不推进下一步、不宣称整套完成。无执行／重试／重置／清除入口，直接调用 `onStep`/`onDiagnose` 亦零副作用。
- 本地实测（Node v22.22.2）：`offline/native-g1.test.cjs` **37/37**（原 32 + 第 22 组 5）、原 `offline/storage-check.test.cjs` **23/23**（零改动），合计 **60/60**；四处定向变异（只读分支执行旧 `restore`／投影额外带 `fileID`／第 7 步 `settled` 标记完成／`unknown` 改判 `denied`）分别 4/1/1/1 项失败，产品文件按 sha256 逐字节恢复。
- 未验证：**手机未执行**，真机台账实际内容、`wx.getStorageSync` 返回形态（字符串或对象）、分包页预览打开方式均未知。上方 46/46、52/52、55/55 段落为各自时点记录，不回写。
