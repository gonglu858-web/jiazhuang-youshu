'use strict';

// This shared function serves one admitted pilot. Neither the client nor a past window selects its project.
const memberReadProjectId = 'p_0000000000000000000000000000000f';
const env = 'cloud1-d8gcq5ag39d847723';
const actions = ['pilot:identify', 'pilot:listMyProjects', 'pilot:getMembers', 'pilot:listInvitations'];
const recordActions = {
  'pilot:listSiteRecords': 'list',
  'pilot:getTodayTradeReport': 'todayTradeReport',
  'pilot:getSiteRecordMediaAccess': 'mediaAccess'
};

module.exports = async function readPilot(event, wx, { envId, registeredActor, get, findPage, check, hash, publicProject, schedule, recordReads }) {
  const projectId = schedule?.projectId ?? memberReadProjectId;
  check(envId === env && wx?.ENV === env, 'ENTRY_DISABLED', '请从本项目的体验版进入。');
  const scheduling = schedule && (['pilot:getFirstSchedule', 'pilot:getFirstScheduleReceipt'].includes(event.action) ||
    (!schedule.readOnly && event.action === 'pilot:createFirstSchedule'));
  const recordAction = !!recordReads && Object.hasOwn(recordActions, event.action) ? recordActions[event.action] : '';
  check(scheduling || recordAction || actions.includes(event.action), 'PILOT_READ_ONLY', '当前可查看项目资料，变更须在办理时段操作。');
  const list = event.action === 'pilot:listMyProjects';
  const identify = event.action === 'pilot:identify';
  check(event.projectId === projectId || ((list || identify) && event.projectId === undefined),
    'NO_ACCESS', '请核对项目编号。');
  const actor = await registeredActor(wx);
  const uid = actor.user._id;
  const expectedActor = recordAction ? event.expectedActorUserId : event.expectedActor;
  check(expectedActor === uid || ((list || identify) && expectedActor === undefined),
    'PILOT_ACCOUNT_CHANGED', '请重新核对本人微信身份。');
  const identity = { actorUserId: uid, isAdmin: actor.isAdmin };
  if (identify) return { ...identity, userId: uid };

  const memberId = id => 'm_' + hash(projectId + ':' + id).slice(0, 40);
  const access = async () => {
    const member = await get('project_members', memberId(uid));
    if (member?.projectId !== projectId || member.userId !== uid || member.status !== 'active') return null;
    const project = await get('projects', projectId);
    check(project?._id === projectId && project.scope === 'pilot' && project.status === 'active' &&
      Array.isArray(member.roles) && member.roles.length && Array.isArray(member.trades),
    'NO_ACCESS', '试点项目或岗位待核实。');
    if (member.roles.includes('负责人')) check(actor.isAdmin && project.ownerUserId === uid, 'NO_ACCESS', '负责人资格待核实。');
    if (member.roles.includes('管家')) check(project.pilotManagerUserId === uid, 'NO_ACCESS', '管家资格待核实。');
    return { project, member };
  };
  const permission = async () => {
    const current = await access();
    return current ? { ...publicProject(current.project, current.member.roles), trades: current.member.trades } : null;
  };
  if (recordAction) {
    const projectAccess = async pid => {
      check(pid === projectId, 'NO_ACCESS', '请核对项目编号。');
      const current = await access();
      check(current, 'NO_ACCESS', '当前账号不在本项目。');
      if (recordAction === 'todayTradeReport') {
        check(current.member.roles.includes('管家'), 'NO_ACCESS', '仅现任管家可查看今日工种上报。');
      }
      return current;
    };
    const reader = recordReads(projectAccess);
    const input = recordAction === 'list' ? { date: event.date, cursor: event.cursor, limit: event.limit, includeCursor: event.includeCursor }
      : recordAction === 'mediaAccess' ? { recordId: event.recordId, mediaId: event.mediaId } : {};
    if (recordAction === 'mediaAccess') {
      check([input.recordId, input.mediaId].every(value => typeof value === 'string' && value.trim() && value.length <= 160),
        'BAD_INPUT', '施工记录或照片编号无效。');
    }
    const result = await reader[recordAction]({ ...input, projectId }, actor);
    const currentActor = await registeredActor(wx);
    check(currentActor.user._id === uid, 'PILOT_ACCOUNT_CHANGED', '请重新核对本人微信身份。');
    await projectAccess(projectId);
    return result;
  }
  const project = await permission();
  if (list) return { ...identity, projects: project ? [project] : [] };
  check(project, 'NO_ACCESS', '当前账号不在本项目。');
  if (scheduling) {
    const service = schedule.service;
    const manager = project.roles.includes('管家');
    if (event.action !== 'pilot:getFirstSchedule') {
      check(manager, 'NO_ACCESS', '仅现任管家可安排施工或核对本人提交。');
      check(typeof event.requestId === 'string' && event.requestId.length > 0 && event.requestId.length <= 160,
        'BAD_INPUT', '提交编号无效。');
      const writer = { user: actor.user, role: '管家' };
      const outcome = event.action === 'pilot:createFirstSchedule'
        ? { result: await service.createSchedule(projectId, event.requestId, event.form, writer, { expectedConfirmed: event.expectedConfirmed }) }
        : await service.getPilotCreateReceipt(projectId, event.requestId, event.form, writer, event.expectedConfirmed);
      return { ...identity, projectId, requestId: event.requestId, ...outcome };
    }
    const row = await get('projects', projectId);
    const first = row.pilotFirstScheduleId ? await service.getSchedule(projectId, row.pilotFirstScheduleId) : null;
    if (first) check(first.id === row.pilotFirstScheduleId && first.projectId === projectId &&
      first.trade === '拆改' && first.stage === '拆改', 'NO_ACCESS', '首笔拆改安排归属待核实。');
    let canCreate = !schedule.readOnly && manager && !first;
    let writeBlockedReason = '';
    if (canCreate) {
      try { service.assertFirstScheduleWritable(row); }
      catch (error) {
        if (error.code !== 'PROJECT_NOT_WRITABLE') throw error;
        writeBlockedReason = error.message;
        canCreate = false;
      }
    }
    const workers = [];
    if (canCreate) {
      for (let skip = 0; ; skip += 20) {
        const members = await findPage('project_members', { projectId, status: 'active' },
          { orderBy: [{ field: '_id', direction: 'asc' }], limit: 20, skip });
        for (const member of members) {
          if (member.roles?.includes('师傅') && member.trades?.includes('拆改') &&
              (await get('users', member.userId))?.status === 'active') {
            workers.push({ id: member.userId, name: '成员 ' + member.userId.slice(-6) });
          }
        }
        if (members.length < 20) break;
      }
    }
    const current = await permission();
    check(current && (!canCreate || current.roles.includes('管家')), 'NO_ACCESS', '项目岗位已变化，请重新读取。');
    return { ...identity, project: current, schedule: first, canCreate, workers,
      ...(recordReads ? { recordReadable: true } : {}),
      ...(writeBlockedReason ? { writeBlockedReason } : {}) };
  }
  const invites = event.action === 'pilot:listInvitations';
  if (invites) check(project.roles.includes('管家'), 'NO_ACCESS', '仅现任管家可查看待核准申请。');
  const result = [];
  const filter = { projectId, status: invites ? 'requested' : 'active' };
  for (let skip = 0; ; skip += 20) {
    const rows = await findPage(invites ? 'invitations' : 'project_members', filter,
      { orderBy: [{ field: '_id', direction: 'asc' }], limit: 20, skip });
    for (const row of rows) {
      if (invites) {
        if (Date.parse(row.expiresAt) > Date.now()) result.push({ id: row._id, role: row.role, trades: row.trades,
          applicantLabel: '成员 ' + row.applicantUserId.slice(-6), requestedAt: row.requestedAt });
      } else result.push({ id: memberId(row.userId), label: '成员 ' + row.userId.slice(-6),
        roles: row.roles, trades: row.trades });
    }
    if (rows.length < 20) break;
  }
  const current = await permission();
  check(current && (!invites || current.roles.includes('管家')), 'NO_ACCESS', '项目岗位已变化，请重新读取。');
  return invites ? { ...identity, invitations: result } : { ...identity, project: current, members: result, canAssignManager: false };
};
