// 施工安排试点会话：固定 memberAccess 函数与受审目标环境。
// 身份只来自服务端 getWXContext 的结果（identify/listMyProjects）；内存缓存只用于
// 展示与路由，不作为授权依据，也不写入本机存储。首次调用可能由服务端写入 users 登记，
// 因此本模块不宣称只读。

const proof = require('../config/schedule-entry-proof');
const { checkEnvGate } = require('./env-gate');

const FUNCTION_NAME = 'memberAccess';
let cache = null;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}

function sessionError(message, code, kind) {
  const error = new Error(message);
  error.code = code;
  error.kind = kind || 'entry';
  return error;
}

// 入口门槛：环境门槛 + 试点开关。缺项、异常一律拒绝；不做任何云请求。
function entryState(testProof) {
  const cfg = testProof || proof;
  const gate = checkEnvGate(cfg.envId);
  if (!gate.allowed) return { allowed: false, reason: gate.reason, envId: cfg.envId, code: 'ENV_DENIED' };
  if (!cfg.enabled) return { allowed: false, reason: '施工安排试点入口未开启。', envId: cfg.envId, code: 'ENTRY_DISABLED' };
  if (!Array.isArray(cfg.allowedProjectIds) || cfg.allowedProjectIds.length === 0) {
    return { allowed: false, reason: '施工安排试点尚未配置允许项目。', envId: cfg.envId, code: 'ENTRY_DISABLED' };
  }
  return { allowed: true, reason: '', envId: cfg.envId, appId: gate.appId, envVersion: gate.envVersion, allowedProjectIds: cfg.allowedProjectIds };
}

// 显式使用已经过门槛核对的目标环境；不依赖页面初始环境。
async function callFunction(action, body, cfg) {
  const accepted = entryState(cfg);
  if (!accepted.allowed) throw sessionError(accepted.reason, accepted.code, 'entry');
  let response;
  try {
    response = await wx.cloud.callFunction({ name: FUNCTION_NAME, config: { env: accepted.envId }, data: { action, ...(body || {}) } });
  } catch (error) {
    throw sessionError('无法确认当前微信身份，请检查网络后重新进入。', 'IDENTITY_UNAVAILABLE', 'unknown');
  }
  if (!isPlainObject(response) || !isPlainObject(response.result)) {
    throw sessionError('身份核对返回内容异常，请重新进入。', 'SESSION_MALFORMED', 'unknown');
  }
  const result = response.result;
  if (result.ok !== true) {
    const code = typeof result.code === 'string' && result.code ? result.code : 'IDENTITY_UNAVAILABLE';
    const message = typeof result.message === 'string' && result.message ? result.message : '当前微信账号无法使用施工安排试点。';
    throw sessionError(message, code, 'entry');
  }
  return result;
}

function normalizeProjects(list, allowedProjectIds) {
  if (!Array.isArray(list)) throw sessionError('项目列表返回内容异常，请重新进入。', 'SESSION_MALFORMED', 'unknown');
  const allowed = new Set(allowedProjectIds);
  const projects = [];
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id) {
      throw sessionError('项目列表返回内容异常，请重新进入。', 'SESSION_MALFORMED', 'unknown');
    }
    if (!allowed.has(item.id)) continue;
    projects.push({
      id: item.id,
      name: typeof item.name === 'string' ? item.name : '',
      roles: Array.isArray(item.roles) ? item.roles.filter(role => typeof role === 'string') : [],
      status: typeof item.status === 'string' ? item.status : ''
    });
  }
  return projects;
}

// 建立可信会话：identify + listMyProjects，按允许项目配置收敛。
async function enter(testProof) {
  const accepted = entryState(testProof);
  if (!accepted.allowed) {
    cache = null;
    throw sessionError(accepted.reason, accepted.code, 'entry');
  }
  const identify = await callFunction('identify', {}, testProof);
  if (typeof identify.userId !== 'string' || !identify.userId || typeof identify.isAdmin !== 'boolean') {
    cache = null;
    throw sessionError('身份返回内容异常，请重新进入。', 'SESSION_MALFORMED', 'unknown');
  }
  const listed = await callFunction('listMyProjects', {}, testProof);
  const projects = normalizeProjects(listed.projects, accepted.allowedProjectIds);
  cache = {
    userId: identify.userId,
    isAdmin: identify.isAdmin,
    appId: accepted.appId,
    envId: accepted.envId,
    projects
  };
  return { ...cache, projects: projects.map(item => ({ ...item })) };
}

// 已建立的会话可直接复用；环境/开关变化后必须重新建立。
async function ensure(testProof) {
  const accepted = entryState(testProof);
  if (cache && accepted.allowed && cache.envId === accepted.envId && cache.appId === accepted.appId) {
    return { ...cache, projects: cache.projects.map(item => ({ ...item })) };
  }
  return enter(testProof);
}

const peek = () => (cache ? { ...cache, projects: cache.projects.map(item => ({ ...item })) } : null);
const clear = () => { cache = null; };

module.exports = { entryState, enter, ensure, peek, clear, FUNCTION_NAME };
