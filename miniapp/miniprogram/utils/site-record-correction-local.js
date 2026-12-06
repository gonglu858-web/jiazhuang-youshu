const business = require('./business');

function read(state, projectId, recordId, scope = {}) {
  const project = business.project(state, projectId);
  const record = state.records.find(item => item.projectId === projectId && item.id === recordId);
  if (!record || !['worker', 'inspection'].includes(record.kind) || record.kind !== (scope.recordKind ?? 'worker')) {
    throw new Error('找不到本项目中对应类别的现场记录。');
  }
  const inspection = record.kind === 'inspection';
  const member = business.membership(state, projectId);
  const manager = member?.roles.includes('管家');
  const author = member?.roles.includes(inspection ? '管家' : '师傅') && record.authorId === state.currentUserId;
  const allowed = project.status !== 'completed';
  const corrections = record.corrections || [];
  const pending = manager || author ? corrections.find(item => !item.confirmed) || null : null;
  const media = item => ({ ...item, mediaType: item.type,
    watermarkText: (item.source === 'simulated' ? '模拟时间' : item.type === 'image' ? '拍摄时间' : '录制时间') + ' ' + item.capturedAt });
  const present = entry => ({ ...entry, previous: media(entry.previous), replacement: media(entry.replacement) });
  return { actorUserId: state.currentUserId, projectId,
    record: { ...record, media: record.media.map(media), publishedAt: record.createdAt, authorLabel: record.authorName },
    mediaVersion: record.mediaVersion ?? 0, pending: pending && present(pending),
    history: corrections.filter(item => item.confirmed).map(present), writable: { allowed, reason: allowed ? '' : '项目已完工，施工记录只读。' },
    canSubmit: !!(allowed && author && !record.correctionPending),
    canConfirm: !!(allowed && manager && pending && (!inspection || scope.reviewCorrectionId === pending.id)) };
}

function save(state, projectId, recordId, draft, at) {
  const view = read(state, projectId, recordId, draft);
  if (view.mediaVersion !== draft.mediaVersion) throw new Error('影像版本已变化，请重新查看。');
  const record = state.records.find(item => item.id === recordId && item.projectId === projectId);
  const inspection = record.kind === 'inspection';
  const operatedBy = { userId: state.currentUserId, label: business.account(state).name, at,
    ...(inspection ? { requestId: draft.requestId } : {}) };
  const receipt = mediaVersion => ({ recordId, requestId: draft.requestId, operation: draft.operation, mediaVersion });
  if (draft.operation === 'submit' && view.canSubmit) {
    const previous = record.media.find(item => item.id === draft.replacedMediaId);
    const replacement = draft.replacement;
    const next = record.media.map(item => item === previous ? replacement : item);
    if (!previous || !draft.reason || !replacement || replacement.source === 'camera' && !replacement.saved ||
        record.media.some(item => item.id === replacement.id || replacement.path && replacement.path === item.path)) {
      throw new Error('请选择原影像、填写原因并提供新拍摄影像。');
    }
    const error = business.mediaError(next);
    if (error) throw new Error(error);
    record.corrections = [...(record.corrections || []), { id: draft.requestId, reason: draft.reason,
      baseVersion: draft.mediaVersion, previous, replacement, submitted: { ...operatedBy, role: inspection ? '管家' : '师傅' },
      ...(inspection ? { receipts: { submit: receipt(draft.mediaVersion) } } : {}) }];
    record.correctionPending = true;
  } else if (draft.operation === 'confirm' && view.canConfirm && view.pending.id === draft.correctionId) {
    const row = record.corrections.find(item => item.id === draft.correctionId);
    if (inspection && draft.requestId === row.submitted.requestId) throw new Error('确认须用独立请求编号。');
    row.previousMedia = record.media;
    row.appliedVersion = view.mediaVersion + 1;
    row.confirmed = { ...operatedBy, role: '管家' };
    if (inspection) row.receipts.confirm = receipt(row.appliedVersion);
    record.media = record.media.map(item => item.id === row.previous.id ? row.replacement : item);
    record.mediaVersion = row.appliedVersion;
    record.correctionPending = false;
  } else {
    throw new Error('当前岗位或记录状态不可办理，请重新查看。');
  }
  return state;
}

module.exports = { read, save };
