'use strict';

const { createHmac } = require('node:crypto');
const reads = ['identify', 'listMyProjects', 'getMembers'];
const managerActions = ['createInvitation', 'listInvitations', 'approveInvitation'];
const applicantActions = ['applyInvitation', 'requestBindingNumber'];

module.exports = async function firstInvitation(event, wx, deps) {
  const { APPID, envId, get, check, hash, publicProject, transaction, add, update,
    bindingNumber, audit, at, requireAdmin, schemaVersion } = deps;
  const projectId = process.env.TEAM_TRIAL_LIST_PROJECT_ID;
  const owner = process.env.TEAM_TRIAL_LIST_OWNER_ID;
  const manager = process.env.TEAM_TRIAL_MANAGER_ID;
  // Only the selected server package can specify the role.
  const primary = deps.primaryInvite === true;
  const role = primary ? '主业主' : '师傅';
  const trades = primary ? [] : ['拆改'];
  const title = primary ? role : '拆改师傅';
  const bindingField = primary ? 'trialPrimaryBindingHash' : 'trialWorkerBindingHash';
  const key = primary ? process.env.TEAM_TRIAL_PRIMARY_KEY : process.env.TEAM_TRIAL_WORKER_KEY;
  const deadline = primary ? process.env.TEAM_TRIAL_PRIMARY_UNTIL : process.env.TEAM_TRIAL_WORKER_UNTIL;
  const until = Date.parse(deadline || '');
  const live = () => check(Date.now() < until, 'ENTRY_DISABLED', '本次' + title + '邀请窗口已关闭。');
  const action = event.action.slice('pilot:'.length);
  check(envId === 'cloud1-d8gcq5ag39d847723' && wx?.ENV === envId && wx.APPID === APPID &&
    typeof wx.OPENID === 'string' && wx.OPENID.length > 0 && /^p_[a-f0-9]{32}$/.test(projectId || '') &&
    [owner, manager].every(uid => /^u_[a-f0-9]{40}$/.test(uid || '')) && owner !== manager &&
    /^[a-f0-9]{64}$/.test(key || '') && [...reads, ...applicantActions, ...managerActions].includes(action),
  'ENTRY_DISABLED', '本次仅开放' + title + '邀请与核对岗位。');
  live();
  const actor = 'u_' + hash(APPID + ':' + wx.OPENID).slice(0, 40);
  const isManager = actor === manager;
  check(actor !== owner && (!managerActions.includes(action) || isManager) &&
    (!applicantActions.includes(action) || !isManager), 'NO_ACCESS', '请使用本次对应岗位的本人微信。');
  if (!['identify', 'listMyProjects'].includes(action))
    check(event.expectedActor === actor, 'PILOT_ACCOUNT_CHANGED', '请重新核对本人微信身份。');
  if (managerActions.includes(action) || action === 'getMembers' || event.projectId !== undefined)
    check(event.projectId === projectId, 'NO_ACCESS', '请核对原试点项目。');
  const identity = { actorUserId: actor, isAdmin: false };
  const memberKey = uid => 'm_' + hash(projectId + ':' + uid).slice(0, 40);
  const purpose = primary ? 'first-primary-owner' : 'first-demolition-worker';
  const invitationId = 'i_' + hash(projectId + ':' + purpose + ':' + until).slice(0, 32);
  const expiresAt = new Date(until).toISOString();
  // Only the manager can recover this window's issued code after a lost response.
  const context = [envId, projectId, manager, until];
  if (primary) context.push(purpose);
  const code = createHmac('sha256', key).update(context.join(':')).digest('hex').slice(0, 18).toUpperCase();
  const tokenHash = hash(APPID + ':pilot:' + code);
  const proofHash = (uid, number) => hash([tokenHash, uid, number].join(':'));
  const matchesTrades = values => Array.isArray(values) && values.length === trades.length &&
    trades.every((trade, index) => values[index] === trade);
  return transaction(async tx => {
    live();
    const user = await get('users', actor, tx);
    check(!user || (user.status === 'active' && user.openid === wx.OPENID), 'NO_ACCESS', '当前账号资格已变化。');
    if (action === 'identify') return { ...identity, userId: actor };
    const ownMember = await get('project_members', memberKey(actor), tx);
    if (action === 'listMyProjects' && !isManager && !ownMember) return { ...identity, projects: [] };
    await requireAdmin(owner, tx);
    const project = await get('projects', projectId, tx);
    const leader = await get('project_members', memberKey(manager), tx);
    check(project?._id === projectId && project.ownerUserId === owner && project.pilotManagerUserId === manager &&
      project.scope === 'pilot' && project.status === 'active' && leader?.userId === manager &&
      leader.projectId === projectId && leader.status === 'active' && leader.roles?.includes('管家'),
    'NO_ACCESS', '项目或现任管家待核实。');
    const invitation = await get('invitations', invitationId, tx);
    const scoped = invitation?.projectId === projectId && invitation.role === role &&
      matchesTrades(invitation.trades) && invitation.issuedByUserId === manager;
    const sameWindow = scoped && invitation.tokenHash === tokenHash && invitation.expiresAt === expiresAt;
    const admitted = scoped && invitation.status === 'approved' && invitation.applicantUserId === actor &&
      user && ownMember?.userId === actor && ownMember.projectId === projectId && ownMember.status === 'active' &&
      ownMember.roles?.includes(role) && (primary ? project.primaryOwnerUserId === actor : ownMember.trades?.includes('拆改'));
    const roster = [owner, manager];
    if (primary) {
      const scheduleId = process.env.TEAM_TRIAL_PRIMARY_SCHEDULE_ID;
      check(/^s_[a-zA-Z0-9_-]{1,98}$/.test(scheduleId || '') && project.pilotFirstScheduleId === scheduleId &&
        project.demolitionVersion === 1 && project.demolitionStatus === 'applied',
      'NO_ACCESS', '请核对原拆改申请和排工。');
      const schedule = await get('schedules', scheduleId, tx);
      check(schedule?._id === scheduleId && schedule.projectId === projectId && schedule.status === 'active' &&
        schedule.stage === '拆改' && schedule.trade === '拆改' && schedule.version === 1 &&
        /^u_[a-f0-9]{40}$/.test(schedule.workerUserId), 'NO_ACCESS', '原拆改排工待核实。');
      const worker = await get('project_members', memberKey(schedule.workerUserId), tx);
      check(worker?.userId === schedule.workerUserId && worker.projectId === projectId && worker.status === 'active' &&
        worker.roles?.includes('师傅') && worker.trades?.includes('拆改'), 'NO_ACCESS', '原拆改师傅资格待核实。');
      roster.push(worker.userId);
    }
    if (action === 'listMyProjects' || action === 'getMembers') {
      const visible = (isManager && user) || admitted;
      if (!visible && action === 'listMyProjects') return { ...identity, projects: [] };
      check(visible, 'NO_ACCESS', '请等待管家核准本人申请。');
      const view = { ...publicProject(project, ownMember.roles), trades: ownMember.trades };
      if (action === 'listMyProjects') return { ...identity, projects: [view] };
      if (scoped && invitation.status === 'approved') roster.push(invitation.applicantUserId);
      const members = [];
      for (const uid of roster) {
        const row = uid === manager ? leader : await get('project_members', memberKey(uid), tx);
        check(row?.projectId === projectId && row.userId === uid && row.status === 'active', 'NO_ACCESS', '成员关系待核实。');
        members.push({ id: memberKey(uid), label: '成员 ' + uid.slice(-6), roles: row.roles, trades: row.trades });
      }
      return { ...identity, project: view, members, canAssignManager: false };
    }
    if (isManager) check(user, 'NO_ACCESS', '请核对管家账号。');
    if (action === 'listInvitations') {
      const pending = sameWindow && invitation.status === 'requested' && !(primary && project.primaryOwnerUserId) ?
        [{ id: invitationId, role, trades, applicantLabel: '成员 ' + invitation.applicantUserId.slice(-6), requestedAt: invitation.requestedAt }] : [];
      return { ...identity, invitations: pending };
    }
    const expectedVersion = primary ? Number(process.env.TEAM_TRIAL_PRIMARY_PROJECT_VERSION) : 2;
    check([project.scheduleWriteMode, project.issueWriteMode, project.stageAcceptanceWriteMode, project.siteRecordWriteMode]
      .every(mode => mode === 'maintenance') && Number.isSafeInteger(expectedVersion) && expectedVersion > 0 &&
      project.version === expectedVersion &&
      Number.isSafeInteger(project.scheduleEpoch), 'NO_ACCESS', '请先核对项目维护状态。');
    if (primary) {
      check(project.primaryOwnerUserId == null, 'OWNER_EXISTS', '本项目已有主业主，请核对成员名单。');
      const active = await deps.find('project_members', { projectId, status: 'active' }, tx);
      check(active.length === roster.length && roster.every(uid => active.some(row => row.userId === uid)) &&
        active.every(row => Array.isArray(row.roles) && !row.roles.includes('主业主')),
      'NO_ACCESS', '当前在册成员已变化，请重新核对。');
    }
    if (action === 'createInvitation') {
      check(event.role === role && matchesTrades(event.trades),
        'BAD_INPUT', primary ? '请将角色选为主业主。' : '请选择师傅和拆改工种。');
      if (invitation) check(sameWindow && invitation.status === 'issued', 'NO_ACCESS', '本笔已有记录，请核对原申请。');
      else {
        await add('invitations', { _id: invitationId, projectId, role, trades, tokenHash,
          status: 'issued', issuedByUserId: manager, issuedAt: at(), expiresAt, version: 1 }, tx);
        await audit(tx, user, '管家', action, projectId, null, null, { invitationId, role, trades, status: 'issued' });
      }
      live();
      return { ...identity, invitationId, invitationCode: code, expiresAt };
    }
    check(sameWindow, 'CODE_INVALID', '请核对管家本次发出的邀请。');
    if (action === 'applyInvitation') {
      check(typeof event.invitationCode === 'string' && event.invitationCode.trim().toUpperCase() === code &&
        !ownMember, 'CODE_INVALID', '请核对管家提供的邀请码及本人资格。');
      if (invitation.status === 'issued') {
        if (!user) {
          await add('users', { _id: actor, openid: wx.OPENID, status: 'active', createdAt: at(), updatedAt: at() }, tx);
          await audit(tx, { _id: actor }, '本人普通账号', 'registerIdentity', null, actor, null, { status: 'active' });
        }
        await update('invitations', invitationId, { applicantUserId: actor, status: 'requested', requestedAt: at(), version: 2 }, tx);
        await audit(tx, { _id: actor }, '申请人', action, projectId, actor, { status: 'issued' }, { invitationId, status: 'requested' });
      } else check(invitation.status === 'requested' && invitation.applicantUserId === actor && user,
        'CODE_INVALID', '该邀请已使用，请联系管家。');
      live();
      return { ...identity, invitationId, status: 'requested' };
    }
    const applicant = invitation.applicantUserId;
    check(invitation.status === 'requested' && applicant && applicant !== owner && applicant !== manager,
      'CODE_INVALID', '当前没有这笔待核准申请。');
    if (action === 'requestBindingNumber') {
      check(user && actor === applicant && !ownMember, 'NO_ACCESS', '仅申请人可取得本人绑定编号。');
      const number = bindingNumber();
      await update('users', actor, { [bindingField]: proofHash(actor, number), updatedAt: at() }, tx);
      await audit(tx, user, '本人普通账号', action, projectId, actor, null, { expiresAt });
      live();
      return { ...identity, bindingNumber: number, expiresAt };
    }
    const target = await get('users', applicant, tx);
    check(event.invitationId === invitationId && target?.status === 'active' &&
      typeof event.applicantNumber === 'string' && /^\d{10}$/.test(event.applicantNumber) &&
      target[bindingField] === proofHash(applicant, event.applicantNumber) &&
      !(await get('project_members', memberKey(applicant), tx)), 'CODE_INVALID', '请核对这位申请人本次的十位编号。');
    await add('project_members', { _id: memberKey(applicant), projectId, userId: applicant, roles: [role], trades,
      status: 'active', joinedAt: at(), version: 1, taskDirSchemaVersion: schemaVersion, taskDirGeneration: 0 }, tx);
    await update('projects', projectId, { version: project.version + 1, scheduleEpoch: project.scheduleEpoch + 1,
      ...(primary ? { primaryOwnerUserId: applicant } : {}) }, tx);
    await update('invitations', invitationId, { status: 'approved', approvedByUserId: manager, approvedAt: at(), version: 3 }, tx);
    await update('users', applicant, { [bindingField]: null, updatedAt: at() }, tx);
    await audit(tx, user, '管家', action, projectId, applicant, null, { invitationId, roles: [role], trades, status: 'active' });
    live();
    return { ...identity, invitationId, status: 'approved' };
  });
};
