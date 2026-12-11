const model = require('./warranty');
const { validDeclaredMedia, buildCloudPath, MEDIA_RULES } = require('./site-media-service');

function createWarrantyService({ get, add, update, transaction, findPage, audit, at, now, hash, check,
  readProjectAccess, setField, assertMediaAdmission, storage, mediaConfig, mediaBoundaries, issueWarrantyUpload }) {
  const key = (prefix, ...parts) => prefix + '_' + hash(JSON.stringify(parts)).slice(0, 40);
  const original = (event, actor) => key('wr', event.projectId, actor.user._id, event.requestId);
  const textOnlyKey = rid => key('wt', rid);
  async function access(event, actor, source) {
    const user = await get('users', actor.user._id, source);
    const admin = await get('app_admins', 'primary', source);
    const isAdmin = admin?.status === 'active' && admin.userId === actor.user._id;
    check(user?.status === 'active', 'NO_ACCESS', '当前账号不可访问售后。');
    const { project, member } = await readProjectAccess(event.projectId, { user, isAdmin }, source);
    check(project.status === 'completed', 'WARRANTY_PROJECT_ACTIVE', '项目完工后才能建立和查看售后记录。');
    if (mediaConfig?.release && ['saveWarranty','removeWarrantyDraftMedia','prepareWarrantyMedia'].includes(event.action))
      check(project.aftercareWriteMode==='ready' && member?.status==='active' &&
        require('./site-media-access').releaseMode(mediaConfig,project)==='active','NO_ACCESS','当前项目售后仅可查看。');
    const roles = (member?.status === 'active' && Array.isArray(member.roles) ? member.roles : [])
      .filter(role => role !== '主业主' || project.primaryOwnerUserId === user._id);
    const name = member?.status === 'active' ? model.actorName(member.displayName) : '';
    return { project, roles: isAdmin ? [...roles, '负责人'] : roles, name };
  }
  async function record(event, source) {
    if (event.warrantyId == null) return null;
    check(model.token(event.warrantyId), 'BAD_INPUT', '售后编号无效。');
    const row = await get('warranty_records', event.warrantyId, source);
    check(row?.projectId === event.projectId, 'NO_ACCESS', '找不到该项目的售后记录。');
    return row;
  }
  function bind(event, actor) {
    check(event.expectedActor === actor.user._id, 'NO_ACCESS', '原笔与当前账号不符。');
    check(model.token(event.requestId) && Number.isSafeInteger(event.expectedVersion) && event.expectedVersion >= 0,
      'BAD_INPUT', '售后原编号或版本无效。');
  }
  async function list(event, actor) {
    await access(event, actor);
    const row = await record(event);
    const rows = [];
    if (!row) for (let offset = 0; ; offset += 50) {
      const page = await findPage('warranty_records', { projectId: event.projectId },
        { orderBy: [{ field: '_id', direction: 'asc' }], skip: offset, limit: 50 });
      rows.push(...page.map(model.summaries));
      if (page.length < 50) break;
    }
    const { project, roles } = await access(event, actor);
    return { projectId: event.projectId, actorUserId: actor.user._id, projectName: project.name, rows,
      acceptsMedia: typeof issueWarrantyUpload === 'function',
      actions: setField ? model.available(row, roles) : [],
      warranty: row ? { ...model.summaries(row), form: row.form, history: row.history } : null };
  }
  async function receipt(event, actor) {
    const { roles } = await access(event, actor);
    check(event.expectedActor === actor.user._id && model.token(event.requestId), 'NO_ACCESS', '原笔与当前账号不符。');
    const rid = original(event, actor);
    const row = await get('warranty_receipts', rid);
    const choice = setField && model.roleFor('report', roles) && await get('warranty_receipts', textOnlyKey(rid));
    return { projectId: event.projectId, requestId: event.requestId, found: !!row,
      ...(row ? { warrantyId: row.warrantyId, version: row.version } : {}),
      ...(choice?.textOnly === true ? { textOnly: true } : {}) };
  }
  const pendingPermit = row => row?.status === 'pending' && !row.recordId && !row.fileID && !row.tempFileID &&
    !row.tempSource && !row.finalFileID && !row.finalCloudPath && !row.attemptId && !row.frozen &&
    !row.writeAttempt && (!row.finalization || row.finalization.state === 'pending');
  const expired = row => Date.parse(row.expiresAt) <= now().getTime();
  async function checkPermitAccess(event, actor, rid, source) {
    const { roles } = await access(event, actor, source);
    check(setField && model.roleFor('report', roles), 'NO_ACCESS', '仅主业主或家庭成员可登记报修。');
    check(!await get('warranty_receipts', rid, source), 'WARRANTY_STATE_CONFLICT', '原笔已保存，请按原编号核对。');
    check(!await get('warranty_receipts', textOnlyKey(rid), source), 'WARRANTY_DRAFT_TEXT_ONLY', '原笔已选择纯文字，请继续原笔报修。');
    const { scope } = await assertMediaAdmission({ ...event, mode: 'warrantyReport' }, actor, source);
    return scope;
  }
  function checkPrior(prior, scope, declarationHash) {
    check(prior.declarationHash === declarationHash && prior.mode === scope.mode &&
      prior.projectId === scope.projectId && prior.requestId === scope.requestId &&
      prior.ownerUserId === scope.ownerUserId && prior.ownerOpenid === scope.ownerOpenid,
    'MEDIA_DECLARATION_MISMATCH', '报修影像或原编号已变化。');
  }
  async function removeDraftMedia(event, actor) {
    bind(event, actor);
    check(event.expectedVersion === 0, 'BAD_INPUT', '只有未登记的原笔可移除影像。');
    const rid = original(event, actor), fence = textOnlyKey(rid);
    await transaction(async tx => {
      const { roles } = await access(event, actor, tx);
      check(setField && model.roleFor('report', roles), 'NO_ACCESS', '当前岗位不可登记报修。');
      check(!await get('warranty_receipts', rid, tx), 'WARRANTY_STATE_CONFLICT', '原笔已保存，请先核对结果。');
      const uploads = await findPage('media_assets', { mode: 'warrantyReport', projectId: event.projectId,
        ownerUserId: actor.user._id, requestId: event.requestId }, { limit: 1 }, tx);
      check(!uploads.length, 'WARRANTY_DRAFT_UPLOAD_STARTED', '已有影像许可或上传尝试，请按原编号核对。');
      // 与许可事务相互核对。明确移除后，迟到的旧许可请求不能再发出。
      if (!await get('warranty_receipts', fence, tx)) await add('warranty_receipts', { _id: fence, textOnly: true }, tx);
    });
    return { projectId: event.projectId, requestId: event.requestId, textOnly: true };
  }
  async function prepare(event, actor) {
    bind(event, actor);
    const d = event.declared;
    check(event.warrantyId == null && event.expectedVersion === 0 && event.operation === 'report' &&
      model.token(event.clientKey) && validDeclaredMedia(d) && model.sources.includes(d.source),
    'BAD_INPUT', '报修影像或原编号无效。');
    const declared = { mediaType: d.mediaType, contentType: d.contentType, bytes: d.bytes,
      durationSeconds: d.durationSeconds || 0, capturedAt: d.capturedAt, source: d.source };
    const declarationHash = hash(JSON.stringify(declared)), rid = original(event, actor);
    const uploadId = key('sw', rid, event.clientKey);
    const scope = await checkPermitAccess(event, actor, rid);
    check(typeof issueWarrantyUpload === 'function', 'WARRANTY_UPLOAD_NOT_CONFIGURED', '报修影像接收通道尚未启用。');
    check(event.previousUploadId === undefined || event.previousUploadId === uploadId,
      'MEDIA_DECLARATION_MISMATCH', '上传编号与原附件不符。');
    const previous = await get('media_assets', uploadId);
    if (previous) checkPrior(previous, scope, declarationHash);
    const recovery = event.recoveryPath !== undefined;
    const pathFor = generation => buildCloudPath(event.projectId, generation ? rid + '-r' + generation : rid, uploadId, d.mediaType);
    function checkRecovery(row) {
      const generation = row?.permitGeneration || 0;
      // 同一附件的路径按代次生成。手机可能仍持着一次或多次换发前的路径。
      const segment = typeof event.recoveryPath === 'string' ? event.recoveryPath.split('/').at(-2) : '';
      const oldGeneration = segment === rid ? 0 : Number(segment?.slice(rid.length + 2));
      const older = Number.isSafeInteger(oldGeneration) && oldGeneration >= 0 && oldGeneration < generation &&
        pathFor(oldGeneration) === event.recoveryPath;
      check(event.previousUploadId === uploadId && row?.cloudPath === pathFor(generation) &&
        (older || row.cloudPath === event.recoveryPath) && (confirmed(row) || row.receiverRequired === true && (older || expired(row))),
      'WARRANTY_UPLOAD_STILL_UNCERTAIN', '旧许可尚未核实失效，请按原编号核对上传结果。');
    }
    if (recovery) checkRecovery(previous);
    let observedMissing = false;
    if (pendingPermit(previous) && (recovery || expired(previous))) {
      const cloudPath = previous.cloudPath;
      check(cloudPath === pathFor(previous.permitGeneration || 0),
        'MEDIA_DECLARATION_MISMATCH', '上传路径与原附件不符。');
      try {
        const fileID = 'cloud://' + mediaConfig.envId + '.' + mediaConfig.bucket + '/' + cloudPath;
        const result = await mediaBoundaries?.readTemp({ fileID, cloudPath });
        const proof = result?.missingObject;
        observedMissing = result?.exists === false && proof?.env === mediaConfig.envId &&
          proof.bucket === mediaConfig.bucket && proof.cloudPath === cloudPath;
      } catch { /* 读取异常不能证明对象未写入。 */ }
    }
    const permit = await transaction(async tx => {
      const scope = await checkPermitAccess(event, actor, rid, tx);
      const prior = await get('media_assets', uploadId, tx);
      if (recovery) checkRecovery(prior);
      const reply = (cloudPath, confirmed, expiresAt) =>
        ({ projectId: event.projectId, requestId: event.requestId, uploadId, cloudPath, confirmed, uploadAllowed: !confirmed, expiresAt });
      if (prior) {
        checkPrior(prior, scope, declarationHash);
        if (confirmed(prior)) return reply(prior.cloudPath, true);
        check(pendingPermit(prior) && Number.isFinite(Date.parse(prior.expiresAt)), 'MEDIA_INTENT_STATE_INVALID', '请先核对原上传结果。');
        if (recovery || expired(prior)) check(observedMissing && prior.cloudPath === previous?.cloudPath && prior.expiresAt === previous.expiresAt,
          'WARRANTY_MEDIA_PERMIT_UNCERTAIN', '当前许可路径的对象尚未证实缺失。已保留原笔。');
        if (!expired(prior)) {
          if (!prior.receiverRequired) await update('media_assets', uploadId, { receiverRequired: true }, tx);
          return reply(prior.cloudPath, false, prior.expiresAt);
        }
        const permitGeneration = (prior.permitGeneration || 0) + 1;
        const cloudPath = pathFor(permitGeneration);
        const expiresAt = new Date(now().getTime() + MEDIA_RULES.UPLOAD_INTENT_TTL_SECONDS * 1000).toISOString();
        await update('media_assets', uploadId, { cloudPath, permitGeneration, expiresAt, receiverRequired: true }, tx);
        return reply(cloudPath, false, expiresAt);
      }
      check(event.previousUploadId === undefined, 'MEDIA_INTENT_NOT_FOUND', '未查到本笔原附件。');
      const cloudPath = pathFor(0);
      const expiresAt = new Date(now().getTime() + MEDIA_RULES.UPLOAD_INTENT_TTL_SECONDS * 1000).toISOString();
      await add('media_assets', { _id: uploadId, ...scope, declared, declarationHash, cloudPath,
        mediaType: d.mediaType, source: d.source, capturedAt: d.capturedAt, status: 'pending', recordId: null, fileID: null,
        finalization: null, createdAt: at(), expiresAt, receiverRequired: true }, tx);
      return reply(cloudPath, false, expiresAt);
    });
    const { expiresAt, ...reply } = permit;
    if (reply.confirmed) return reply;
    const expiresAtMs = Date.parse(expiresAt), issuedAtMs = now().getTime();
    check(issuedAtMs < expiresAtMs, 'MEDIA_INTENT_EXPIRED', '上传许可已过期，请按原笔继续。');
    const receiver = await issueWarrantyUpload({ ...reply, bucket: mediaConfig.bucket, ownerOpenid: actor.user.openid,
      issuedAtMs, expiresAtMs, bytes: declared.bytes });
    check(typeof receiver?.url === 'string' && /^https:\/\//.test(receiver.url) && model.token(receiver.ticket),
      'WARRANTY_UPLOAD_UNAVAILABLE', '报修影像接收许可不可用。');
    return { ...reply, receiver };
  }
  function confirmed(asset) {
    return asset?.mode === 'warrantyReport' && asset.status === 'confirmed' && asset.finalization?.state === 'confirmed' &&
      typeof asset.finalFileID === 'string' && asset.finalFileID.length > 0;
  }
  async function save(event, actor) {
    bind(event, actor);
    let input;
    try { input = model.payload(event); } catch (error) { check(false, 'BAD_INPUT', error.message); }
    const { operation } = input, mediaIds = event.mediaIds;
    check(Array.isArray(mediaIds) && mediaIds.length <= 10 && mediaIds.every(model.token) &&
      new Set(mediaIds).size === mediaIds.length && (operation === 'report' ? event.warrantyId == null && event.expectedVersion === 0 :
        model.token(event.warrantyId) && event.expectedVersion >= 1 && !mediaIds.length), 'BAD_INPUT', '售后操作或影像范围无效。');
    const rid = original(event, actor);
    const digest = hash(JSON.stringify([event.warrantyId ?? null, event.expectedVersion, input, mediaIds]));
    return transaction(async tx => {
      const { roles, name } = await access(event, actor, tx);
      const role = model.roleFor(operation, roles);
      check(setField && role, 'NO_ACCESS', '当前岗位不能办理这项售后操作。');
      const prior = await get('warranty_receipts', rid, tx);
      if (prior) {
        check(prior.digest === digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '原编号已用于其他内容。');
        return { projectId: event.projectId, requestId: event.requestId, warrantyId: prior.warrantyId, version: prior.version, reused: true };
      }
      check(!mediaIds.length || !await get('warranty_receipts', textOnlyKey(rid), tx),
        'WARRANTY_DRAFT_TEXT_ONLY', '原笔已选择纯文字，请继续原笔报修。');
      const row = await record(event, tx);
      check(event.expectedVersion === (row?.version || 0), 'WARRANTY_VERSION_CONFLICT', '该报修版本已变化，请核对后继续。');
      check(model.available(row, roles).includes(operation), 'WARRANTY_STATE_CONFLICT', '该报修状态不允许这项操作。');
      const media = [];
      for (const id of mediaIds) {
        const a = await get('media_assets', id, tx);
        check(confirmed(a) && !a.recordId && a.projectId === event.projectId && a.ownerUserId === actor.user._id &&
          a.ownerOpenid === actor.user.openid && a.requestId === event.requestId && validDeclaredMedia(a.declared) &&
          model.sources.includes(a.source) && a.source === a.declared.source && a.mediaType === a.declared.mediaType &&
          a.capturedAt === a.declared.capturedAt, 'MEDIA_NOT_CONFIRMED', '影像未经确认或不属于本笔报修。');
        media.push({ id, type: a.mediaType, source: a.source, capturedAt: a.capturedAt, bytes: a.declared.bytes,
          durationSeconds: a.declared.durationSeconds || 0 });
      }
      check(media.filter(item => item.type === 'image').length <= MEDIA_RULES.MAX_IMAGES &&
        media.filter(item => item.type === 'video').length <= 1, 'BAD_INPUT', '每笔最多 9 张照片和 1 段视频。');
      const id = row?.id || key('warranty', rid), stamp = at();
      const next = model.apply(row, input, media, { id: actor.user._id, role, name }, id, stamp);
      for (const item of media) await update('media_assets', item.id, { recordId: id, boundVersion: next.version, boundAt: stamp }, tx);
      if (row) await update('warranty_records', id, { version: next.version, status: next.status, history: setField(next.history) }, tx);
      else await add('warranty_records', { _id: id, projectId: event.projectId, id, form: next.form,
        version: next.version, status: next.status, history: next.history }, tx);
      await add('warranty_receipts', { _id: rid, projectId: event.projectId, actorUserId: actor.user._id,
        requestId: event.requestId, digest, warrantyId: id, version: next.version }, tx);
      await audit(tx, actor.user, role, 'warranty.' + operation, event.projectId, null,
        row ? { warrantyId: id, version: row.version, status: row.status } : null,
        { warrantyId: id, version: next.version, status: next.status, mediaIds, ...(name ? { actorName: name } : {}) });
      return { projectId: event.projectId, requestId: event.requestId, warrantyId: id, version: next.version, reused: false };
    });
  }
  async function open(event, actor) {
    await access(event, actor);
    const row = await record(event);
    const item = row?.history.find(entry => entry.version === event.historyVersion)?.media.find(file => file.id === event.mediaId);
    const a = item && await get('media_assets', item.id);
    check(confirmed(a) && a.projectId === event.projectId && a.recordId === row.id && a.boundVersion === event.historyVersion &&
      a.mediaType === item.type && a.capturedAt === item.capturedAt, 'NO_ACCESS', '影像不属于所选报修版本。');
    check(typeof storage?.createTempURL === 'function', 'STORAGE_UNAVAILABLE', '暂无法读取私有影像。');
    const temp = await storage.createTempURL({ fileID: a.finalFileID, maxAgeSeconds: MEDIA_RULES.TEMP_URL_MAX_AGE_SECONDS });
    await access(event, actor);
    check(typeof temp?.url === 'string' && temp.url, 'STORAGE_UNAVAILABLE', '暂无法读取私有影像。');
    return { projectId: event.projectId, warrantyId: row.id, historyVersion: event.historyVersion, mediaId: item.id, url: temp.url };
  }
  return { getWarranty: list, getWarrantyReceipt: receipt, prepareWarrantyMedia: prepare, removeWarrantyDraftMedia: removeDraftMedia,
    saveWarranty: save, getWarrantyMedia: open };
}
module.exports = { createWarrantyService };
