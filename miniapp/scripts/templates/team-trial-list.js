'use strict';

const { insertProjectRecords } = require('./project-registration');

module.exports = async function trialOwnerAccess(event, context, deps) {
  const { envId, registeredActor, get, check, hash, publicProject, transaction, AppError, requireAdmin, safeText } = deps;
  const projectId = process.env.TEAM_TRIAL_LIST_PROJECT_ID;
  const ownerId = process.env.TEAM_TRIAL_LIST_OWNER_ID;
  const deadline = Date.parse(process.env.TEAM_TRIAL_CREATE_UNTIL || '');
  const canCreate = () => Date.now() < deadline;
  const listing = event.action === 'pilot:listMyProjects';
  const creating = event.action === 'pilot:createProject';
  const detail = event.action === 'pilot:getMembers';
  const identifying = event.action === 'pilot:identify';
  check((listing || (canCreate() && (creating || detail || identifying))) && envId === 'cloud1-d8gcq5ag39d847723' &&
    context?.ENV === envId && /^p_[0-9a-f]{32}$/.test(projectId || '') &&
    /^u_[0-9a-f]{40}$/.test(ownerId || ''), 'ENTRY_DISABLED', '本次仅开放负责人的试点项目列表核对。');
  check(event.projectId === undefined || event.projectId === projectId, 'NO_ACCESS', '无法读取其他项目。');
  const actor = await registeredActor(context);
  check(actor.isAdmin && actor.user._id === ownerId, 'NO_ACCESS', '本次仅限指定负责人核对。');
  const identity = { actorUserId: ownerId, isAdmin: true };
  if (identifying) return { ...identity, userId: ownerId };
  if (!listing) check(event.expectedActor === ownerId, 'PILOT_ACCOUNT_CHANGED', '请重新核对本人微信身份。');
  if (detail) check(event.projectId === projectId, 'NO_ACCESS', '请核对试点项目编号。');

  const memberId = 'm_' + hash(projectId + ':' + ownerId).slice(0, 40);
  async function readProject(source) {
    const project = await get('projects', projectId, source);
    if (!project) return null;
    check(project._id === projectId && project.scope === 'pilot' && project.status === 'active' &&
      project.ownerUserId === ownerId, 'NO_ACCESS', '请核对本批项目配置。');
    const member = await get('project_members', memberId, source);
    check(member?.projectId === projectId && member.userId === ownerId && member.status === 'active' &&
      Array.isArray(member.roles) && member.roles.includes('负责人') && Array.isArray(member.trades),
    'NO_ACCESS', '无法核实本批负责人关系。');
    return { ...publicProject(project, member.roles), trades: member.trades };
  }
  if (!creating) {
    let project;
    try { project = await readProject(); }
    catch (error) {
      if (!listing || !(error instanceof AppError) || error.code !== 'NO_ACCESS') throw error;
      return { ...identity, projects: [], creationStatus: 'check_config' };
    }
    if (listing) return { ...identity, projects: project ? [project] : [],
      ...(!project && canCreate() ? { creationStatus: 'available' } : {}) };
    check(project, 'NO_ACCESS', '未找到本批试点项目。');
    return { ...identity, project, canAssignManager: false,
      members: [{ id: memberId, label: '本人', roles: project.roles, trades: project.trades }] };
  }
  const name = safeText(event.name, 60);
  check(name, 'BAD_INPUT', '请输入不超过 60 字的项目名称。');
  async function verifiedProject(tx) {
    const user = await get('users', ownerId, tx);
    check(user?.openid === context.OPENID && user.status === 'active', 'NO_ACCESS', '当前账号资格已变化。');
    await requireAdmin(ownerId, tx);
    return readProject(tx);
  }
  const receipt = (savedName, reused) => ({ ...identity, projectId, name: savedName, reused });
  try {
    return await transaction(async tx => {
      const prior = await verifiedProject(tx);
      if (prior) return receipt(prior.name, true);
      check(canCreate(), 'ENTRY_DISABLED', '建档时段已结束。');
      await insertProjectRecords(tx, actor, projectId, name, true, deps);
      check(canCreate(), 'ENTRY_DISABLED', '建档时段已结束。');
      return receipt(name, false);
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    // A competing transaction, or a lost commit acknowledgement, may have saved this exact project.
    const saved = await transaction(verifiedProject);
    if (saved) return receipt(saved.name, true);
    throw error;
  }
};
