const business = require('./business');
const model = require('./warranty');

function context(state, projectId, id) {
  const project = business.project(state, projectId), user = business.account(state);
  if (project.status !== 'completed') throw new Error('项目完工后才能建立和查看售后记录。');
  const member = business.membership(state, projectId);
  const roles = (member?.roles || []).filter(role => role !== '主业主' || !project.primaryOwnerId || project.primaryOwnerId === user.id);
  if (user.leader) roles.push('负责人');
  const rows = (state.warranties || []).filter(row => row.projectId === projectId);
  const row = rows.find(item => item.id === id);
  if (id && !row) throw new Error('找不到该项目的售后记录。');
  return { project, user, roles, rows, row };
}
function view(state, projectId, id) {
  const { project, user, roles, rows, row } = context(state, projectId, id);
  return { projectId, actorUserId: user.id, projectName: project.name, rows: row ? [] : rows.map(model.summaries),
    actions: model.available(row, roles), warranty: row ? { ...model.summaries(row), form: row.form,
      history: row.history.map(entry => ({ ...entry, media: entry.media.map(({ path, ...file }) => file) })) } : null };
}
function save(state, projectId, actor, id, expectedVersion, input, files, freshId, at) {
  const { user, roles, row } = context(state, projectId, id);
  const op = input.operation;
  if (user.id !== actor || (row?.version || 0) !== expectedVersion || !model.available(row, roles).includes(op)) {
    throw new Error('当前岗位、售后状态或版本已变化。');
  }
  const media = files.map(file => ({ id: file.clientKey, path: file.path, type: file.declared.mediaType,
    source: file.declared.source, capturedAt: file.declared.capturedAt, bytes: file.declared.bytes,
    durationSeconds: file.declared.durationSeconds }));
  const next = { ...model.apply(row, input, media, { id: actor, role: model.roleFor(op, roles), name: user.name }, id || freshId, at), projectId };
  state.warranties = [...(state.warranties || []).filter(item => item.id !== next.id), next];
  const last = next.history.at(-1);
  state.warrantyAudits = [...(state.warrantyAudits || []), { projectId, warrantyId: next.id, ...last,
    media: last.media.map(item => item.id) }];
  return next.id;
}
function open(state, projectId, id, version, mediaId) {
  const { row } = context(state, projectId, id);
  const item = row?.history.find(entry => entry.version === version)?.media.find(file => file.id === mediaId);
  if (!item) throw new Error('影像不属于所选报修版本。');
  return item.path;
}
module.exports = { view, save, open };
