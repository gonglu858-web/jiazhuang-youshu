// 本轮「普通预览」测试尝试的专用窄存储。
// 与正常业务 pending（schedule.pending.v1）完全隔离：不会进入未决恢复入口、
// 不会触发自动重试；不提供清除、重置或重发能力，结果只留痕供管理端回读。
// 只保存最小事实（环境/可信完整账号/批次/目标/版本/提交编号/结果），
// 不保存口令、令牌、微信原始身份或响应资料；公开报告不含完整账号编号。
//
// 停写按「环境 + 可信完整账号 + 批次 + 目标项目」独立消费：同一管家手机
// 可先停 B 再停 A，各一次；两个留痕都保留。台账固定在同一键内，最多两条，
// 且目标只能是本轮既定 A/B，不生成新键、不迁移、不删除旧记录。

const KEY_CANCEL = 'schedule.mvp-cancel-check.v1';
const KEY_STOP = 'schedule.mvp-stop-check.v1';
const SCHEMA_CANCEL = 'schedule-mvp-cancel-attempt/1';
const SCHEMA_STOP = 'schedule-mvp-stop-attempt/1';
const SCHEMA_STOP_LEDGER = 'schedule-mvp-stop-ledger/2';
const CANCEL_ACTION = 'cancelSchedule';
const CANCEL_REASON = '权限拒绝验证';
const STOP_MODE = 'maintenance';
const OUTCOMES = ['pending', 'denied', 'unknown', 'unexpected-success', 'inconclusive'];
const STOP_OUTCOMES = ['pending', 'returned', 'unconfirmed'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}

function isShortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function api() {
  if (typeof wx === 'undefined' || !wx || typeof wx.getStorageSync !== 'function' ||
      typeof wx.setStorageSync !== 'function') throw new Error('本机存储不可用，已停止发送。');
  return wx;
}

function occupied(message, code) {
  const error = new Error(message);
  error.code = code || 'MVP_ATTEMPT_OCCUPIED';
  return error;
}

function validBase(value, schema) {
  return isPlainObject(value) && value.schema === schema &&
    isShortText(value.envId, 100) && isShortText(value.userId, 100) &&
    isShortText(value.batchId, 60) && isShortText(value.projectId, 100) &&
    isShortText(value.createdAt, 60);
}

function validStop(value) {
  return validBase(value, SCHEMA_STOP) && value.mode === STOP_MODE &&
    STOP_OUTCOMES.includes(value.outcome);
}

function validCancel(value) {
  return validBase(value, SCHEMA_CANCEL) && value.action === CANCEL_ACTION &&
    value.reason === CANCEL_REASON && isShortText(value.scheduleId, 100) &&
    Number.isInteger(value.expectedVersion) && value.expectedVersion >= 1 &&
    isShortText(value.requestId, 160) && OUTCOMES.includes(value.outcome);
}

// 停写作用域：必须是当前批次里两个互异的既定目标之一，不能变成任意目标执行器。
function validStopScope(scope) {
  return isPlainObject(scope) && isShortText(scope.envId, 100) &&
    isShortText(scope.userId, 100) && isShortText(scope.batchId, 60) &&
    isShortText(scope.projectId, 100) && Array.isArray(scope.allowedProjectIds) &&
    scope.allowedProjectIds.length === 2 && new Set(scope.allowedProjectIds).size === 2 &&
    scope.allowedProjectIds.every(id => isShortText(id, 100)) &&
    scope.allowedProjectIds.includes(scope.projectId);
}

function stopScopeKey(scopeOrRecord) {
  return [scopeOrRecord.envId, scopeOrRecord.userId, scopeOrRecord.batchId, scopeOrRecord.projectId].join('|');
}

function matchesStop(record, scope) {
  return isPlainObject(record) && isPlainObject(scope) &&
    record.envId === scope.envId && record.userId === scope.userId &&
    record.batchId === scope.batchId && record.projectId === scope.projectId;
}

function readWith(key, validate) {
  let raw;
  try { raw = api().getStorageSync(key); }
  catch (error) { return { state: 'corrupt', reason: '本机测试尝试记录无法读取，已停止。' }; }
  if (raw === undefined || raw === null || raw === '') return { state: 'none' };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch (error) { return { state: 'corrupt', reason: '本机测试尝试记录格式异常，已停止。' }; }
  }
  if (!validate(value)) return { state: 'corrupt', reason: '本机测试尝试记录内容异常，已停止。' };
  return { state: 'ok', record: value };
}

// 停写台账：同一键内保留全部已消费目标；旧版单条记录只识别并明确阻断，
// 绝不静默删除、不把 B 迁作 A、不另造新键规避占用。
function readStopStore() {
  let raw;
  try { raw = api().getStorageSync(KEY_STOP); }
  catch (error) { return { state: 'corrupt', reason: '本机停写记录无法读取，已停止。', records: [] }; }
  if (raw === undefined || raw === null || raw === '') return { state: 'none', records: [] };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch (error) { return { state: 'corrupt', reason: '本机停写记录格式异常，已停止。', records: [] }; }
  }
  if (isPlainObject(value) && value.schema === SCHEMA_STOP_LEDGER && Array.isArray(value.records) &&
      value.records.length >= 1 && value.records.length <= 2 &&
      value.records.every(validStop) &&
      new Set(value.records.map(stopScopeKey)).size === value.records.length) {
    return { state: 'ok', records: value.records.map(item => ({ ...item })), legacy: false };
  }
  if (validStop(value)) {
    return { state: 'legacy', records: [],
      reason: '本机存在上一版本单条停写记录，已停止本轮新操作；请由管理端核对，不要清除缓存。' };
  }
  return { state: 'corrupt', reason: '本机停写记录内容异常，已停止。', records: [] };
}

function readStop(scope) {
  if (!validStopScope(scope)) return { state: 'corrupt', reason: '停写记录缺少有效作用域，已停止。' };
  const store = readStopStore();
  if (store.state !== 'ok') return { state: store.state, reason: store.reason };
  const record = store.records.find(item => matchesStop(item, scope));
  return record ? { state: 'ok', record } : { state: 'none' };
}

function saveStop(record, scope) {
  if (!validStop(record) || !validStopScope(scope) || !matchesStop(record, scope)) {
    throw new Error('停写尝试的作用域或内容不完整，已停止发送。');
  }
  const store = readStopStore();
  if (store.state === 'corrupt' || store.state === 'legacy') {
    throw occupied(store.reason, store.state === 'legacy' ? 'MVP_ATTEMPT_LEGACY' : 'MVP_ATTEMPT_CORRUPT');
  }
  if (store.records.some(item => matchesStop(item, scope))) {
    throw occupied('本机该目标已有本轮停写尝试，不重复发送、不覆盖。');
  }
  if (store.records.length >= 2) {
    throw occupied('本轮 A/B 两个目标均已消费，已停止发送。');
  }
  api().setStorageSync(KEY_STOP, JSON.stringify({
    schema: SCHEMA_STOP_LEDGER,
    records: store.records.map(item => ({ ...item })).concat([{ ...record }])
  }));
  return record;
}

// 只回写同一作用域的原记录：除 outcome 外必须与发送前快照逐字段一致。
// 其他账号/目标、畸形记录、已定结论一律不动；记录永不删除。
function finishStop(snapshot, outcome, scope) {
  if (!STOP_OUTCOMES.includes(outcome) || !validStopScope(scope)) return false;
  const expected = { ...snapshot, outcome: 'pending' };
  if (!validStop(expected) || !matchesStop(expected, scope)) return false;
  const store = readStopStore();
  if (store.state !== 'ok') return false;
  const index = store.records.findIndex(item => matchesStop(item, scope));
  if (index < 0) return false;
  const current = store.records[index];
  if (current.outcome !== 'pending') return false;
  if (JSON.stringify({ ...current, outcome: 'pending' }) !== JSON.stringify(expected)) return false;
  const records = store.records.map((item, ix) => ix === index ? { ...item, outcome } : { ...item });
  try {
    api().setStorageSync(KEY_STOP, JSON.stringify({ schema: SCHEMA_STOP_LEDGER, records }));
  } catch (error) { return false; }
  return true;
}

function saveWith(key, validate, record) {
  if (!validate(record)) throw new Error('测试尝试内容不完整，已停止发送。');
  const current = readWith(key, validate);
  if (current.state === 'corrupt') {
    throw occupied('本机存在无法识别的测试尝试记录，已停止发送，请先核对。', 'MVP_ATTEMPT_CORRUPT');
  }
  if (current.state === 'ok') throw occupied('本机已有本轮测试尝试，不重复发送、不覆盖。');
  api().setStorageSync(key, JSON.stringify(record));
  return record;
}

// 只回写同一条记录的结果：除 outcome 外必须与发送前快照逐字段一致。
// 他人记录、畸形记录、被替换的编号一律不动；记录永不删除。
function finishWith(key, validate, snapshot, outcome, outcomes) {
  if (!outcomes.includes(outcome)) return false;
  const expected = { ...snapshot, outcome: 'pending' };
  if (!validate(expected)) return false;
  const current = readWith(key, validate);
  if (current.state !== 'ok') return false;
  // 首次结论保留：晚到或重复回调不得改写已经记录的结果。
  if (current.record.outcome !== 'pending') return false;
  const base = { ...current.record, outcome: 'pending' };
  if (JSON.stringify(base) !== JSON.stringify(expected)) return false;
  try {
    api().setStorageSync(key, JSON.stringify({ ...current.record, outcome }));
  } catch (error) { return false; }
  return true;
}

const readCancel = () => readWith(KEY_CANCEL, validCancel);
const saveCancel = record => saveWith(KEY_CANCEL, validCancel, record);
const finishCancel = (snapshot, outcome) => finishWith(KEY_CANCEL, validCancel, snapshot, outcome, OUTCOMES);

// 恢复展示：只有同环境/同可信完整账号/同批次/同目标/同版本才展示，不重发不换号。
function matchesCancel(record, scope) {
  if (!isPlainObject(record) || !scope) return false;
  return record.envId === scope.envId && record.userId === scope.userId &&
    record.batchId === scope.batchId && record.projectId === scope.projectId &&
    record.scheduleId === scope.scheduleId && record.expectedVersion === scope.expectedVersion;
}

module.exports = {
  KEY_CANCEL, KEY_STOP, SCHEMA_CANCEL, SCHEMA_STOP, SCHEMA_STOP_LEDGER,
  CANCEL_ACTION, CANCEL_REASON, STOP_MODE, OUTCOMES, STOP_OUTCOMES,
  readStopStore, readStop, saveStop, finishStop, matchesStop, stopScopeKey, validStopScope,
  readCancel, saveCancel, finishCancel, matchesCancel,
  validStop, validCancel
};
