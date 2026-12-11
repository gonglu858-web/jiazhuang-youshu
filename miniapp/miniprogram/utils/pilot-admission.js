const proof = require('../config/pilot-admission');
const { envId } = require('../config/cloud');
const { checkEnvGate } = require('./env-gate');

function allowed() {
  return proof.enabled === true && checkEnvGate(envId, wx).allowed;
}

function stageProof(projectId, stage) {
  return { envId, pilotStage: true, enabled: allowed() && proof.stagesEnabled === true &&
    projectId === proof.stageProjectId && (stage === '拆改' || stage === '砌墙' && !proof.singleDemolition),
    allowedProjectIds: [proof.stageProjectId] };
}

async function call(action, input = {}) {
  if (!allowed() || !getApp().globalData.cloudReady) throw new Error('试点成员准入入口未开放。');
  const { result } = await wx.cloud.callFunction({ name: 'memberAccess', config: { env: envId },
    data: { ...input, action: 'pilot:' + action } }) || {};
  if (result?.ok !== true) {
    throw Object.assign(new Error(result?.message || '暂无法核实试点成员信息。'), { businessCode: result?.code });
  }
  if (!/^u_[a-f0-9]{40}$/.test(result.actorUserId)) throw new Error('试点账号回执待核实。');
  if (action === 'listMyProjects' || action === 'getMembers') {
    const validProject = row => row?.scope === 'pilot' && /^p_[a-f0-9]{32}$/.test(row.id) &&
      typeof row.name === 'string' && Array.isArray(row.roles) && Array.isArray(row.trades);
    if (action === 'listMyProjects'
      ? !Array.isArray(result.projects) || result.projects.length > 1 || !result.projects.every(validProject)
      : !validProject(result.project) || result.project.id !== input.projectId) throw new Error('试点项目回执待核实。');
  }
  return result;
}

module.exports = { allowed, call, stageProof, teamTrial: proof.teamTrial === true, scheduleEnabled: proof.scheduleEnabled === true,
  singleDemolition: proof.singleDemolition === true };
