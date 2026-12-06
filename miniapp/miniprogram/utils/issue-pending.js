// 问题模块专用未决请求槽位：独立于施工 pending、现场记录草稿与预览台账。
// 发送写请求之前落盘可信环境/完整账号/项目/动作/编号/版本/冻结负载；写盘失败零发送。
// 复用既有修复经验：未知结果锁定原编号与原负载、不自动重试或换号；成功终态不可被
// 迟到失败降级；终结只针对原请求，新一笔必须用新编号。不构建通用恢复框架。
//
// R1：终结（finish）、拒绝归档（reject）、清槽（clear）与重发前核对（readScoped）
// 一律绑定「完整作用域」= 可信环境 + 完整账号 + 项目 + 原编号，禁止跨账号/跨项目
// 串用页面旧引用。clear 只清理已确认成功（published）或已确认拒绝（rejected）的
// 终态，绝不删除仍为 sent 的未决记录。

const KEY = 'issue.pending.v1';
const SCHEMA = 'issue-pending/1';
// rejected：服务端已明确拒绝且未写入（确定性业务拒绝回包）的终态。
// 只能由「收到明确拒绝回包」的页面路径写入；查无回执、传输未知一律不得写入，
// 避免把「结果未知」误降级成「已拒绝」。
const STATES = Object.freeze(['sent', 'published', 'rejected']);
const ACTIONS = Object.freeze(['reportIssue', 'reviewIssue', 'confirmIssueExplanation',
  'assignRectification', 'submitRectification', 'decideRectification']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function shortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function api() {
  if (typeof wx === 'undefined' || !wx || typeof wx.getStorageSync !== 'function' ||
      typeof wx.setStorageSync !== 'function') throw new Error('本机存储不可用，已停止发送。');
  return wx;
}
function occupied(message, code) {
  const error = new Error(message);
  error.code = code || 'ISSUE_PENDING_OCCUPIED';
  return error;
}

// 严格固定键集与类型：畸形记录、越界字段、他人槽位都不作为恢复依据。
// mediaAttempt（可选）：submitRectification 的媒体阶段状态（先于业务发送落盘），
// 记录原上传编号、坐标、处理阶段、素材标识与本机原照片路径，供离页重进后继续同一笔；
// 不作为业务发送依据。阶段是单调的：
// preparing（上传意图已请求、回包未知，确定尚未上传）→ prepared（意图已签发、尚未上传）
// → sending（已占用上传、可能已发生）→ uploaded（上传已返回坐标）→ confirmed（服务端已确认）；
// upload-unknown 是上传异常后保留的待核阶段（可能已发生，只读核对，不重传）。
// preparing 尚无上传编号与云端路径，必须保留原文件标识与本机照片路径，才能按原编号恢复。
const MEDIA_PHASES = Object.freeze(['preparing', 'prepared', 'sending', 'uploaded',
  'upload-unknown', 'confirmed']);
function validMediaAttempt(value) {
  if (!isPlainObject(value)) return false;
  if (!MEDIA_PHASES.includes(value.phase)) return false;
  if (!shortText(value.clientKey, 80) || !shortText(value.note, 500)) return false;
  if (!Number.isInteger(value.round) || value.round < 1) return false;
  if (value.phase === 'preparing') {
    if (value.uploadId !== null || value.cloudPath !== null) return false;
    if (!shortText(value.path, 500)) return false;
  } else if (!shortText(value.uploadId, 160) || !shortText(value.cloudPath, 300)) {
    return false;
  }
  if (value.fileID !== null && !shortText(value.fileID, 300)) return false;
  if (value.path !== undefined && !shortText(value.path, 500)) return false;
  return true;
}
// 阶段是单调的：旧页面晚到的回包不能把 sending 倒写回 prepared，也不能在已有 uploaded
// 坐标后再退回待核；上传占用只允许由 claimMediaUpload 在核对磁盘「原请求 + 原尝试 +
// 前一阶段」后取得一次。同一阶段的重复写入只允许幂等补齐，不允许重新占用上传。
const MEDIA_STAGE_RANK = Object.freeze({ preparing: 0, prepared: 1, sending: 2,
  'upload-unknown': 3, uploaded: 3, confirmed: 4 });
function mediaAttemptCompatible(prev, next) {
  if (!validMediaAttempt(prev) || !validMediaAttempt(next)) return false;
  // 同一张照片、同一轮、同一说明：文件标识与轮次不得更换。
  if (prev.clientKey !== next.clientKey || prev.round !== next.round ||
      prev.note !== next.note) return false;
  if (prev.uploadId && next.uploadId !== prev.uploadId) return false;
  if (prev.cloudPath && next.cloudPath !== prev.cloudPath) return false;
  if (prev.fileID && next.fileID !== prev.fileID) return false;
  if (MEDIA_STAGE_RANK[next.phase] < MEDIA_STAGE_RANK[prev.phase]) return false;
  if (next.phase === prev.phase && next.phase === 'sending') return false;
  return true;
}
function validSnapshot(value) {
  if (!isPlainObject(value) || value.schema !== SCHEMA) return false;
  if (!shortText(value.envId, 100) || !shortText(value.userId, 100) ||
      !shortText(value.projectId, 100) || !shortText(value.requestId, 160)) return false;
  if (!ACTIONS.includes(value.action)) return false;
  if (!shortText(value.createdAt, 60) || !shortText(value.updatedAt, 60)) return false;
  if (!STATES.includes(value.state)) return false;
  if (value.issueId !== null && !shortText(value.issueId, 160)) return false;
  if (value.expectedVersion !== null &&
      (!Number.isInteger(value.expectedVersion) || value.expectedVersion < 1)) return false;
  if (!isPlainObject(value.payload) || value.payload.requestId !== value.requestId ||
      value.payload.action !== value.action || value.payload.projectId !== value.projectId) return false;
  if (value.mediaAttempt !== undefined && !validMediaAttempt(value.mediaAttempt)) return false;
  if (value.reportAttempts !== undefined && !validReportJournal(value)) return false;
  return true;
}

function validReportJournal(record) {
  const items = record.reportAttempts;
  if (record.action !== 'reportIssue' || !Array.isArray(items) || !items.length ||
      items.length > 9 || !Array.isArray(record.payload.media) ||
      record.payload.media.length !== items.length) return false;
  const keys = new Set();
  return items.every((item, i) => {
    const ref = record.payload.media[i];
    if (!isPlainObject(item) || !isPlainObject(ref) || !shortText(item.clientKey, 80) ||
        keys.has(item.clientKey) || !shortText(item.path, 500) || !isPlainObject(item.declared) ||
        !['image', 'video'].includes(item.declared.mediaType) ||
        (item.declared.mediaType === 'video' && items.length !== 1) ||
        !MEDIA_PHASES.includes(item.phase)) return false;
    keys.add(item.clientKey);
    if (item.phase !== 'preparing' &&
        (!shortText(item.uploadId, 160) || !shortText(item.cloudPath, 300))) return false;
    if (['uploaded', 'confirmed'].includes(item.phase) && !shortText(item.fileID, 300)) return false;
    if (ref.clientKey === item.clientKey && !ref.uploadId && !ref.fileID) return true;
    return item.phase === 'confirmed' && ref.uploadId === item.uploadId && ref.fileID === item.fileID;
  });
}

// Synchronous compare-and-write keeps a late response from replacing another page's progress.
function advanceReport(record, index, patch) {
  const current = readScoped(record, record.requestId);
  if (current.state !== 'ok' || current.record.state !== 'sent' ||
      JSON.stringify(current.record) !== JSON.stringify(record)) {
    throw new Error('本笔登记进度已变化，请按原编号继续。');
  }
  const items = record.reportAttempts.slice();
  items[index] = { ...items[index], ...patch };
  const payload = items.every(item => item.phase === 'confirmed')
    ? { ...record.payload, media: items.map(({ uploadId, fileID }) => ({ uploadId, fileID })) }
    : record.payload;
  const next = { ...record, reportAttempts: items, payload, updatedAt: new Date().toISOString() };
  if (!validReportJournal(next)) throw new Error('本笔登记影像进度不完整。');
  api().setStorageSync(current.key, JSON.stringify(next));
  return next;
}

function reportPayloadComplete(record) {
  if (!record.payload) return false;
  const media = record.payload.media;
  if (record.reportAttempts === undefined) return media === undefined ||
    (Array.isArray(media) && media.length === 0);
  return validReportJournal(record) && media.every((ref, index) => {
    const attempt = record.reportAttempts[index];
    return attempt.phase === 'confirmed' && ref.uploadId === attempt.uploadId &&
      ref.fileID === attempt.fileID;
  });
}

function readSlot(key) {
  let raw;
  try { raw = api().getStorageSync(key); }
  catch (error) { return { state: 'corrupt', reason: '本机问题未决记录无法读取，已停止。' }; }
  if (raw === undefined || raw === null || raw === '') return { state: 'none', key };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch (error) { return { state: 'corrupt', reason: '本机问题未决记录格式异常，已停止。' }; }
  }
  if (!validSnapshot(value)) return { state: 'corrupt', reason: '本机问题未决记录内容异常，已停止。' };
  return { state: 'ok', record: value, key };
}

// 旧记录留在原键。只有同账号、同环境的另一项目占用原键时，才另存当前项目。
// 原键后来腾空时，仍从当前项目已有的键继续同一笔。整个选择与写入同步完成。
function read(scope) {
  const legacy = readSlot(KEY);
  if (!scope || legacy.state === 'corrupt') return legacy;
  if (!shortText(scope.envId, 100) || !shortText(scope.userId, 100) ||
      !shortText(scope.projectId, 100)) return { state: 'mismatch' };
  const key = KEY + ':' + JSON.stringify([scope.envId, scope.userId, scope.projectId]);
  const project = readSlot(key);
  if (project.state === 'corrupt') return project;
  if (project.state === 'ok') {
    if (!matches(project.record, scope) || matches(legacy.record, scope)) {
      return { state: 'corrupt', reason: '本机问题记录归属或数量异常，已停止。' };
    }
    return project;
  }
  if (legacy.state === 'none' || matches(legacy.record, scope)) return legacy;
  if (legacy.record.envId !== scope.envId || legacy.record.userId !== scope.userId) {
    return { state: 'mismatch' };
  }
  return project;
}

function sameRequest(a, b) {
  return a.requestId === b.requestId && a.action === b.action &&
    a.projectId === b.projectId && a.issueId === b.issueId &&
    a.expectedVersion === b.expectedVersion &&
    JSON.stringify(a.payload) === JSON.stringify(b.payload);
}

// 发送前保存。当前项目的在途请求只允许同号同负载重写。
function save(snapshot) {
  if (!validSnapshot(snapshot)) throw new Error('问题提交内容不完整，已停止发送。');
  const current = read(snapshot);
  if (current.state === 'mismatch') {
    throw occupied('本机存在其他账号或环境的问题提交记录，已停止发送。', 'ISSUE_PENDING_FOREIGN');
  }
  if (current.state === 'corrupt') {
    throw occupied('本机存在无法识别的问题未决记录，已停止发送。', 'ISSUE_PENDING_CORRUPT');
  }
  if (current.state === 'ok') {
    const old = current.record;
    if (old.requestId === snapshot.requestId) {
      if (old.state === 'published') {
        throw occupied('该提交编号已确认成功；请新建一笔，不要重复使用原编号。',
          'ISSUE_PENDING_ALREADY_PUBLISHED');
      }
      if (old.state === 'rejected') {
        throw occupied('该提交编号已被服务端明确拒绝且未生效；请刷新详情后开新编号继续。',
          'ISSUE_PENDING_REJECTED');
      }
      if (!sameRequest(old, snapshot)) {
        throw occupied('提交结果未知，原编号与原内容不可修改；请用原编号核对。',
          'ISSUE_PENDING_IMMUTABLE');
      }
    } else if (old.state === 'sent') {
      throw occupied('本机已有结果未知的问题提交，不换号、不清除、不重复发送。',
        'ISSUE_PENDING_OCCUPIED');
    }
    // published 终态：允许新编号开启下一笔。
  }
  api().setStorageSync(current.key, JSON.stringify(snapshot));
  return snapshot;
}

function matches(record, scope) {
  return isPlainObject(record) && !!scope && record.envId === scope.envId &&
    record.userId === scope.userId && record.projectId === scope.projectId;
}

// R1：重发、主动核对、终结前重新读取并校验磁盘原请求的完整作用域与编号。
// 页面不得只依赖实例里的旧引用；返回 ok 时调用方应使用 record.payload 作为唯一发送依据。
function readScoped(scope, requestId) {
  if (!isPlainObject(scope) || !shortText(scope.envId, 100) ||
      !shortText(scope.userId, 100) || !shortText(scope.projectId, 100) ||
      !shortText(requestId, 160)) return { state: 'mismatch' };
  const current = read(scope);
  if (current.state !== 'ok') return current;
  if (!matches(current.record, scope) || current.record.requestId !== requestId) {
    return { state: 'mismatch' };
  }
  return current;
}

// 状态迁移守卫：published 是成功终态，迟到失败不得降级；
// sent 只能被真实成功结果终结为 published，不允许清除冻结负载或解除发送标记。
// scope 为必传的完整作用域：不同账号/环境/项目不能终结同一槽位记录（R1）。
function finish(requestId, patch, scope) {
  if (!shortText(requestId, 160) || !isPlainObject(patch) || !isPlainObject(scope)) return false;
  const allowed = ['state'];
  if (Object.keys(patch).some(key => !allowed.includes(key))) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok') return false;
  const old = current.record;
  // 只有 sent 可终结为 published；published/rejected 均为终态，迟到结果不得改写。
  if (old.state !== 'sent') return false;
  if (patch.state !== 'published') return false;
  const next = { ...old, state: 'published', updatedAt: new Date().toISOString() };
  if (!validSnapshot(next)) return false;
  try { api().setStorageSync(current.key, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// R4：finish 返回 false 后区分四种事实：
// - 'published'：同作用域、同编号、同冻结负载且已 published（别页已核对成功），
//   应按已确认事实结束当前页，不降级、不重复业务写；
// - 'rejected'：同编号已由明确服务端拒绝回包归档（别页已处理拒绝），调用方按已拒绝
//   终态一致处理，不得再当作未知或重复发送；
// - 'sent'：同号仍在途（含读盘损坏无法确认），属真实写盘失败，保留 sent 与核对入口；
// - 'replaced'：槽位已被其他编号占用或已无原记录，不得改动新请求。
function finishOutcome(requestId, scope, payload) {
  const current = readScoped(scope, requestId);
  if (current.state === 'ok') {
    if (current.record.state === 'published') {
      return !isPlainObject(payload) ||
        JSON.stringify(payload) === JSON.stringify(current.record.payload)
        ? 'published' : 'replaced';
    }
    if (current.record.state === 'rejected') return 'rejected';
    return 'sent';
  }
  return current.state === 'mismatch' || current.state === 'none' ? 'replaced' : 'sent';
}

// 确定性业务拒绝归档：仅当页面收到服务端「明确拒绝且未写入」的回包时调用，
// 把本作用域同编号的 sent 记录终结为 rejected；查无回执、传输未知、失权不得调用。
// 写盘失败返回 false，调用方保持未决展示，不得当作已拒绝。
function reject(requestId, scope) {
  if (!shortText(requestId, 160) || !isPlainObject(scope)) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok' || current.record.state !== 'sent') return false;
  const next = { ...current.record, state: 'rejected', updatedAt: new Date().toISOString() };
  if (!validSnapshot(next)) return false;
  try { api().setStorageSync(current.key, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// 媒体阶段进度落盘：同作用域、同编号、state=sent 的记录更新 mediaAttempt；
// 供离页重进后识别原上传尝试与处理阶段，继续同一笔或保留待核。
// 只改 mediaAttempt 与 updatedAt，不碰冻结负载；写盘失败或阶段倒退回包返回 false。
function saveMediaAttempt(requestId, scope, mediaAttempt) {
  if (!shortText(requestId, 160) || !isPlainObject(scope) ||
      !validMediaAttempt(mediaAttempt)) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok' || current.record.state !== 'sent' ||
      current.record.action !== 'submitRectification') return false;
  const prev = current.record.mediaAttempt;
  // 多照片同笔：上一张已确认并保存坐标后，才允许把当前尝试推进到下一张的 preparing。
  // 同一条记录始终只保留「正在处理的这一张」，已确认项由冻结负载承载；禁止在未确认时
  // 换 clientKey，也禁止把已确认尝试倒退回上传阶段。
  const advancing = prev !== undefined && prev.phase === 'confirmed' && !!prev.fileID &&
    mediaAttempt.phase === 'preparing' && prev.clientKey !== mediaAttempt.clientKey;
  if (advancing) {
    if (prev.round !== mediaAttempt.round || prev.note !== mediaAttempt.note) return false;
  } else if (prev !== undefined && !mediaAttemptCompatible(prev, mediaAttempt)) {
    return false;
  }
  const next = { ...current.record, mediaAttempt,
    updatedAt: new Date().toISOString() };
  if (!validSnapshot(next)) return false;
  try { api().setStorageSync(current.key, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// 发送资格：只有把磁盘中的原尝试从 prepared 同步推进到 sending 的那一次调用能取得上传
// 资格。写入前重读槽位并逐项核对原请求（作用域 + 编号 + 动作 + sent）、原尝试
//（上传编号、云端路径、文件标识、轮次、说明）与前一阶段；另一页面已推进则失败，
// 调用方不得上传，也不得据此倒写阶段。
function claimMediaUpload(requestId, scope, mediaAttempt) {
  if (!shortText(requestId, 160) || !isPlainObject(scope) ||
      !validMediaAttempt(mediaAttempt) || mediaAttempt.phase !== 'sending' ||
      mediaAttempt.fileID !== null) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok' || current.record.state !== 'sent' ||
      current.record.action !== 'submitRectification') return false;
  const prev = current.record.mediaAttempt;
  if (!validMediaAttempt(prev) || prev.phase !== 'prepared' || prev.fileID !== null) return false;
  if (prev.uploadId !== mediaAttempt.uploadId ||
      prev.cloudPath !== mediaAttempt.cloudPath ||
      prev.clientKey !== mediaAttempt.clientKey || prev.round !== mediaAttempt.round ||
      prev.note !== mediaAttempt.note) return false;
  const next = { ...current.record, mediaAttempt, updatedAt: new Date().toISOString() };
  if (!validSnapshot(next)) return false;
  try { api().setStorageSync(current.key, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// 影像确认完成后，把冻结负载中的占位媒体项（{ clientKey }）同步为服务端事实
//（{ uploadId, fileID }），并允许按提交时详情刷新期望版本；此后业务发送与槽位
// 冻结负载一致（sameRequest）。只允许 uploadId 与当前 mediaAttempt 一致；sent 记录
// 之外一律拒绝。完整业务负载已同步后不得借恢复刷新版本或目标：仅接受与槽位
// 负载完全一致的幂等重写（已发出的完整请求保持原目标、版本和负载）。
function syncMediaPayload(requestId, scope, payload, uploadId) {
  if (!shortText(requestId, 160) || !isPlainObject(scope) || !isPlainObject(payload) ||
      !shortText(uploadId, 160)) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok' || current.record.state !== 'sent' ||
      current.record.action !== 'submitRectification') return false;
  const record = current.record;
  if (payload.requestId !== requestId || payload.action !== 'submitRectification' ||
      payload.projectId !== record.projectId || payload.issueId !== record.issueId) return false;
  if (!Array.isArray(payload.media) || payload.media.length !== 1 ||
      payload.media[0].uploadId !== uploadId || !shortText(payload.media[0].fileID, 300)) {
    return false;
  }
  if (!validMediaAttempt(record.mediaAttempt) || record.mediaAttempt.uploadId !== uploadId) {
    return false;
  }
  const existing = Array.isArray(record.payload.media) && record.payload.media[0];
  const isPlaceholder = !!(existing && existing.clientKey && !existing.uploadId);
  const isIdempotent = !!(existing && existing.uploadId === uploadId &&
    existing.fileID === payload.media[0].fileID &&
    JSON.stringify(payload) === JSON.stringify(record.payload));
  if (!isPlaceholder && !isIdempotent) return false;
  const expectedVersion = Number.isInteger(payload.expectedVersion) &&
    payload.expectedVersion >= 1 ? payload.expectedVersion : record.expectedVersion;
  const next = { ...record, payload, expectedVersion, updatedAt: new Date().toISOString() };
  if (!validSnapshot(next)) return false;
  try { api().setStorageSync(current.key, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// 多照片同笔：逐张确认后把冻结负载中的对应项由本机占位信息同步为服务端坐标，
// 其余项保持原样；整组全部确认后可用完整负载做最后一次幂等对齐（去除 round/declared
// 等本机字段），使业务发送与槽位负载完全一致。只允许当前 mediaAttempt 指向的那一张
// 新增坐标，已有坐标、clientKey 与顺序不得更换；全部确认后才允许改顶层字段。
function itemConfirmed(item) {
  return isPlainObject(item) && shortText(item.uploadId, 160) && shortText(item.fileID, 300);
}
// 整份整改影像负载是否已全部冻结：任何一张缺坐标都不能按业务重发；半成品只能回
// 原详情走媒体继续。旧单张路径同样要求 uploadId 与 fileID 两项齐全。
function rectificationPayloadComplete(record) {
  if (!record || record.action !== 'submitRectification') return false;
  const media = record.payload && record.payload.media;
  // 带 round 的是媒体工作负载：最后一张确认后还要完成整组业务负载的同步。
  return record.payload && record.payload.round === undefined &&
    Array.isArray(media) && media.length >= 1 && media.length <= 9 &&
    media.every(itemConfirmed);
}
function syncMediaBatch(requestId, scope, payload, uploadId) {
  if (!shortText(requestId, 160) || !isPlainObject(scope) || !isPlainObject(payload) ||
      !shortText(uploadId, 160) || !Array.isArray(payload.media)) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok' || current.record.state !== 'sent' ||
      current.record.action !== 'submitRectification') return false;
  const record = current.record;
  if (payload.requestId !== requestId || payload.action !== 'submitRectification' ||
      payload.projectId !== record.projectId || payload.issueId !== record.issueId ||
      payload.note !== record.payload.note) return false;
  const oldMedia = record.payload && record.payload.media;
  if (!Array.isArray(oldMedia) || oldMedia.length < 1 || oldMedia.length > 9 ||
      payload.media.length !== oldMedia.length) return false;
  const attempt = record.mediaAttempt;
  let added = 0;
  for (let i = 0; i < oldMedia.length; i += 1) {
    const before = oldMedia[i];
    const after = payload.media[i];
    if (!isPlainObject(before) || !isPlainObject(after)) return false;
    if (before.clientKey !== after.clientKey) return false;
    if (before.uploadId) {
      if (!itemConfirmed(before) || after.uploadId !== before.uploadId ||
          after.fileID !== before.fileID) return false;
    } else if (after.uploadId) {
      if (!validMediaAttempt(attempt) || attempt.phase !== 'confirmed' ||
          attempt.uploadId !== uploadId || attempt.uploadId !== after.uploadId ||
          attempt.fileID !== after.fileID || attempt.clientKey !== before.clientKey) return false;
      added += 1;
    }
  }
  if (added > 1) return false;
  const allConfirmed = oldMedia.every(itemConfirmed);
  if (added === 0 && !allConfirmed) {
    // 未全部确认时只能保持原负载不变，不能借同步改写目标或说明。
    return false;
  }
  const expectedVersion = Number.isInteger(payload.expectedVersion) &&
    payload.expectedVersion >= 1 ? payload.expectedVersion : record.expectedVersion;
  const next = { ...record, payload, expectedVersion, updatedAt: new Date().toISOString() };
  if (!validSnapshot(next)) return false;
  try { api().setStorageSync(current.key, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// 成功或已拒绝终态后由用户主动开启下一笔时清槽：必须绑定完整作用域与同一 requestId，
// 只清理 published/rejected 终态；sent 未决一律保留，绝不删除（R1/R4）。
function clear(requestId, scope) {
  if (!shortText(requestId, 160) || !isPlainObject(scope)) return false;
  const current = readScoped(scope, requestId);
  if (current.state !== 'ok') return false;
  if (current.record.state !== 'published' && current.record.state !== 'rejected') return false;
  try {
    if (typeof wx !== 'undefined' && wx && typeof wx.removeStorageSync === 'function') {
      wx.removeStorageSync(current.key);
    }
  } catch (error) { return false; }
  return true;
}

module.exports = { KEY, SCHEMA, STATES, ACTIONS, read, save, finish, finishOutcome,
  advanceReport, reportPayloadComplete,
  matches, clear, reject, readScoped, validSnapshot, sameRequest,
  saveMediaAttempt, claimMediaUpload, syncMediaPayload, syncMediaBatch, validMediaAttempt,
  rectificationPayloadComplete };
