// 施工安排写请求的未决快照：发送前写入本机存储，用于退出重进后按原编号原内容核对/重试。
// 只保存最小受控字段（环境/可信账号标识/项目/动作/requestId/原负载/原版本），
// 不保存口令、令牌或微信原始身份；本模块不记录公开日志。快照不是身份或执行授权，
// 服务端幂等与版本检查仍是权威。

const KEY = 'schedule.pending.v1';
const SCHEMA = 'schedule-pending/1';
const ACTIONS = ['create', 'update', 'reassign', 'cancel'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}

function isShortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function storage() {
  if (typeof wx === 'undefined' || !wx || typeof wx.setStorageSync !== 'function') {
    throw new Error('本机存储不可用，已停止发送。');
  }
  return wx;
}

// 严格校验：只接受固定键集与严格类型，未知字段、缺字段、越界一律视为不可用。
function validSnapshot(value) {
  if (!isPlainObject(value)) return false;
  if (value.schema !== SCHEMA) return false;
  if (!isShortText(value.envId, 100)) return false;
  if (!isShortText(value.userId, 100)) return false;
  if (!isShortText(value.projectId, 100)) return false;
  if (!ACTIONS.includes(value.action)) return false;
  if (!isShortText(value.requestId, 160)) return false;
  if (!isShortText(value.createdAt, 60)) return false;
  if (!isPlainObject(value.payload)) return false;
  if (value.action === 'create') {
    if (value.scheduleId !== null || value.expectedVersion !== null) return false;
    if (!isPlainObject(value.payload.form)) return false;
    if (Object.prototype.hasOwnProperty.call(value.payload, 'expectedConfirmed') && typeof value.payload.expectedConfirmed !== 'boolean') return false;
  } else {
    if (!isShortText(value.scheduleId, 100)) return false;
    if (!Number.isInteger(value.expectedVersion) || value.expectedVersion < 1) return false;
    if (!isShortText(value.payload.reason, 200)) return false;
    if (value.action === 'reassign' && !isShortText(value.payload.workerUserId, 100)) return false;
    if (value.action === 'update') {
      if (!isPlainObject(value.payload.form)) return false;
      if (Object.prototype.hasOwnProperty.call(value.payload, 'expectedConfirmed') && typeof value.payload.expectedConfirmed !== 'boolean') return false;
    }
  }
  return true;
}

function occupiedError(message, code) {
  const error = new Error(message);
  error.code = code || 'PENDING_OCCUPIED';
  return error;
}

// 同一笔请求的判定：requestId 相同且动作/安排/版本/负载完全一致，才允许覆盖或重试。
function sameRequest(a, b) {
  if (!a || !b) return false;
  if (a.requestId !== b.requestId) return false;
  if (a.action !== b.action) return false;
  if (a.projectId !== b.projectId) return false;
  if (a.scheduleId !== b.scheduleId) return false;
  if (a.expectedVersion !== b.expectedVersion) return false;
  return JSON.stringify(a.payload) === JSON.stringify(b.payload);
}

// 发送前保存。槽位按“具体请求”独占：已有其他请求（含其他账号/环境/项目、
// 未识别记录）一律拒绝，调用方据此零发送；同一 requestId 只允许原样重复保存。
function save(snapshot) {
  if (!validSnapshot(snapshot)) throw new Error('未决提交内容不完整，已停止发送。');
  const current = read();
  if (current.state === 'corrupt') {
    throw occupiedError('本机存在无法识别的未决提交记录，已停止发送。请先核对后联系管家。', 'PENDING_CORRUPT');
  }
  if (current.state === 'ok' && !sameRequest(current.snapshot, snapshot)) {
    throw occupiedError('本机已有另一笔未决提交，未核对前不能覆盖或发起新提交。', 'PENDING_OCCUPIED');
  }
  const record = JSON.parse(JSON.stringify(snapshot));
  storage().setStorageSync(KEY, JSON.stringify(record));
  return record;
}

// read: none | ok | corrupt。corrupt 不得用于发送，也不提供清除入口。
function read() {
  let raw;
  try {
    raw = storage().getStorageSync(KEY);
  } catch (error) {
    return { state: 'corrupt', reason: '本机未决提交记录无法读取，请勿重复提交，联系管家核对。' };
  }
  if (raw === undefined || raw === null || raw === '') return { state: 'none' };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch (error) { return { state: 'corrupt', reason: '本机未决提交记录格式异常，请勿重复提交，联系管家核对。' }; }
  }
  if (!validSnapshot(value)) return { state: 'corrupt', reason: '本机未决提交记录内容异常，请勿重复提交，联系管家核对。' };
  return { state: 'ok', snapshot: value };
}

// 仅当环境、可信账号、项目一致（必要时动作/安排一致）时才视为同一页面的未决提交。
function matches(snapshot, scope) {
  if (!snapshot || !scope) return false;
  if (snapshot.envId !== scope.envId) return false;
  if (snapshot.userId !== scope.userId) return false;
  if (snapshot.projectId !== scope.projectId) return false;
  if (scope.action && snapshot.action !== scope.action) return false;
  if (scope.scheduleId && snapshot.scheduleId !== scope.scheduleId) return false;
  return true;
}

// 重试判定：必须是同一笔请求（同 requestId、同动作/安排/版本/负载）。
function matchesRequest(snapshot, expected) {
  if (!snapshot || !expected) return false;
  if (snapshot.requestId !== expected.requestId) return false;
  if (expected.action && snapshot.action !== expected.action) return false;
  if (expected.scheduleId !== undefined && snapshot.scheduleId !== expected.scheduleId) return false;
  if (expected.expectedVersion !== undefined && snapshot.expectedVersion !== expected.expectedVersion) return false;
  if (expected.payload !== undefined && JSON.stringify(snapshot.payload) !== JSON.stringify(expected.payload)) return false;
  return true;
}

// 只终结自己的记录：仅当槽位仍是同一 requestId 时删除；其他请求、畸形或已变化
// 的记录一律不动，避免迟到回调清除新请求。
function clear(requestId) {
  if (!isShortText(requestId, 160)) return false;
  const current = read();
  if (current.state !== 'ok' || current.snapshot.requestId !== requestId) return false;
  try {
    if (typeof wx !== 'undefined' && wx && typeof wx.removeStorageSync === 'function') wx.removeStorageSync(KEY);
  } catch (error) { /* 清理失败不改变本次业务结论；下一次读取会按 corrupt 处理 */ }
  return true;
}

module.exports = { KEY, SCHEMA, ACTIONS, save, read, matches, matchesRequest, sameRequest, clear, validSnapshot };
