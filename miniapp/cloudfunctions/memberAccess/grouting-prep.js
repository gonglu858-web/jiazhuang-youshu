'use strict';

const profiles = [
  ['Grouting', 'grouting', '美缝'],
  ['Installation', 'installation', '安装与收口'],
  ['Cleaning', 'cleaning', '保洁']
].map(([api, prefix, label]) => ({
  prefix, name: `虚构测试·${label}三机验收01`, configKey: prefix + 'Prep',
  creationEpochField: prefix + 'PrepCreationEpoch',
  readProject: 'get' + api + 'PrepProject', createProject: 'create' + api + 'PrepProject',
  checkStop: 'check' + api + 'PrepStop', stop: 'stop' + api + 'Prep'
}));
const forProjectName = name => profiles.find(profile => profile.name === name);
const forAction = action => profiles.find(profile =>
  [profile.readProject, profile.createProject, profile.checkStop, profile.stop].includes(action));
const idValid = value => typeof value === 'string' && /^p_[a-f0-9]{32}$/.test(value);
const userValid = value => typeof value === 'string' && /^u_[a-f0-9]{40}$/.test(value);
const attemptValid = value => Number.isSafeInteger(value) && value >= 0;

function validConfig(config) {
  return userValid(config?.ownerUserId) && userValid(config.managerUserId) &&
    config.ownerUserId !== config.managerUserId && Array.isArray(config.existingProjectIds) &&
    config.existingProjectIds.length > 0 && config.existingProjectIds.every(idValid);
}

function createPreparation({ db, config, profile, get, update, transaction, check, hash, audit, createProject,
  requireAdmin, projectAccess, issueService, scheduleService }) {
  const { name, prefix, creationEpochField } = profile;
  // 所有专用建项尝试争用同一个文档。普通建项仍使用原来的随机编号。
  const originalId = 'p_' + hash(prefix + '-01:prep:' + name).slice(0, 32);
  async function lookup() {
    const result = await db.collection('projects').where({ name, scope: 'identity-test' }).limit(2).get();
    check(Array.isArray(result?.data) && result.data.length <= 1 && result.data.every(row => idValid(row?._id)),
      'GROUTING_PREP_UNVERIFIED', '同名项目结果待核对。');
    return result.data[0];
  }
  function projectResponse(project, actor) {
    if (!project) return { actorUserId: actor.user._id, name, project: null };
    check(idValid(project._id) && project.name === name && project.scope === 'identity-test' &&
      project.ownerUserId === config.ownerUserId, 'NO_ACCESS', '发现同名项目，请先核对原归属。');
    return { actorUserId: actor.user._id, name, project: {
      id: project._id, ownerUserId: project.ownerUserId, status: project.status,
      eligible: project.status === 'active' && !config.existingProjectIds.includes(project._id)
    } };
  }
  return async (event, actor) => {
    const { action, projectId, kind, attempt } = event;
    const actorUserId = actor.user._id;
    const expected = kind === 'schedule' ? config.managerUserId : config.ownerUserId;
    check(event.expectedActor === expected && actorUserId === expected,
      'NO_ACCESS', '账号已变化，请用本批原账号核对。');
    if (action === profile.readProject || action === profile.createProject) {
      check(kind === undefined && projectId === undefined && actor.isAdmin,
        'NO_ACCESS', '仅本批负责人可核对建项。');
      // 平台事务不支持条件查询。两个建项入口只对本批固定名称共用写入代次。
      const adminBeforeLookup = await requireAdmin(actorUserId);
      const verifyEpoch = admin => check((admin[creationEpochField] ?? 0) === (adminBeforeLookup[creationEpochField] ?? 0),
        'GROUTING_PREP_UNVERIFIED', '核对期间已有同名建项，请重新核对本批项目。');
      const existing = await lookup();
      if (existing || action === profile.readProject) {
        verifyEpoch(await requireAdmin(actorUserId));
        return projectResponse(existing, actor);
      }
      return transaction(async tx => {
        const admin = await requireAdmin(actorUserId, tx);
        const user = await get('users', actorUserId, tx);
        check(user?.status === 'active' && user.openid === actor.user.openid,
          'NO_ACCESS', '当前负责人账号已变化，请重新核对身份。');
        verifyEpoch(admin);
        const current = await get('projects', originalId, tx);
        if (current) return projectResponse(current, actor);
        check(!config.existingProjectIds.includes(originalId), 'NO_ACCESS', '原项目编号需要核对。');
        await createProject(tx, actor, originalId, name, admin);
        return projectResponse({ _id: originalId, name, ownerUserId: actorUserId, scope: 'identity-test', status: 'active' }, actor);
      });
    }
    const issue = kind === 'issue';
    const checking = action === profile.checkStop;
    check((issue || kind === 'schedule') && idValid(projectId) && !config.existingProjectIds.includes(projectId) &&
      (attemptValid(attempt) || (checking && attempt === undefined)), 'BAD_INPUT', '请核对本批项目、停写类型和原尝试编号。');
    check((await lookup())?._id === projectId, 'NO_ACCESS', '当前项目与本批已核对的项目不一致。');
    const modeField = kind + 'WriteMode';
    const attemptField = prefix + (issue ? 'PrepIssueAttempt' : 'PrepScheduleAttempt');
    return transaction(async tx => {
      const { project, member } = await projectAccess(projectId, actor, tx);
      const user = await get('users', actorUserId, tx);
      check(user?.status === 'active' && project.name === name && project.ownerUserId === config.ownerUserId,
        'NO_ACCESS', '当前身份或项目归属已变化。');
      if (issue) await requireAdmin(actorUserId, tx);
      else check(member?.status === 'active' && member.roles.includes('管家'), 'NO_ACCESS', '当前管家资格已变化。');
      const current = project[attemptField] ?? 0;
      const mode = project[modeField];
      check(attemptValid(current), 'GROUTING_PREP_UNVERIFIED', '原停写尝试编号待核实。');
      const response = (status, attempt) => ({ projectId, actorUserId, kind, status, attempt });
      if (mode === 'maintenance') return response('maintenance', current);
      check(issue ? mode === undefined || mode === null || ['ready', 'stopped'].includes(mode) : mode === 'ready',
        'GROUTING_PREP_UNVERIFIED', '当前项目写入状态待核对。');
      if (checking) {
        if (attempt === undefined) return response('open', current);
        check(attempt <= current && current < Number.MAX_SAFE_INTEGER, 'GROUTING_PREP_UNVERIFIED', '原停写尝试待核对。');
        // 核对与停写都更新同一项目文档。封存成功后，旧尝试即使迟到也无法写入。
        const next = attempt === current ? current + 1 : current;
        if (next !== current) await update('projects', projectId, { [attemptField]: next }, tx);
        return response('retry', next);
      }
      check(attempt === current, 'GROUTING_PREP_ATTEMPT_CLOSED', '原尝试已封存，请核对后主动继续。');
      if (issue) await issueService.setWriteMode({ projectId, mode: 'maintenance' }, actor, tx);
      else {
        const result = await scheduleService.setMaintenanceMode(projectId, 'maintenance', actor, tx);
        if (result.changed) await audit(tx, actor.user, '管家', 'setScheduleWriteMode', projectId, null,
          { scheduleWriteMode: mode, scheduleEpoch: project.scheduleEpoch },
          { scheduleWriteMode: result.scheduleWriteMode, scheduleEpoch: result.scheduleEpoch });
      }
      return response('maintenance', current);
    });
  };
}

module.exports = { createPreparation, validConfig, forProjectName, forAction };
