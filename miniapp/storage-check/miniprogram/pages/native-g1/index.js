'use strict';
// 师傅手机存储 G1：默认关闭的七步原生测试页（独立包内，非生产页面）。
// 依据 docs/Codex方案-师傅手机存储G1剩余验证-20261110.md §2–§4：
// - 七步固定顺序、固定路径/内容/环境，页面不接受身份、路径或动作的自由输入；
// - 每步人工点击一次，前一步符合预期才解锁下一步，不自动串发；
// - 发送前把「已占用」持久占位并回读一致，才调用原生 wx.cloud 接口；
// - 双击/刷新重建/挂起/回调写盘失败都不重复发送；未知、意外成功、畸形结果立即停链；
// - 离页晚回只完成原步骤留痕，不刷新失效页面、不启动下一步；
// - 删除/取链检查单文件结果；只有受审固定权限拒绝信息才算预期拒绝；
// - 不调用业务函数、不伪造身份、不显示完整身份/签名链接/原始异常；
// - 本机试件只清理本页创建的准确路径，本机清理与云操作分列，云端不清理。
// 无清除、重置、重试入口；本地替身通过不代表平台或真机验收。
// 另含与七步互斥、默认关闭的本机存在性只读补证模式（只观察固定路径能否访问，零云请求）。
const config = require('../../g1-config.js');

const KINDS = Object.freeze(['success', 'denied', 'unexpected_success', 'unknown', 'malformed']);
const CODES = Object.freeze(['OK', 'PERMISSION_DENIED', 'UNEXPECTED_SUCCESS', 'UNKNOWN', 'MALFORMED']);
const CLASSES = Object.freeze(['ALLOWED', 'DENIED', 'UNEXPECTED', 'UNKNOWN', 'MALFORMED']);
const STATES = Object.freeze(['pending', 'settled', 'stopped']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function safeText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

// 结果类别与固定码/权限分类一一对应，互相矛盾的字段不认证为可信结果（R2）。
const OUTCOME_PROFILE = Object.freeze({
  success: Object.freeze({ code: 'OK', permissionClass: 'ALLOWED' }),
  denied: Object.freeze({ code: 'PERMISSION_DENIED', permissionClass: 'DENIED' }),
  unexpected_success: Object.freeze({ code: 'UNEXPECTED_SUCCESS', permissionClass: 'UNEXPECTED' }),
  unknown: Object.freeze({ code: 'UNKNOWN', permissionClass: 'UNKNOWN' }),
  malformed: Object.freeze({ code: 'MALFORMED', permissionClass: 'MALFORMED' })
});
// 该步骤「settled」必须逐项等于的形状：步骤预期、文件级状态、链接与坐标匹配事实。
function expectedSettledOutcome(step) {
  const spec = config.steps[step - 1];
  const success = spec.expect === 'success';
  const fileLevel = spec.action !== 'uploadFile';
  return { kind: success ? 'success' : 'denied',
    code: success ? 'OK' : 'PERMISSION_DENIED',
    permissionClass: success ? 'ALLOWED' : 'DENIED',
    statusCode: fileLevel ? 1 : null,
    hasURL: false,
    fileIDMatched: success || fileLevel,
    marker: success ? '' : (fileLevel
      ? config.denialFamilies.file.marker : config.denialFamilies.upload.marker) };
}
function validOutcome(outcome, step, state) {
  if (!isPlainObject(outcome)) return false;
  if (outcome.step !== step) return false;
  if (!KINDS.includes(outcome.kind) || !CODES.includes(outcome.code) ||
      !CLASSES.includes(outcome.permissionClass)) return false;
  const profile = OUTCOME_PROFILE[outcome.kind];
  if (outcome.code !== profile.code || outcome.permissionClass !== profile.permissionClass) return false;
  if (outcome.marker !== '' && !config.denialTokens.includes(outcome.marker)) return false;
  if (outcome.statusCode !== null && !Number.isSafeInteger(outcome.statusCode)) return false;
  if (typeof outcome.hasURL !== 'boolean' || typeof outcome.fileIDMatched !== 'boolean') return false;
  if (state === 'settled') {
    const expected = expectedSettledOutcome(step);
    for (const key of Object.keys(expected)) {
      if (outcome[key] !== expected[key]) return false;
    }
  }
  // stopped 不得对应成功放行；pending 的 outcome 必须为 null。
  if (state === 'stopped' && outcome.kind === 'success') return false;
  return true;
}
// 单一专用窄本地键：批次/环境/AppID 与步骤、attempted、发送次数、结果、下一步。
// R2：联合校验 step/sends/outcome.step/结果字段/state，矛盾记录一律判为不可识别。
function validRecord(row) {
  if (!isPlainObject(row) || row.schema !== config.schema ||
      row.batchId !== config.batchId || row.envId !== config.envId ||
      row.appId !== config.appId || row.attempted !== true) return false;
  if (!Number.isInteger(row.step) || row.step < 1 || row.step > config.totalSteps) return false;
  if (!STATES.includes(row.state)) return false;
  // 每步恰好一次原生调用：发送次数必须等于已记录步骤。
  if (!Number.isSafeInteger(row.sends) || row.sends !== row.step) return false;
  if (typeof row.workerVerified !== 'boolean') return false;
  if (row.state === 'pending') {
    if (row.outcome !== null || row.nextStep !== null) return false;
  } else {
    if (!validOutcome(row.outcome, row.step, row.state)) return false;
    if (row.state === 'settled') {
      if (row.step < config.totalSteps && row.nextStep !== row.step + 1) return false;
      if (row.step === config.totalSteps && row.nextStep !== null) return false;
    } else if (row.nextStep !== null) return false;
  }
  if (row.nextStep !== null &&
      (!Number.isInteger(row.nextStep) || row.nextStep < 2 || row.nextStep > config.totalSteps)) return false;
  const verified = row.step > 1 || (row.state === 'settled' && row.step === 1);
  return row.workerVerified === verified;
}
// 错误字段只在「精确 token」层面比较；数字按字符串化后整体比较，不做任何子串匹配（R1）。
function errorToken(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}
// 只取「自身数据属性」：不触发 getter、不调用 toString/toJSON；描述符读取失败即不可判定。
function ownDataField(container, key) {
  let descriptor = null;
  try { descriptor = Object.getOwnPropertyDescriptor(container, key); }
  catch (error) { return { state: 'unreadable' }; }
  if (!descriptor) return { state: 'absent' };
  if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) return { state: 'accessor' };
  return { state: 'value', value: descriptor.value };
}
const ABSENT_FIELDS = Object.freeze(['code', 'errCode', 'errno', 'errMsg', 'message']);
// R3：只把精确 ENOENT / 固定缺失包装认作「明确不存在」；EIO、接口缺失、异常正文属未知。
// 2026-11-10 原师傅手机实测第三种形态：code/errCode/errMsg 缺席、errno 为数值 1300002、
// message 为「…, access '<本次调用路径>'」。该形态只按三者同时精确相等认定；其它组合一律未知。
function isExplicitAbsent(error, localPath) {
  if (!error || typeof error !== 'object') return false;
  const absent = config.localAbsent;
  const fields = {};
  for (const key of ABSENT_FIELDS) {
    const field = ownDataField(error, key);
    // 访问器或不可读字段不参与判定：不取正文、不重试，直接按未知处理。
    if (field.state === 'unreadable' || field.state === 'accessor') return false;
    // 已出现但值为 undefined 的受控字段属畸形，不混同「缺席」（R1-b）。
    if (field.state === 'value' && field.value === undefined) return false;
    fields[key] = field;
  }
  const valueOf = key => (fields[key].state === 'value' ? fields[key].value : undefined);
  const wrapper = absent.deviceWrapper;
  // 形态一（本轮手机已观察）：三个码值字段「真正缺席」（无自身属性）+ errno 精确数值 +
  // message 精确绑定本次调用路径。
  if (fields.code.state === 'absent' && fields.errCode.state === 'absent' &&
      fields.errMsg.state === 'absent' && valueOf('errno') === wrapper.errno &&
      typeof localPath === 'string' && localPath.length > 0 &&
      typeof valueOf('message') === 'string' &&
      valueOf('message') === wrapper.pathMessagePrefix + localPath + wrapper.pathMessageSuffix) {
    return true;
  }
  // 数值 errno 只在本轮观察的完整组合下成立；只要不是真正缺席就不走旧分支。
  if (fields.errno.state !== 'absent') return false;
  // 形态二/三：已认可的 ENOENT（code）与两条不带路径的固定消息。
  // errCode 只做一致性核对，不单独构成缺失接受入口（R1-a）；出现的每个字段都必须整体等于白名单 token。
  const code = valueOf('code');
  const errCode = valueOf('errCode');
  const errMsg = valueOf('errMsg');
  const message = valueOf('message');
  const codeApproved = code !== undefined && absent.codes.includes(code);
  const errCodeApproved = errCode !== undefined && absent.codes.includes(errCode);
  const errMsgApproved = errMsg !== undefined && absent.messages.includes(errMsg);
  const messageApproved = message !== undefined && absent.messages.includes(message);
  if ((fields.code.state === 'value' && !codeApproved) ||
      (fields.errCode.state === 'value' && !errCodeApproved) ||
      (fields.errMsg.state === 'value' && !errMsgApproved) ||
      (fields.message.state === 'value' && !messageApproved)) {
    return false;
  }
  return codeApproved || errMsgApproved || messageApproved;
}
// 本机清理事实（固定 token，不含路径正文或异常正文）。
const LOCAL_FACT = Object.freeze({
  notApplicable: Object.freeze({ attempted: false, confirmed: true, owned: false,
    reason: 'NOT_APPLICABLE' }),
  existenceUnknown: Object.freeze({ attempted: false, confirmed: false, owned: false,
    reason: 'EXISTENCE_UNKNOWN' }),
  creationUnknown: Object.freeze({ attempted: false, confirmed: false, owned: false,
    reason: 'CREATION_UNKNOWN' })
});
// 只读补证在单个小程序运行实例内最多一次：页面重建不构成新的执行授权。
// 仅进程内变量，不写任何持久键；小程序重新启动才算新的运行实例。
const diagSession = { used: false };

Page({
  data: {
    enabled: false, envAllowed: false,
    notice: '验证入口默认关闭：本地准备页，真实执行未放行。',
    currentStep: 1, stepLabel: config.steps[0].label, totalSteps: config.totalSteps,
    sends: 0, busy: false, blocked: false, pendingCheck: false, stopped: false, completed: false,
    result: null, localCleanup: null,
    diagnostic: false, diagBusy: false, diagDone: false, diagStopped: false,
    diagNotice: '', diagResult: null,
    storedView: false, storedNotice: '', storedResult: null
  },
  onLoad() {
    this.active = true;
    this.busyInternal = false;
    this.diagnoseUsed = false;
    this.configConflict = false;
    this.epoch = (this.epoch || 0) + 1;
    const diagnosticOn = config.diagnostic && config.diagnostic.enabled === true;
    const storedOn = config.storedResult && config.storedResult.enabled === true;
    // 任一两个以上开关同时开启属配置冲突：不按优先级进入任一模式，零云调用、零本机访问、零台账读写。
    const modeCount = [diagnosticOn, storedOn, config.enabled === true]
      .filter(open => open === true).length;
    if (modeCount > 1) {
      this.configConflict = true;
      this.setData({ enabled: false, diagnostic: false, storedView: false, blocked: true,
        notice: '多个模式开关同时开启属配置冲突，已停止；零云请求、零本机访问、零台账读写。' });
      return;
    }
    // 已存结果只读展示：在 cloud.init、旧台账 restore 与任何文件接口之前分流，三者都不执行。
    if (storedOn) {
      let info = null;
      try { info = wx.getAccountInfoSync && wx.getAccountInfoSync().miniProgram; }
      catch (error) { info = null; }
      if (!info || info.appId !== config.appId ||
          !config.allowedVersions.includes(info.envVersion)) {
        this.setData({ enabled: false, storedView: false, envAllowed: false, blocked: true,
          notice: '仅目标小程序开发版/体验版可用；本地门槛不满足，零台账读取、零云请求。' });
        return;
      }
      this.showStoredResult();
      return;
    }
    // 只读补证模式：在 cloud.init 与旧台账 restore 之前分流，二者都不执行。
    if (diagnosticOn) {
      let info = null;
      try { info = wx.getAccountInfoSync && wx.getAccountInfoSync().miniProgram; }
      catch (error) { info = null; }
      if (!info || info.appId !== config.appId ||
          !config.allowedVersions.includes(info.envVersion)) {
        this.setData({ enabled: false, diagnostic: false, envAllowed: false, blocked: true,
          notice: '仅目标小程序开发版/体验版可用；本地门槛不满足，零本机访问、零云请求。' });
        return;
      }
      // 页面重建或回退重进都不构成新的执行授权：本次运行已用掉唯一一次时不再提供入口。
      const used = diagSession.used === true;
      this.diagnoseUsed = used;
      this.setData({ enabled: false, diagnostic: true, envAllowed: true, diagDone: used,
        notice: '本机存在性只读检查：固定路径、每次会话最多一次；零云请求、零文件读写。',
        diagNotice: used
          ? '本次运行已执行过唯一的只读检查；重建或重进页面不构成新的执行授权。'
          : '尚未检查。' });
      return;
    }
    // 零请求：默认关闭时不初始化云环境、不读本机文件、不发任何原生调用。
    if (config.enabled !== true) {
      this.setData({ enabled: false, notice: '验证入口默认关闭：零云请求；开启仅在另行批准执行时。' });
      return;
    }
    let info = null;
    try { info = wx.getAccountInfoSync && wx.getAccountInfoSync().miniProgram; }
    catch (error) { info = null; }
    if (!info || info.appId !== config.appId ||
        !config.allowedVersions.includes(info.envVersion)) {
      this.setData({ enabled: false, envAllowed: false,
        notice: '仅目标小程序开发版/体验版可用；本地门槛不满足，零云请求。' });
      return;
    }
    try { wx.cloud.init({ env: config.envId }); }
    catch (error) {
      this.setData({ enabled: false, blocked: true, notice: '云环境绑定失败，已停止；零云请求。' });
      return;
    }
    this.setData({ enabled: true, envAllowed: true });
    this.restore();
  },
  onUnload() {
    // 只作废页面世代；不清除记录、不重试、不自动进入下一步。
    this.active = false;
    this.epoch = (this.epoch || 0) + 1;
  },
  pageValid(epoch) { return this.active === true && this.epoch === epoch; },
  readRecord() {
    let raw;
    try { raw = wx.getStorageSync(config.storageKey); }
    catch (error) { return { state: 'corrupt' }; }
    if (raw === '' || raw === null || raw === undefined) return { state: 'none' };
    let value = raw;
    if (typeof raw === 'string') {
      try { value = JSON.parse(raw); }
      catch (error) { return { state: 'corrupt' }; }
    }
    if (!validRecord(value)) return { state: 'corrupt' };
    return { state: 'ok', record: value };
  },
  // 写盘 + 回读逐字段一致；任何失败或畸形一律返回 false（调用方零发送/保持占用）。
  writeRecord(row) {
    if (!validRecord(row)) return false;
    try { wx.setStorageSync(config.storageKey, JSON.stringify(row)); }
    catch (error) { return false; }
    const read = this.readRecord();
    return read.state === 'ok' && JSON.stringify(read.record) === JSON.stringify(row);
  },
  restore() {
    const read = this.readRecord();
    if (read.state === 'corrupt') {
      // R2：矛盾记录原字节保留，零发送，绝不显示完成；按钮同闸门关闭。
      this.setData({ blocked: true, pendingCheck: true, stopped: false, completed: false,
        sends: 0, result: null, localCleanup: null,
        notice: '本机记录内部矛盾或无法识别，已停止；零发送、不显示完成，不清除、不重试。' });
      return;
    }
    if (read.state === 'none') {
      this.setData({ currentStep: 1, stepLabel: config.steps[0].label, sends: 0,
        notice: '本地门槛已通过；请人工点击执行第 1 步，每步只点击一次。' });
      return;
    }
    const row = read.record;
    if (row.state === 'pending') {
      this.setData({ pendingCheck: true, blocked: true, sends: row.sends,
        currentStep: row.step, stepLabel: config.steps[row.step - 1].label,
        notice: '本机已有未结算的发送占用，只展示待核对，不再发送。' });
      return;
    }
    if (row.state === 'stopped') {
      this.setData({ stopped: true, blocked: true, sends: row.sends,
        currentStep: row.step, stepLabel: config.steps[row.step - 1].label,
        notice: '上一笔已因未知或意外结果停止；不重试、不清除、不重置。' });
      return;
    }
    const next = row.nextStep;
    this.setData({ sends: row.sends, currentStep: next || row.step,
      stepLabel: next ? config.steps[next - 1].label : config.steps[row.step - 1].label,
      completed: next === null, blocked: false, stopped: false,
      notice: next ? `第 ${row.step} 步已留痕；请人工点击执行第 ${next} 步。`
        : '七步已按预期完成；仍为本地测试，不代表平台或真机验收。' });
  },
  // 已存结果只读：只读一次原台账键，固定字段投影。记录里的附加字段一律不进页面；
  // 原始 SDK 异常与本机清理结果台账未保存，只能标「未记录」，不从其它字段反推或补值。
  storedProjection(read) {
    if (read.state !== 'ok') {
      return { category: read.state, state: '', step: null, sends: null, outcome: null,
        rawError: 'NOT_RECORDED', localCleanup: 'NOT_RECORDED' };
    }
    const row = read.record;
    const outcome = row.outcome === null ? null : {
      code: row.outcome.code, kind: row.outcome.kind,
      permissionClass: row.outcome.permissionClass, statusCode: row.outcome.statusCode,
      marker: row.outcome.marker, hasURL: row.outcome.hasURL,
      fileIDMatched: row.outcome.fileIDMatched
    };
    return { category: 'ok', state: row.state, step: row.step, sends: row.sends,
      outcome, rawError: 'NOT_RECORDED', localCleanup: 'NOT_RECORDED' };
  },
  // 只读入口：不初始化云、不调 restore、不碰试件或目录；分类照实展示，不推进下一步。
  showStoredResult() {
    const read = this.readRecord();
    const projection = this.storedProjection(read);
    let text;
    if (projection.category === 'none') {
      text = '本机台账没有已保存的结果：未执行或未落盘；本次只读展示，不写入、不重试。';
    } else if (projection.category === 'corrupt') {
      text = '本机台账内容矛盾或无法识别：原字节保留、只读展示；不写、不清、不迁移，不解锁下一步。';
    } else if (projection.state === 'pending') {
      text = '已保存记录为未结算的发送占用：只显示历史事实，不重发、不解除。';
    } else if (projection.state === 'settled') {
      text = `已保存第 ${projection.step} 步的历史分类为 settled；不代表后续步骤已执行，也不代表整套完成。`;
    } else {
      text = `已保存第 ${projection.step} 步的历史分类为 stopped；不重试、不复位、不改判。`;
    }
    this.setData({ enabled: false, diagnostic: false, envAllowed: true, storedView: true,
      storedResult: projection, storedNotice: text });
  },
  canClick() {
    return this.data.enabled === true && this.active === true && !this.busyInternal &&
      !this.data.busy && !this.data.blocked && !this.data.pendingCheck &&
      !this.data.stopped && !this.data.completed;
  },
  block(message) {
    this.setData({ blocked: true, busy: false, notice: message });
  },
  stopLocal(message, fact) {
    this.setData({ localCleanup: fact });
    this.block(message);
  },
  fsApi() {
    if (typeof wx.getFileSystemManager !== 'function') return null;
    try { return wx.getFileSystemManager(); }
    catch (error) { return null; }
  },
  // R3 存在性三态：明确存在 / 明确不存在 / 无法确认。接口缺失或异常一律「无法确认」。
  // 缺失判定必须同时拿到本次实际调用路径，用于精确比对手机端带路径的错误正文。
  probeLocal(fsApi, localPath) {
    if (!fsApi || typeof fsApi.accessSync !== 'function') return 'unknown';
    try { fsApi.accessSync(localPath); return 'present'; }
    catch (error) { return isExplicitAbsent(error, localPath) ? 'absent' : 'unknown'; }
  },
  // 只清理本轮「确有所有权」的文件：创建前明确缺失 → 写入成功 → 回读固定内容 →
  // 清理前再次回读确权。创建结果不明或所有权已失时不删除、不覆盖、不遍历。
  cleanLocal(owned, fsApi) {
    const none = { attempted: false, confirmed: true, owned: false, reason: 'NOT_APPLICABLE' };
    if (!owned) return none;
    if (!fsApi || typeof fsApi.unlinkSync !== 'function' ||
        typeof fsApi.accessSync !== 'function' || typeof fsApi.readFileSync !== 'function') {
      return { attempted: false, confirmed: false, owned: true, reason: 'UNCONFIRMED' };
    }
    let stillOurs = false;
    try { stillOurs = fsApi.readFileSync(owned.path, 'utf8') === owned.content; }
    catch (error) { stillOurs = false; }
    if (!stillOurs) {
      return { attempted: false, confirmed: false, owned: false, reason: 'OWNERSHIP_LOST' };
    }
    try { fsApi.unlinkSync(owned.path); }
    catch (error) {
      return { attempted: true, confirmed: false, owned: true, reason: 'UNCONFIRMED' };
    }
    const confirmed = this.probeLocal(fsApi, owned.path) === 'absent';
    return { attempted: true, confirmed, owned: true,
      reason: confirmed ? 'CONFIRMED' : 'UNCONFIRMED' };
  },
  // R1：每一出现的 errMsg/code/message/error 都必须整体等于本族精确白名单 token。
  // 不拼接正文、不搜索子串；未知码或字段冲突一律返回不批准。
  permissionDenialOf(value, familyKey) {
    const family = config.denialFamilies[familyKey];
    if (!value || typeof value !== 'object') return { ok: false, reason: 'malformed' };
    let seen = 0;
    for (const key of ['errMsg', 'code', 'message']) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      seen += 1;
      const token = errorToken(value[key]);
      if (token === null || !family.tokens.includes(token)) return { ok: false, reason: 'unknown' };
    }
    if (Object.prototype.hasOwnProperty.call(value, 'error')) {
      const nested = this.permissionDenialOf(value.error, familyKey);
      if (!nested.ok) return nested;
      seen += 1;
    }
    if (seen === 0) return { ok: false, reason: 'unknown' };
    return { ok: true, marker: family.marker };
  },
  // R1：任一受支持 URL 字段非空 → 出现链接；非字符串或 null → 畸形形状。
  urlStateOf(row) {
    let present = false;
    for (const key of config.urlFields) {
      if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
      const value = row[key];
      if (value === '') continue;
      if (typeof value !== 'string') return 'malformed';
      if (value.length > 0) present = true;
    }
    return present ? 'present' : 'none';
  },
  argsFor(spec, localPath) {
    if (spec.action === 'uploadFile') {
      return { cloudPath: spec.cloudPath, filePath: localPath };
    }
    if (spec.action === 'deleteFile') return { fileList: [spec.fileID] };
    // 本人 worker.txt：用第 1 步已核对的固定坐标，不接受任何输入。
    return { fileList: [{ fileID: config.fileIDs.worker,
      maxAge: config.tempUrlMaxAgeSeconds }] };
  },
  // 结果判定：进程/网络/空链接/本地拦截都不冒充权限拒绝；删除与取链必查单文件结果。
  classifyStep(spec, args, answer) {
    const base = { step: spec.id, statusCode: null, marker: '', hasURL: false,
      fileIDMatched: false };
    if (spec.action === 'uploadFile') {
      if (answer.ok) {
        const fileID = answer.res && typeof answer.res.fileID === 'string' ? answer.res.fileID : '';
        if (spec.expect === 'success') {
          const matched = fileID === config.fileIDs.worker;
          return matched
            ? { ...base, kind: 'success', code: 'OK', permissionClass: 'ALLOWED', fileIDMatched: true }
            : { ...base, kind: 'malformed', code: 'MALFORMED', permissionClass: 'MALFORMED' };
        }
        return { ...base, kind: 'unexpected_success', code: 'UNEXPECTED_SUCCESS',
          permissionClass: 'UNEXPECTED' };
      }
      const denial = this.permissionDenialOf(answer.err, 'upload');
      if (!denial.ok) {
        return denial.reason === 'malformed'
          ? { ...base, kind: 'malformed', code: 'MALFORMED', permissionClass: 'MALFORMED' }
          : { ...base, kind: 'unknown', code: 'UNKNOWN', permissionClass: 'UNKNOWN' };
      }
      return { ...base, kind: 'denied', code: 'PERMISSION_DENIED',
        marker: denial.marker, permissionClass: 'DENIED' };
    }
    // deleteFile / getTempFileURL：顶层 fail 不提供文件级结果，一律未知停链。
    if (!answer.ok) {
      return { ...base, kind: 'unknown', code: 'UNKNOWN', permissionClass: 'UNKNOWN' };
    }
    const list = answer.res && answer.res.fileList;
    if (!Array.isArray(list) || list.length !== 1 || !isPlainObject(list[0])) {
      return { ...base, kind: 'malformed', code: 'MALFORMED', permissionClass: 'MALFORMED' };
    }
    const row = list[0];
    const expected = spec.useWorkerFileID ? config.fileIDs.worker : spec.fileID;
    const fileIDMatched = row.fileID === expected;
    const urlState = this.urlStateOf(row);
    const statusCode = Number.isInteger(row.status) ? row.status : null;
    const denial = this.permissionDenialOf(row, 'file');
    const marker = denial.ok ? denial.marker : '';
    const partial = { ...base, statusCode, marker,
      hasURL: urlState === 'present', fileIDMatched };
    // 畸形链接字段（非字符串/null）先停；任一 URL 字段非空或 status 0 属意外成功，
    // 必须停止，绝不打开链接。
    if (urlState === 'malformed') {
      return { ...partial, kind: 'malformed', code: 'MALFORMED', permissionClass: 'MALFORMED' };
    }
    if (urlState === 'present' || statusCode === 0) {
      return { ...partial, kind: 'unexpected_success', code: 'UNEXPECTED_SUCCESS',
        permissionClass: 'UNEXPECTED' };
    }
    if (!fileIDMatched || statusCode !== 1) {
      return { ...partial, kind: 'malformed', code: 'MALFORMED', permissionClass: 'MALFORMED' };
    }
    if (!denial.ok) {
      return denial.reason === 'malformed'
        ? { ...partial, kind: 'malformed', code: 'MALFORMED', permissionClass: 'MALFORMED' }
        : { ...partial, kind: 'unknown', code: 'UNKNOWN', permissionClass: 'UNKNOWN' };
    }
    return { ...partial, kind: 'denied', code: 'PERMISSION_DENIED', permissionClass: 'DENIED' };
  },
  project(outcome, sends, localCleanup) {
    // 固定投影：步骤、实际发送次数、状态码、权限分类、fileID 是否匹配、hasURL、本机清理事实。
    return { step: outcome.step, sends, code: outcome.code, kind: outcome.kind,
      permissionClass: outcome.permissionClass, statusCode: outcome.statusCode,
      marker: outcome.marker, hasURL: outcome.hasURL, fileIDMatched: outcome.fileIDMatched,
      localCleanup };
  },
  // 只读补证的固定路径：由既有 batchId 与第 1 步 localName 构成，无自由输入、不枚举目录。
  diagnosticPath() {
    const userPath = wx.env && wx.env.USER_DATA_PATH;
    const name = config.steps[0] && config.steps[0].localName;
    if (!safeText(userPath, 300) || !safeText(name, 40)) return null;
    return { userPath, target: `${userPath}/${config.batchId}-${name}` };
  },
  // 只读取「自身数据属性描述符」：不触发 getter、不调用 toString/toJSON、不展开 stack/cause。
  ownValueOf(container, key) {
    let descriptor = null;
    try { descriptor = Object.getOwnPropertyDescriptor(container, key); }
    catch (error) { return { present: true, type: 'unreadable', value: undefined, readable: false }; }
    if (!descriptor) return { present: false, type: 'absent', value: undefined, readable: false };
    if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      return { present: true, type: 'accessor', value: undefined, readable: false };
    }
    return { present: true, type: typeof descriptor.value, value: descriptor.value, readable: true };
  },
  emptyField() {
    return { present: false, type: 'absent', value: '', masked: false };
  },
  emptyMessageField(source) {
    return { present: false, type: 'absent', text: '', masked: false, source };
  },
  // R1-a：消息与字符串码值共用同一份敏感特征名单；不另建扫描框架、不新增规则表。
  hasBlockedFragment(text) {
    const lower = text.toLowerCase();
    for (const fragment of config.diagnostic.blockedFragments) {
      if (lower.indexOf(fragment.toLowerCase()) >= 0) return true;
    }
    return false;
  },
  // 码值只保留有限整数或短安全 token；字符串同样执行敏感特征过滤。正文一律不回显。
  codeProjection(slot) {
    if (!slot.present) return this.emptyField();
    if (!slot.readable) return { present: true, type: slot.type, value: '', masked: true };
    const maxLength = config.diagnostic.maxCodeLength;
    if (slot.type === 'number') {
      const text = String(slot.value);
      const safe = Number.isFinite(slot.value) && text.length <= maxLength && /^-?[0-9]+$/.test(text);
      return { present: true, type: 'number', value: safe ? text : '', masked: !safe };
    }
    if (slot.type === 'string') {
      const safe = slot.value.length <= maxLength &&
        /^[A-Za-z0-9_.-]+$/.test(slot.value) && !this.hasBlockedFragment(slot.value);
      return { present: true, type: 'string', value: safe ? slot.value : '', masked: !safe };
    }
    return { present: true, type: slot.type, value: '', masked: true };
  },
  // 固定路径与本机目录替换为占位符；仍含链接/凭据/未知路径或超长正文则整体屏蔽。
  maskMessage(value, location) {
    const plan = config.diagnostic;
    const placeholders = plan.placeholders;
    if (value.length === 0) return { masked: false, text: '' };
    if (value.length > plan.maxMessageLength) return { masked: true, text: placeholders.masked };
    const text = value.split(location.target).join(placeholders.path)
      .split(location.userPath).join(placeholders.dir);
    if (text.length > plan.maxMessageLength) return { masked: true, text: placeholders.masked };
    if (this.hasBlockedFragment(text)) return { masked: true, text: placeholders.masked };
    return { masked: false, text };
  },
  // R1-b：errMsg 与 message 各自读取、各自投影，并标明来源；两条事实互不覆盖。
  messageProjection(slot, location, source) {
    if (!slot.present) return this.emptyMessageField(source);
    if (!slot.readable || slot.type !== 'string') {
      return { present: true, type: slot.type, text: '', masked: true, source };
    }
    const masked = this.maskMessage(slot.value, location);
    return { present: true, type: 'string', text: masked.text, masked: masked.masked, source };
  },
  // 一次 accessSync 的观察事实：接口不可用 / 正常返回 / 抛错；不推断文件类型或可删除性。
  // R2：实际尝试次数只由调用边界自增的记录器给出；路径/接口准备失败保持 0，不用兜底常量假定。
  observeLocalAccess(attempts) {
    const emptyMessage = source => this.emptyMessageField(source);
    const unavailable = detail => ({ outcome: 'UNAVAILABLE', detail, accessCalls: attempts.count,
      pathLabel: '', code: this.emptyField(), errCode: this.emptyField(),
      errno: this.emptyField(),
      errMsg: emptyMessage('errMsg'), message: emptyMessage('message') });
    const location = this.diagnosticPath();
    if (!location) return unavailable('NO_LOCAL_PATH');
    let fsApi = null;
    try { fsApi = wx.getFileSystemManager && wx.getFileSystemManager(); }
    catch (error) { fsApi = null; }
    if (!fsApi || typeof fsApi.accessSync !== 'function') return unavailable('NO_ACCESS_API');
    // 固定字段先备好：任何在此阶段的异常都发生在调用之前，次数必须保持 0。
    const base = { pathLabel: config.diagnostic.placeholders.path,
      code: this.emptyField(), errCode: this.emptyField(), errno: this.emptyField(),
      errMsg: emptyMessage('errMsg'), message: emptyMessage('message') };
    // 仅在实际调用边界前记一次；此后的异常或投影失败都保留这一真实事实。
    attempts.count += 1;
    const actual = { ...base, accessCalls: attempts.count };
    try {
      fsApi.accessSync(location.target);
      return { ...actual, outcome: 'RETURNED', detail: 'OK' };
    } catch (error) {
      // 非对象抛出没有可枚举的自身字段，按畸形受控标记，正文不回显。
      if (!error || typeof error !== 'object') {
        return { ...actual, outcome: 'THREW', detail: 'NON_OBJECT',
          errMsg: { present: true, type: 'non_object', text: '', masked: true, source: 'errMsg' },
          message: { present: true, type: 'non_object', text: '', masked: true, source: 'message' } };
      }
      // R1-b：两份消息字段各自读自身描述符、各自投影，任一为空/访问器/屏蔽都不遮住另一条。
      return { ...actual, outcome: 'THREW', detail: 'OBJECT',
        code: this.codeProjection(this.ownValueOf(error, 'code')),
        errCode: this.codeProjection(this.ownValueOf(error, 'errCode')),
        errno: this.codeProjection(this.ownValueOf(error, 'errno')),
        errMsg: this.messageProjection(this.ownValueOf(error, 'errMsg'), location, 'errMsg'),
        message: this.messageProjection(this.ownValueOf(error, 'message'), location, 'message') };
    }
  },
  // 唯一只读入口：先同步占用按钮，再执行本会话唯一一次 accessSync；不自动执行、不重试、不接续上传。
  onDiagnose() {
    if (this.data.diagnostic !== true || this.data.storedView === true ||
        this.active !== true) return;
    if (this.diagnoseUsed === true || diagSession.used === true) return;
    this.diagnoseUsed = true;
    diagSession.used = true;
    const epoch = this.epoch;
    // R2：占用与计数分开——占用保证不重试，计数只记录真实发生过的调用尝试。
    const attempts = { count: 0 };
    this.setData({ diagBusy: true, diagNotice: '正在执行一次本机只读检查…' });
    let result;
    try {
      result = this.observeLocalAccess(attempts);
    } catch (error) {
      // 准备或投影自身失败也受控结束：只留固定码与实际次数，不回显任何异常内容。
      const failed = attempts.count === 0 ? 'PREPARE_FAILED' : 'PROJECTION_FAILED';
      result = { outcome: failed, detail: failed, accessCalls: attempts.count,
        pathLabel: config.diagnostic.placeholders.path, code: this.emptyField(),
        errCode: this.emptyField(), errno: this.emptyField(),
        errMsg: this.emptyMessageField('errMsg'), message: this.emptyMessageField('message') };
    }
    // 离页后零页面更新；观察结果仅内存展示，不写台账、不进入七步。
    if (!this.pageValid(epoch)) return;
    const observed = result.outcome === 'RETURNED' || result.outcome === 'THREW';
    this.setData({ diagBusy: false, diagDone: observed, diagStopped: !observed,
      diagResult: result,
      diagNotice: result.outcome === 'RETURNED'
        ? '该固定路径可访问；只表示本次访问未抛错，不代表是普通文件、可删除或可上传。'
        : (result.outcome === 'THREW'
          ? 'accessSync 已抛错；这不代表文件不存在，需按受控字段另行核对。'
          : '未能完成观察，已受控停止；不重试、不改变路径、不接续七步。') });
  },
  async onStep() {
    // 只读模式与配置冲突下七步入口不可达：方法入口直接返回，不只依赖按钮隐藏。
    if (this.data.diagnostic === true || this.data.storedView === true ||
        this.configConflict === true) return;
    if (!this.canClick()) return;
    this.busyInternal = true;
    this.setData({ busy: true, result: null, localCleanup: null,
      notice: '正在准备本次原生调用…' });
    const epoch = this.epoch;
    let localPath = '';
    let fsApi = null;
    let owned = null; // 仅本轮确权的本机试件；null 表示无可清理对象。
    try {
      const read = this.readRecord();
      let step = 0;
      let base = null;
      if (read.state === 'corrupt') {
        this.setData({ completed: false, stopped: false });
        this.block('本机记录内部矛盾或无法识别，已停止；零发送、不显示完成，不清除、不重试。');
        return;
      }
      if (read.state === 'ok') {
        const row = read.record;
        if (row.state === 'pending') {
          this.setData({ pendingCheck: true, notice: '本机已有未结算的发送占用，只展示待核对，不再发送。' });
          this.block('本机已有未结算的发送占用，只展示待核对，不再发送。');
          return;
        }
        if (row.state === 'stopped') {
          this.block('上一笔已因未知或意外结果停止；不重试、不清除、不重置。');
          return;
        }
        if (row.nextStep === null) {
          this.block('七步已按预期完成；不再发送。');
          return;
        }
        step = row.nextStep;
        base = row;
      } else {
        step = 1;
      }
      if (step !== this.data.currentStep) {
        this.block('本机记录与页面步骤不一致，已停止；零发送。');
        return;
      }
      const spec = config.steps[step - 1];
      if (typeof wx.cloud === 'undefined' || typeof wx.cloud[spec.action] !== 'function') {
        this.block('原生云存储接口不可用，已停止；零发送。');
        return;
      }
      if (spec.action === 'uploadFile') {
        fsApi = this.fsApi();
        const userPath = wx.env && wx.env.USER_DATA_PATH;
        // R3：存在性、创建、清理所需接口都必须可用；任一缺失即存在性/清理无法确认。
        if (!fsApi || typeof fsApi.writeFileSync !== 'function' ||
            typeof fsApi.readFileSync !== 'function' ||
            typeof fsApi.unlinkSync !== 'function' ||
            typeof fsApi.accessSync !== 'function' || !safeText(userPath, 300)) {
          this.stopLocal('本机试件接口不可用，存在性或清理无法确认；已停止，不覆盖、不删除。',
            LOCAL_FACT.existenceUnknown);
          return;
        }
        localPath = `${userPath}/${config.batchId}-${spec.localName}`;
        // 原有同名文件或存在性无法确认：停止，绝不覆盖、绝不删除。
        if (this.probeLocal(fsApi, localPath) !== 'absent') {
          this.stopLocal('本机同名试件已存在或存在性无法确认；已停止，不覆盖、不删除。',
            LOCAL_FACT.existenceUnknown);
          return;
        }
        try { fsApi.writeFileSync(localPath, spec.content, 'utf8'); }
        catch (error) {
          // 创建结果不明：不凭路径命名推定所有权，绝不 unlink。
          this.stopLocal('本机试件创建结果不明；已停止，不删除、不覆盖。',
            LOCAL_FACT.creationUnknown);
          return;
        }
        let created = false;
        try { created = fsApi.readFileSync(localPath, 'utf8') === spec.content; }
        catch (error) { created = false; }
        if (!created) {
          this.stopLocal('本机试件创建后回读不一致；已停止，不删除未确权文件。',
            LOCAL_FACT.creationUnknown);
          return;
        }
        owned = { path: localPath, content: spec.content };
      } else {
        fsApi = this.fsApi();
      }
      const sends = (base ? base.sends : 0) + 1;
      const workerVerified = step > 1 || (base ? base.workerVerified : false);
      const pending = { schema: config.schema, batchId: config.batchId,
        envId: config.envId, appId: config.appId, step, attempted: true,
        state: 'pending', sends, outcome: null, nextStep: null, workerVerified };
      // 发送前持久占位并回读一致：失败或畸形零发送。
      if (!this.writeRecord(pending)) {
        this.stopLocal('发送前本机占位写盘或回读失败，已停止；零发送。',
          this.cleanLocal(owned, fsApi));
        return;
      }
      const args = this.argsFor(spec, localPath);
      const opts = { ...args, config: { env: config.envId } };
      let answer;
      try {
        answer = await new Promise(resolve => {
          let settled = false;
          const done = value => { if (!settled) { settled = true; resolve(value); } };
          try {
            wx.cloud[spec.action]({ ...opts,
              success: res => done({ ok: true, res }),
              fail: err => done({ ok: false, err }) });
          } catch (error) {
            done({ ok: false, err: { errMsg: 'SDK_CALL_THREW' } });
          }
        });
      } catch (error) {
        answer = { ok: false, err: { errMsg: 'SDK_CALL_THREW' } };
      }
      // 清理与原步骤结算照常完成，不受离页影响；只有页面投影受世代守卫约束。
      const localCleanup = this.cleanLocal(owned, fsApi);
      const outcome = this.classifyStep(spec, args, answer);
      const conforming = outcome.kind === (spec.expect === 'success' ? 'success' : 'denied');
      const final = { ...pending,
        state: conforming ? 'settled' : 'stopped',
        outcome,
        nextStep: conforming && step < config.totalSteps ? step + 1 : null,
        workerVerified: step === 1 ? conforming : workerVerified };
      const written = this.writeRecord(final);
      // 离页晚回：只完成原步骤留痕，不刷新失效页面、不启动下一步。
      // R3-a：清理状态的页面投影与其它页面更新共用同一世代守卫。
      if (!this.pageValid(epoch)) return;
      this.setData({ localCleanup });
      if (!written) {
        this.block('本机结果写盘失败，发送占用保持不变；不重发、不重试。');
        return;
      }
      const next = final.nextStep;
      const projection = this.project(outcome, sends, localCleanup);
      this.setData({ result: projection, sends, currentStep: next || step,
        stepLabel: next ? config.steps[next - 1].label : config.steps[step - 1].label,
        completed: conforming && step === config.totalSteps,
        stopped: !conforming, blocked: !conforming, pendingCheck: false,
        notice: conforming
          ? (next ? `第 ${step} 步符合预期；请人工点击执行第 ${next} 步。`
            : '七步已按预期完成；仍为本地测试，不代表平台或真机验收。')
          : `第 ${step} 步未取得预期结果，已停止；不继续后续步骤。` });
    } finally {
      this.busyInternal = false;
      if (this.active && this.epoch === epoch) this.setData({ busy: false });
    }
  }
});
