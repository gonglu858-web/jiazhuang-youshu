const labels = { needsEvidence: '待现场补拍', pending: '待主业主确认', issue: '有问题待处理', confirmed: '已确认' };
const { materialState } = require('./completion');
const mediaActions = ['add', 'supplement', 'resubmit'];
const fieldLabels = { name: '材料名称', brand: '品牌', spec: '型号规格', quantity: '数量', unit: '单位', date: '进场日期', location: '使用位置' };
const actionLabels = { add: '登记到货', supplement: '补齐现场影像', resubmit: '处理后重交', edit: '更正批次资料',
  confirm: '主业主确认', report: '主业主提出问题' };
const clean = value => typeof value === 'string' ? value.trim() : '';

function normalizeForm(input) {
  const form = {};
  for (const [key, label] of Object.entries(fieldLabels)) {
    const value = clean(input?.[key]);
    if (!value || value.length > (key === 'location' ? 240 : 120)) throw new Error('请填写有效的' + label + '。');
    form[key] = value;
  }
  if (!Number.isFinite(Number(form.quantity)) || Number(form.quantity) <= 0) throw new Error('数量应大于 0。');
  const ms = Date.parse(form.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date) || !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== form.date) throw new Error('请选择有效的进场日期。');
  return form;
}

function usableMedia(media) {
  return (Array.isArray(media) ? media : []).filter(row => row?.source === 'camera' && typeof row.id === 'string' && row.id &&
    (row.type === 'image' || row.type === 'video' && Number.isFinite(row.durationSeconds) &&
      row.durationSeconds > 0 && row.durationSeconds <= 60));
}
function mediaError(media) {
  if (!Array.isArray(media)) return '请先拍摄现场影像。';
  const usable = usableMedia(media);
  if (new Set(usable.map(row => row.id)).size !== usable.length || usable.length !== media.length) return '现场影像存在重复或无效资料。';
  const photos = usable.filter(row => row.type === 'image').length;
  if (photos > 9) return '最多保留 9 张现场照片。';
  return photos >= 3 && usable.some(row => row.type === 'video') ? '' : '需至少 3 张现场照片和 1 段现场视频。';
}
function statusOf(batch) {
  if (!batch) return '';
  if (['pending', 'needsEvidence'].includes(batch.status)) return mediaError(usableMedia(batch.media)) ? 'needsEvidence' : 'pending';
  if (batch.status === 'confirmed' && mediaError(usableMedia(batch.media))) return 'needsEvidence';
  return batch.status;
}
function actions(batch, roles, writable) {
  const status = statusOf(batch);
  const manager = writable && roles.includes('管家');
  const owner = writable && roles.includes('主业主');
  return {
    add: manager && !batch, supplement: manager && status === 'needsEvidence',
    resubmit: manager && status === 'issue', edit: manager && ['needsEvidence', 'pending', 'issue'].includes(status) && batch.status !== 'confirmed',
    confirm: owner && status === 'pending', report: owner && status === 'pending'
  };
}
function payload(event) {
  const operation = event.operation;
  if (!Object.hasOwn(actionLabels, operation)) throw new Error('请选择材料批次操作。');
  const note = clean(event.note);
  if (note.length > 1000 || ['report', 'resubmit', 'edit'].includes(operation) && !note) throw new Error('请填写原因或处理说明（最多 1000 字）。');
  const form = ['add', 'edit', 'resubmit'].includes(operation) ? normalizeForm(event.form) : null;
  return { operation, note, form };
}
function advance(batch, input, media, actor, at) {
  const { operation, note, form } = input;
  const version = (batch?.version || 0) + 1;
  const status = operation === 'confirm' ? 'confirmed' : operation === 'report' ? 'issue' :
    operation === 'edit' ? statusOf(batch) : 'pending';
  const nextForm = form || batch.form;
  let currentMedia = batch?.media || [];
  if (mediaActions.includes(operation)) {
    currentMedia = operation === 'supplement' ? [...usableMedia(currentMedia), ...media] : media;
    const error = mediaError(currentMedia);
    if (error) throw new Error(error);
  }
  const row = { version, operation, role: actor.role, by: actor.by, userId: actor.userId, at, note, form: nextForm,
    media: mediaActions.includes(operation) ? currentMedia : [],
    ...(operation === 'supplement' && batch.status === 'confirmed' && batch.confirmation
      ? { previousConfirmation: { ...batch.confirmation } } : {}) };
  return { form: nextForm, version, status, media: currentMedia,
    evidenceVersion: mediaActions.includes(operation) ? version : batch.evidenceVersion,
    confirmation: operation === 'confirm' ? { userId: actor.userId, role: actor.role, at } : null,
    history: [...(batch?.history || []), row] };
}
function summary(batch, projectId) {
  const media = usableMedia(batch.media);
  return { projectId, id: batch.id || batch._id, name: batch.form.name, status: statusOf(batch),
    evidence: { photoIds: media.filter(row => row.type === 'image').map(row => row.id),
      videoIds: media.filter(row => row.type === 'video').map(row => row.id) },
    ...(batch.confirmation ? { confirmation: batch.confirmation } : {}) };
}

function mergeSummary(project, batch) {
  const projectId = project._id || project.id;
  const saved = project.completionMaterials;
  const batches = Array.isArray(saved?.batches) && saved.projectId === projectId ? saved.batches : [];
  const entry = summary(batch, projectId);
  return { schemaVersion: 1, projectId,
    coverage: materialState(saved, projectId).state === 'unavailable' ? 'partial' : 'complete',
    batches: [...batches.filter(row => row?.id !== entry.id || row.projectId !== projectId), entry] };
}

module.exports = { labels, mediaActions, fieldLabels, actionLabels, normalizeForm, usableMedia, mediaError, statusOf, actions, payload, advance, summary, mergeSummary };
