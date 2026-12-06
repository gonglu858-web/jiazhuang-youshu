const business = require('./business');
const model = require('./extra-work');

function context(state, projectId) {
  const project = business.project(state, projectId);
  const user = business.account(state);
  const member = business.membership(state, projectId);
  const roles = model.roles(member, { primaryOwnerUserId: project.primaryOwnerId }, user.id);
  if (user.leader && !roles.includes('负责人')) roles.push('负责人');
  return { state, project, user, roles, member, writable: project.status !== 'completed',
    priced: model.priceVisible(roles, member), rows: (state.extraWork || []).filter(row => row.projectId === projectId) };
}
function canList(state, projectId) {
  return business.canRead(state, projectId) && model.managed(context(state, projectId).roles);
}
function tasks(state, projectId, date) {
  const ctx = context(state, projectId);
  return ctx.rows.map(row => model.task(row, ctx.roles, ctx.user.id, date)).filter(Boolean);
}
const allowedRole = (roles, role) => role === '家庭成员' && roles.includes('主业主') || role === '设计师' && roles.includes('负责人');
function view(state, projectId, extraId, workerOnly) {
  const { project, user, roles, priced, writable, rows } = context(state, projectId);
  const manage = model.managed(roles) && !workerOnly;
  const row = rows.find(item => item.id === extraId);
  if (extraId && (!row || !manage && !model.workerDetails(row, roles, user.id))) throw new Error('本增项不可查看。');
  const members = state.members.filter(item => item.projectId === projectId && item.status === 'active');
  const profile = member => ({ id: member.userId, name: state.accounts.find(user => user.id === member.userId)?.name || '成员' });
  const grants = manage && writable ? members.flatMap(member => member.roles.filter(role => allowedRole(roles, role))
    .map(role => ({ ...profile(member), role, allowed: model.hasPriceGrant(member, role) }))) : [];
  const dispatchable = manage && model.actions(row, roles, user.id, writable).some(op => model.dispatchOps.includes(op));
  return { actorUserId: user.id, projectId, projectName: project.name, canList: manage, priceVisible: manage && priced,
    canAdd: manage && model.actions(null, roles, user.id, writable).includes('add'),
    grants, workers: dispatchable ? members.filter(item => model.candidate(row, item)).map(profile) : [],
    rows: manage && !row ? rows.map(({ history, ...item }) => model.projection({ ...item, history: [] }, roles, user.id, priced, writable)) : [],
    extra: row ? model.projection(row, roles, user.id, priced, writable, !manage) : null };
}
function save(state, projectId, actor, id, version, raw, files, newId, at) {
  const { user, roles, writable, rows } = context(state, projectId);
  const row = rows.find(item => item.id === id);
  const input = model.payload(raw);
  if (actor !== user.id || id && !row || version !== (row?.version || 0) ||
      !model.actions(row, roles, user.id, writable).includes(input.operation)) throw new Error('增项版本或账号资格已变化。');
  if (input.assignment && !state.members.some(member => member.projectId === projectId &&
      member.userId === input.assignment.workerId && model.candidate(row, member))) {
    throw Object.assign(new Error('所选师傅已不可接单，请重新选择同工种的在册师傅。'), { code: 'EXTRA_ASSIGNEE_UNAVAILABLE' });
  }
  const retained = new Set(rows.flatMap(item => item.history.flatMap(entry => entry.evidence.map(evidence => evidence.id))));
  if (files.some(file => !file.path || file.actor !== user.id || file.projectId !== projectId || file.extraId !== id ||
      file.version !== version || retained.has(file.id)) || new Set(files.map(file => file.id)).size !== files.length) {
    throw new Error('现场影像或依据不属于本笔。');
  }
  const next = { ...model.advance(row, input, files, user, at), projectId, id: id || newId };
  state.extraWork = [...(state.extraWork || []).filter(item => item.id !== next.id), next];
  state.extraWorkAudit = [...(state.extraWorkAudit || []), { projectId, extraId: next.id, version: next.version,
    operation: input.operation, actorId: actor, role: model.operations[input.operation][0], at,
    ...(input.assignment ? { previousWorkerId: row.assignment?.workerId || null, workerId: next.assignment.workerId, note: input.note } : {}) }];
  return next.id;
}
function grant(state, projectId, { userId, role, allowed }) {
  const { roles, writable } = context(state, projectId);
  const member = state.members.find(item => item.projectId === projectId && item.userId === userId && item.status === 'active');
  if (!writable || !member?.roles.includes(role) || !allowedRole(roles, role)) throw new Error('无权为此成员设置金额权限。');
  member.extraPriceAccess = { ...member.extraPriceAccess, [role]: allowed ? member.version || 0 : null };
}
function evidence(state, projectId, extraId, historyVersion, evidenceId) {
  const { rows, roles, priced } = context(state, projectId);
  const round = rows.find(item => item.id === extraId)?.history.find(entry => entry.version === historyVersion);
  const item = round?.evidence.find(file => file.id === evidenceId);
  if (!item || !model.managed(roles) || model.proposalOps.includes(round.operation) && !priced) throw new Error('该版本影像或依据不可查看。');
  return item;
}
function todo(state) {
  return state.projects.flatMap(project => {
    if (!canList(state, project.id)) return [];
    const snapshot = view(state, project.id);
    return snapshot.rows.filter(row => row.actions.some(op => ['approve', 'accept', 'acceptCancel', 'acceptSettlement', 'submit', 'arrangeAgain'].includes(op)))
      .map(row => ({ id: row.id, name: row.proposal.name, projectId: project.id, projectName: project.name }));
  });
}
module.exports = { canList, tasks, todo, view, save, grant, evidence };
