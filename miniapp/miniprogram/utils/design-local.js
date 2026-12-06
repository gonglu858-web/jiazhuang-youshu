const business = require('./business');
const model = require('./design-model');
function context(state, projectId) {
  const project = business.project(state, projectId);
  const user = business.account(state);
  const member = business.membership(state, projectId);
  const role = user.leader ? '负责人' : member?.roles?.includes('设计师') ? '设计师' : '';
  return { project, user, role, canManage: !!role && project.status !== 'completed',
    rows: (state.designs || []).filter(row => row.projectId === projectId) };
}
function view(state, projectId, id) {
  const { project, user, canManage, rows } = context(state, projectId);
  const row = rows.find(item => item.id === id);
  if (id && !row) throw new Error('找不到本项目的设计资料。');
  const publicHistory = row?.history.map(entry => ({ ...entry, files: entry.files.map(({ path, ...item }) => item) }));
  return { projectId, projectName: project.name, actorUserId: user.id, canManage,
    rows: row ? [] : rows.map(model.currentRow), design: row ? { ...model.currentRow(row), history: publicHistory } : null };
}
function save(state, projectId, actor, id, expectedVersion, form, files, newId, at) {
  const { user, role, canManage, rows } = context(state, projectId);
  const row = rows.find(item => item.id === id);
  if (!canManage || user.id !== actor || id && !row || (row?.version || 0) !== expectedVersion) {
    throw new Error('设计资料版本或当前岗位已变化。');
  }
  const data = model.normalize(form);
  if (row && row.kind !== data.kind) throw new Error('同一资料的类型不能更改。');
  model.validateFiles(data.kind, files);
  const previouslyUsed = new Set(rows.flatMap(item => item.history.flatMap(entry => entry.files.map(file => file.id))));
  if (files.some(file => !file.path || file.actor !== actor || file.projectId !== projectId || file.designId !== id ||
      file.version !== expectedVersion || previouslyUsed.has(file.id))) throw new Error('附件不属于本次版本。');
  const version = expectedVersion + 1, designId = id || newId;
  const entry = model.revision(data, version, files.map(({ id, name, bytes, format, path }) => ({ id, name, bytes, format, path })), actor, role, at);
  const next = { id: designId, projectId, kind: data.kind, version, history: [...(row?.history || []), entry] };
  state.designs = [...(state.designs || []).filter(item => item.id !== designId), next];
  state.designAudits = [...(state.designAudits || []), { projectId, id: designId, version, actorUserId: actor, role, at }];
  return designId;
}
function readFile(state, projectId, id, version, fileId) {
  const row = context(state, projectId).rows.find(item => item.id === id);
  const file = row?.history.find(item => item.version === version)?.files.find(item => item.id === fileId);
  if (!file) throw new Error('该版本没有此设计附件。');
  return file;
}
module.exports = { view, save, readFile };
