const model = require('./material-batch');
const { materialState } = require('./completion');
const { validDeclaredMedia, buildCloudPath } = require('./site-media-service');

const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const mask = row => (row && { id: row._id, form: row.form, status: model.statusOf(row), version: row.version,
  media: row.media || [], evidenceVersion: row.evidenceVersion, createdAt: row.createdAt });
function createMaterialService({ get, add, update, transaction, findPage, audit, at, now, check, hash, setField,
  readProjectAccess, assertMediaAdmission, storage }) {
  const key = (prefix, ...parts) => prefix + '_' + hash(JSON.stringify(parts)).slice(0, 40);
  const receiptKey = (event, actor) => key('mr', event.projectId, actor.user._id, event.requestId);
  const writable = project => project.status === 'active' && project.scheduleWriteMode === 'ready';
  function rolesOf(project, member, actor) {
    const roles = member?.status === 'active' && Array.isArray(member.roles) ? member.roles : [];
    return roles.filter(role => role !== '主业主' || project.primaryOwnerUserId === actor.user._id);
  }
  async function batchAt(event, source) {
    if (event.batchId === null || event.batchId === undefined) return null;
    check(token(event.batchId), 'BAD_INPUT', '材料批次编号无效。');
    const batch = await get('material_batches', event.batchId, source);
    check(batch?.projectId === event.projectId, 'NO_ACCESS', '找不到本项目的材料批次。');
    return batch;
  }
  async function batchRows(projectId) {
    const rows = [];
    for (let offset = 0; ; offset += 50) {
      const set = await findPage('material_batches', { projectId },
        { orderBy: [{ field: '_id', direction: 'asc' }], skip: offset, limit: 50 });
      rows.push(...set);
      if (set.length < 50) return rows;
    }
  }
  async function ownerTaskRows(project, member, actor) {
    const roles = rolesOf(project, member, actor);
    if (!setField || !writable(project) || !roles.includes('主业主')) return [];
    const rows = await batchRows(project._id);
    return rows.filter(row => model.actions(row, roles, true).confirm).map(row => {
      const { name, location, date } = row.form;
      return { id: row._id, title: name, version: row.version,
        ...(typeof location === 'string' && location.trim() && location.length <= 240 ? { location } : {}),
        ...(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { date } : {}) };
    });
  }
  async function list(event, actor) {
    const initial = await readProjectAccess(event.projectId, actor);
    const batch = await batchAt(event);
    const rows = await batchRows(event.projectId);
    const { project, member } = await readProjectAccess(event.projectId, actor);
    check(initial.member?.version === member?.version, 'NO_ACCESS', '项目成员资格已变化，请重新读取。');
    const roles = rolesOf(project, member, actor);
    const canWrite = writable(project);
    const visible = new Set(rows.map(row => row._id));
    const saved = project.completionMaterials;
    const summaries = saved?.projectId === event.projectId && Array.isArray(saved.batches) ? saved.batches : [];
    const legacySummaries = summaries.filter(row => row?.projectId === event.projectId && token(row.id) &&
      typeof row.name === 'string' && row.name && !visible.has(row.id) && Object.hasOwn(model.labels, row.status))
      .map(row => ({ id: row.id, name: row.name, status: row.status }));
    return { projectId: event.projectId, actorUserId: actor.user._id, projectName: project.name, archived: project.status === 'completed',
      sourceState: materialState(project.completionMaterials, event.projectId).state,
      canAdd: model.actions(null, roles, canWrite).add, owner: roles.includes('主业主'),
      legacySummaries,
      batches: rows.map(row => {
        const { media, ...summary } = mask(row);
        return summary;
      }),
      batch: batch ? { ...mask(batch), history: (batch.history || []).map(({ userId, media, previousConfirmation, ...entry }) =>
        ({ ...entry, media: Array.isArray(media) ? media : [],
          ...(previousConfirmation ? { previousConfirmation: {
            by: typeof previousConfirmation.userId === 'string' ? '成员 ' + previousConfirmation.userId.slice(-6) : '',
            role: previousConfirmation.role, at: previousConfirmation.at } } : {}) })),
        actions: model.actions(batch, roles, canWrite) } : null };
  }
  async function receipt(event, actor) {
    const initial = await readProjectAccess(event.projectId, actor);
    check(event.expectedActor === actor.user._id && token(event.requestId), 'NO_ACCESS', '提交编号或账号不符。');
    const row = await get('material_receipts', receiptKey(event, actor));
    await sameReader(event, actor, initial);
    return { projectId: event.projectId, requestId: event.requestId, found: Boolean(row),
      ...(row ? { batchId: row.batchId, version: row.version } : {}) };
  }
  function bind(event, actor) {
    check(event.expectedActor === actor.user._id, 'NO_ACCESS', '当前微信账号与本笔材料记录不符。');
    check(token(event.requestId) && Number.isSafeInteger(event.expectedVersion) && event.expectedVersion >= 0,
      'BAD_INPUT', '提交编号或版本无效。');
  }
  async function prepare(event, actor) {
    bind(event, actor);
    const d = event.declared;
    check(token(event.clientKey) && validDeclaredMedia(d) && d.source === 'camera' &&
      model.mediaActions.includes(event.operation), 'BAD_INPUT', '请使用本次现场拍摄的影像。');
    const declared = { mediaType: d.mediaType, contentType: d.contentType, bytes: d.bytes,
      durationSeconds: d.durationSeconds || 0, capturedAt: d.capturedAt, source: 'camera' };
    const declarationHash = hash(JSON.stringify(declared));
    return transaction(async tx => {
      const batchId = event.batchId ?? null;
      const { scope } = await assertMediaAdmission({ ...event, mode: 'materialBatch', batchId, materialVersion: event.expectedVersion }, actor, tx);
      check(model.actions(await batchAt(event, tx), ['管家'], true)[event.operation],
        'MATERIAL_STATE_CONFLICT', '当前批次不需要本轮取证。');
      const record = receiptKey(event, actor);
      check(!await get('material_receipts', record, tx), 'MATERIAL_STATE_CONFLICT', '原笔已保存，请按原编号核对。');
      const uploadId = key('sm', record, event.clientKey);
      const cloudPath = buildCloudPath(event.projectId, record, uploadId, d.mediaType);
      const prior = await get('media_assets', uploadId, tx);
      if (prior) check(prior.declarationHash === declarationHash && prior.mode === scope.mode &&
        prior.batchId === batchId && prior.operation === scope.operation && prior.materialVersion === scope.materialVersion,
      'MEDIA_DECLARATION_MISMATCH', '原素材或批次信息已变化。');
      else await add('media_assets', { _id: uploadId, ...scope, requestId: event.requestId, cloudPath,
        mediaType: d.mediaType, declared, declarationHash, source: 'camera', capturedAt: d.capturedAt, status: 'pending',
        recordId: null, fileID: null, finalization: null, createdAt: at(), expiresAt: new Date(now().getTime() + 1800000).toISOString() }, tx);
      return { projectId: event.projectId, requestId: event.requestId, uploadId, cloudPath, confirmed: prior?.status === 'confirmed' };
    });
  }
  function confirmed(asset) {
    return asset?.status === 'confirmed' && asset.source === 'camera' && asset.finalization?.state === 'confirmed' &&
      asset.frozen?.detection?.verdict === 'pass' && typeof asset.finalFileID === 'string' && asset.finalFileID;
  }
  async function save(event, actor) {
    bind(event, actor);
    let input;
    try { input = model.payload(event); } catch (error) { check(false, 'BAD_INPUT', error.message); }
    const mediaIds = event.mediaIds ?? [];
    check(Array.isArray(mediaIds) && mediaIds.every(token) && new Set(mediaIds).size === mediaIds.length &&
      (model.mediaActions.includes(input.operation) ? mediaIds.length > 0 : mediaIds.length === 0),
    'BAD_INPUT', '请提交本轮独立现场影像。');
    const id = receiptKey(event, actor), batchId = event.batchId ?? null;
    const digest = hash(JSON.stringify([batchId, event.expectedVersion, input, mediaIds]));
    return transaction(async tx => {
      const { project, member } = await readProjectAccess(event.projectId, actor, tx);
      const prior = await get('material_receipts', id, tx);
      if (prior) {
        check(digest === prior.digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '该编号已用于不同内容。');
        return { projectId: event.projectId, requestId: event.requestId, batchId: prior.batchId, version: prior.version, reused: true };
      }
      check(writable(project) && setField, 'MATERIAL_NOT_WRITABLE', '当前项目材料记录只读或未就绪。');
      const batch = await batchAt(event, tx);
      const role = ['confirm', 'report'].includes(input.operation) ? '主业主' : '管家';
      const roles = rolesOf(project, member, actor);
      check(roles.includes(role), 'NO_ACCESS', '当前账号没有本笔材料操作权限。');
      if (input.operation !== 'add' && batch && event.expectedVersion >= 1) {
        const code = input.operation === 'confirm' ? 'MATERIAL_CONFIRM_VERSION_CONFLICT' : 'MATERIAL_BATCH_VERSION_CONFLICT';
        check(event.expectedVersion >= batch.version, code, '批次版本或状态已经变化，请重新查看。');
      }
      check(event.expectedVersion === (batch?.version || 0) && model.actions(batch, roles, true)[input.operation],
        'MATERIAL_STATE_CONFLICT', '批次版本或状态已经变化，请重新查看。');
      const target = batch?._id || key('mb', id);
      const media = [];
      for (const mediaId of mediaIds) {
        const a = await get('media_assets', mediaId, tx);
        check(confirmed(a) && !a.recordId && a.projectId === event.projectId && a.ownerUserId === actor.user._id &&
          a.ownerOpenid === actor.user.openid && a.mode === 'materialBatch' && a.requestId === event.requestId &&
          a.batchId === batchId && a.materialVersion === event.expectedVersion && a.operation === input.operation,
        'MEDIA_NOT_CONFIRMED', '影像未经确认或不属于本批本轮。');
        media.push({ id: a._id, type: a.mediaType, source: a.source, capturedAt: a.capturedAt,
          durationSeconds: a.declared?.durationSeconds || 0 });
      }
      if (['confirm', 'supplement'].includes(input.operation)) {
        for (const item of model.usableMedia(batch.media)) {
          const a = await get('media_assets', item.id, tx);
          check(confirmed(a) && a.mode === 'materialBatch' && a.projectId === event.projectId && a.recordId === target &&
            a.mediaType === item.type && a.capturedAt === item.capturedAt && (a.declared?.durationSeconds || 0) === (item.durationSeconds || 0),
          'MEDIA_NOT_CONFIRMED', '原批次现场影像无法核实。');
        }
      }
      let next;
      try {
        next = model.advance(batch, input, media, { userId: actor.user._id, by: '成员 ' + actor.user._id.slice(-6), role }, at());
      } catch (error) { check(false, 'BAD_INPUT', error.message); }
      for (const item of media) await update('media_assets', item.id, { recordId: target, boundAt: at() }, tx);
      const row = { ...next, _id: target, projectId: event.projectId };
      if (batch) await update('material_batches', target, { ...next, form: setField(next.form), confirmation: setField(next.confirmation) }, tx);
      else await add('material_batches', { ...row, createdAt: at() }, tx);
      await update('projects', event.projectId, { completionMaterials: setField(model.mergeSummary(project, row)) }, tx);
      await add('material_receipts', { _id: id, digest, projectId: event.projectId, userId: actor.user._id,
        requestId: event.requestId, batchId: target, version: next.version, status: next.status }, tx);
      await audit(tx, actor.user, role, 'materialBatch.' + input.operation, event.projectId, null,
        batch ? { batchId: target, version: batch.version, status: model.statusOf(batch) } : null,
        { batchId: target, version: next.version, status: next.status });
      return { projectId: event.projectId, requestId: event.requestId, batchId: target, version: next.version, reused: false };
    });
  }
  async function sameReader(event, actor, initial) {
    const latest = await readProjectAccess(event.projectId, actor);
    check(latest.member?.version === initial.member?.version, 'NO_ACCESS', '项目成员资格已变化，请重新读取。');
  }
  async function openMedia(event, actor) {
    const initial = await readProjectAccess(event.projectId, actor);
    const batch = await batchAt(event);
    const round = batch?.history?.find(row => row.version === event.historyVersion);
    const item = round?.media?.find(row => row.id === event.mediaId);
    const a = item && await get('media_assets', item.id);
    check(confirmed(a) && a.mode === 'materialBatch' && a.projectId === event.projectId && a.recordId === batch._id &&
      a.mediaType === item.type && a.capturedAt === item.capturedAt, 'NO_ACCESS', '影像不属于所选批次版本。');
    check(storage && typeof storage.createTempURL === 'function', 'STORAGE_UNAVAILABLE', '无法读取私有影像。');
    const temp = await storage.createTempURL({ fileID: a.finalFileID, maxAgeSeconds: 600 });
    await sameReader(event, actor, initial);
    check(typeof temp?.url === 'string' && temp.url, 'STORAGE_UNAVAILABLE', '无法读取私有影像。');
    return { projectId: event.projectId, batchId: batch._id, historyVersion: event.historyVersion, mediaId: item.id, url: temp.url };
  }
  return { ownerTaskRows, getMaterialBatches: list, getMaterialReceipt: receipt, prepareMaterialMedia: prepare,
    saveMaterialBatch: save, getMaterialMedia: openMedia };
}
module.exports = { createMaterialService };
