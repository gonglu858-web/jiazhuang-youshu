// 现场记录业务服务：受控上传意图/确认、幂等发布、冻结安排快照、稳定分页读取、授权媒体读取。
// 只依赖注入的数据库/存储边界与现有可信身份入口（projectAccess），
// 不改变 identify、成员管理、管理员与施工安排的授权和状态规则。
//
// 返修（Codex 复核 4dab819 §2–§4）：
// R1 运行时能力不足/事实缺失一律技术阻断；冻结对象版本与内容指纹，发布前复验；fileID 完整来源校验。
// R2 新模块共享写准入（显式 ready/schema + 可信用户/项目/安排/版本/工种/日期），
//     prepare/confirm/publish 关键事务内复核；意图绑定完整作用域；回执绑定原用户与原负载。
// R4 列表改为服务端稳定排序 + 有界分页查询；只读上下文有界全量读取，不把默认一页假称全量。

const {
  MEDIA_RULES, mediaListError, validDeclaredMedia, buildCloudPath,
  assertFileIDSource
} = require('./site-media-service');
const { createCorrections } = require('./site-record-correction');
const { createSiteRecordRead, beijingDayOf, byIdAsc, safeLabel, buildTodayReport, publicMedia, publicRecord } = require('./site-record-read');
const { CORRECTION_MODE, sameCorrectionScope, hasRole, assertPilotRecordWritable, pilotRecordAdmission } = require('./site-media-access');

const SITE_RECORD_SCHEMA_VERSION = 1;
// 管家现场巡检：与师傅日常记录共用拍摄、固化、发布与恢复链路，但使用管家身份与巡检类别。
// 阶段与工种沿用已确认清单，只接受其中取值；巡检不绑定师傅施工安排，也不计入工人当日已报。
const INSPECTION_MODE = 'inspection';
const INSPECTION_STAGES = Object.freeze(['拆改', '砌墙', '水电隐蔽工程', '防水与闭水试验',
  '泥瓦铺贴', '木工施工', '油漆施工', '美缝', '安装与收口', '保洁', '竣工验收与交付']);
const INSPECTION_TRADES = Object.freeze(['拆改', '泥瓦', '水电', '防水', '木工', '油漆', '美缝',
  '安装', '保洁']);

function createSiteRecordService(deps) {
  const {
    get, find, findPage, add, update, transaction, now, at, nextId, audit,
    AppError, check, hash, storage, projectAccess, envId, mediaPersist, setField, pilotRecordConfig
  } = deps;

  const receiptKey = requestId => `srr_${hash(requestId).slice(0, 40)}`;
  const controlledPhotos = pilotRecordConfig?.pilotAdmission.siteRecord.controlledPhotos === true;
  const photoWindow = pilotRecordConfig?.pilotAdmission.siteRecord;
  const dailyPhotos = () => controlledPhotos && photoWindow.dailyPhotos === true;
  const maxPhotoBytes = 512 * 1024;
  // 北京时间业务日：必须由同一个服务端时刻导出。发布时先取一次 now()，
  // 再用 beijingDayOf 得到日期，避免「发布时间取到零点前、业务日取到零点后」。
  const beijingDay = () => beijingDayOf(now());
  const { fetchAll, todayTradeReport, list, getDetail, mediaAccess } = createSiteRecordRead({
    ...deps, hasRole, resolveMedia: (...args) => corrections.resolveMedia(...args)
  });

  // 本模块自身的就绪条件：必须显式 siteRecordWriteMode=ready、siteRecordSchemaVersion=已认可版本，
  // 且施工安排处于 ready。缺失、未知值一律拒绝（不能仅凭旧 scheduleWriteMode 放行上传）。
  function assertSiteRecordWritable(project) {
    if (pilotRecordConfig) return assertPilotRecordWritable(project, pilotRecordConfig, now(), check);
    check(project && project.status === 'active' && (deps.projectScope ? deps.projectScope(project) : project.scope === 'identity-test'),
      'NO_ACCESS', '项目不可用。');
    if (project.siteRecordWriteMode === 'maintenance' || project.siteRecordWriteMode === 'stopped') {
      throw new AppError('SITE_RECORD_NOT_WRITABLE', '现场记录入口已停止写入，不能上传或发布。');
    }
    if (project.siteRecordWriteMode !== 'ready') {
      throw new AppError('SITE_RECORD_NOT_READY', '现场记录写入尚未就绪（缺少明确的 ready 状态），已停止。');
    }
    if (project.siteRecordSchemaVersion !== SITE_RECORD_SCHEMA_VERSION) {
      throw new AppError('SITE_RECORD_NOT_READY', '现场记录结构版本缺失或未认可，已停止。');
    }
    if (project.scheduleWriteMode !== 'ready') {
      throw new AppError('SITE_RECORD_NOT_WRITABLE', '项目施工安排处于维护状态，现场记录暂不能上传或发布。');
    }
  }
  function writableState(project) {
    try {
      assertSiteRecordWritable(project);
      // R1：新事实契约取代旧 headObject/九项能力假设。写路径所需事实来自
      // 同源固化服务（同一份字节检测 + 正式候选有界回读），不再是存储元数据自证；
      // 因此只需确认固化服务已接入，不要求运行时提供不存在的物理元数据能力。
      requireMediaPersist();
      return { allowed: true, reason: '' };
    } catch (error) { return { allowed: false, reason: error.message || '现场记录暂不可写。' }; }
  }

  // 旧 requireStorage 要求九项能力全真与 headObject 物理事实；真实 SDK 不提供这些能力，
  // 该假设已不成立，且不能靠把能力填 true 绕过。新链路只要求同源固化服务已接入。
  function requireMediaPersist() {
    check(mediaPersist && typeof mediaPersist.confirm === 'function' &&
      typeof mediaPersist.result === 'function' && typeof mediaPersist.observeFinal === 'function',
    'MEDIA_CONFIRM_UNAVAILABLE', '正式固化服务未接入，已停止；不保留绕过固化的确认写路径。');
    return mediaPersist;
  }
  function shortText(value, max) {
    return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
  }



  // R2：新模块共享写准入。可在事务内以 tx 作为 source 重新调用，防止事务开始前失权/停写竞争。
  // 返回完整作用域，prepare/confirm/publish 都把它绑定到意图与回执。
  // day 由调用方在本次事务尝试内取得（发布时刻导出的北京时间业务日）；未提供时才读当前时钟。
  async function assertWriteAdmission(event, actor, source, day) {
    if (pilotRecordConfig) return pilotRecordAdmission(event, actor, source, {
      config: pilotRecordConfig, now, get, check, projectAccess
    });
    const { project, member } = await projectAccess(event.projectId, actor, source);
    assertSiteRecordWritable(project);
    // 管家现场巡检：不绑定师傅施工安排，只核实项目成员确有管家角色与已确认的阶段／工种。
    // 师傅日常记录的原有准入保持不动（下面整段未改）。
    if (event.mode === INSPECTION_MODE) {
      check(INSPECTION_STAGES.includes(event.stage) && INSPECTION_TRADES.includes(event.trade),
        'BAD_INPUT', '请选择已确认的施工阶段与工种。');
      check(member && member.status === 'active' && Array.isArray(member.roles) &&
        member.roles.includes('管家'), 'NO_ACCESS', '当前账号不是该项目管家，不能发布现场巡检。');
      return {
        project, member, schedule: null,
        scope: {
          mode: INSPECTION_MODE, projectId: event.projectId,
          ownerUserId: actor.user._id, ownerOpenid: actor.user.openid,
          scheduleId: null, scheduleVersion: null, stage: event.stage, trade: event.trade
        }
      };
    }
    check(shortText(event.scheduleId, 100) && Number.isInteger(event.scheduleVersion) &&
      event.scheduleVersion >= 1, 'BAD_INPUT', '上传/发布缺少有效安排与版本。');
    // 可信身份必须是在册师傅；admin 绕过 projectAccess 也不等于获准上传。
    check(member && member.status === 'active' && Array.isArray(member.roles) &&
      member.roles.includes('师傅'), 'NO_ACCESS', '当前账号不是本项目在册师傅。');
    const schedule = await get('schedules', event.scheduleId, source);
    check(schedule && schedule.projectId === event.projectId && schedule.status === 'active',
      'NO_ACCESS', '施工安排不存在或已取消。');
    check(schedule.version === event.scheduleVersion, 'VERSION_MISMATCH', '施工安排已调整，请返回重新进入。');
    if (deps.mediaConfig?.release) check(schedule.workerUserId === actor.user._id,
      'NO_ACCESS', '仅本次排工责任师傅可报工。');
    check(Array.isArray(member.trades) && member.trades.includes(schedule.trade),
      'WORKER_TRADE_MISMATCH', '本人获授权工种与该安排不一致。');
    if (typeof event.trade === 'string' && event.trade !== schedule.trade) {
      throw new AppError('WORKER_TRADE_MISMATCH', '上传意图工种与该安排不一致。');
    }
    const today = typeof day === 'string' && day ? day : beijingDay();
    check(today >= schedule.startDate && today <= schedule.endDate &&
      !(schedule.restDays || []).includes(today),
    'SCHEDULE_NOT_ACTIVE_TODAY', '今天不是该安排的有效工作日。');
    return {
      project, member, schedule,
      scope: {
        projectId: event.projectId, ownerUserId: actor.user._id, ownerOpenid: actor.user.openid,
        scheduleId: event.scheduleId, scheduleVersion: event.scheduleVersion, trade: schedule.trade
      }
    };
  }

  async function getContext(event, actor) {
    const { project, member } = await projectAccess(event.projectId, actor);
    const today = beijingDay();
    const trades = member && Array.isArray(member.trades) ? member.trades : [];
    const isWorker = !!(project.status === 'active' && member && member.status === 'active' && member.roles.includes('师傅'));
    const all = await fetchAll('schedules', { projectId: event.projectId, status: 'active' }, byIdAsc);
    const schedules = all.filter(item => today >= item.startDate && today <= item.endDate &&
      !(item.restDays || []).includes(today) && trades.includes(item.trade) &&
      (!deps.mediaConfig?.release || item.workerUserId === actor.user._id) && (!pilotRecordConfig ||
        today === pilotRecordConfig.pilotAdmission.siteRecord.date && item._id === project.pilotFirstScheduleId &&
        item.stage === '拆改' && item.trade === '拆改' && item.workerUserId === actor.user._id))
      .map(item => ({ id: item._id, trade: item.trade, stage: item.stage, content: item.content,
        startDate: item.startDate, endDate: item.endDate, expectedDate: item.expectedDate,
        restDays: item.restDays || [], version: item.version }));
    const records = await fetchAll('site_records', { projectId: event.projectId }, byIdAsc);
    const updated = records.some(item => item.kind === 'worker' && item.date === today &&
      schedules.some(s => s.id === item.scheduleId));
    const mine = await fetchAll('media_assets',
      { projectId: event.projectId, ownerUserId: actor.user._id }, byIdAsc);
    // 管家当日工种汇总：只读投影，复用上面已取得的全量安排与记录，不新增查询、不按列表现页推算。
    // 口径见 buildTodayReport；非有效管家不返回该字段。
    const isManager = !!(member && member.status === 'active' &&
      Array.isArray(member.roles) && member.roles.includes('管家'));
    const report = isManager ? buildTodayReport(all, records, today) : null;
    return {
      project: { id: project._id, name: project.name, ...(project.status === 'completed' ? { status: 'completed' } : {}) },
      // 仅返回本人自身的可信完整编号，用于本机草稿作用域隔离；
      // 不进入任何记录列表、公开报告或跨账号展示。
      actorUserId: actor.user._id,
      today, isWorker, trades, schedules, todayUpdated: updated,
      ...(dailyPhotos() ? { dailyPhotos: true } : {}),
      // 仅对当前项目的有效管家附带；其他角色不返回该字段（页面据此区分「未知」与「零」）。
      ...(report ? { todayReport: report } : {}),
      // 管家现场巡检的可选阶段／工种：只在有效管家时下发；巡检走独立准入，不放宽师傅条件。
      ...(!pilotRecordConfig && isManager && project.status === 'active' ? { inspection: { stages: INSPECTION_STAGES, trades: INSPECTION_TRADES } } : {}),
      mediaRules: MEDIA_RULES,
      siteRecordWritable: writableState(project),
      schemaVersion: SITE_RECORD_SCHEMA_VERSION,
      // 只列出待清理范围，不删除云端对象、不部署定时器。
      pendingUploads: mine.filter(item => item.status === 'pending')
        .map(item => ({ uploadId: item._id, cloudPath: item.cloudPath, createdAt: item.createdAt, expiresAt: item.expiresAt })),
      unboundConfirmed: mine.filter(item => item.status === 'confirmed' && !item.recordId)
        .map(item => ({ uploadId: item._id, cloudPath: item.cloudPath, confirmedAt: item.confirmedAt }))
    };
  }


  function photoId(scope, slot) {
    // 每份安排每日只有一组编号。版本和责任人另外核验，改派或改版不能再占当天名额。
    return 'mu_' + hash(JSON.stringify([scope.projectId, scope.scheduleId,
      scope.businessDate === undefined ? scope.scheduleVersion : scope.businessDate, slot])).slice(0, 40);
  }
  async function dailyPhotoPublished(scope) {
    if (!dailyPhotos()) return false;
    const claim = await get('media_assets', photoId(scope, 0));
    return !!claim?.recordId;
  }

  async function dailyClaim(admitted, requestId, slot, tx) {
    const { project, scope } = admitted;
    const claim = await get('media_assets', photoId(scope, 0), tx);
    if (claim) {
      check(claim.photoSlot === 0 && claim.projectId === scope.projectId &&
        claim.requestId === requestId && claim.ownerUserId === scope.ownerUserId &&
        claim.ownerOpenid === scope.ownerOpenid && sameIntentBinding(claim, scope),
      'BAD_INPUT', '当天已有一笔现场照片申请，请核对原笔。');
      return claim;
    }
    check(slot === 0, 'BAD_INPUT', '请先办理当天第一张现场照片。');
    const legacyId = project.pilotOpeningPhotoRequest;
    if (legacyId) {
      const receipt = await get('site_record_receipts', receiptKey(legacyId), tx);
      const legacyScope = { ...scope, businessDate: undefined };
      const first = receipt ? null : await get('media_assets', photoId(legacyScope, 0), tx);
      const firstAt = first?.projectId === scope.projectId && first.requestId === legacyId && first.scheduleId === scope.scheduleId
        ? Date.parse(first.createdAt) : NaN;
      const legacyDay = receipt?.payload?.projectId === scope.projectId && receipt.payload.scheduleId === scope.scheduleId
        ? receipt.result?.date : Number.isFinite(firstAt) ? beijingDayOf(new Date(firstAt)) : undefined;
      check(typeof legacyDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(legacyDay) && legacyDay < scope.businessDate,
        'BAD_INPUT', '旧现场照片申请尚待核对，或已占用当天名额。');
    }
    return null;
  }

  async function prepareUpload(event, actor) {
    requireMediaPersist();
    check(shortText(event.requestId, 160), 'BAD_INPUT', '提交编号缺失。');
    if (deps.mediaConfig?.release) check(event.declared?.source === 'camera' &&
      (event.declared.mediaType !== 'image' || event.declared.contentType === 'image/jpeg') && /^[a-zA-Z0-9_-]{1,160}$/.test(event.requestId) &&
      typeof event.contentDigest === 'string' && /^[a-f0-9]{64}$/.test(event.contentDigest),
    'MEDIA_DECLARATION_MISMATCH', '请核对拍摄文件和本次编号。');
    check(validDeclaredMedia(event.declared), 'BAD_INPUT', '影像声明不符合照片／视频规则。');
    // 事务外快速失败；事务内还要重新核验一次。
    const initial = await assertWriteAdmission(event, actor);
    check(!(await get('site_record_receipts', receiptKey(event.requestId))),
      'REQUEST_ID_ALREADY_PUBLISHED', '该提交编号已发布，请返回列表核对。');
    const others = await find('media_assets', { requestId: event.requestId });
    check(others.every(item => item.ownerUserId === actor.user._id && item.projectId === event.projectId &&
      (!dailyPhotos() || item.businessDate === initial.scope.businessDate)),
      'MEDIA_INTENT_OWNER_MISMATCH', '提交编号已被其他账号或项目使用。');
    check(controlledPhotos === (event.photoSlot !== undefined), 'ENTRY_DISABLED', '现场照片收件配置与页面不一致。');
    check(dailyPhotos() || event.businessDate === undefined, 'ENTRY_DISABLED', '按日收件配置与页面不一致。');
    if (controlledPhotos) check(Number.isInteger(event.photoSlot) && event.photoSlot >= 0 && event.photoSlot < 3 &&
      event.declared.mediaType === 'image' && event.declared.contentType === 'image/jpeg' &&
      event.declared.bytes <= maxPhotoBytes && /^[a-f0-9]{64}$/.test(event.photoDigest),
    'BAD_INPUT', '本次只收三张现场 JPEG 照片，每张最多 512 KiB。');
    const uploadId = controlledPhotos ? photoId(initial.scope, event.photoSlot) : nextId('mu');
    const cloudPath = buildCloudPath(event.projectId, event.requestId, uploadId, event.declared.mediaType);
    check(controlledPhotos || (await find('media_assets', { cloudPath })).length === 0,
      'SERVER_ERROR', '一次性上传路径冲突，已停止。');
    const expiresAt = new Date(Math.min(now().getTime() + MEDIA_RULES.UPLOAD_INTENT_TTL_SECONDS * 1000,
      deps.mediaConfig?.release ? Date.parse(beijingDay() + 'T16:00:00Z') : Infinity,
      photoWindow?.endsAtMs ?? Infinity,
      dailyPhotos() ? Date.parse(initial.scope.businessDate + 'T16:00:00Z') : Infinity)).toISOString();
    return transaction(async tx => {
      // R2：关键事务内复核准入，事务开始前发生的停写/移出/安排变更在这里被拒绝。
      const admitted = await assertWriteAdmission(event, actor, tx);
      check(!(await get('site_record_receipts', receiptKey(event.requestId), tx)),
        'REQUEST_ID_ALREADY_PUBLISHED', '该提交编号已发布，请返回列表核对。');
      if (controlledPhotos) {
        const claim = admitted.project.pilotOpeningPhotoRequest;
        if (dailyPhotos()) await dailyClaim(admitted, event.requestId, event.photoSlot, tx);
        else check(!claim || claim === event.requestId, 'BAD_INPUT', '该安排已有一笔现场照片申请，请核对原笔。');
        const previous = await get('media_assets', uploadId, tx);
        if (previous) {
          check(previous.ownerUserId === actor.user._id && previous.requestId === event.requestId &&
            (!dailyPhotos() || (previous.projectId === event.projectId && sameIntentBinding(previous, admitted.scope))) &&
            previous.photoDigest === event.photoDigest && previous.declared.bytes === event.declared.bytes &&
            previous.capturedAt === event.declared.capturedAt, 'MEDIA_DECLARATION_MISMATCH', '本编号已绑定其他原件。');
          return { uploadId, cloudPath, expiresAt: previous.expiresAt, controlledPhotos: true };
        }
        if (dailyPhotos()) check(now().getTime() < Date.parse(expiresAt),
          'MEDIA_INTENT_EXPIRED', '签发时原许可已到期。');
        if (!dailyPhotos() && !claim) await update('projects', event.projectId, { pilotOpeningPhotoRequest: event.requestId }, tx);
      }
      await add('media_assets', {
        _id: uploadId, projectId: event.projectId, requestId: event.requestId,
        ownerUserId: admitted.scope.ownerUserId, ownerOpenid: admitted.scope.ownerOpenid,
        scheduleId: admitted.scope.scheduleId, scheduleVersion: admitted.scope.scheduleVersion,
        trade: admitted.scope.trade,
        // 巡检意图额外绑定类别与阶段；师傅记录不写这两个字段，保持既有存储形状。
        ...(admitted.scope.mode === INSPECTION_MODE
          ? { mode: INSPECTION_MODE, stage: admitted.scope.stage } : {}),
        ...(controlledPhotos ? { photoSlot: event.photoSlot, photoDigest: event.photoDigest, photoDelivery: 'prepared' } : {}),
        ...(dailyPhotos() ? { businessDate: admitted.scope.businessDate } : {}),
        status: 'pending', mediaType: event.declared.mediaType,
        ...(deps.mediaConfig?.release ? { contentDigest: event.contentDigest, captureDay: beijingDay() } : {}),
        cloudPath, declared: event.declared, capturedAt: event.declared.capturedAt,
        createdAt: at(), expiresAt, recordId: null, fileID: null,
        // 状态字段显式 null：真实 SDK 下 null→对象必须用整字段 set（R5 教训），
        // 普通嵌套对象会失败。其余新增事实字段不预置 null，避免同类失败。
        finalization: null
      }, tx);
      return { uploadId, cloudPath, expiresAt, ...(controlledPhotos ? { controlledPhotos: true } : {}), mediaType: event.declared.mediaType,
        maxFileBytes: MEDIA_RULES.MAX_FILE_BYTES,
        expectedEnv: envId || '', scheduleId: admitted.scope.scheduleId,
        scheduleVersion: admitted.scope.scheduleVersion, trade: admitted.scope.trade };
    });
  }

  async function receivePhoto(event, actor) {
    check(controlledPhotos && shortText(event.uploadId, 160) && typeof event.photoBase64 === 'string' &&
      event.photoBase64.length <= 4 * Math.ceil(maxPhotoBytes / 3), 'BAD_INPUT', '现场收件参数无效。');
    const bytes = Buffer.from(event.photoBase64, 'base64');
    check(bytes.length > 0 && bytes.length <= maxPhotoBytes && bytes.toString('base64') === event.photoBase64,
      'BAD_INPUT', '照片数据无效。');
    const asset = await transaction(async tx => {
      const admitted = await assertWriteAdmission(event, actor, tx);
      const { project, scope } = admitted;
      const row = await get('media_assets', event.uploadId, tx);
      check(row && (dailyPhotos() ? Number.isInteger(row.photoSlot) && row.photoSlot >= 0 && row.photoSlot < 3 &&
        row._id === photoId(scope, row.photoSlot) && sameIntentBinding(row, scope) && row.ownerOpenid === scope.ownerOpenid
        : project.pilotOpeningPhotoRequest === event.requestId) && row.projectId === event.projectId &&
        row.requestId === event.requestId && row.ownerUserId === actor.user._id && row.scheduleId === event.scheduleId &&
        row.scheduleVersion === event.scheduleVersion && row.photoDigest === hash(bytes) &&
        row.declared.bytes === bytes.length, 'MEDIA_DECLARATION_MISMATCH', '照片与本人原笔不符。');
      if (dailyPhotos()) check(await dailyClaim(admitted, event.requestId, row.photoSlot, tx),
        'MEDIA_DECLARATION_MISMATCH', '找不到当天原照片申请。');
      if (row.photoDelivery !== 'received') {
        check(row.photoDelivery === 'prepared', 'UPLOAD_UNKNOWN', '原照片收件结果待核对。');
        check(now().getTime() < Date.parse(row.expiresAt), 'MEDIA_INTENT_EXPIRED', '照片许可已到期。');
        await update('media_assets', row._id, { photoDelivery: 'sending' }, tx);
      }
      return row;
    });
    if (asset.photoDelivery !== 'received') {
      if (dailyPhotos()) await assertWriteAdmission(event, actor);
      const start = now().getTime();
      const end = Math.min(Date.parse(asset.expiresAt), pilotRecordConfig.pilotAdmission.siteRecord.endsAtMs);
      const post = deps.postPilotPhoto || require('./cos-photo-form').postPhoto;
      const status = start < end ? await post({ bucket: pilotRecordConfig.bucket, key: asset.cloudPath, bytes, start, end }) : 410;
      check(status === 204, 'UPLOAD_UNKNOWN', '原照片收件结果待核对。');
      if (dailyPhotos()) {
        await transaction(async tx => {
          await assertWriteAdmission(event, actor, tx);
          check(now().getTime() < Date.parse(asset.expiresAt), 'MEDIA_INTENT_EXPIRED', '照片许可已到期，保留原收件。');
          await update('media_assets', asset._id, { photoDelivery: 'received' }, tx);
        });
      } else await update('media_assets', asset._id, { photoDelivery: 'received' });
    }
    return { projectId: event.projectId, uploadId: asset._id,
      fileID: `cloud://${envId}.${pilotRecordConfig.bucket}/${asset.cloudPath}` };
  }

  // 旧确认入口「收敛到同一安全逻辑」：不再用 headObject 自证并把资产写成 confirmed，
  // 而是委托与 siteMedia 窄函数同源的固化服务完成同一份字节检测、正式候选单次写与回读确认。
  // 这样 memberAccess 不保留可绕过正式固化的写路径；siteMedia 也用同一逻辑，不是第二套放宽算法。
  // 能力门槛仍作为真实运行时的技术阻断保留（真实适配缺可信对象事实时一律拒绝）。
  async function confirmUpload(event, actor) {
    requireMediaPersist();
    check(shortText(event.uploadId, 160) && shortText(event.fileID, 300) && shortText(event.requestId, 160),
      'BAD_INPUT', '上传确认字段缺失。');
    check(typeof mediaPersist === 'object' && mediaPersist &&
      typeof mediaPersist.confirm === 'function', 'MEDIA_CONFIRM_UNAVAILABLE',
    '正式固化服务未接入，已停止；不保留绕过固化的确认写路径。');
    return await mediaPersist.confirm(event, actor);
  }

  // 确认响应丢失/写后落库失败：只读核对原尝试，不换路径、不覆盖、不自动接管。
  async function uploadResult(event, actor) {
    check(shortText(event.uploadId, 160) && shortText(event.requestId, 160),
      'BAD_INPUT', '结果核对字段缺失。');
    check(typeof mediaPersist === 'object' && mediaPersist &&
      typeof mediaPersist.result === 'function', 'MEDIA_CONFIRM_UNAVAILABLE',
    '正式固化服务未接入，已停止。');
    return await mediaPersist.result(event, actor);
  }


  function recordMedia(item) {
    return { id: item._id, fileID: item.finalFileID, finalFileID: item.finalFileID, mediaType: item.mediaType,
      capturedAt: item.capturedAt, durationSeconds: item.declared.durationSeconds,
      bytes: item.declared.bytes, contentType: item.declared.contentType,
      attemptId: item.attemptId, contentSha256: item.frozen.sha256,
      watermarkText: item.mediaType === 'image'
        ? `拍摄时间 ${item.capturedAt}` : `录制时间 ${item.capturedAt} · ${item.declared.durationSeconds} 秒` };
  }


  // 回执负载规范化：只包含业务字段，绑定原用户与原内容，不含客户端自报标志。
  // 巡检用类别＋阶段＋工种标识业务对象（没有师傅安排），师傅记录沿用安排与版本。
  function canonicalPayload(event) {
    return {
      projectId: event.projectId, requestId: event.requestId,
      ...(event.businessDate !== undefined ? { businessDate: event.businessDate } : {}),
      ...(event.mode === INSPECTION_MODE
        ? { mode: INSPECTION_MODE, stage: event.stage, trade: event.trade }
        : { scheduleId: event.scheduleId, scheduleVersion: event.scheduleVersion }),
      location: event.location.trim(), note: event.note.trim(),
      media: event.media.map(item => ({ uploadId: item.uploadId, fileID: item.fileID }))
    };
  }

  // 事务外只读观察正式候选：所有外部 I/O 都在这里完成，事务回调内零外部 I/O、
  // 零网络/上传/检测。返回的快照在事务内与资产实时状态再次比对。
  async function observeFinalCandidates(event, actor, admitted) {
    const persist = requireMediaPersist();
    const observed = [];
    for (const item of event.media) {
      check(shortText(item.uploadId, 160) && shortText(item.fileID, 300),
        'BAD_INPUT', '影像确认信息缺失。');
      const asset = await get('media_assets', item.uploadId);
      // 不接受客户端 saved=true / source=camera / 大小时长自报值作为完成证据；
      // 必须已经同一份字节检测、正式候选单次写与回读确认。
      check(asset && asset.status === 'confirmed' && asset.fileID === item.fileID &&
        asset.finalization && asset.finalization.state === 'confirmed' &&
        asset.readBack && asset.readBack.verified === true &&
        asset.frozen && asset.frozen.sha256 === asset.readBack.sha256 &&
        shortText(asset.finalFileID, 300) && shortText(asset.finalCloudPath, 300) &&
        asset.ownerUserId === admitted.scope.ownerUserId &&
        asset.ownerOpenid === admitted.scope.ownerOpenid &&
        asset.projectId === event.projectId && asset.requestId === event.requestId && !asset.recordId,
      'MEDIA_NOT_CONFIRMED', '影像尚未全部经服务端正式固化与回读确认，不能发布。');
      check(sameIntentBinding(asset, admitted.scope),
        'MEDIA_INTENT_BINDING_MISMATCH', '影像绑定与本次提交的类别、安排或工种不一致，不能发布。');
      const sameDeclaration = asset.mode === CORRECTION_MODE
        ? Object.keys(asset.declared).every(key => asset.declared[key] === item.declared?.[key])
        : JSON.stringify(asset.declared) === JSON.stringify(item.declared);
      check(sameDeclaration,
        'MEDIA_DECLARATION_MISMATCH', '影像声明与服务端记录不一致。');
      const expectedBucket = asset.tempSource ? asset.tempSource.bucket : '';
      const finalSource = assertFileIDSource(asset.finalFileID,
        { expectedEnv: envId || '', expectedBucket, expectedCloudPath: asset.finalCloudPath });
      check(finalSource.ok, finalSource.code, finalSource.reason);
      // R1：发布前只从「正式候选」有界回读实际字节，与冻结摘要核对；
      // 不再依赖真实 SDK 不具备的 headObject 物理元数据或九项能力声明。
      const facts = await persist.observeFinal(asset);
      observed.push({ asset, objectFingerprint: facts.objectFingerprint });
    }
    check(new Set(observed.map(row => row.asset.finalFileID)).size === observed.length,
      'MEDIA_DUPLICATE', '同一正式候选不能重复使用。');
    return observed;
  }

  // 上传意图绑定核对：巡检按类别＋阶段＋工种，师傅记录按安排＋版本＋工种。
  // 与 site-media-persist 的确认绑定口径保持一致，避免两条链路对同一意图判定不同。
  function sameIntentBinding(asset, scope) {
    if (asset.mode === CORRECTION_MODE || scope.mode === CORRECTION_MODE) return sameCorrectionScope(asset, scope);
    if (asset.mode === 'stageAcceptance') return false;
    if (scope.mode === INSPECTION_MODE) {
      return asset.mode === INSPECTION_MODE && asset.stage === scope.stage &&
        asset.trade === scope.trade;
    }
    return asset.scheduleId === scope.scheduleId &&
      asset.scheduleVersion === scope.scheduleVersion && asset.trade === scope.trade &&
      asset.businessDate === scope.businessDate;
  }

  function validatedPublishPayload(event) {
    check(shortText(event.requestId, 160), 'BAD_INPUT', '发布字段缺失。');
    if (event.businessDate !== undefined) check(typeof event.businessDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(event.businessDate), 'BAD_INPUT', '报工日期无效。');
    if (event.mode !== INSPECTION_MODE) {
      check(shortText(event.scheduleId, 100) &&
        Number.isInteger(event.scheduleVersion) && event.scheduleVersion >= 1,
      'BAD_INPUT', '发布字段缺失。');
    }
    check(shortText(event.location, 120) && shortText(event.note, 1000), 'BAD_INPUT', '请填写施工位置与现场说明。');
    check(Array.isArray(event.media) && event.media.length > 0, 'BAD_INPUT', '缺少影像。');
    const declaredList = event.media.map(item => item && item.declared);
    const mediaErrorText = mediaListError(declaredList);
    check(!mediaErrorText, 'BAD_INPUT', mediaErrorText);
    return canonicalPayload(event);
  }

  function verifiedPublishReceipt(receipt, actor, digest) {
    check(receipt.ownerUserId === actor.user._id && receipt.ownerOpenid === actor.user.openid,
      'RECEIPT_OWNER_MISMATCH', '该提交编号属于其他微信账号，不能恢复。');
    check(receipt.payloadHash === digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD',
      '该提交编号已用于不同内容，不能重复发布。');
    return { ...receipt.result, recovered: true, readOnly: true };
  }

  async function readPublishReceipt(event, actor) {
    const payload = validatedPublishPayload(event);
    const digest = hash(JSON.stringify(payload));
    return transaction(async tx => {
      await projectAccess(event.projectId, actor, tx);
      const receipt = await get('site_record_receipts', receiptKey(event.requestId), tx);
      check(receipt, 'SITE_RECORD_RECEIPT_NOT_FOUND', '暂无可信发布回执，请保留本机原笔。');
      return { ...verifiedPublishReceipt(receipt, actor, digest), projectId: event.projectId,
        requestId: event.requestId, actorUserId: actor.user._id };
    });
  }

  async function publish(event, actor) {
    // 事务外快速失败：先确认当前微信账号仍有该项目访问权。
    await projectAccess(event.projectId, actor);
    const payload = validatedPublishPayload(event);
    const digest = hash(JSON.stringify(payload));
    const key = receiptKey(event.requestId);

    // 已有回执时不做新写准入（maintenance 下受控核对/只读恢复仍可达）；
    // 无回执才做事务外的写准入与正式候选只读观察（唯一外部 I/O 窗口）。
    const existingOutside = await get('site_record_receipts', key);
    let observed = null;
    let admitted = null;
    if (!existingOutside) {
      admitted = await assertWriteAdmission(event, actor);
      observed = await observeFinalCandidates(event, actor, admitted);
    }

    return transaction(async tx => {
      // 一次事务尝试只取一个服务端发布时刻：由它导出的北京时间业务日同时用于最终施工日
      // 复核、记录日期与回执日期，并与 publishedAt 一致。事务冲突重入时重新取时刻。
      const instant = now();
      const publishedAt = instant.toISOString();
      const today = beijingDayOf(instant);
      // ① 事务内重新核对当前项目访问权（成员移出立即拒绝）。
      const live = await projectAccess(event.projectId, actor, tx);
      // ② 事务内重新查本人回执：同号同负载只读恢复，异负载拒绝。
      const existing = await get('site_record_receipts', key, tx);
      if (existing) return verifiedPublishReceipt(existing, actor, digest);
      // ③ 新写：事务内再复核停写/结构版本/安排/工种/版本；不重置或迁移 epoch 字段。
      assertSiteRecordWritable(live.project);
      const finalAdmission = await assertWriteAdmission(event, actor, tx, today);
      const claim = dailyPhotos() ? await dailyClaim(finalAdmission, event.requestId, 0, tx) : null;
      if (controlledPhotos) check((dailyPhotos() ? claim && !claim.recordId && finalAdmission.scope.businessDate === today
        : live.project.pilotOpeningPhotoRequest === event.requestId) &&
        event.media.length === 3 && observed?.every(({ asset }, index) => asset.photoSlot === index &&
          asset.photoDelivery === 'received' && asset.photoDigest === asset.frozen?.sha256),
      'MEDIA_NOT_CONFIRMED', '请按原顺序核对本笔的三张现场照片。');
      const recordEpoch = pilotRecordConfig ? (live.project.siteRecordEpoch ?? 0) : live.project.siteRecordEpoch;
      check(Number.isInteger(recordEpoch) && recordEpoch >= 0,
        'SITE_RECORD_NOT_READY', '项目现场记录并发版本未准备，请联系负责人完成就绪配置；不自动迁移。');
      check(observed && observed.length === event.media.length, 'MEDIA_NOT_CONFIRMED',
        '缺少事务外正式候选只读观察，已停止。');
      const assets = [];
      for (const row of observed) {
        const item = event.media.find(x => x.uploadId === row.asset._id);
        check(item && item.fileID === row.asset.fileID, 'MEDIA_DECLARATION_MISMATCH',
          '发布负载与只读观察不一致。');
        const current = await get('media_assets', row.asset._id, tx);
        check(current && current.status === 'confirmed' && !current.recordId &&
          (!deps.mediaConfig?.release || current.captureDay === today && current.contentDigest === current.frozen?.sha256) &&
          current.attemptId === row.asset.attemptId &&
          current.finalFileID === row.asset.finalFileID &&
          current.frozen && current.frozen.sha256 === row.asset.frozen.sha256 &&
          current.readBack && current.readBack.verified === true &&
          current.ownerUserId === finalAdmission.scope.ownerUserId &&
          current.ownerOpenid === finalAdmission.scope.ownerOpenid &&
          sameIntentBinding(current, finalAdmission.scope),
        'MEDIA_NOT_CONFIRMED', '影像固化状态在事务内已变化，不能发布。');
        check(current.objectFacts && current.objectFacts.fingerprint === row.objectFingerprint,
          'MEDIA_OBJECT_CHANGED', '确认后正式候选内容发生变化，不能发布。');
        assets.push(current);
      }
      // ④ 在同一 projects 文档真实递增 siteRecordEpoch，与成员/停写/准备动作
      // 形成共享文档写冲突点；MemoryDb 只验证事务内复核，不代替真实平台冲突证明。
      await update('projects', event.projectId,
        { siteRecordEpoch: recordEpoch + 1,
          ...(pilotRecordConfig && live.project.siteRecordSchemaVersion === undefined ? { siteRecordSchemaVersion: SITE_RECORD_SCHEMA_VERSION } : {}) }, tx);
      const inspection = finalAdmission.scope.mode === INSPECTION_MODE;
      const schedule = finalAdmission.schedule;
      const snapshot = inspection
        // 巡检快照只冻结类别、阶段与工种：没有师傅安排，也不冒充安排版本。
        ? { mode: INSPECTION_MODE, stage: finalAdmission.scope.stage, trade: finalAdmission.scope.trade }
        : {
          scheduleId: schedule._id, version: schedule.version, trade: schedule.trade,
          stage: schedule.stage, content: schedule.content, startDate: schedule.startDate,
          endDate: schedule.endDate, expectedDate: schedule.expectedDate,
          restDays: schedule.restDays || [], workerUserId: schedule.workerUserId
        };
      const recordId = nextId('sr');
      // 记录只绑定「正式候选」对象；未发布候选不进入成员可解析的记录。
      const media = assets.map(recordMedia);
      await add('site_records', {
        _id: recordId, projectId: event.projectId, requestId: event.requestId,
        scheduleId: inspection ? null : event.scheduleId,
        authorUserId: actor.user._id, authorLabel: safeLabel(actor.user._id),
        actorRole: inspection ? '管家' : '师傅', kind: inspection ? 'inspection' : 'worker',
        date: today,
        location: event.location.trim(), note: event.note.trim(),
        publishedAt, capturedAtLabel: '设备拍摄时间（客户端上报）',
        scheduleSnapshot: snapshot, media
      }, tx);
      for (const asset of assets) {
        await update('media_assets', asset._id, { recordId, boundAt: publishedAt }, tx);
      }
      const result = inspection
        ? { recordId, publishedAt, date: today, mediaCount: assets.length, kind: 'inspection' }
        : { recordId, publishedAt, date: today, scheduleVersion: schedule.version,
          mediaCount: assets.length, kind: 'worker' };
      await add('site_record_receipts', {
        _id: key, requestId: event.requestId,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid,
        payloadHash: digest, payload, recordId, result, createdAt: publishedAt
      }, tx);
      await audit(tx, actor.user, inspection ? '管家' : '师傅',
        inspection ? 'publishSiteInspection' : 'publishSiteRecord',
        event.projectId, actor.user._id, null,
        inspection
          ? { recordId, stage: finalAdmission.scope.stage, trade: finalAdmission.scope.trade,
            mediaCount: assets.length }
          : { recordId, scheduleId: event.scheduleId, mediaCount: assets.length });
      return { ...result, recovered: false, readOnly: false };
    });
  }


  const corrections = createCorrections({ ...deps, assertWritable: assertSiteRecordWritable, writableState,
    publicRecord, publicMedia, recordMedia, observeFinalCandidates, requireMediaPersist, safeLabel });
  return { getContext, todayTradeReport, prepareUpload, receivePhoto, confirmUpload, uploadResult, publish, readPublishReceipt, dailyPhotoPublished, list, getDetail,
    mediaAccess, correctionActions: corrections.actions, SITE_RECORD_SCHEMA_VERSION, assertSiteRecordWritable, canonicalPayload };
}

module.exports = { createSiteRecordService, SITE_RECORD_SCHEMA_VERSION };
