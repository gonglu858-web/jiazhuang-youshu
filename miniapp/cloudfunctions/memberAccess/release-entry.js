'use strict';

const { releaseProjects, releaseMode, releaseStorageReady } = require('./site-media-access');
const { siteMediaGate } = require('./site-media-runtime');
const { materialState } = require('./completion');

// 只允许已接通的业务，禁止进入测试准备、切换维护、建测试项目等通道。
const aftercare = new Set(['saveWarranty','prepareWarrantyMedia','removeWarrantyDraftMedia']);
const reads = new Set(['verifyProjectArchive','readArchivePart','getWarranty','getWarrantyReceipt','getWarrantyMedia','listReleaseTasks', 'getScheduleReceipt', 'getSiteRecordContext', 'getSiteRecordCorrections', 'getSiteRecordCorrectionReceipt',
  'getMembers', 'listSchedules', 'getSchedule', 'listScheduleRevisions',
  'listSiteRecords', 'getSiteRecord', 'getSiteRecordMediaAccess', 'getSiteRecordReceipt',
  'getExtraWork', 'getExtraSchedule', 'getExtraReceipt', 'getExtraEvidence',
  'getDesigns', 'getDesignReceipt', 'getDesignFile', 'getTodayTradeReport', 'getIssueContext', 'listIssues', 'getIssue', 'getIssueRequestResult',
  'listIssueRectifications', 'listMyIssueRectifications', 'listMyIssueFollowups', 'listMyIssueConfirmations',
  'getIssueMediaAccess', 'getMaterialBatches', 'getMaterialReceipt', 'getMaterialMedia']);
const writes = new Set(['exportProjectArchive','decideArchive',...aftercare,'setReleaseSubscription', 'removeMember', 'requestOwnerChange', 'acceptOwnerChange', 'updateSchedule', 'cancelSchedule',
  'reassignSchedule', 'prepareSiteRecordCorrectionMedia', 'saveSiteRecordCorrection', 'createInvitation', 'approveInvitation', 'createSchedule',
  'prepareSiteMediaUpload', 'publishSiteRecord', 'classifyIssueStage', 'reportIssue', 'reviewIssue',
  'confirmIssueExplanation', 'assignRectification', 'submitRectification', 'decideRectification',
  'prepareIssueMediaUpload', 'prepareMaterialMedia', 'saveMaterialBatch', 'setExtraPriceAccess',
  'prepareExtraMedia', 'putExtraDocument', 'saveExtraWork', 'putDesignFile', 'saveDesign']);
const preparations = new Set(['prepareWarrantyMedia','prepareSiteRecordCorrectionMedia', 'prepareSiteMediaUpload',
  'prepareIssueMediaUpload', 'prepareMaterialMedia', 'prepareExtraMedia']);
for (const api of ['Demolition', 'Masonry', 'Utilities', 'Waterproof', 'Tiling', 'Carpentry',
  'Painting', 'Grouting', 'Installation', 'Cleaning', 'Completion']) {
  reads.add('get' + api + 'Acceptance');
  reads.add('get' + api + 'Media');
  writes.add('save' + api + 'Acceptance');
  preparations.add('prepare' + api + 'Media');
  writes.add('prepare' + api + 'Media');
}
const operationalReads = new Set(['listInvitations', 'getScheduleContext']);

function createReleaseEntry({ config, envId, appId, check, hash, get, registeredActor, readProjectAccess,
  transaction, guardAndBumpEpoch, checkPilotIdentity, requireAdmin, update, audit, nextId, commandSet, insertProject,
  execute, executeMembership, siteRecordService, scheduleService, findPage, now, tasks, reminders, archiveReady }) {
  async function changeOwner(event, actor) {
    const { projectId, action } = event;
    const requesting = action === 'requestOwnerChange';
    const userId = actor.user._id;
    return transaction(async tx => {
      const { project } = await readProjectAccess(projectId, actor, tx);
      const previous = project.primaryOwnerUserId;
      const offer = project.ownerChange;
      const target = requesting ? event.targetUserId : userId;
      check(releaseMode(config, project) === 'active' && project.status === 'active' && previous &&
        typeof target === 'string' && target !== previous, 'NO_ACCESS', '主业主或接收人不符。');
      if (requesting) {
        check(actor.isAdmin && project.ownerUserId === userId && project.version === event.expectedVersion,
          'NO_ACCESS', '请由负责人重新核对项目及现任主业主。');
      } else {
        check(offer?.id && offer.id === event.offerId && offer.target === userId && offer.previous === previous &&
          offer.issuer === project.ownerUserId && Date.parse(offer.expiresAt) > now().getTime(),
        'NO_ACCESS', '更换邀请已失效，请联系负责人。');
        await requireAdmin(offer.issuer, tx);
      }
      async function active(id) {
        const row = await get('project_members', 'm_' + hash(projectId + ':' + id).slice(0, 40), tx);
        check(row?.projectId === projectId && row.userId === id && row.status === 'active' &&
          Number.isInteger(row.version) && Array.isArray(row.roles), 'NO_ACCESS', '请先核实在册成员。');
        return row;
      }
      const old = await active(previous);
      const next = await active(target);
      check(old.roles.includes('主业主') && !next.roles.includes('主业主') &&
        (await get('users', target, tx))?.status === 'active', 'NO_ACCESS', '请核对双方身份。');
      await guardAndBumpEpoch(tx, projectId);
      if (requesting) {
        const change = { id: nextId('oc'), target, previous, issuer: userId, memberVersion: next.version,
          expiresAt: new Date(now().getTime() + 7 * 86400000).toISOString() };
        check(typeof commandSet === 'function', 'UPDATE_UNAVAILABLE', '当前无法安全替换更换邀请。');
        await update('projects', projectId, { ownerChange: commandSet(change) }, tx);
        await audit(tx, actor.user, '负责人', action, projectId, target, offer, change);
        return { pending: true };
      }
      check(next.version === offer.memberVersion, 'NO_ACCESS', '接收人资格已变化，请重新发起。');
      await update('project_members', old._id, { version: old.version + 1,
        roles: [...new Set(old.roles.filter(r => r !== '主业主').concat('家庭成员'))] }, tx);
      await update('project_members', next._id, { version: next.version + 1,
        roles: next.roles.filter(r => r !== '家庭成员').concat('主业主') }, tx);
      await update('projects', projectId, { ownerChange: null, primaryOwnerUserId: target }, tx);
      await audit(tx, actor.user, '主业主', action, projectId, target, { previous, offerId: offer.id }, { target });
      return { accepted: true };
    });
  }
  async function hasApplication(userId) {
    const pending = await findPage('invitations', { applicantUserId: userId, channel: 'release', status: 'requested' },
      { orderBy: [{ field: 'expiresAt', direction: 'desc' }] });
    for (const row of pending) {
      if (!(Date.parse(row.expiresAt) > now().getTime())) continue;
      const project = await get('projects', row.projectId);
      if (releaseMode(config, project) === 'active' && !summary({ project }, {}).readOnly) return true;
    }
    return false;
  }
  function summary({ project, member }, actor) {
    const roles = member?.status === 'active' ? member.roles : [];
    const writable = releaseMode(config, project) === 'active' && project.status === 'active' &&
      project.scheduleWriteMode === 'ready' && Number.isInteger(project.scheduleEpoch) && project.scheduleEpoch >= 0 &&
      Number.isInteger(project.scheduleSchemaVersion) && project.scheduleSchemaVersion >= 1;
    const archiveTier=project.scope==='production' && project.status==='completed' && actor.isAdmin &&
      project.ownerUserId===actor.user._id && roles.includes('负责人') && require('./release-archive').tier(project.completedAt,now());
    const lead = writable && actor.isAdmin === true && actor.user._id === project.ownerUserId;
    const offer = project.ownerChange;
    return { version: project.version, canAssign: lead && project.managerUserId === null, canTransfer: lead && !!project.primaryOwnerUserId,
      offerId: writable && offer && offer.target === actor.user?._id && offer.memberVersion === member?.version &&
        Date.parse(offer.expiresAt) > now().getTime() ? offer.id : '',
      id: project._id, name: project.name, status: project.status,
      roles: actor.isAdmin ? [...new Set(['负责人', ...roles])] : roles,
      canInvite: writable && roles.includes('管家'), readOnly: !writable,
      hasOwner: !!project.primaryOwnerUserId,
      archiveDecision:archiveTier ? project.archiveDecision?.kind || '' : '',
      archiveTier:archiveTier || '', canExport:!!archiveTier && archiveReady && config.release.archive?.enabled===true &&
        project.aftercareWriteMode==='ready' && releaseMode(config,project)==='active',
      canListExtras: project.scope === 'production' && require('./extra-work').managed(roles),
      aftercare: project.scope==='production' && project.status==='completed' && project.aftercareWriteMode==='ready' &&
        releaseMode(config,project)==='active' && roles.length>0,
      workflows: project.scope === 'production' && roles.length > 0,
      canReadStage: roles.length > 0 && ['ready', 'maintenance'].includes(project.stageAcceptanceWriteMode),
      canReadReport: roles.includes('管家') && project.status === 'active',
      materialState: materialState(project.completionMaterials, project._id).state };
  }
  return async function dispatch(input, wx) {
    const approved = releaseProjects(config);
    check(approved.length && config.envId === envId && wx?.ENV === envId && wx.APPID === appId &&
      typeof wx.OPENID === 'string' && wx.OPENID && typeof input?.action === 'string' &&
      input.action.startsWith('release:'), 'ENTRY_DISABLED', '正式项目服务尚未配置或环境不符。');
    const action = input.action.slice(8);
    const event = { ...input, action };
    const userId = 'u_' + hash(appId + ':' + wx.OPENID).slice(0, 40);
    // 陌生微信只读到加入说明。仅在有效邀请申请的同一事务内建账号。
    if (action === 'applyInvitation') {
      check(approved.some(item => item.mode === 'active'), 'ENTRY_DISABLED', '当前仅可查看。');
      return executeMembership(event, { user: { _id: userId, openid: wx.OPENID, status: 'active' }, isAdmin: false });
    }
    const canJoin = approved.some(item => item.mode === 'active');
    if (action === 'listMyProjects' && !await get('users', userId)) return { projects: [], registered: false, canJoin };
    const actor = await registeredActor(wx);
    if (action === 'listMyProjects') {
      const projects = [], slots = [];
      const canBind = canJoin && await hasApplication(userId);
      for (const entry of approved) {
        try {
          const current = await readProjectAccess(entry.id, actor);
          projects.push(summary(current, actor));
        } catch (error) {
          if (error.code !== 'NO_ACCESS') throw error;
          if (actor.isAdmin && entry.mode === 'active' && entry.ownerUserId === userId && !await get('projects', entry.id))
            slots.push(entry.id);
        }
      }
      return { actorUserId: userId, registered: true, projects, slots, canJoin, canBind };
    }
    check(input.expectedActor === userId, 'IDENTITY_UNAVAILABLE', '微信账号已变化，请重新进入。');
    if (action === 'createReleaseProject') {
      const id = event.projectId;
      const name = typeof event.name === 'string' ? event.name.trim() : '';
      check(actor.isAdmin && approved.some(p => p.mode === 'active' && p.id === id && p.ownerUserId === userId),
        'NO_ACCESS', '请由负责人使用已配置的项目编号。');
      check(name && name.length <= 60, 'BAD_INPUT', '请填写项目名称，最多 60 字。');
      return transaction(async tx => {
        await checkPilotIdentity(actor, tx);
        await requireAdmin(userId, tx);
        const existing = await get('projects', id, tx);
        if (existing) check(releaseMode(config, existing) === 'active' && existing.name === name &&
          existing.status === 'active', 'PROJECT_EXISTS', '编号已被使用，请重新核对。');
        else await insertProject(tx, actor, id, name);
        return { projectId: id, recovered: !!existing };
      });
    }
    if (action === 'requestBindingNumber') {
      check(canJoin && await hasApplication(userId), 'ENTRY_DISABLED', '请先提交有效的加入申请。');
      return executeMembership(event, actor);
    }
    check(reads.has(action) || writes.has(action) || operationalReads.has(action),
      'ENTRY_DISABLED', '此操作未开放。');
    const before = await readProjectAccess(event.projectId, actor);
    const state = summary(before, actor);
    if (/Archive/.test(action)) {
      check(state.canExport,'NO_ACCESS','档案服务尚未启用或无权访问。');
      if (action==='decideArchive') {
        check(['retain','requestDeletion'].includes(event.decision) && state.archiveTier==='期满待负责人决定',
          'BAD_INPUT','仅满五年的档案可登记处置决定。');
        return transaction(async tx=>{
          const project=await get('projects',event.projectId,tx);
          const admin=await get('app_admins','primary',tx);
          await checkPilotIdentity(actor,tx);
          const member=await get('project_members',before.member._id,tx);
          check(admin?.status==='active' && admin.userId===actor.user._id && member?.userId===actor.user._id &&
            member.projectId===event.projectId && project?.version===event.version && summary({project,member},actor).canExport &&
            require('./release-archive').tier(project.completedAt,now())==='期满待负责人决定',
            'NO_ACCESS','项目或权限已变化。');
          const decision={kind:event.decision,at:now().toISOString(),by:actor.user._id};
          await update('projects',project._id,{archiveDecision:commandSet(decision),version:project.version+1},tx);
          await audit(tx,actor.user,'负责人','decideArchive',project._id,project._id,project.archiveDecision||null,decision);
          return {decision};
        });
      }
    } else if (!reads.has(action)) check(aftercare.has(action) ? state.aftercare : !state.readOnly, 'PROJECT_NOT_WRITABLE', '当前项目仅可查看。');
    if (before.project.scope === 'pilot') check(!/Issue|Rectification|Material|Extra|Design|Release|Warranty|Archive/.test(action) &&
      (!action.endsWith('Acceptance') && !action.endsWith('Media') || ['getDemolitionAcceptance', 'getDemolitionMedia'].includes(action)),
      'ENTRY_DISABLED', '历史试点仅开放原有查阅范围。');
    if (action === 'setReleaseSubscription') return reminders.consent(event,actor);
    if (action === 'listReleaseTasks') {
      const result = await tasks.list(event.projectId,actor);
      return { ...result, subscriptions: state.readOnly ? [] : reminders.choices(state.roles) };
    }
    if (['listInvitations', 'createInvitation', 'approveInvitation'].includes(action)) {
      check(event.role === '管家' ? state.canAssign : state.canInvite, 'NO_ACCESS', '仅在册管家可以办理邀请。');
    }
    if (preparations.has(action)) {
      check(releaseStorageReady(config),
        'MEDIA_PLATFORM_NOT_VERIFIED', '存储、影像检测或防覆盖能力尚未核实，请联系负责人。');
    }
    if (action === 'prepareIssueMediaUpload') {
      const gate = siteMediaGate({ config, event: { action: 'prepareSiteMediaUpload', declared: event.declared } });
      check(!gate, gate?.code, gate?.message);
    }
    if (action === 'requestOwnerChange' || action === 'acceptOwnerChange') return changeOwner(event, actor);
    if (action === 'getScheduleContext' || action === 'getScheduleReceipt')
      check(state.roles.includes('管家'), 'NO_ACCESS', '请由管家办理。');
    if (['prepareSiteMediaUpload', 'publishSiteRecord', 'getSiteRecordContext'].includes(action)) {
      check(event.mode == null || event.mode === 'inspection', 'ENTRY_DISABLED', '请选择报工或巡检。');
      const gate = siteMediaGate({ config, event });
      check(!gate, gate?.code, gate?.message);
    }
    const response = action === 'getScheduleReceipt' ? await scheduleService.readScheduleReceipt(event, actor)
      : action === 'getSiteRecordReceipt' ? await siteRecordService.readPublishReceipt(event, actor)
      : action === 'getTodayTradeReport' ? await siteRecordService.todayTradeReport(event, actor)
        : await execute(event, wx);
    if (writes.has(action)) return response;
    const live = await readProjectAccess(event.projectId, actor);
    const latest = summary(live, actor);
    check(live.member?.version === before.member?.version &&
      JSON.stringify(latest.roles) === JSON.stringify(state.roles) &&
      (action !== 'listInvitations' || (event.role === '管家' ? latest.canAssign : latest.canInvite)), 'NO_ACCESS', '项目权限已变化，请重新读取。');
    if (action === 'getMembers') return { project: latest,
      members: response.members.map(({ id, userId, label, roles, trades }) => ({ id, label, roles, trades,
        ...(latest.canTransfer || latest.canInvite ? { userId } : {}) })) };
    if (action === 'getWarranty') return { ...response, actions:latest.aftercare ? response.actions : [],
      acceptsMedia:latest.aftercare && response.acceptsMedia===true };
    if (action === 'getDesigns' && latest.readOnly) return { ...response, canManage: false };
    if (action === 'getExtraWork' && latest.readOnly) return { ...response, canManage: false, canAdd: false,
      grants: [], workers: [], rows: response.rows.map(row => ({ ...row, actions: [] })),
      extra: response.extra && { ...response.extra, actions: [] } };
    if (action === 'getIssueContext') return { ...response, canViewExtras: false,
      canViewDesigns: false, canViewExtraSchedule: false, canViewWarranty: false,
      ...(latest.readOnly ? { writable: { allowed: false, reason: '当前项目仅可查看。' }, originalMediaEnabled: false } : {}) };
    if (action === 'getMaterialBatches' && latest.readOnly) return { ...response, canAdd: false,
      batch: response.batch && { ...response.batch, actions: {} } };
    if (action.endsWith('Acceptance') && latest.readOnly) return { ...response, writable: false,
      actions: Object.fromEntries(Object.keys(response.actions).map(op => [op, false])) };
    return response;
  };
}

module.exports = { createReleaseEntry };
