const s = require('./spec');
const { checkEnvGate } = require('./utils/env-gate');

async function call(action, issueId) {
  if (!checkEnvGate(s.env, wx).allowed) throw new Error('当前项目或预览版本不符。');
  const request = { projectId: s.projectId, action };
  if (issueId) request.issueId = issueId;
  const answer = await wx.cloud.callFunction({ name: s.name, config: { env: s.env }, data: { request } });
  if (answer?.result?.ok !== true) throw new Error('本次操作未能核实，请停止并反馈。');
  return answer.result;
}
module.exports = { call, s };
