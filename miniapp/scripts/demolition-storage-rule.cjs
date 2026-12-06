'use strict';

const { APPID, hash, demolitionPlan, isTilingRecovery } = require('../cloudfunctions/memberAccess/site-media-access');

// 工作人员在本地按阶段生成规则。只返回规则对象，不读取账号缓存或更新云环境。
module.exports = function demolitionStorageRule(trial, operation, openid) {
  if (trial?.route === 'carpentryResume' || isTilingRecovery(trial)) return { read: false, write: false };
  const plan = demolitionPlan(trial, operation);
  if (!plan || !plan.photos.length || typeof openid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(openid) ||
      'u_' + hash(APPID + ':' + openid).slice(0, 40) !== plan.userId) {
    throw new Error('请选择与本批取证人一致的账号和操作。');
  }
  const paths = plan.photos.map(p => "resource.path == '" + p.cloudPath + "'").join(' || ');
  const ownerAndPaths = "auth != null && auth.openid == '" + openid +
    "' && resource.openid == auth.openid && (" + paths + ")";
  return { read: false, write: ownerAndPaths };
};
