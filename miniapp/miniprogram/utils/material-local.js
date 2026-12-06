const business = require('./business');
const model = require('./material-batch');
const { materialState } = require('./completion');
const { time } = require('./date');

function read(state, projectId, batchId) {
  const project = business.project(state, projectId);
  const member = business.membership(state, projectId);
  const actorUserId = state.currentUserId;
  const roles = (Array.isArray(member?.roles) ? member.roles : []).filter(role => role !== '主业主' || project.primaryOwnerId === actorUserId);
  const archived = project.status === 'completed';
  const batches = (state.materialBatches || []).filter(row => row.projectId === projectId);
  const record = batches.find(row => row.id === batchId);
  if (batchId && !record) throw new Error('找不到本项目的材料批次。');
  return { actorUserId, projectName: project.name, owner: roles.includes('主业主'), archived, legacySummaries: [],
    sourceState: materialState(project.completionMaterials, projectId).state,
    canAdd: model.actions(null, roles, !archived).add, batches: batches.map(row => ({ ...row, status: model.statusOf(row) })),
    batch: record ? { ...record, status: model.statusOf(record), actions: model.actions(record, roles, !archived) } : null };
}
function save(state, projectId, actor, batchId, version, input, items, newId) {
  const view = read(state, projectId, batchId);
  if (view.actorUserId !== actor || (view.batch?.version || 0) !== version ||
      !(view.batch ? view.batch.actions[input.operation] : input.operation === 'add' && view.canAdd)) {
    throw new Error('批次版本或操作账号已变化。');
  }
  if (items.some(row => !row.saved || row.projectId !== projectId || row.actor !== actor ||
    row.batchId !== batchId || row.version !== version)) throw new Error('现场影像不属于本批本轮。');
  // 界面显示的是补拍状态，写历史时仍须使用原记录的确认事实。
  const batch = (state.materialBatches || []).find(row => row.projectId === projectId && row.id === batchId);
  const oldIds = new Set((state.materialBatches || []).flatMap(row => row.history.flatMap(event => event.media.map(item => item.id))));
  if (items.some(row => oldIds.has(row.id))) throw new Error('原影像不能用于本轮重新取证。');
  const { name: by } = business.account(state);
  const role = ['confirm', 'report'].includes(input.operation) ? '主业主' : '管家';
  const row = { ...model.advance(batch, input, items, { userId: actor, role, by }, time()),
    id: batchId || newId, projectId, createdAt: batch?.createdAt || time() };
  state.materialBatches = (state.materialBatches || []).filter(item => item.id !== row.id || item.projectId !== projectId);
  state.materialBatches.push(row);
  const project = business.project(state, projectId);
  project.completionMaterials = model.mergeSummary(project, row);
  return row.id;
}
function tasks(state) {
  return state.projects.flatMap(project => {
    if (!business.canRead(state, project.id)) return [];
    const view = read(state, project.id);
    return view.owner && !view.archived ? view.batches.filter(row => row.status === 'pending')
      .map(row => ({ id: row.id, name: row.form.name, projectId: project.id, projectName: project.name })) : [];
  });
}
module.exports = { read, save, tasks };
