const { MEDIA_RULES, mediaListError, validDeclaredMedia, buildCloudPath } = require('./site-media-service');
const { coordOf, receivedInTime } = require('./site-media-persist');

const { CORRECTION_MODE: MODE, correctionAdmission, sameCorrectionScope,
  correctionIdIsValid: idIsValid, hasRole, recordMediaVersion: versionOf, correctionRole } = require('./site-media-access');

function createCorrections(deps) {
  const { get, add, update, transaction, now, audit, check, hash, envId, projectAccess,
    assertWritable, writableState, publicRecord, publicMedia, recordMedia, observeFinalCandidates,
    requireMediaPersist, safeLabel, mediaConfig, mediaBoundaries, issueCorrectionUpload, AppError } = deps;
  const keyOf = (event, actor) => hash(JSON.stringify([event.projectId, actor.user._id, event.requestId])).slice(0, 40);
  const admission = (event, actor, tx) => correctionAdmission(event, actor, tx, deps);
  const owns = (row, actor) => row.ownerUserId === actor.user._id && row.ownerOpenid === actor.user.openid;
  const isAuthor = (record, member, actor) => record.authorUserId === actor.user._id &&
    hasRole(member, correctionRole(record.kind));
  const kindFields = record => record.kind === 'inspection' ? { recordKind: record.kind } : {};

  async function readRecord(event, actor, tx) {
    const { project, member } = await projectAccess(event.projectId, actor, tx);
    const record = idIsValid(event.recordId) ? await get('site_records', event.recordId, tx) : null;
    check(record?.projectId === event.projectId && correctionRole(record.kind) &&
      record.kind === (event.recordKind ?? 'worker'),
    'NO_ACCESS', '找不到本项目中对应类别的现场记录。');
    return { project, member, record };
  }

  async function correctionOf(record, id, tx) {
    const row = await get('site_record_corrections', id, tx);
    check(row?.recordId === record._id && row.projectId === record.projectId &&
      (row.recordKind ?? 'worker') === record.kind,
      'NO_ACCESS', '找不到该记录对应的更正。');
    return row;
  }

  function publicCorrection(row) {
    return { id: row._id, reason: row.reason, baseVersion: row.baseVersion,
      ...(row.appliedVersion !== undefined ? { appliedVersion: row.appliedVersion } : {}),
      previous: publicMedia(row.previous), replacement: publicMedia(row.replacement),
      submitted: publicOperator(row.submitted), ...(row.confirmed ? { confirmed: publicOperator(row.confirmed) } : {}) };
  }

  const publicOperator = entry => ({ label: entry.label, role: entry.role, at: entry.at });

  async function getSiteRecordCorrections(event, actor) {
    const { project, member, record } = await readRecord(event, actor);
    const manager = hasRole(member, '管家');
    const author = isAuthor(record, member, actor);
    const pending = record.pendingCorrectionId && (manager || author)
      ? publicCorrection(await correctionOf(record, record.pendingCorrectionId)) : null;
    const history = await Promise.all((record.correctionHistoryIds || []).map(async id =>
      publicCorrection(await correctionOf(record, id))));
    const writable = writableState(project);
    return { projectId: event.projectId, record: publicRecord(record), actorUserId: actor.user._id,
      mediaVersion: versionOf(record), pending, history, writable,
      canSubmit: writable.allowed && author && !record.pendingCorrectionId,
      canConfirm: writable.allowed && manager && !!pending &&
        (record.kind !== 'inspection' || event.reviewCorrectionId === pending.id) };
  }

  async function resolveMedia(event, actor, record) {
    check(Number.isSafeInteger(event.mediaVersion) && event.mediaVersion >= 0,
      'BAD_INPUT', '请选择准确的影像版本。');
    check(record.kind === (event.recordKind ?? 'worker'), 'NO_ACCESS', '影像与所选记录类别不符。');
    if (event.correctionId !== undefined) {
      const { member } = await projectAccess(event.projectId, actor);
      check(event.correctionId === record.pendingCorrectionId &&
        (hasRole(member, '管家') || isAuthor(record, member, actor)),
      'NO_ACCESS', '当前账号不可查看该份待确认影像。');
      const row = await correctionOf(record, event.correctionId);
      return row.baseVersion === event.mediaVersion && row.replacement.id === event.mediaId ? row.replacement : null;
    }
    if (event.mediaVersion === versionOf(record)) return record.media.find(item => item.id === event.mediaId);
    for (const id of record.correctionHistoryIds || []) {
      const row = await correctionOf(record, id);
      if (row.baseVersion === event.mediaVersion) return row.previousMedia.find(item => item.id === event.mediaId);
    }
    return null;
  }

  async function prepareSiteRecordCorrectionMedia(event, actor) {
    requireMediaPersist();
    check(event.declared?.source === 'camera' && validDeclaredMedia(event.declared),
      'BAD_INPUT', '更正影像须现场补拍并符合原记录影像规则。');
    const declared = { mediaType: event.declared.mediaType, bytes: event.declared.bytes,
      contentType: event.declared.contentType, durationSeconds: event.declared.durationSeconds,
      capturedAt: event.declared.capturedAt, source: 'camera' };
    const { scope } = await admission(event, actor);
    check(typeof event.contentDigest === 'string' && /^[a-f0-9]{64}$/.test(event.contentDigest),
      'MEDIA_DECLARATION_MISMATCH', '补拍原文件摘要尚未核实，已保留原编号。');
    check((mediaConfig.release || typeof issueCorrectionUpload === 'function') && typeof mediaBoundaries?.readTemp === 'function',
      'SITE_CORRECTION_RECEIVER_UNAVAILABLE', '影像收件通道尚未启用，已保留原编号和文件。');
    const uploadId = 'muc_' + keyOf(event, actor);
    const pathFor = generation => buildCloudPath(event.projectId,
      generation ? event.requestId + '-r' + generation : event.requestId, uploadId, declared.mediaType);
    const verify = asset => {
      const generation = asset?.permitGeneration ?? 0;
      check(!event.previousUploadId || event.previousUploadId === uploadId,
        'MEDIA_INTENT_BINDING_MISMATCH', '上传编号与原附件不符。');
      if (asset) {
        check(owns(asset, actor) && asset.projectId === event.projectId && sameCorrectionScope(asset, scope) &&
          asset.contentDigest === event.contentDigest && asset.receiverRequired === true &&
          asset.cloudPath === pathFor(generation) &&
          Object.keys(declared).every(key => asset.declared[key] === declared[key]),
        'MEDIA_INTENT_BINDING_MISMATCH', '原拍摄文件或更正范围不一致。');
        if (event.previousUploadId !== undefined || event.previousPath !== undefined) {
          const segment = typeof event.previousPath === 'string' ? event.previousPath.split('/').at(-2) : '';
          const previousGeneration = segment === event.requestId ? 0 : Number(segment?.slice(event.requestId.length + 2));
          check(event.previousUploadId === uploadId && Number.isSafeInteger(previousGeneration) &&
            previousGeneration >= 0 && previousGeneration <= generation && pathFor(previousGeneration) === event.previousPath,
          'MEDIA_INTENT_BINDING_MISMATCH', '原许可路径与原编号不符。');
        }
      }
    };
    const previous = await get('media_assets', uploadId);
    verify(previous);
    let fact, observationStartedAt;
    const pending = row => row?.status === 'pending' && (!row.finalization || row.finalization.state === 'pending');
    if (pending(previous)) {
      try {
        observationStartedAt = now().getTime();
        fact = await mediaBoundaries.readTemp({ fileID: coordOf(mediaConfig, previous.cloudPath),
          cloudPath: previous.cloudPath });
      } catch { /* 暂时无法读回，继续保留原笔。 */ }
    }
    const { asset, state } = await transaction(async tx => {
      await admission(event, actor, tx);
      check(!await get('site_record_correction_receipts', 'scr_' + keyOf(event, actor), tx),
        'SITE_CORRECTION_CONFLICT', '原申请已有结果，请核对原编号。');
      let asset = await get('media_assets', uploadId, tx);
      verify(asset);
      if (asset && !pending(asset)) return { asset, state: 'received' };
      const instant = now();
      const expiresAt = new Date(instant.getTime() + MEDIA_RULES.UPLOAD_INTENT_TTL_SECONDS * 1000).toISOString();
      if (!asset) {
        check(!event.previousUploadId, 'MEDIA_INTENT_NOT_FOUND', '没有查到原上传许可。');
        asset = { ...scope, _id: uploadId, declared, status: 'pending', mediaType: declared.mediaType,
          cloudPath: pathFor(0), receiverRequired: true, permitGeneration: 0,
          contentDigest: event.contentDigest, capturedAt: declared.capturedAt,
          createdAt: instant.toISOString(), permitIssuedAt: instant.toISOString(), expiresAt,
          recordId: null, fileID: null, finalization: null };
        await add('media_assets', asset, tx);
      } else {
        check(previous?.cloudPath === asset.cloudPath && previous.expiresAt === asset.expiresAt,
          'SITE_CORRECTION_UPLOAD_UNCERTAIN', '原许可已变化，请重新核对。');
        if (fact?.sha256 === asset.contentDigest && (mediaConfig.release
          ? Date.parse(asset.expiresAt) > instant.getTime()
          : receivedInTime(fact.correctionReceipt, asset, mediaConfig, instant))) {
          return { asset, state: 'received' };
        }
        const missing = fact?.missingObject;
        check(fact?.exists === false && missing?.env === mediaConfig.envId &&
          missing.bucket === mediaConfig.bucket && missing.cloudPath === asset.cloudPath,
        'SITE_CORRECTION_UPLOAD_UNCERTAIN', '原对象状态待核实，原编号和文件已保留。');
        if (Date.parse(asset.expiresAt) <= instant.getTime()) {
          // 过期前观察到的空键仍可能在截止前收件，必须在旧许可失效后重新观察。
          check(observationStartedAt >= Date.parse(asset.expiresAt),
            'SITE_CORRECTION_UPLOAD_UNCERTAIN', '许可刚到期，请重新核实原对象。');
          const permitGeneration = asset.permitGeneration + 1;
          const permit = { cloudPath: pathFor(permitGeneration), permitGeneration, expiresAt,
            permitIssuedAt: instant.toISOString() };
          await update('media_assets', uploadId, permit, tx);
          asset = { ...asset, ...permit };
        } else {
          check(event.deliveryUnknown !== true || event.previousPath !== asset.cloudPath,
            'SITE_CORRECTION_UPLOAD_UNCERTAIN', '原许可仍有效，送达结果待核实。');
        }
      }
      return { asset, state: 'ready' };
    });
    const reply = { uploadId, cloudPath: asset.cloudPath, expiresAt: asset.expiresAt, declared, state,
      ...(asset.recordKind ? { recordKind: asset.recordKind } : {}),
      expectedEnv: envId, projectId: event.projectId, requestId: event.requestId,
      recordId: event.correctionRecordId, mediaVersion: event.mediaVersion };
    if (state === 'received') return reply;
    const issuedAtMs = now().getTime(), expiresAtMs = Date.parse(asset.expiresAt);
    check(issuedAtMs < expiresAtMs, 'MEDIA_INTENT_EXPIRED', '许可已到期，请用原编号继续。');
    // 正式端仅授权临时坐标。收件以窄函数在期限内实际取回并核对完整字节为准。
    if (mediaConfig.release) return { ...reply, receiver: { kind: 'releaseTemp' } };
    const receiver = await issueCorrectionUpload({ uploadId, bucket: mediaConfig.bucket, cloudPath: asset.cloudPath,
      ownerOpenid: actor.user.openid, bytes: declared.bytes, contentDigest: event.contentDigest, issuedAtMs, expiresAtMs });
    check(typeof receiver?.url === 'string' && /^https:\/\//.test(receiver.url) && idIsValid(receiver.ticket),
      'SITE_CORRECTION_RECEIVER_UNAVAILABLE', '影像收件许可不可用，已保留原编号。');
    return { ...reply, receiver };
  }

  async function getSiteRecordCorrectionReceipt(event, actor) {
    const { project, member, record } = await readRecord(event, actor);
    check(idIsValid(event.requestId), 'BAD_INPUT', '缺少原更正编号。');
    const receipt = await get('site_record_correction_receipts', 'scr_' + keyOf(event, actor));
    const envelope = { found: false, projectId: event.projectId, recordId: event.recordId, requestId: event.requestId,
      ...kindFields(record) };
    if (!receipt) {
      const unsent = await inspectUnsentUpload(event, actor, project, member, record);
      return unsent ? { ...envelope, unsent } : envelope;
    }
    check((receipt.recordKind ?? 'worker') === record.kind, 'NO_ACCESS', '回执与所选记录类别不符。');
    if (receipt.rejection) {
      check(owns(receipt, actor) && receipt.recordId === event.recordId, 'NO_ACCESS', '该结果不属于当前记录与账号。');
      const rejection = receipt.rejection;
      const duplicate = rejection.code === 'MEDIA_DUPLICATE';
      const currentVersion = versionOf(record);
      const qualified = duplicate ? isAuthor(record, member, actor) :
        rejection.code === 'SITE_CORRECTION_CONFLICT' && hasRole(member, '管家');
      const retakeAllowed = duplicate && qualified && currentVersion === rejection.mediaVersion &&
        !record.pendingCorrectionId && writableState(project).allowed;
      return { ...envelope, rejection, currentVersion, retakeAllowed,
        endAllowed: qualified && currentVersion > rejection.mediaVersion };
    }
    check(owns(receipt, actor) && receipt.result.recordId === event.recordId,
      'NO_ACCESS', '该回执不属于当前记录与账号。');
    return { ...receipt.result, found: true };
  }

  async function inspectUnsentUpload(event, actor, project, member, record) {
    const probe = event.checkUnsentUpload;
    const currentVersion = versionOf(record);
    const pendingCorrectionId = record.pendingCorrectionId ?? null;
    if (!probe || record.kind !== 'inspection' || !isAuthor(record, member, actor) ||
        !writableState(project).allowed || !Number.isSafeInteger(probe.mediaVersion) ||
        probe.mediaVersion < 0 || !idIsValid(probe.replacedMediaId)) return null;
    const key = keyOf(event, actor);
    if (!(currentVersion > probe.mediaVersion || currentVersion === probe.mediaVersion &&
        pendingCorrectionId && pendingCorrectionId !== 'sc_' + key)) return null;
    if (probe.uploadId !== 'muc_' + key) return null;
    const asset = await get('media_assets', probe.uploadId);
    const scope = { mode: MODE, recordKind: record.kind, requestId: event.requestId,
      correctionRecordId: record._id, mediaVersion: probe.mediaVersion, replacedMediaId: probe.replacedMediaId };
    if (!asset || !owns(asset, actor) || asset.projectId !== record.projectId || !sameCorrectionScope(asset, scope) ||
        asset.cloudPath !== probe.cloudPath || asset.status !== 'pending' || asset.recordId || asset.attemptId ||
        asset.writeAttempt || asset.finalization && asset.finalization.state !== 'pending') return null;
    // 对缺少投递历史的旧草稿，只有仍绑定首次签发坐标的明确未写状态可用。
    // 换发后的当前键即使缺失，也无法说明旧许可当时是否送达未知。
    if (probe.neverUncertain !== true && !(asset.permitGeneration === 0 && asset.receiverRequired === true &&
        Number.isFinite(Date.parse(asset.createdAt)) && asset.permitIssuedAt === asset.createdAt &&
        asset.cloudPath === buildCloudPath(record.projectId, event.requestId, asset._id, asset.mediaType))) return null;
    try {
      const fact = await mediaBoundaries?.readTemp({ fileID: coordOf(mediaConfig, asset.cloudPath), cloudPath: asset.cloudPath });
      const missing = fact?.missingObject;
      if (fact?.exists === false && missing?.env === mediaConfig.envId && missing.bucket === mediaConfig.bucket &&
          missing.cloudPath === asset.cloudPath) {
        const latest = await readRecord(event, actor);
        if (isAuthor(latest.record, latest.member, actor) && writableState(latest.project).allowed &&
            versionOf(latest.record) === currentVersion && (latest.record.pendingCorrectionId ?? null) === pendingCorrectionId &&
            !await get('site_record_correction_receipts', 'scr_' + key)) {
          return { uploadId: asset._id, mediaVersion: asset.mediaVersion, currentVersion, pendingCorrectionId };
        }
      }
    } catch { /* 无法核实原对象，保留原笔。 */ }
    return null;
  }

  async function saveSiteRecordCorrection(event, actor) {
    const submitting = event.operation === 'submit';
    check((submitting || event.operation === 'confirm') && idIsValid(event.requestId) &&
      Number.isSafeInteger(event.mediaVersion) && event.mediaVersion >= 0,
    'BAD_INPUT', '缺少有效的更正操作、原编号或版本。');
    const reason = typeof event.reason === 'string' ? event.reason.trim() : '';
    check(submitting ? reason.length > 0 && reason.length <= 1000 && idIsValid(event.replacedMediaId) &&
      event.replacement?.declared?.source === 'camera' : idIsValid(event.correctionId),
    'BAD_INPUT', '请填写更正原因并提供现场补拍影像，或指定待确认的更正。');
    const scope = { ...event, mode: MODE, correctionRecordId: event.recordId };
    const key = keyOf(event, actor);
    const receiptId = 'scr_' + key;
    const correctionId = submitting ? 'sc_' + key : event.correctionId;
    const initial = await readRecord(event, actor);
    const kindBinding = kindFields(initial.record);
    const role = submitting ? correctionRole(initial.record.kind) : '管家';
    check(submitting || initial.record.kind !== 'inspection' || event.reviewCorrectionId === correctionId,
      'BAD_INPUT', '请先从待确认入口单独打开这笔巡检更正。');
    const payload = { recordId: event.recordId, mediaVersion: event.mediaVersion, operation: event.operation,
      ...kindBinding,
      ...(submitting ? { reason, replacedMediaId: event.replacedMediaId, uploadId: event.replacement.uploadId,
        fileID: event.replacement.fileID } : { correctionId }) };
    const digest = hash(JSON.stringify(payload));
    const reject = async (tx, rejection) => {
      // 与成功回执共用事务主键，使原编号只有一个可核实结果。
      await add('site_record_correction_receipts', { _id: receiptId, digest, recordId: event.recordId,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid, rejection, ...kindBinding }, tx);
      return { rejection };
    };
    let observed;
    if (!await get('site_record_correction_receipts', receiptId)) {
      if (submitting) {
        const allowed = await admission(scope, actor);
        [observed] = await observeFinalCandidates({ ...event, media: [event.replacement] }, actor, allowed);
      } else {
        assertWritable(initial.project);
        check(hasRole(initial.member, role), 'NO_ACCESS', '仅当前在册管家可确认更正。');
        if (versionOf(initial.record) === event.mediaVersion && initial.record.pendingCorrectionId === correctionId) {
          const row = await correctionOf(initial.record, correctionId);
          const asset = await get('media_assets', row.replacement.id);
          check(asset?.recordId === event.recordId && asset.correctionId === correctionId &&
            asset.finalFileID === row.replacement.finalFileID && asset.frozen?.sha256 === row.replacement.contentSha256,
          'MEDIA_NOT_CONFIRMED', '找不到绑定这笔更正的正式影像。');
          observed = { asset, ...(await requireMediaPersist().observeFinal(asset)) };
        }
      }
    }
    const result = await transaction(async tx => {
      const { project, member, record } = await readRecord(event, actor, tx);
      const receipt = await get('site_record_correction_receipts', receiptId, tx);
      if (receipt) {
        check(owns(receipt, actor) && receipt.digest === digest && (receipt.recordKind ?? 'worker') === record.kind,
          'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '同号已保存不同内容，请核对原更正。');
        return receipt.rejection ? { rejection: receipt.rejection } : { ...receipt.result, recovered: true };
      }
      assertWritable(project);
      check(hasRole(member, role), 'NO_ACCESS', '当前账号不具备该操作岗位。');
      check(Number.isInteger(project.siteRecordEpoch) && project.siteRecordEpoch >= 0,
        'SITE_RECORD_NOT_READY', '项目现场记录并发版本未准备。');
      if (!submitting && versionOf(record) > event.mediaVersion && record.correctionHistoryIds?.includes(correctionId)) {
        const prior = await correctionOf(record, correctionId, tx);
        if (prior.baseVersion === event.mediaVersion && prior.appliedVersion === event.mediaVersion + 1) {
          return reject(tx, { code: 'SITE_CORRECTION_CONFLICT', message: '这笔确认对应的更正已处理，原请求未生效。',
            mediaVersion: event.mediaVersion, correctionId });
        }
      }
      check(versionOf(record) === event.mediaVersion &&
        (submitting ? !record.pendingCorrectionId : record.pendingCorrectionId === correctionId),
      'SITE_CORRECTION_CONFLICT', '待确认的更正或版本已变化，请重新读取。');
      const asset = observed && await get('media_assets', observed.asset._id, tx);
        check(asset?.status === 'confirmed' && (asset.recordKind ?? 'worker') === record.kind &&
        asset.finalFileID === observed.asset.finalFileID &&
        asset.objectFacts?.fingerprint === observed.objectFingerprint &&
        asset.attemptId === observed.asset.attemptId && (submitting ? !asset.recordId :
          asset.recordId === record._id && asset.correctionId === correctionId),
      'MEDIA_NOT_CONFIRMED', '正式影像已变化或不属于该笔更正。');
      const at = now().toISOString();
      const operatedBy = { userId: actor.user._id, label: safeLabel(actor.user._id), role, at };
      let mediaVersion = event.mediaVersion;
      if (submitting) {
        const { scope: admitted } = await admission(scope, actor, tx);
        check(sameCorrectionScope(asset, admitted) && owns(asset, actor) && asset.projectId === record.projectId,
          'MEDIA_INTENT_BINDING_MISMATCH', '补拍影像不属于这笔更正。');
        const previous = record.media.find(item => item.id === event.replacedMediaId);
        const replacement = { ...recordMedia(asset), source: 'camera' };
        if (record.media.some(item => item.finalFileID === replacement.finalFileID ||
          item.contentSha256 && item.contentSha256 === replacement.contentSha256)) {
          return reject(tx, { code: 'MEDIA_DUPLICATE', message: '请补拍新影像，不能复用当前影像。',
            mediaVersion, replacedMediaId: previous.id });
        }
        const mediaError = mediaListError(record.media.map(item => item.id === previous.id ? replacement : item));
        check(!mediaError, 'BAD_INPUT', mediaError);
        await add('site_record_corrections', { _id: correctionId, recordId: record._id,
          projectId: record.projectId, requestId: event.requestId, baseVersion: mediaVersion, reason, ...kindBinding,
          previous, replacement, submitted: operatedBy }, tx);
        await update('media_assets', asset._id, { recordId: record._id, correctionId, boundAt: at }, tx);
        await update('site_records', record._id, { pendingCorrectionId: correctionId, correctionPending: true }, tx);
      } else {
        const row = await correctionOf(record, correctionId, tx);
        check(row.baseVersion === mediaVersion && row.replacement.id === asset._id &&
          record.media.some(item => item.id === row.previous.id && item.finalFileID === row.previous.finalFileID),
        'SITE_CORRECTION_CONFLICT', '待确认的原影像已变化，请重新读取。');
        mediaVersion += 1;
        await update('site_record_corrections', correctionId, {
          confirmed: record.kind === 'inspection' ? { ...operatedBy, requestId: event.requestId } : operatedBy,
          appliedVersion: mediaVersion, previousMedia: record.media
        }, tx);
        await update('site_records', record._id, { mediaVersion,
          media: record.media.map(item => item.id === row.previous.id ? row.replacement : item),
          correctionHistoryIds: [...(record.correctionHistoryIds || []), correctionId],
          pendingCorrectionId: null, correctionPending: false }, tx);
      }
      await update('projects', project._id, { siteRecordEpoch: project.siteRecordEpoch + 1 }, tx);
      const result = { projectId: event.projectId, recordId: record._id, correctionId,
        requestId: event.requestId, mediaVersion, operation: event.operation, ...kindBinding };
      await add('site_record_correction_receipts', { _id: receiptId, digest,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid, result, ...kindBinding }, tx);
      await audit(tx, actor.user, role, submitting ? 'submitSiteRecordCorrection' : 'confirmSiteRecordCorrection',
        event.projectId, record.authorUserId, null, result);
      return { ...result, recovered: false };
    });
    if (result.rejection) throw new AppError(result.rejection.code, result.rejection.message);
    return result;
  }

  return { actions: { getSiteRecordCorrections, prepareSiteRecordCorrectionMedia, saveSiteRecordCorrection,
    getSiteRecordCorrectionReceipt }, resolveMedia };
}

module.exports = { createCorrections };
