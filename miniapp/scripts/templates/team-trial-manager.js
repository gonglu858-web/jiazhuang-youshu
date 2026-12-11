'use strict';

// Adapter for the existing trial app and the verified rollback package.
const common = ['pilot:identify', 'pilot:listMyProjects', 'pilot:getMembers'];
const requesting = 'pilot:requestBindingNumber';
const assigning = 'pilot:assignManager';
const invitations = 'pilot:listInvitations';

module.exports = async function firstManager(event, context, deps) {
  const { envId, registeredActor, get, find, check, hash, publicProject, transaction,
    add, update, bindingNumber, audit, at, requireAdmin, schemaVersion } = deps;
  const projectId = process.env.TEAM_TRIAL_LIST_PROJECT_ID;
  const ownerId = process.env.TEAM_TRIAL_LIST_OWNER_ID;
  const managerId = process.env.TEAM_TRIAL_MANAGER_ID;
  const deadline = Date.parse(process.env.TEAM_TRIAL_MANAGER_UNTIL || '');
  const { action } = event;
  const inWindow = () => check(Date.now() < deadline, 'ENTRY_DISABLED', '本次管家接入时段已结束。');
  const userIdFormat = /^u_[0-9a-f]{40}$/;
  check(envId === 'cloud1-d8gcq5ag39d847723' && context?.ENV === envId &&
    /^p_[0-9a-f]{32}$/.test(projectId || '') && userIdFormat.test(ownerId || '') &&
    userIdFormat.test(managerId || '') && managerId !== ownerId &&
    [...common, requesting, assigning, invitations].includes(action),
  'ENTRY_DISABLED', '本次仅开放指定管家与核对岗位。');
  inWindow();
  if (['pilot:getMembers', assigning, invitations].includes(action) || event.projectId !== undefined)
    check(event.projectId === projectId, 'NO_ACCESS', '请核对原试点项目号。');
  const actor = await registeredActor(context);
  const id = actor.user._id, owner = id === ownerId && actor.isAdmin;
  check(owner || id === managerId, 'NO_ACCESS', '本次仅限指定的两位成员。');
  if (!['pilot:identify', 'pilot:listMyProjects'].includes(action))
    check(event.expectedActor === id, 'PILOT_ACCOUNT_CHANGED', '请重新核对本人微信身份。');
  const identity = { actorUserId: id, isAdmin: owner };
  if (action === 'pilot:identify') return { ...identity, userId: id };
  check(action !== assigning || owner, 'NO_ACCESS', '仅负责人可指定管家。');
  check(![requesting, invitations].includes(action) || id === managerId, 'NO_ACCESS', '请使用管家本人微信。');
  const memberKey = uid => 'm_' + hash(projectId + ':' + uid).slice(0, 40);
  const digest = number => hash([envId, projectId, ownerId, managerId, deadline, number].join(':'));
  const validMember = (m, uid, role) => m?.projectId === projectId && m.userId === uid &&
    m.status === 'active' && Array.isArray(m.roles) && m.roles.includes(role) && Array.isArray(m.trades);
  return transaction(async tx => {
    inWindow();
    const user = await get('users', id, tx);
    check(user?.openid === context.OPENID && user.status === 'active', 'NO_ACCESS', '当前账号资格已变化。');
    await requireAdmin(ownerId, tx);
    const p = await get('projects', projectId, tx);
    check(p?._id === projectId && p.ownerUserId === ownerId && p.scope === 'pilot' && p.status === 'active',
      'NO_ACCESS', '请核对原试点项目归属。');
    const principal = await get('project_members', memberKey(ownerId), tx);
    check(validMember(principal, ownerId, '负责人'), 'NO_ACCESS', '负责人关系待核对。');
    const manager = await get('project_members', memberKey(managerId), tx);
    const assigned = p.pilotManagerUserId === managerId && validMember(manager, managerId, '管家');
    const available = !p.pilotManagerUserId && !manager;
    const project = row => ({ ...publicProject(p, row.roles), trades: row.trades });
    if (action === 'pilot:listMyProjects')
      return { ...identity, projects: owner ? [project(principal)] : assigned ? [project(manager)] : [] };
    if (action === 'pilot:getMembers') {
      check(owner || assigned, 'NO_ACCESS', '尚未核实本人的管家关系。');
      const members = (assigned ? [principal, manager] : [principal]).map(row => ({
        id: memberKey(row.userId), label: '成员 ' + row.userId.slice(-6), roles: row.roles, trades: row.trades
      }));
      return { ...identity, project: project(owner ? principal : manager), members, canAssignManager: owner && available };
    }
    if (action === invitations) {
      check(assigned, 'NO_ACCESS', '尚未核实管家关系。');
      const pending = await find('invitations', { projectId, status: 'requested' }, tx);
      check(pending.length === 0, 'NO_ACCESS', '本项目已有待处理申请，请另行核对。');
      return { ...identity, invitations: [] };
    }
    check(available && Number.isSafeInteger(p.scheduleEpoch) && p.scheduleEpoch >= 0 &&
      Number.isSafeInteger(p.version) && p.version >= 1 &&
      [p.scheduleWriteMode, p.siteRecordWriteMode, p.stageAcceptanceWriteMode, p.issueWriteMode]
        .every(mode => mode === 'maintenance'), 'NO_ACCESS', '请重新核对原项目及管家关系。');
    if (action === requesting) {
      const number = bindingNumber();
      const expiresAt = new Date(deadline).toISOString();
      await update('users', id, { trialManagerBindingHash: digest(number), updatedAt: at() }, tx);
      await audit(tx, user, '本人普通账号', 'requestBindingNumber', projectId, id, null, { expiresAt });
      inWindow();
      return { ...identity, bindingNumber: number, expiresAt };
    }
    const target = await get('users', managerId, tx);
    check(/^\d{10}$/.test(event.bindingNumber || '') && typeof event.bindingNumber === 'string' &&
      target?._id === managerId && target.status === 'active' &&
      target.trialManagerBindingHash === digest(event.bindingNumber),
    'CODE_INVALID', '请核对管家本人在本次窗口取得的十位编号。');
    await add('project_members', { _id: memberKey(managerId), projectId, userId: managerId,
      roles: ['管家'], trades: [], status: 'active', joinedAt: at(), version: 1,
      taskDirSchemaVersion: schemaVersion, taskDirGeneration: 0 }, tx);
    await update('projects', projectId, { pilotManagerUserId: managerId,
      scheduleEpoch: p.scheduleEpoch + 1, version: p.version + 1 }, tx);
    await update('users', managerId, { trialManagerBindingHash: null, updatedAt: at() }, tx);
    await audit(tx, user, '负责人', 'assignManager', projectId, managerId, null, { roles: ['管家'], status: 'active' });
    inWindow();
    return { ...identity, projectId, memberId: memberKey(managerId) };
  });
};
