// 本轮「普通预览」窄入口的共用门槛与限定调用。
// 只做三件事：核对固定测试配置/环境、校验停写响应结构、在本地施工入口
// 未开启时提供一次与 schedule-client 同形状的限定原生调用。
// 不新增通用控制台，不改写既有客户端、服务端权限与业务核心。

const proof = require('../config/schedule-mvp-check-proof');
const { checkEnvGate, TARGET_APPID, TARGET_ENV, ALLOWED_VERSIONS } = require('./env-gate');
const client = require('./schedule-client');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}

function isShortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isProjectId(value) {
  return typeof value === 'string' && value.length > 0 && value.length < 100 && /^[A-Za-z0-9_-]+$/.test(value);
}

// 配置与环境门槛：缺项、错 AppID/环境/版本、空目标或相同目标全部拒绝。
// 事件参数不会进入此函数，目标只从冻结配置读取。
function gate(testProof) {
  const cfg = testProof || proof;
  if (!isPlainObject(cfg) || cfg.enabled !== true) {
    return { allowed: false, reason: '本轮测试配置未开启。' };
  }
  if (cfg.appId !== TARGET_APPID || cfg.envId !== TARGET_ENV) {
    return { allowed: false, reason: '本轮测试配置与受审小程序或环境不一致。' };
  }
  if (!Array.isArray(cfg.allowedVersions) || cfg.allowedVersions.length === 0 ||
      cfg.allowedVersions.some(item => !ALLOWED_VERSIONS.includes(item))) {
    return { allowed: false, reason: '本轮测试版本配置异常。' };
  }
  if (!isShortText(cfg.batchId, 60) || !/^[A-Za-z0-9-]+$/.test(cfg.batchId)) {
    return { allowed: false, reason: '本轮测试批次标识异常。' };
  }
  if (typeof cfg.projectNamePrefix !== 'string' || !cfg.projectNamePrefix.startsWith('虚构测试')) {
    return { allowed: false, reason: '本轮虚构项目名称限定异常。' };
  }
  if (!isProjectId(cfg.mainProjectId) || !isProjectId(cfg.controlProjectId) ||
      cfg.mainProjectId === cfg.controlProjectId) {
    return { allowed: false, reason: '本轮 A/B 项目必须分别配置且互不相同。' };
  }
  const env = checkEnvGate(cfg.envId);
  if (!env.allowed) return { allowed: false, reason: env.reason };
  if (!cfg.allowedVersions.includes(env.envVersion)) {
    return { allowed: false, reason: '当前小程序版本不在本轮测试允许范围。' };
  }
  return { allowed: true, cfg, appId: env.appId, envVersion: env.envVersion };
}

// 只认本轮 A/B 且名称符合限定的云端项目；项目对象来自 listMyProjects/getMembers。
function isRoundProject(project, cfg) {
  if (!isPlainObject(project) || !isPlainObject(cfg)) return false;
  if (project.id !== cfg.mainProjectId && project.id !== cfg.controlProjectId) return false;
  return typeof project.name === 'string' && project.name.startsWith(cfg.projectNamePrefix);
}

function isMainProject(project, cfg) {
  return isRoundProject(project, cfg) && project.id === cfg.mainProjectId;
}

// 师傅账号：A 项目中云端成员角色明确含师傅且不含管家。
function isWorkerOfMain(project, cfg) {
  return isMainProject(project, cfg) && Array.isArray(project.roles) &&
    project.roles.includes('师傅') && !project.roles.includes('管家');
}

// 停写响应必须逐字段匹配；缺字段、类型不符或项目不符一律「未确认」。
function validMaintenanceResult(res, projectId) {
  return isPlainObject(res) && res.ok === true && res.projectId === projectId &&
    res.scheduleWriteMode === 'maintenance' && Number.isSafeInteger(res.scheduleEpoch) &&
    res.scheduleEpoch >= 0 && typeof res.changed === 'boolean';
}

function errorOf(message, code, kind) {
  const error = new Error(message);
  error.code = code;
  error.kind = kind;
  return error;
}

// 限定调用：仅在测试配置已开启、而常规 schedule-client 本地入口未开启时使用。
// 参数形状与客户端一致（同一 memberAccess 函数、显式目标环境），并复用客户端
// 的传输层与业务码分类；不伪造身份，不改变正常取消页权限。
async function callLimited(action, projectId, body, testProof) {
  const accepted = gate(testProof);
  if (!accepted.allowed) throw errorOf(accepted.reason, 'MVP_CHECK_DENIED', 'entry');
  if (action !== 'cancelSchedule') throw errorOf('限定调用不支持该操作。', 'MVP_CHECK_DENIED', 'entry');
  let response;
  try {
    response = await wx.cloud.callFunction({
      name: 'memberAccess',
      config: { env: accepted.cfg.envId },
      data: { action, projectId, ...body }
    });
  } catch (error) {
    const classified = client.classifyError(error);
    throw errorOf(classified.message, classified.code, classified.kind);
  }
  const res = response && response.result;
  if (!isPlainObject(res)) throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_UNKNOWN', 'unknown');
  if (res.ok === true) return res;
  if (res.ok === false && typeof res.code === 'string' && res.code) {
    const message = typeof res.message === 'string' ? res.message : '操作失败';
    throw errorOf(message, res.code, client.classifyBusinessCode(res.code));
  }
  throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_UNKNOWN', 'unknown');
}

module.exports = { gate, isRoundProject, isMainProject, isWorkerOfMain, validMaintenanceResult, callLimited };
