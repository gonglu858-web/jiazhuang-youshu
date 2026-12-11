const crypto = require('node:crypto');
const { insertProjectRecords } = require('./project-registration');
const { releaseMode } = require('./site-media-access');
const { createScheduleService, TASK_DIR_SCHEMA_VERSION: SCHEDULE_SCHEMA_VERSION } = require('./schedule-service');
const { createSiteRecordService } = require('./site-record-service');
const { createMediaPersist } = require('./site-media-persist');
const { createMediaAccess, trialEnabledFor, originalReportTrialConfigValid, ownerDecisionTrial, isTilingRecovery,
  pilotStageWindow, pilotRecordWindow, pilotRecordAdmission, singleDemolitionDeclared, singleDemolitionWorker } = require('./site-media-access');
const { createIssueService } = require('./issue-service');
const { createMaterialService } = require('./material-service');
const { createExtraWorkService } = require('./extra-work-service');
const { createDesignService } = require('./design-service');
const { createWarrantyService } = require('./warranty-service');
const { exportProjectArchive } = require('./project-archive');
const projectPreparation = require('./grouting-prep');
const { sameIssueConfigValid, originalPhaseConfig, readTrialReport, trialProjectReady,
  originalReportTrialAssetMatches, demolitionConfigValid, threePersonTrial, threePersonWindowMatches, threePersonActor, threePersonClosure } = require('./site-media-access');

const APPID = 'wxfb4db1615ac15531';
const ROLES = ['师傅', '主业主', '设计师', '家庭成员'];
const TRADES = ['拆改', '泥瓦', '水电', '防水', '木工', '油漆', '美缝', '安装', '保洁'];
const memberActions = new Set(['identify', 'requestBindingNumber', 'listMyProjects', 'createProject', 'assignManager',
  'getMembers', 'createInvitation', 'applyInvitation', 'listInvitations', 'approveInvitation', 'removeMember']);
const TEST_BINDING = { hash: 'bindingCodeHash', expiry: 'bindingCodeExpiresAt', prefix: APPID };
const PILOT_BINDING = { hash: 'pilotBindingCodeHash', expiry: 'pilotBindingCodeExpiresAt', prefix: APPID + ':pilot' };
const RELEASE_BINDING = { hash: 'releaseBindingHash', expiry: 'releaseBindingExpiry', prefix: APPID + ':release' };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const id = prefix => `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;

class AppError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function check(condition, code, message) { if (!condition) throw new AppError(code, message); }
function one(response) {
  if (!response || !response.data) return null;
  return Array.isArray(response.data) ? response.data[0] || null : response.data;
}
function many(response) { return response && Array.isArray(response.data) ? response.data : []; }
function safeText(value, max) {
  return typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : '';
}
function publicProject(project, roles) {
  return { id: project._id, name: project.name, roles, status: project.status, scope: project.scope };
}

function createService(db, options = {}) {
  const config = options.siteMediaConfig;
  const release = Object.hasOwn(config || {}, 'release');
  const projectScope = project => release ? releaseMode(config, project) === 'active' : project?.scope === 'identity-test';
  const now = options.now || (() => new Date());
  const nextId = options.id || id;
  const bindingNumber = options.bindingNumber || (() => String(crypto.randomInt(1000000000, 10000000000)));
  const inviteCode = options.inviteCode || (() => crypto.randomBytes(9).toString('hex').toUpperCase());
  const at = () => now().toISOString();
  const get = async (name, key, source = db) => one(await source.collection(name).doc(key).get());
  const find = async (name, where, source = db) => many(await source.collection(name).where(where).get());
  // 现场记录专用：服务端稳定排序 + 有界分页查询，避免「先取默认一页再内存排序」漏记录。
  // 不改写上面的通用 find，既有身份/成员/施工链不受影响。
  const findPage = async (name, where, opts = {}, source = db) => {
    let query = source.collection(name).where(where);
    for (const o of (opts.orderBy || [])) query = query.orderBy(o.field, o.direction || 'asc');
    if (typeof opts.skip === 'number') query = query.skip(opts.skip);
    if (typeof opts.limit === 'number') query = query.limit(opts.limit);
    return many(await query.get());
  };
  const add = async (name, value, source = db) => source.collection(name).add({ data: value });
  const update = async (name, key, value, source = db) => source.collection(name).doc(key).update({ data: value });
  async function transaction(work) {
    check(typeof db.runTransaction === 'function', 'TRANSACTION_UNAVAILABLE', '当前数据库不支持所需的原子操作，已停止写入。');
    return db.runTransaction(work);
  }
  async function scanRectificationsForRemoval(projectId, workerUserId) {
    try {
      // 派工行保留历史，按不可变的项目、责任人分页；状态变化不会使后续页前移。
      for (let skip = 0; ; skip += 50) {
        const page = await db.collection('issue_rectifications').where({ projectId, workerUserId })
          .orderBy('_id', 'asc').limit(50).skip(skip).get();
        if (!Array.isArray(page?.data)) throw new Error('整改待办缺页');
        for (const row of page.data) {
          if (!['assigned', 'submitted', 'accepted', 'returned'].includes(row.status)) {
            throw new Error('整改轮次状态未知');
          }
          if (row.status !== 'assigned') continue;
          const issue = await get('issues', row.issueId);
          if (!issue || issue.projectId !== projectId || !Number.isSafeInteger(row.round) ||
              !Number.isSafeInteger(issue.currentRound)) throw new Error('整改问题或轮次不完整');
          if (issue.status === 'rectifying' && issue.currentRound === row.round) return true;
        }
        if (page.data.length < 50) return false;
      }
    } catch {
      throw new AppError('MEMBER_REMOVAL_UNVERIFIED', '无法完整核对整改待办，已保留该成员；请稍后重试。');
    }
  }
  // 整字段赋值命令（真实 SDK 为 db.command.set）：施工占用与问题写回共用同一能力；
  // 运行时缺该能力时，各自安全失败，不退回普通对象更新。
  const commandSet = db && db.command && typeof db.command.set === 'function'
    ? value => db.command.set(value) : null;
  const scheduleService = createScheduleService(db, { now, id: nextId, audit, AppError,
    setField: commandSet, projectScope, release });
  // 现场记录媒体固化：与 siteMedia 窄函数同源的 createMediaPersist。
  // 合成配置/边界由本地测试注入；真实运行时未注入（或配置关闭）时，旧确认入口一律
  // 以 MEDIA_CONFIRM_UNAVAILABLE 拒绝，不保留可绕过正式固化的写路径。
  // setField 为整字段赋值命令（SDK db.command.set）：finalization 从 null→对象必须用整字段，
  // 普通嵌套对象在真实 SDK 下会被扁平成 finalization.state 路径而失败（R5 教训）。
  const mediaAccess = createMediaAccess({ get, find, check, AppError, now, config: options.siteMediaConfig });
  const siteMediaPersist = (options.siteMediaConfig && options.siteMediaBoundaries &&
    typeof options.siteMediaSetField === 'function')
    ? createMediaPersist({
      get, find, add, update, transaction, now, at, nextId, hash, check, AppError,
      projectAccess: mediaAccess.projectAccess,
      assertWriteAdmission: mediaAccess.assertWriteAdmission, assertTrialAsset: mediaAccess.assertTrialAsset,
      assertSingleDemolitionAsset: mediaAccess.assertSingleDemolitionAsset,
      setField: options.siteMediaSetField,
      config: options.siteMediaConfig,
      boundaries: options.siteMediaBoundaries
    })
    : null;
  const siteRecordDeps = {
    get, find, findPage, add, update, transaction, now, at, nextId, audit, AppError, check, hash, projectScope,
    ...(release ? { historyQuery: { anyOf: clauses => db.command.or(clauses),
      lessThan: value => db.command.lt(value), lessOrEqual: value => db.command.lte(value) } } : {}),
    storage: options.storage || null, projectAccess: readProjectAccess, envId: options.envId || '',
    mediaPersist: siteMediaPersist, setField: options.siteMediaSetField || null,
    mediaConfig: options.siteMediaConfig, mediaBoundaries: options.siteMediaBoundaries,
    issueCorrectionUpload: options.issueCorrectionUpload
  };
  const siteRecordService = createSiteRecordService(siteRecordDeps);
  const pilotRecordConfig = pilotRecordWindow(options.siteMediaConfig) ? options.siteMediaConfig : null;
  const pilotRecordAccess = (pid, actor, source) => pilotAccess(pid, actor, pilotRecordConfig.pilotAdmission, source);
  const pilotRecords = pilotRecordConfig ? createSiteRecordService({ ...siteRecordDeps,
    projectAccess: pilotRecordAccess, pilotRecordConfig, postPilotPhoto: options.postPilotPhoto }) : null;
  // R5：问题模块专用「整字段赋值」命令。真实 wx-server-sdk@3.0.1 的
  // db.command.set(value) 生成 UpdateCommand('set',[value])，由 UpdateSerializer 编码成
  // {$set:{字段:值}}；而普通 JS 对象会被 flatten 成「字段.子字段」路径（真实日志：
  // Cannot create field 'basis' in element {explanation: null}）。事务内 doc().update
  // 走同一 serializer，故本能力可直接在原事务内使用。
  // 只注入给 issue-service：不改通用 update，不改身份/成员/施工/现场记录的写语义。
  // 运行时 SDK 未提供 command.set 且未显式注入时置 null，问题写动作一律拒绝，
  // 绝不静默退回普通对象更新。
  const issueSetField = typeof options.issueSetField === 'function'
    ? options.issueSetField
    : commandSet;
  // 问题登记与检查确认 MVP：只注入既有数据库/审计/管理员边界；不改动身份、成员、施工与现场记录。
  const issueService = createIssueService({
    get, find, findPage, lessThan: value => db.command.lt(value), anyOf: clauses => db.command.or(clauses),
    add, update, transaction, at, nextId, audit, AppError, check, hash,
    projectAccess: readProjectAccess, requireAdmin, setField: issueSetField, projectScope,
    storage: options.storage || null, envId: options.envId || '', now,
    mediaConfig: options.siteMediaConfig, explanationTrial: options.explanationTrial,
    demolitionTrialContext: options.demolitionTrialContext
  });
  const { ownerTaskRows: materialOwnerTasks, ...materials } = createMaterialService({ get, add, update, transaction, findPage, audit, at, now, check, hash,
    setField: issueSetField, readProjectAccess: currentAccess, assertMediaAdmission: mediaAccess.assertWriteAdmission, storage: options.storage });
  const extras = createExtraWorkService({ get, add, update, transaction, findPage, audit, at, now, check, hash,
    setField: issueSetField, readProjectAccess: currentAccess, assertMediaAdmission: mediaAccess.assertWriteAdmission, storage: options.storage,
    listSchedules: (projectId, filters) => scheduleService.listSchedules(projectId, filters) });
  const designs = createDesignService({ get, add, update, transaction, findPage, audit, at, hash, check,
    setField: issueSetField, readProjectAccess });
  const warranty = createWarrantyService({ get, add, update, transaction, findPage, audit, at, now, hash, check,
    setField: issueSetField, readProjectAccess, assertMediaAdmission: mediaAccess.assertWriteAdmission, storage: options.storage,
    mediaConfig: options.siteMediaConfig, mediaBoundaries: options.siteMediaBoundaries,
    issueWarrantyUpload: options.issueWarrantyUpload });
  // T4 统一维护守卫：成员写入口（批准加入/指定管家/移出）遵循同一维护策略，
  // 并在同一事务内真实递增 scheduleEpoch，与维护切换形成写冲突。
  // projects 字段缺失视为未就绪；修复未完成不得 ready 由部署准备流程保证。
  function assertScheduleWritableInTx(project) {
    if (!project) throw new AppError('NO_ACCESS', '项目不可用。');
    if (project.scheduleWriteMode !== 'ready') {
      throw new AppError('PROJECT_NOT_WRITABLE', '项目当前处于维护或未就绪状态，暂不能变更成员，请联系管理员。');
    }
    if (!Number.isInteger(project.scheduleSchemaVersion) || project.scheduleSchemaVersion < 1) {
      throw new AppError('PROJECT_NOT_WRITABLE', '项目尚未完成施工安排结构准备，请联系管理员。');
    }
    if (!Number.isInteger(project.scheduleEpoch) || project.scheduleEpoch < 0) {
      throw new AppError('PROJECT_NOT_WRITABLE', '项目并发版本缺失或不合法，请联系管理员。');
    }
  }
  // 维护策略校验 + 项目冲突写（真实递增 epoch）
  async function guardAndBumpEpoch(tx, projectId, checkProject = assertScheduleWritableInTx) {
    const project = await get('projects', projectId, tx);
    checkProject(project);
    await update('projects', projectId, {
      scheduleEpoch: project.scheduleEpoch + 1,
      version: (project.version || 0) + 1
    }, tx);
    return project;
  }

  async function audit(tx, actor, actorRole, action, projectId, subjectUserId, before, after) {
    await add('audit_events', { _id: nextId('a'), projectId, actorUserId: actor._id,
      actorRole, action, subjectUserId: subjectUserId || null, before: before || null,
      after: after || null, createdAt: at() }, tx);
  }
  async function identity(wxContext) {
    check(wxContext && wxContext.APPID === APPID && typeof wxContext.OPENID === 'string' && wxContext.OPENID.length > 0,
      'IDENTITY_UNAVAILABLE', '无法确认当前小程序微信身份，请重新进入。');
    const userId = `u_${hash(`${APPID}:${wxContext.OPENID}`).slice(0, 40)}`;
    let user = await get('users', userId);
    if (!user) {
      try {
        await transaction(async tx => {
          check(!(await get('users', userId, tx)), 'ALREADY_EXISTS', '账号已登记。');
          await add('users', { _id: userId, openid: wxContext.OPENID, status: 'active',
            createdAt: at(), updatedAt: at() }, tx);
          await audit(tx, { _id: userId }, '本人普通账号', 'registerIdentity', null, userId,
            null, { status: 'active' });
        });
      } catch (error) {
        user = await get('users', userId);
        if (!user) throw error;
      }
      user = user || await get('users', userId);
    }
    check(user && user.openid === wxContext.OPENID && user.status === 'active',
      'IDENTITY_DISABLED', '当前微信账号无法使用此功能。');
    const admin = await get('app_admins', 'primary');
    return { user, isAdmin: !!(admin && admin.status === 'active' && admin.userId === userId) };
  }
  // 只读核对已登记身份：不创建账号、不写审计、不进入任何事务写。
  // 纯只读入口可复用已登记身份，沿用原有身份入口的登记行为。
  async function registeredActor(wxContext) {
    check(wxContext && wxContext.APPID === APPID && typeof wxContext.OPENID === 'string' &&
      wxContext.OPENID.length > 0, 'IDENTITY_UNAVAILABLE', '无法确认当前小程序微信身份，请重新进入。');
    const userId = `u_${hash(`${APPID}:${wxContext.OPENID}`).slice(0, 40)}`;
    const user = await get('users', userId);
    check(user && user.openid === wxContext.OPENID && user.status === 'active',
      'IDENTITY_UNAVAILABLE', '当前微信账号尚未登记或已停用，请先完成身份登记。');
    const admin = await get('app_admins', 'primary');
    return { user, isAdmin: !!(admin && admin.status === 'active' && admin.userId === userId) };
  }
  async function projectAccess(projectId, actor, source = db, includeCompleted = false) {
    check(typeof projectId === 'string' && projectId.length < 100, 'BAD_INPUT', '项目编号无效。');
    const project = await get('projects', projectId, source);
    check((projectScope(project) || (release && includeCompleted && releaseMode(config, project))) &&
      (project.status === 'active' || includeCompleted && project.status === 'completed'),
      'NO_ACCESS', '无法访问此项目。');
    if (release) {
      await checkPilotIdentity(actor, source);
      if (actor.isAdmin) await requireAdmin(actor.user._id, source);
    }
    const memberId = `m_${hash(`${projectId}:${actor.user._id}`).slice(0, 40)}`;
    const member = await get('project_members', memberId, source);
    if (release && project.scope === 'pilot') check(member?.status === 'active',
      'NO_ACCESS', '仅原项目在册成员可回看。');
    if (release && member) check(member.projectId === projectId && member.userId === actor.user._id &&
      Array.isArray(member.roles) && Array.isArray(member.trades), 'NO_ACCESS', '无法核实成员身份。');
    check(actor.isAdmin || (member && member.status === 'active'), 'NO_ACCESS', '当前微信账号不是该项目成员。');
    return { project, member };
  }
  function readProjectAccess(projectId, actor, source) {
    return projectAccess(projectId, actor, source, true);
  }
  async function currentAccess(projectId, actor, source = db) {
    await checkPilotIdentity(actor, source);
    const admin = await get('app_admins', 'primary', source);
    const isAdmin = admin?.status === 'active' && admin.userId === actor.user._id;
    check(isAdmin === !!actor.isAdmin, 'NO_ACCESS', '账号权限已变化，请重新读取。');
    return readProjectAccess(projectId, actor, source);
  }
  async function managerAccess(projectId, actor, source = db) {
    const access = await projectAccess(projectId, actor, source);
    check(access.member && access.member.status === 'active' && access.member.roles.includes('管家'),
      'NO_ACCESS', '仅项目管家可管理成员。');
    return access;
  }
  async function requireAdmin(userId, source = db) {
    const admin = await get('app_admins', 'primary', source);
    check(admin && admin.status === 'active' && admin.userId === userId,
      'NO_ACCESS', '仅负责人可执行此操作。');
    return admin;
  }
  function assertPilotProject(project, pilot) {
    check(project?._id === pilot.projectId && project.scope === 'pilot' && project.ownerUserId === pilot.ownerUserId &&
      project.status === 'active', 'NO_ACCESS', '无法访问本批试点项目。');
  }
  function assertPilotAdmission(project, pilot) {
    assertPilotProject(project, pilot);
    check(project.scheduleWriteMode === 'maintenance' && project.issueWriteMode === 'maintenance' &&
      project.stageAcceptanceWriteMode === 'maintenance' && project.siteRecordWriteMode === 'maintenance' &&
      Number.isSafeInteger(project.scheduleEpoch) &&
      project.scheduleEpoch >= 0, 'PROJECT_NOT_WRITABLE', '试点成员准入状态待核对。');
  }
  async function checkPilotIdentity(actor, source) {
    const current = await get('users', actor.user._id, source);
    check(current?.status === 'active' && current.openid === actor.user.openid, 'NO_ACCESS', '当前账号资格已变化。');
  }
  async function pilotAccess(projectId, actor, pilot, source = db) {
    check(projectId === pilot.projectId, 'NO_ACCESS', '无法访问本批试点项目。');
    await checkPilotIdentity(actor, source);
    const project = await get('projects', projectId, source);
    const member = await pilotProjectMember(project, actor, pilot, source);
    return { project, member };
  }
  async function pilotProjectMember(project, actor, pilot, source = db) {
    assertPilotProject(project, pilot);
    const projectId = project._id;
    const member = await get('project_members', 'm_' + hash(projectId + ':' + actor.user._id).slice(0, 40), source);
    check(member?.projectId === projectId && member.userId === actor.user._id && member.status === 'active' &&
      Array.isArray(member.roles) && Array.isArray(member.trades), 'NO_ACCESS', '当前微信账号不是该试点项目在册成员。');
    return member;
  }
  async function createPilotProject(event, actor, pilot) {
    const userId = actor.user._id, projectId = pilot.projectId;
    check(userId === pilot.ownerUserId && actor.isAdmin, 'NO_ACCESS', '仅本批获授权负责人可建档。');
    const name = safeText(event.name, 60);
    check(name, 'BAD_INPUT', '请输入不超过 60 字的项目名称。');
    const readSaved = async source => {
      await checkPilotIdentity(actor, source);
      const admin = await requireAdmin(userId, source);
      const project = await get('projects', projectId, source);
      if (!project) return { admin };
      const { member } = await pilotAccess(projectId, actor, pilot, source);
      check(member.roles.includes('负责人'), 'NO_ACCESS', '无法核实试点负责人关系。');
      return { project };
    };
    try {
      return await transaction(async tx => {
        const { admin, project } = await readSaved(tx);
        if (project) return { projectId, name: project.name, reused: true };
        await createProject(tx, actor, projectId, name, admin, pilot);
        return { projectId, name, reused: false };
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      const { project } = await readSaved(db);
      if (project) return { projectId, name: project.name, reused: true };
      throw error;
    }
  }
  async function createProject(tx, actor, projectId, name, admin, pilot) {
    const preparation = !pilot && projectPreparation.forProjectName(name);
    if (preparation) {
      const field = preparation.creationEpochField;
      const epoch = admin[field] ?? 0;
      check(Number.isSafeInteger(epoch) && epoch >= 0 && epoch < Number.MAX_SAFE_INTEGER,
        'GROUTING_PREP_UNVERIFIED', '本批项目建项状态待核对。');
      await update('app_admins', 'primary', { [field]: epoch + 1 }, tx);
    }
    await insertProjectRecords(tx, actor, projectId, name, pilot, { add, at, audit, hash, schemaVersion: SCHEDULE_SCHEMA_VERSION });
  }
  async function codeUser(number, binding = TEST_BINDING) {
    check(typeof number === 'string' && /^\d{10}$/.test(number), 'BAD_INPUT', '请输入十位身份绑定编号。');
    const matches = await find('users', { [binding.hash]: hash(`${binding.prefix}:${number}`) });
    check(matches.length === 1 && matches[0].status === 'active' &&
      Date.parse(matches[0][binding.expiry] || '') > now().getTime(), 'CODE_INVALID', '绑定编号无效或已过期，请本人重新获取。');
    return matches[0];
  }
  function invitationIsUnexpired(invitation, time = now().getTime()) {
    return Date.parse(invitation.expiresAt) > time;
  }
  async function verifyCodeForUser(number, userId, tx, binding = TEST_BINDING) {
    check(typeof number === 'string' && /^\d{10}$/.test(number),
      'BAD_INPUT', '请输入十位身份绑定编号。');
    const user = await get('users', userId, tx);
    check(user && user.status === 'active' &&
      user[binding.hash] === hash(`${binding.prefix}:${number}`) &&
      Date.parse(user[binding.expiry] || '') > now().getTime(),
    'CODE_INVALID', '绑定编号与当前微信账号不一致或已过期。');
    return user;
  }
  async function listPrimaryOwnerHomeTasks(event, actor) {
    const { projectId, kind, beforeId } = event;
    check(['rectification', 'stage', 'material'].includes(kind) && (beforeId === undefined || kind === 'rectification'),
      'BAD_INPUT', '待办分类或分页参数无效。');
    const actorUserId = actor.user._id;
    async function currentOwner() {
      try {
        const access = await currentAccess(projectId, actor);
        return access.project.status === 'active' && issueService.confirmRole(access.member, access.project, actorUserId) ? access : null;
      } catch (error) {
        if (error.code !== 'NO_ACCESS') throw error;
        return null;
      }
    }
    const base = { projectId, actorUserId, kind, owner: false, tasks: [], nextBeforeId: null };
    const first = await currentOwner();
    if (!first) return base;
    let tasks = [], nextBeforeId = null;
    try {
      if (kind === 'rectification' && issueService.writableState(first.project).allowed && issueSetField) {
        ({ tasks, nextBeforeId } = await issueService.listOwnerTasks(event, actor));
      } else if (kind === 'material') {
        tasks = await materialOwnerTasks(first.project, first.member, actor);
      }
    } catch (error) {
      if (!['NOT_CURRENT_PRIMARY_OWNER', 'NO_ACCESS'].includes(error.code) || await currentOwner()) throw error;
      return base;
    }
    const current = await currentOwner();
    if (!current || first.member?.version !== current.member?.version) return base;
    if (kind === 'stage' && issueService.writableState(current.project).allowed) {
      tasks = require('./stage-service').ownerReviewTasks(current.project, current.member, actorUserId);
    } else if ((kind === 'rectification' && !issueService.writableState(current.project).allowed) ||
        (kind === 'material' && current.project.scheduleWriteMode !== 'ready')) {
      tasks = [];
      nextBeforeId = null;
    }
    return { ...base, owner: true, projectName: current.project.name, tasks, nextBeforeId };
  }
  async function executeMembership(event, actor, pilot) {
    const userId = actor.user._id;
    const binding = release ? RELEASE_BINDING : pilot ? PILOT_BINDING : TEST_BINDING;
    const clearBinding = { [binding.hash]: null, [binding.expiry]: null, updatedAt: at() };
    const assertAdmission = pilot ? project => assertPilotAdmission(project, pilot) : undefined;
    const readMemberProject = (projectId, source) => pilot
      ? pilotAccess(projectId, actor, pilot, source) : readProjectAccess(projectId, actor, source);
    const activeProject = (projectId, source) => pilot
      ? pilotAccess(projectId, actor, pilot, source) : projectAccess(projectId, actor, source);
    const assigning = release && event.role === '管家' &&
      ['createInvitation', 'listInvitations', 'approveInvitation'].includes(event.action);
    const managedProject = async (projectId, source) => {
      if (assigning) {
        const access = await activeProject(projectId, source);
        check(actor.isAdmin && access.project.ownerUserId === userId && access.project.managerUserId === null,
          'NO_ACCESS', '仅负责人可首次指定管家。');
        return access;
      }
      if (!pilot) return managerAccess(projectId, actor, source);
      const access = await activeProject(projectId, source);
      check(access.member.roles.includes('管家'), 'NO_ACCESS', '仅项目管家可管理成员。');
      if (source) assertAdmission(access.project);
      return access;
    };
    const checkInvitationProject = (project, projectId) => {
      if (pilot) {
        check(projectId === pilot.projectId, 'NO_ACCESS', '邀请码不属于本批试点项目。');
        assertAdmission(project);
      } else check(projectScope(project) && project.status === 'active' &&
        (!release || project.scheduleWriteMode === 'ready'), 'NO_ACCESS', '项目不可用。');
    };
    const memberProject = (project, member) => pilot
      ? { ...publicProject(project, member.roles), trades: member.trades }
      : publicProject(project, actor.isAdmin ? ['负责人'] : member.roles);
    switch (event.action) {
      case 'identify': return { userId, isAdmin: actor.isAdmin };
      case 'requestBindingNumber': {
        const number = bindingNumber();
        check(/^\d{10}$/.test(number), 'SERVER_ERROR', '绑定编号生成失败。');
        const expiresAt = new Date(now().getTime() + 24 * 60 * 60 * 1000).toISOString();
        await transaction(async tx => {
          if (pilot || release) await checkPilotIdentity(actor, tx);
          await update('users', userId, { [binding.hash]: hash(`${binding.prefix}:${number}`),
            [binding.expiry]: expiresAt, updatedAt: at() }, tx);
          await audit(tx, actor.user, actor.isAdmin ? '负责人' : '本人普通账号',
            'requestBindingNumber', null, userId, null, { expiresAt });
        });
        return { bindingNumber: number, expiresAt };
      }
      case 'listMyProjects': {
        if (pilot) {
          const mayCreate = !singleDemolitionDeclared(options.siteMediaConfig) && actor.isAdmin && userId === pilot.ownerUserId;
          const project = await get('projects', pilot.projectId);
          if (!project) return { projects: [], ...(mayCreate ? { creationStatus: 'available' } : {}) };
          try {
            const member = await pilotProjectMember(project, actor, pilot);
            return { projects: [memberProject(project, member)] };
          } catch (error) {
            if (error.code === 'NO_ACCESS') return { projects: [], ...(mayCreate ? { creationStatus: 'check_config' } : {}) };
            throw error;
          }
        }
        const memberships = actor.isAdmin ? [] : await find('project_members', { userId, status: 'active' });
        const projects = actor.isAdmin ? (await Promise.all(['active', 'completed'].map(status =>
          find('projects', { scope: 'identity-test', status })))).flat() :
          (await Promise.all(memberships.map(item => get('projects', item.projectId)))).filter(Boolean);
        return { projects: projects.filter(item => item.scope === 'identity-test' && ['active', 'completed'].includes(item.status))
          .map(item => publicProject(item, actor.isAdmin ? ['负责人'] : (memberships.find(m => m.projectId === item._id) || { roles: [] }).roles)) };
      }
      case 'createProject': {
        if (pilot) return createPilotProject(event, actor, pilot);
        check(actor.isAdmin, 'NO_ACCESS', '仅负责人可创建测试项目。');
        const name = safeText(event.name, 60);
        check(name && name.startsWith('虚构测试'), 'BAD_INPUT', '测试项目名称须以“虚构测试”开头，不能录入真实客户资料。');
        const projectId = nextId('p');
        await transaction(async tx => {
          const admin = await requireAdmin(userId, tx);
          await createProject(tx, actor, projectId, name, admin);
        });
        return { projectId };
      }
      case 'assignManager': {
        check(actor.isAdmin, 'NO_ACCESS', '仅负责人可指定管家。');
        const { project } = await activeProject(event.projectId);
        check(!pilot || (pilot.ownerUserId === userId && !project.pilotManagerUserId), 'NO_ACCESS', '仅本批负责人可首次指定管家。');
        const target = await codeUser(event.bindingNumber, binding);
        check(target._id !== userId, 'BAD_INPUT', '负责人不能用此入口给自己指定管家。');
        const memberId = `m_${hash(`${project._id}:${target._id}`).slice(0, 40)}`;
        await transaction(async tx => {
          await requireAdmin(userId, tx);
          if (pilot) {
            const { project: currentProject, member } = await activeProject(project._id, tx);
            check(member.roles.includes('负责人') && !currentProject.pilotManagerUserId,
              'NO_ACCESS', '试点负责人资格或管家状态已变化。');
          }
          // T4：维护策略与项目写冲突（真实递增 epoch），维护期间不得指定管家
          await guardAndBumpEpoch(tx, project._id, assertAdmission);
          await verifyCodeForUser(event.bindingNumber, target._id, tx, binding);
          const current = await get('project_members', memberId, tx);
          const roles = [...new Set([...(current && current.status === 'active' ? current.roles : []), '管家'])];
          // 重新加入/变更角色时保留既有 taskDirGeneration 与目录，不重置
          if (current) await update('project_members', memberId, { roles, status: 'active',
            joinedAt: current.joinedAt || at(), leftAt: null, version: (current.version || 0) + 1 }, tx);
          else await add('project_members', { _id: memberId, projectId: project._id, userId: target._id,
            roles, trades: [], status: 'active', joinedAt: at(), version: 1,
            // 新成员：锚点代际 0，等待首次安排初始化
            taskDirSchemaVersion: SCHEDULE_SCHEMA_VERSION, taskDirGeneration: 0 }, tx);
          if (pilot) await update('projects', project._id, { pilotManagerUserId: target._id }, tx);
          await update('users', target._id, clearBinding, tx);
          await audit(tx, actor.user, '负责人', 'assignManager', project._id, target._id,
            current ? { roles: current.roles, status: current.status } : null, { roles, status: 'active' });
        });
        return { projectId: project._id, memberId };
      }
      case 'getMembers': {
        const { project, member } = await readMemberProject(event.projectId);
        const members = await find('project_members', { projectId: project._id, status: 'active' });
        const single = pilot && singleDemolitionDeclared(options.siteMediaConfig);
        const seeStage = pilot && pilotStageWindow(options.siteMediaConfig) &&
          (!single || await singleDemolitionWorker(project, member, userId, options.siteMediaConfig, get));
        const mayRemove = !single && !!(project.status === 'active' && member && member.roles.includes('管家'));
      return { project: memberProject(project, member), ...(seeStage ? {
        stages: (single ? ['拆改'] : ['拆改', '砌墙']).map((name, i) => {
          const prefix = i === 0 ? 'demolition' : 'masonry';
          return { name, version: project[prefix + 'Version'] ?? 0, status: project[prefix + 'Status'] ?? 'working' };
        })
      } : {}), ...(pilot ? { canAssignManager: !single && userId === pilot.ownerUserId &&
          actor.isAdmin && member.roles.includes('负责人') && !project.pilotManagerUserId } : {}),
          members: members.map(item => ({ id: item._id, ...(mayRemove || (release && actor.isAdmin) ? { userId: item.userId } : {}),
            label: `成员 ${item.userId.slice(-6)}`,
            roles: item.roles, trades: item.trades, joinedAt: item.joinedAt })) };
      }
      case 'createInvitation': {
        const { project } = await managedProject(event.projectId);
        check(assigning || ROLES.includes(event.role), 'BAD_INPUT', '请选择可邀请的项目角色。');
        const trades = event.role === '师傅' ? [...new Set(Array.isArray(event.trades) ? event.trades : [])] : [];
        check(event.role !== '师傅' || (trades.length > 0 && trades.every(item => TRADES.includes(item))),
          'BAD_INPUT', '邀请师傅时须指定有效工种。');
        if (pilot) check(['设计师', '主业主', '师傅'].includes(event.role) && trades.every(trade => ['拆改', '泥瓦'].includes(trade)),
          'BAD_INPUT', '本批只开放设计师、主业主及拆改、泥瓦师傅准入。');
        check(event.role !== '主业主' || !project.primaryOwnerUserId, 'OWNER_EXISTS', '项目已有主业主。');
        const code = inviteCode();
        check(/^[A-F0-9]{18}$/.test(code), 'SERVER_ERROR', '邀请码生成失败。');
        const invitationId = nextId('i');
        const expiresAt = new Date(now().getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
        await transaction(async tx => {
          await managedProject(project._id, tx);
          const currentProject = await get('projects', project._id, tx);
          if (release) assertScheduleWritableInTx(currentProject);
          check(event.role !== '主业主' || !currentProject.primaryOwnerUserId,
            'OWNER_EXISTS', '项目已有主业主。');
          await add('invitations', { _id: invitationId, projectId: project._id, role: event.role, ...(release ? { channel: 'release' } : {}),
            trades, tokenHash: hash(`${binding.prefix}:${code}`), status: 'issued', issuedByUserId: userId,
            issuedAt: at(), expiresAt, version: 1 }, tx);
          await audit(tx, actor.user, assigning ? '负责人' : '管家', 'createInvitation', project._id, null, null,
            { invitationId, role: event.role, trades, status: 'issued' });
        });
        return { invitationId, invitationCode: code, expiresAt };
      }
      case 'applyInvitation': {
        const code = typeof event.invitationCode === 'string' ? event.invitationCode.trim().toUpperCase() : '';
        check(/^[A-F0-9]{18}$/.test(code), 'BAD_INPUT', '邀请码格式无效。');
        const matches = await find('invitations', { tokenHash: hash(`${binding.prefix}:${code}`) });
        check(matches.length === 1, 'CODE_INVALID', '邀请不存在。');
        const invitation = matches[0];
        if (release) check(invitation.channel === 'release', 'CODE_INVALID', '请使用正式项目邀请。');
        const project = await get('projects', invitation.projectId);
        checkInvitationProject(project, invitation.projectId);
        if (release) assertScheduleWritableInTx(project);
        check(invitationIsUnexpired(invitation), 'CODE_INVALID', '邀请已过期。');
        check(invitation.status === 'issued' ||
          (invitation.status === 'requested' && invitation.applicantUserId === userId),
        'CODE_INVALID', '邀请已由其他账号申请或已失效。');
        if (invitation.status === 'requested') return { invitationId: invitation._id, status: 'requested' };
        await transaction(async tx => {
          const currentProject = await get('projects', invitation.projectId, tx);
          checkInvitationProject(currentProject, invitation.projectId);
          if (release) assertScheduleWritableInTx(currentProject);
          if (pilot) await checkPilotIdentity(actor, tx);
          const current = await get('invitations', invitation._id, tx);
          check(current && current.projectId === invitation.projectId && current.tokenHash === invitation.tokenHash &&
            current.status === 'issued' && invitationIsUnexpired(current),
            'CODE_INVALID', '邀请已被使用或过期。');
          if (release) {
            check(current.channel === 'release', 'CODE_INVALID', '请使用正式项目邀请。');
            const existing = await get('users', userId, tx);
            if (existing) await checkPilotIdentity(actor, tx);
            else {
              await add('users', { ...actor.user, createdAt: at(), updatedAt: at() }, tx);
              await audit(tx, actor.user, '本人普通账号', 'registerIdentity', null, userId, null, { status: 'active' });
            }
          }
          await update('invitations', invitation._id, { status: 'requested', applicantUserId: userId,
            requestedAt: at(), version: current.version + 1 }, tx);
          await audit(tx, actor.user, '申请人', 'applyInvitation', invitation.projectId, userId,
            { status: current.status }, { status: 'requested' });
        });
        return { invitationId: invitation._id, status: 'requested' };
      }
      case 'listInvitations': {
        const { project } = await managedProject(event.projectId);
        const where = { projectId: project._id, status: 'requested' };
        // 试点邀请保存的是 ISO 时间。有效项排序在前，过期历史不会占满查询页。
        if (release) where.channel = 'release';
        if (assigning) where.role = '管家';
        const invitations = pilot || release ? await findPage('invitations', where, { orderBy: [{ field: 'expiresAt', direction: 'desc' }] })
          : await find('invitations', where);
        const time = pilot || release ? now().getTime() : undefined;
        const pending = pilot || release ? invitations.filter(item => invitationIsUnexpired(item, time)) : invitations;
        return { invitations: pending.filter(item => !release || assigning === (item.role === '管家')).map(item => ({ id: item._id, role: item.role, trades: item.trades,
          applicantLabel: `成员 ${item.applicantUserId.slice(-6)}`, requestedAt: item.requestedAt })) };
      }
      case 'approveInvitation': {
        const { project } = await managedProject(event.projectId);
        check(typeof event.invitationId === 'string', 'BAD_INPUT', '邀请编号无效。');
        await transaction(async tx => {
          await managedProject(project._id, tx);
          // T4：维护策略与项目写冲突（真实递增 epoch），维护期间不得批准成员
          await guardAndBumpEpoch(tx, project._id, assertAdmission);
          const invitation = await get('invitations', event.invitationId, tx);
          check(invitation && (!release || (invitation.channel === 'release' && assigning === (invitation.role === '管家') &&
            (assigning || ROLES.includes(invitation.role)))) && invitation.projectId === project._id && invitation.status === 'requested' &&
            invitationIsUnexpired(invitation), 'CODE_INVALID', '邀请未待核对或已过期。');
          const currentProject = await get('projects', project._id, tx);
          check(currentProject && currentProject.status === 'active', 'NO_ACCESS', '项目不可用。');
          check(invitation.role !== '主业主' || !currentProject.primaryOwnerUserId,
            'OWNER_EXISTS', '项目已有主业主，不能重复授予。');
          const target = await get('users', invitation.applicantUserId, tx);
          check(target && target.status === 'active', 'CODE_INVALID', '申请人账号不可用。');
          check(target._id !== userId, 'NO_ACCESS', '不能批准自己的加入申请。');
          await verifyCodeForUser(event.applicantNumber, target._id, tx, binding);
          const memberId = `m_${hash(`${project._id}:${target._id}`).slice(0, 40)}`;
          const previous = await get('project_members', memberId, tx);
          const roles = [...new Set([...(previous && previous.status === 'active' ? previous.roles : []), invitation.role])];
          const trades = [...new Set([...(previous && previous.status === 'active' ? previous.trades : []), ...invitation.trades])];
          if (previous) await update('project_members', memberId, { roles, trades, status: 'active',
            joinedAt: previous.joinedAt || at(), leftAt: null, version: (previous.version || 0) + 1 }, tx);
          else await add('project_members', { _id: memberId, projectId: project._id, userId: target._id,
            roles, trades, status: 'active', joinedAt: at(), version: 1,
            // 新成员：锚点代际 0
            taskDirSchemaVersion: SCHEDULE_SCHEMA_VERSION, taskDirGeneration: 0 }, tx);
          // 重新加入（previous 存在）时保留既有 taskDirGeneration 与目录，不重置、不清空任务状态
          if (assigning) await update('projects', project._id, { managerUserId: target._id }, tx);
          if (invitation.role === '主业主') await update('projects', project._id,
            { primaryOwnerUserId: target._id, version: currentProject.version + 1 }, tx);
          await update('invitations', invitation._id, { status: 'approved', approvedByUserId: userId,
            approvedAt: at(), version: invitation.version + 1 }, tx);
          await update('users', target._id, clearBinding, tx);
          await audit(tx, actor.user, assigning ? '负责人' : '管家', 'approveInvitation', project._id, target._id,
            previous ? { roles: previous.roles, status: previous.status } : null,
            { roles, trades, status: 'active' });
        });
        return { invitationId: event.invitationId, status: 'approved' };
      }
      case 'removeMember': {
        const { project } = await managedProject(event.projectId);
        check(typeof event.userId === 'string' && event.userId !== userId, 'BAD_INPUT', '不能移出自己。');
        // 事务外有界扫描 + 事务内围栏/epoch 复核；STALE_SCAN 时整体重扫（最多两轮）
        // 与 create/reassign 共享 member_task_guard 围栏和 projects.scheduleEpoch，形成真实写冲突
        const memberId = `m_${hash(`${project._id}:${event.userId}`).slice(0, 40)}`;
        return await scheduleService.runWithScanRounds({
          collect: async () => {
            const snapshot = await scheduleService.collectPreconditions(project._id, [event.userId], assertAdmission);
            const beforeScan = await get('projects', project._id);
            const pendingRectification = await scanRectificationsForRemoval(project._id, event.userId);
            return { ...snapshot, lastAssignment: beforeScan.lastRectificationAssignmentId, pendingRectification };
          },
          run: async (tx, snapshot) => {
            await managedProject(project._id, tx);
            const currentProject = await get('projects', project._id, tx);
            check(currentProject && currentProject.primaryOwnerUserId !== event.userId,
              'NO_ACCESS', '不能通过此入口移出主业主。');
            const current = await get('project_members', memberId, tx);
            check(current && current.status === 'active' &&
              !current.roles.some(role => ['负责人', '管家'].includes(role)),
            'NO_ACCESS', '该成员不能通过此入口移出。');
            check(!Object.values(currentProject.extraWorkAssignments || {}).includes(event.userId),
              'WORKER_HAS_ACTIVE_EXTRAS', '该成员还有未结束的增项，请先处理责任安排。');
            // 维护策略 + 目录围栏 + 项目 epoch 复核；不通过则抛 STALE_SCAN 触发重扫
            await scheduleService.lockDirForRemoval(tx, project._id, event.userId, snapshot, assertAdmission);
            // 仍有 active 安排则拒绝移出
            const snap = snapshot.dirs.get(event.userId);
            if (snap.scanned.length > 0) {
              throw new AppError('WORKER_HAS_ACTIVE_SCHEDULES', '该成员仍有未取消的施工安排，须先改派或取消后才能移出。');
            }
            check(currentProject.lastRectificationAssignmentId === snapshot.lastAssignment,
              'STALE_SCAN', '整改派工已变化，请重新核对。');
            if (snapshot.pendingRectification) {
              throw new AppError('WORKER_HAS_ACTIVE_RECTIFICATIONS',
                '该成员仍有待完成的整改任务，须先改派给其他师傅后才能移出。');
            }
            // 项目 epoch 真实递增，与维护切换形成写冲突
            await update('projects', project._id, {
              scheduleEpoch: (currentProject.scheduleEpoch || 0) + 1,
              version: (currentProject.version || 0) + 1
            }, tx);
            await update('project_members', memberId, { status: 'left', leftAt: at(), version: current.version + 1 }, tx);
            await audit(tx, actor.user, '管家', 'removeMember', project._id, current.userId,
              { roles: current.roles, status: current.status }, { roles: current.roles, status: 'left' });
            return { userId: event.userId, status: 'left' };
          }
        });
      }
    }
  }

  async function execute(event, wxContext) {
    check(event && typeof event.action === 'string', 'BAD_INPUT', '操作名称缺失。');
    check(!event.action.startsWith('release:'), 'ENTRY_DISABLED', '正式项目服务尚未配置。');
    const windowConfig = options.siteMediaConfig;
    const trial = windowConfig?.demolitionTrial;
    const recordDeclared = Object.hasOwn(windowConfig?.pilotAdmission || {}, 'siteRecord');
    const singleStage = singleDemolitionDeclared(windowConfig);
    if (singleStage) check(event.action.startsWith('pilot:'), 'ENTRY_DISABLED', '本窗只开放首笔拆改师傅申请与项目读取。');
    if (recordDeclared) check(event.action.startsWith('pilot:'), 'NO_ACCESS', '本窗只开放试点开工记录与项目读取。');
    if (event.action.startsWith('pilot:')) {
      const pilot = windowConfig?.pilotAdmission;
      const action = event.action.slice('pilot:'.length);
      check(pilot?.enabled === true && typeof pilot.projectId === 'string' && /^p_[a-f0-9]{32}$/.test(pilot.projectId) &&
        typeof pilot.ownerUserId === 'string' && /^u_[a-f0-9]{40}$/.test(pilot.ownerUserId) &&
        options.envId && wxContext?.ENV === options.envId && trial == null && windowConfig.rectificationProjectId == null &&
        windowConfig.rectificationTrial == null && windowConfig.originalReportTrial == null &&
        !options.demolitionTrialContext && !options.explanationTrial, 'ENTRY_DISABLED', '试点成员准入入口未开放。');
      const stageAction = /^(get|prepare|save|receive)(Demolition|Masonry)(Acceptance|Media|Photo)$/.exec(action);
      const stageOperation = stageAction && ({ getAcceptance: 'getDemolitionAcceptance', prepareMedia: 'prepareDemolitionMedia',
        saveAcceptance: 'saveDemolitionAcceptance', getMedia: 'getDemolitionMedia', receivePhoto: 'receiveDemolitionPhoto' })[stageAction[1] + stageAction[3]];
      if (singleStage) {
        check(pilotStageWindow(windowConfig) && windowConfig.envId === options.envId &&
          (['identify', 'listMyProjects', 'getMembers'].includes(action) || (stageOperation && stageAction[2] === 'Demolition')),
        'ENTRY_DISABLED', '本窗只开放首笔拆改师傅申请与项目读取。');
        if (stageOperation && !['getDemolitionAcceptance', 'getDemolitionMedia'].includes(stageOperation)) {
          check(event.operation === 'apply' && event.expectedVersion === 0,
            'ENTRY_DISABLED', '本窗只开放首个版本的拆改师傅申请。');
        }
      }
      const recordActions = { getSiteRecordContext: 'getContext', getTodayTradeReport: 'todayTradeReport',
        prepareSiteMediaUpload: 'prepareUpload', receiveSiteRecordPhoto: 'receivePhoto', publishSiteRecord: 'publish', getSiteRecordReceipt: 'readPublishReceipt', listSiteRecords: 'list',
        getSiteRecord: 'getDetail', getSiteRecordMediaAccess: 'mediaAccess' };
      const recordAction = pilotRecords && Object.hasOwn(recordActions, action) ? recordActions[action] : null;
      if (recordDeclared) check(recordAction || (pilotRecords && action === 'getFirstSchedule') ||
        ['identify', 'listMyProjects', 'getMembers', 'listInvitations'].includes(action),
        'ENTRY_DISABLED', '本窗只开放拆改开工记录与项目读取。');
      check(memberActions.has(action) || (stageOperation && pilotStageWindow(windowConfig)) || recordAction ||
        (pilotRecords && action === 'getFirstSchedule'),
        'ENTRY_DISABLED', '本批试点未开放此操作。');
      check(event.projectId === undefined || event.projectId === pilot.projectId, 'NO_ACCESS', '无法访问本批试点项目。');
      const actor = await (action === 'identify' && !recordDeclared && !singleStage ? identity(wxContext) : registeredActor(wxContext));
      const actorUserId = actor.user._id;
      if (recordAction) {
        check(windowConfig.envId === options.envId && event.projectId === pilot.projectId && event.mode === undefined && event.correctionPending !== true &&
          event.mediaVersion === undefined && event.correctionId === undefined, 'NO_ACCESS', '本窗只开放试点开工记录。');
        check(event.expectedActorUserId === actorUserId ||
          (event.expectedActorUserId === undefined && recordAction !== 'readPublishReceipt'),
        'PILOT_ACCOUNT_CHANGED', '当前账号已变化，请重新核对。');
        if (recordAction === 'prepareUpload') {
          const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig,
            event: { ...event, action } });
          check(!gate, gate?.code, gate?.message);
        }
        return pilotRecords[recordAction](event, actor);
      }
      if (action !== 'identify' && action !== 'listMyProjects' && stageOperation !== 'getDemolitionAcceptance') check(event.expectedActor === actorUserId,
        'PILOT_ACCOUNT_CHANGED', '当前账号已变化，请重新核对。');
      if (pilotRecords && action === 'getFirstSchedule') {
        const { project, member } = await pilotRecordAccess(event.projectId, actor);
        const schedule = project.pilotFirstScheduleId ? await scheduleService.getSchedule(event.projectId, project.pilotFirstScheduleId) : null;
        check(!schedule || schedule.stage === '拆改' && schedule.trade === '拆改', 'NO_ACCESS', '首笔安排归属待核实。');
        let recordEntry = false;
        if (schedule && member.roles.includes('师傅')) {
          try {
            const admitted = await pilotRecordAdmission({ projectId: event.projectId, scheduleId: schedule.id, scheduleVersion: schedule.version },
              actor, undefined, { config: pilotRecordConfig, now, get, check, projectAccess: pilotRecordAccess });
            recordEntry = !await pilotRecords.dailyPhotoPublished(admitted.scope);
          } catch (error) { if (!(error instanceof AppError)) throw error; }
        }
        return { actorUserId, project: { ...publicProject(project, member.roles), trades: member.trades },
          schedule, canCreate: false, workers: [], recordEntry, recordReadable: true };
      }
      if (stageOperation) {
        if (['prepareDemolitionMedia', 'receiveDemolitionPhoto'].includes(stageOperation)) {
          const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig,
            event: { action: 'prepareSiteMediaUpload', declared: { mediaType: 'image' } } });
          check(!gate, gate?.code, gate?.message);
          check(windowConfig.envId === options.envId, 'ENTRY_DISABLED', '试点验收影像与当前环境不一致。');
        }
        const stage = stageAction[2] === 'Masonry' ? '砌墙' : '拆改';
        const service = require('./stage-service').createStageService({ db, get, add, update, transaction, at, check, hash,
          audit, projectAccess: (pid, who, tx) => pilotAccess(pid, who, pilot, tx), issueService, config: windowConfig,
          storage: options.storage, now, pilot: true, postPilotPhoto: options.postPilotPhoto,
          pilotPhotoBoundaries: options.siteMediaBoundaries }, stage);
        return { ...await service({ ...event, action: stageOperation }, actor), stage };
      }
      const result = await executeMembership({ ...event, action }, actor, pilot);
      return { ...result, actorUserId, isAdmin: actor.isAdmin && actorUserId === pilot.ownerUserId };
    }
    const preparation = projectPreparation.forAction(event.action);
    if (preparation) {
      const config = windowConfig?.[preparation.configKey];
      check(projectPreparation.validConfig(config) && options.envId && wxContext?.ENV === options.envId &&
        trial == null && windowConfig.rectificationProjectId == null && windowConfig.rectificationTrial == null &&
        windowConfig.originalReportTrial == null && !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '本批成员准备窗口未开放。');
      const actor = await registeredActor(wxContext);
      return projectPreparation.createPreparation({ db, config, profile: preparation, get, update, transaction, check, hash, audit,
        createProject, requireAdmin, projectAccess, issueService, scheduleService })(event, actor);
    }
    if (['exportProjectArchive','verifyProjectArchive','readArchivePart'].includes(event.action)) {
      const archiveRuntime=release ? (config.release?.archive?.enabled===true && typeof options.readArchiveMedia==='function' &&
        {readMedia:options.readArchiveMedia,writer:require('./release-archive').writer}) : options.projectArchive;
      check(archiveRuntime && trial == null && windowConfig?.rectificationProjectId == null &&
        windowConfig?.rectificationTrial == null && windowConfig?.originalReportTrial == null &&
        !options.demolitionTrialContext && !options.explanationTrial, 'ENTRY_DISABLED', '本地档案导出未开启。');
      const authorize = async () => {
        const actor = await registeredActor(wxContext);
        const { project,member } = await readProjectAccess(event.projectId, actor);
        check((!release || (member?.status==='active' && member.roles.includes('负责人'))) &&
          actor.isAdmin && project.ownerUserId === actor.user._id && event.expectedActor === actor.user._id &&
          (release ? project.scope==='production' && project.status==='completed' && project.aftercareWriteMode==='ready' &&
            projectScope(project) && require('./release-archive').tier(project.completedAt,now()) :
            archiveRuntime.allowedProjectIds?.includes(project._id)),
        'NO_ACCESS', '仅本项目负责人可导出档案。');
        return { actor, project };
      };
      if (event.action !== 'exportProjectArchive') {
        const { actor, project } = await authorize();
        check(/^archive_[a-zA-Z0-9_-]+$/.test(event.archiveId), 'BAD_INPUT', '档案编号无效。');
        const item = await get('project_archive_exports', event.archiveId);
        check(item?.projectId === project._id && item.actorUserId === actor.user._id &&
          item.archiveId === event.archiveId, 'NO_ACCESS', '无法核实本次档案归属。');
        const { projectId, actorUserId, archiveId, filename, bytes, sha256 } = item;
        if (release) {
          check(Date.parse(item.expiresAt)>now().getTime() && Array.isArray(item.parts),
            'ARCHIVE_EXPIRED','档案下载已过期，请重新生成。');
          if (event.action==='readArchivePart') {
            const i=event.index;
            check(Number.isSafeInteger(i) && i>=0 && i<item.parts.length,'BAD_INPUT','档案分段编号无效。');
            const part=await get('project_archive_parts',archiveId+'_'+i);
            check(part?.archiveId===archiveId && part.projectId===projectId && part.actorUserId===actorUserId &&
              part.index===i && part.expiresAt===item.expiresAt && typeof part.base64==='string' &&
              hash(Buffer.from(part.base64,'base64'))===item.parts[i],'ARCHIVE_FILE_UNAVAILABLE','档案分段缺失或损坏。');
            return {archiveId,index:i,base64:part.base64};
          }
          return {projectId,actorUserId,archiveId,filename,bytes,sha256,parts:item.parts,expiresAt:item.expiresAt};
        }
        return { projectId, actorUserId, archiveId, filename, bytes, sha256 };
      }
      return exportProjectArchive({ authorize, db, get, add, nextId, at, check, hash,
        runtime: archiveRuntime });
    }
    if (event.action === 'listPrimaryOwnerHomeTasks' || event.action === 'listIssueRoleHomeTasks') {
      check(trial == null && windowConfig?.rectificationProjectId == null && windowConfig?.rectificationTrial == null &&
        windowConfig?.originalReportTrial == null && !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '专项核验窗口未开放普通首页待办。');
      const reader = await registeredActor(wxContext);
      return event.action === 'listIssueRoleHomeTasks' ? issueService.listRoleHomeTasks(event, reader)
        : listPrimaryOwnerHomeTasks(event, reader);
    }
    const decision = ownerDecisionTrial(trial);
    const masonryWindow = trial?.route === 'masonryRead' || trial?.route === 'masonryDecision';
    const woodDecision = trial?.route === 'carpentryDecision';
    const woodWindow = trial?.route === 'carpentryResume' || woodDecision;
    const tilingResume = trial?.route === 'tilingResume';
    const utilitiesResume = trial?.route === 'utilitiesResume';
    const utilitiesDecision = trial?.route === 'utilitiesDecision';
    const utilitiesWindow = trial?.route === 'utilitiesRead' || utilitiesResume || utilitiesDecision;
    const tiling = ['getTilingAcceptance', 'prepareTilingMedia', 'saveTilingAcceptance', 'getTilingMedia', 'stopTilingOwnerReview', 'uploadTilingPhoto'].includes(event.action);
    if (event.action === 'uploadTilingPhoto') check(isTilingRecovery(trial), 'ENTRY_DISABLED', '铺贴原笔上传未开放。');
    const carpentry = ['getCarpentryAcceptance', 'prepareCarpentryMedia', 'saveCarpentryAcceptance', 'getCarpentryMedia', 'uploadCarpentryPhoto', 'stopCarpentryOwnerReview'].includes(event.action);
    const threePerson = threePersonTrial(trial);
    const trialPrefix = threePerson?.api.toLowerCase();
    const stopStage = { stopPaintingOwnerReview: '油漆施工', stopGroutingOwnerReview: '美缝',
      stopInstallationOwnerReview: '安装与收口', stopCleaningOwnerReview: '保洁' };
    if (Object.hasOwn(stopStage, event.action)) check(threePerson?.stage === stopStage[event.action],
      'ENTRY_DISABLED', '验收收尾仅在本批开放。');
    const painting = ['getPaintingAcceptance', 'preparePaintingMedia', 'savePaintingAcceptance', 'getPaintingMedia', 'stopPaintingOwnerReview'].includes(event.action);
    const grouting = ['getGroutingAcceptance', 'prepareGroutingMedia', 'saveGroutingAcceptance', 'getGroutingMedia', 'stopGroutingOwnerReview'].includes(event.action);
    const installation = ['getInstallationAcceptance', 'prepareInstallationMedia', 'saveInstallationAcceptance', 'getInstallationMedia', 'stopInstallationOwnerReview'].includes(event.action);
    const cleaning = ['getCleaningAcceptance', 'prepareCleaningMedia', 'saveCleaningAcceptance', 'getCleaningMedia', 'stopCleaningOwnerReview'].includes(event.action);
    const trialStageAction = threePerson && { Painting: painting, Grouting: grouting, Installation: installation, Cleaning: cleaning }[threePerson.api];
    const completion = ['getCompletionAcceptance', 'prepareCompletionMedia', 'saveCompletionAcceptance', 'getCompletionMedia'].includes(event.action);
    const masonry = ['getMasonryAcceptance', 'prepareMasonryMedia', 'saveMasonryAcceptance', 'getMasonryMedia', 'stopMasonryOwnerReview'].includes(event.action);
    const utilities = ['getUtilitiesAcceptance', 'prepareUtilitiesMedia', 'saveUtilitiesAcceptance', 'getUtilitiesMedia', 'stopUtilitiesOwnerReview'].includes(event.action);
    if (['uploadCarpentryPhoto', 'stopCarpentryOwnerReview'].includes(event.action)) {
      check(woodWindow, 'ENTRY_DISABLED', '木工取证窗口尚未开放。');
    }
    if (event.action === 'stopTilingOwnerReview') check(tilingResume, 'ENTRY_DISABLED', '铺贴取证收尾入口未开启。');
    if (event.action === 'stopUtilitiesOwnerReview') check(utilitiesResume || utilitiesDecision, 'ENTRY_DISABLED', '水电续验收尾入口未开启。');
    const waterWindow = trial?.route === 'waterproofResume';
    if (event.action === 'stopWaterproofOwnerReview') check(waterWindow, 'ENTRY_DISABLED', '防水续录未开启。');
    const waterproof = ['getWaterproofAcceptance', 'prepareWaterproofMedia', 'saveWaterproofAcceptance', 'getWaterproofMedia', 'stopWaterproofOwnerReview'].includes(event.action);
    if (completion || cleaning || installation || grouting || painting || carpentry || tiling || masonry || utilities || waterproof) {
      check((!trial || trialStageAction || (carpentry && woodWindow) || (tiling && tilingResume) || (masonry && masonryWindow) || (utilities && utilitiesWindow) || (waterproof && waterWindow)) && !options.demolitionTrialContext && !windowConfig?.originalReportTrial &&
        !windowConfig?.rectificationTrial && windowConfig?.rectificationProjectId == null && !options.explanationTrial,
      'ENTRY_DISABLED', '专用核验包未开放该阶段验收。');
    }
    // 续验包只处理已存在的项目、两组原照片和一次主业主决定。
    if (windowConfig?.demolitionTrial?.ownerReviewWindow != null) {
      const stageAction = woodDecision ? 'Carpentry' : utilitiesDecision ? 'Utilities' : masonryWindow ? 'Masonry' : 'Demolition';
      const read = ['getIssueContext', 'listIssues', 'get' + stageAction + 'Acceptance'].includes(event.action) ||
        (!utilitiesDecision && !woodDecision && event.action === 'get' + stageAction + 'Media');
      check((read || event.action === 'stop' + stageAction + 'OwnerReview' ||
        (event.action === 'save' + stageAction + 'Acceptance' && (event.operation === 'accept' || (decision && event.operation === 'reject')))) &&
        options.envId === windowConfig.envId &&
        wxContext?.ENV === options.envId && event.projectId === windowConfig.demolitionTrial.projectId,
      'ENTRY_DISABLED', '本次仅开放原项目的主业主续验。');
    }
    if (threePerson) {
      const identityRead = ['identify', 'listMyProjects'].includes(event.action);
      const platform = windowConfig.platform;
      check(demolitionConfigValid(windowConfig) && windowConfig.envId && windowConfig.bucket &&
        platform?.rulesVerified === true && platform.tempUrlHostVerified === true && platform.imageParamsVerified === true &&
        options.envId === windowConfig.envId && wxContext?.ENV === options.envId &&
        (identityRead ? event.projectId == null : event.projectId === trial.projectId),
      'ENTRY_DISABLED', '当前请求不在本批验收范围。');
      if (!trialStageAction) {
        check(identityRead || event.action === 'listIssues' ||
          (event.action === 'getIssueContext' && event.issueId === undefined), 'ENTRY_DISABLED', '本窗仅开放本批阶段验收。');
        const actor = await registeredActor(wxContext);
        const id = actor.user._id;
        const { project, member } = await projectAccess(trial.projectId, actor);
        check(threePersonActor(trial, member, id), 'NO_ACCESS', '当前账号或工种不在本批验收名单。');
        const nowMs = now().getTime();
        const closing = nowMs >= trial.evidenceWindow.endsAtMs && ['getIssueContext', 'listIssues'].includes(event.action) &&
          threePersonClosure(project, trial, member, id);
        check(closing || threePersonWindowMatches(project, trial, nowMs), 'STAGE_STATE_CONFLICT', '本批验收已到期或项目基线已变化。');
        if (closing) {
          if (event.action === 'listIssues') return { issues: [], pagination: { hasMore: false, nextCursor: 0, limit: 20 } };
          return { project: publicProject(project, member.roles), actorUserId: id, accountLabel: '成员 ' + id.slice(-6),
            roles: member.roles, [trialPrefix + 'TrialBatchId']: trial.batchId, [trialPrefix + 'Entry']: 'close',
            actions: { report: false, review: false, confirm: false }, writable: { allowed: false, reason: '本批业务已到期。' } };
        }
        if (event.action === 'identify') return { userId: id, isAdmin: actor.isAdmin };
        if (event.action === 'listMyProjects') return { projects: [publicProject(project, member.roles)] };
        if (event.action === 'listIssues') return issueService.list(event, actor);
        const ctx = await issueService.getContext(event, actor, false);
        return { ...ctx, demolitionEntry: '', masonryEntry: '', utilitiesEntry: '', waterproofEntry: '', tilingEntry: '',
          carpentryEntry: '', paintingEntry: '', groutingEntry: '', installationEntry: '', cleaningEntry: '', completionEntry: '',
          canViewDemolition: false, canViewManagerTasks: false,
          canViewOwnerTasks: false, canViewMaterials: false, canViewDesigns: false, canViewWarranty: false,
          canViewExtras: false, canViewExtraSchedule: false, originalMediaEnabled: false, stageChoices: [],
          actions: { report: false, review: false, confirm: false }, [trialPrefix + 'TrialBatchId']: trial.batchId,
          [trialPrefix + 'Entry']: project[trialPrefix + 'Status'] === 'returned' ? 'returned' :
            require('./stage-service').stageEntry(project, member, id, true, threePerson.stage) };
      }
    } else if (masonryWindow || utilitiesWindow || woodWindow || tilingResume || waterWindow) {
      const identityRead = ['identify', 'listMyProjects', 'checkTransaction'].includes(event.action);
      check(require('./site-media-access').demolitionConfigValid(windowConfig) && windowConfig.envId && windowConfig.bucket &&
        options.envId === windowConfig.envId && wxContext?.ENV === options.envId &&
        (identityRead ? event.projectId == null : event.projectId === trial.projectId),
      'ENTRY_DISABLED', '当前请求不在本批阶段验收范围。');
      if (!(woodWindow ? carpentry : tilingResume ? tiling : waterWindow ? waterproof : utilitiesWindow ? utilities : masonry)) {
        const actor = await registeredActor(wxContext);
        const id = actor.user._id;
        const { project, member } = await projectAccess(trial.projectId, actor);
        const manager = id === trial.managerUserId && member?.roles.includes('管家');
        const owner = id === trial.ownerUserId && project.primaryOwnerUserId === id && member?.roles.includes('主业主');
        check(member?.status === 'active' && (owner || manager || (!decision && id === trial.workerUserId &&
          member.roles.includes('师傅') && member.trades?.includes(woodWindow ? '木工' : waterWindow ? '防水' : utilitiesWindow ? '水电' : '泥瓦'))), 'NO_ACCESS', '当前账号不在本批验收名单。');
        if (waterWindow) check(require('./site-media-access').waterproofWindowMatches(project, trial, now().getTime()),
          'ENTRY_DISABLED', '防水窗口已到期或项目状态已变化。');
        if (event.action === 'identify') return { userId: id, isAdmin: actor.isAdmin };
        if (event.action === 'listMyProjects') return { projects: [publicProject(project, member.roles)] };
        if (event.action === 'listIssues') return issueService.list(event, actor);
        if (event.action === 'getIssueContext') {
          const ctx = await issueService.getContext(event, actor, false);
          if (waterWindow) {
            ctx.masonryEntry = ''; ctx.utilitiesEntry = '';
            ctx.waterproofEntry = require('./stage-service').stageEntry(project, member, id, true, '防水与闭水试验');
          }
          if (utilitiesWindow || woodWindow || tilingResume) {
            ctx.masonryEntry = '';
            if (!decision) {
              const writeAllowed = woodWindow || utilitiesResume || tilingResume
                ? require('./site-media-access').evidenceWindowOpen(project, trial, now().getTime()) : ctx.writable.allowed;
              const entry = woodWindow ? 'carpentryEntry' : tilingResume ? 'tilingEntry' : 'utilitiesEntry';
              ctx[entry] = require('./stage-service').stageEntry(project, member, id, !owner && writeAllowed, woodWindow ? '木工施工' : tilingResume ? '泥瓦铺贴' : '水电隐蔽工程');
            }
          }
          if (decision) {
            const { stageEntry, ownerReviewOpen } = require('./stage-service');
            const prefix = woodDecision ? 'carpentry' : utilitiesDecision ? 'utilities' : 'masonry';
            ctx[prefix + 'Entry'] = stageEntry(project, member, id, ownerReviewOpen(project, trial, now().getTime(), prefix),
              woodDecision ? '木工施工' : utilitiesDecision ? '水电隐蔽工程' : '砌墙');
          }
          return { ...ctx, canViewDemolition: false, canViewManagerTasks: false, canViewOwnerTasks: false,
            actions: { report: false, review: false, confirm: false }, originalMediaEnabled: false, stageChoices: [] };
        }
        if (woodWindow || tilingResume || utilitiesResume || waterWindow) check(event.action === 'checkTransaction', 'ENTRY_DISABLED', '本次续验仅开放指定阶段操作。');
        check(event.action === 'checkTransaction' || (manager && ['getMembers', 'listInvitations'].includes(event.action)) ||
          (event.mode === 'maintenance' && ((owner && event.action === 'setIssueWriteMode') ||
            (manager && event.action === 'setScheduleWriteMode'))), 'ENTRY_DISABLED', '本次仅供本阶段验收及收尾。');
      }
    } else if (windowConfig?.demolitionTrial != null) {
      const { demolitionConfigValid } = require('./site-media-access');
      const stageAction = ['getDemolitionAcceptance', 'prepareDemolitionMedia', 'saveDemolitionAcceptance', 'getDemolitionMedia',
        'stopDemolitionOwnerReview'].includes(event.action);
      if (!stageAction) {
        const { WRITE_ACTIONS } = require('./site-media-runtime');
        check(!WRITE_ACTIONS.includes(event.action), 'ENTRY_DISABLED', '普通现场媒体入口保持关闭。');
        // 普通登记、身份与历史读取沿用默认关闭包，不继承阶段试件的媒体授权。
        const closed = require('./media-config');
        return createService(db, { ...options, demolitionTrialContext: true, siteMediaConfig: { ...closed, enabled: false,
          demolitionTrial: null, rectificationProjectId: null, rectificationTrial: null, originalReportTrial: null } }).execute(event, wxContext);
      }
      check(demolitionConfigValid(windowConfig) && windowConfig.envId && windowConfig.bucket &&
        options.envId === windowConfig.envId && wxContext?.ENV === options.envId &&
        event.projectId === windowConfig.demolitionTrial.projectId,
      'ENTRY_DISABLED', '本次拆改验收仅对指定环境和项目开放。');
    }
    const windowProjectId = windowConfig && windowConfig.rectificationProjectId;
    const combined = windowConfig?.rectificationTrial;
    if (combined?.sameIssuePhotos !== undefined) {
      check(sameIssueConfigValid(windowConfig) && windowConfig.enabled === true &&
        windowConfig.envId && options.envId === windowConfig.envId && wxContext?.ENV === windowConfig.envId &&
        windowConfig.bucket && windowConfig.tempPrefix && windowConfig.finalPrefix && windowConfig.probeBinarySha256 &&
        Number.isSafeInteger(windowConfig.probeBinaryExpectedSize) && windowConfig.probeBinaryExpectedSize > 0 &&
        windowConfig.platform?.tempUrlHostAllowlist?.length > 0 &&
        windowConfig.platform?.rulesVerified === true && windowConfig.platform?.tempUrlHostVerified === true &&
        windowConfig.platform?.imageParamsVerified === true, 'ENTRY_DISABLED', '同题试件未开放。');
      const home = ['identify', 'listMyProjects'].includes(event.action);
      check(home ? event.projectId === undefined : event.projectId === combined.projectId,
        'NO_ACCESS', '本次只允许指定项目。');
      const actor = await registeredActor(wxContext);
      if (event.action === 'setIssueWriteMode') {
        check(['ready', 'maintenance'].includes(event.mode), 'BAD_INPUT', '仅允许开启或收尾。');
        const originalService = createService(db, { ...options, siteMediaConfig: originalPhaseConfig(windowConfig) });
        return originalService.execute(event, wxContext);
      }
      const { project, member } = await projectAccess(combined.projectId, actor);
      check(trialProjectReady(project, combined), 'ENTRY_DISABLED', '试件当前未就绪。');
      const roles = member?.status === 'active' ? member.roles : [];
      const worker = roles.includes('师傅') && actor.user._id === combined.workerUserId;
      async function historicalActor(version, action, role) {
        if (!roles.includes(role)) return false;
        const rows = await findPage('issue_history', { projectId: project._id,
          issueId: combined.managerEvidenceIssueId, version, action, actorRole: role }, { limit: 2 });
        return rows.length === 1 && rows[0].actorUserId === actor.user._id;
      }
      const manager = await historicalActor(3, 'assignRectification', '管家');
      const owner = project.primaryOwnerUserId === actor.user._id &&
        await historicalActor(5, 'decideRectification', '主业主');
      check(worker || manager || owner, 'NO_ACCESS', '账号不属于本次试件。');
      if (event.action === 'identify') return { userId: actor.user._id, isAdmin: actor.isAdmin };
      if (event.action === 'listMyProjects') return { projects: [publicProject(project, roles)] };
      const { receipt, issue } = await readTrialReport(get, project._id, combined);
      check(receipt ? issue && project.issueEpoch === combined.issueEpoch + issue.version
        : project.issueEpoch === combined.issueEpoch, 'ENTRY_DISABLED', '试件回执、问题或项目代次已变化。');
      const target = issue && issue._id === event.issueId;
      if (owner && target) check(issue.version >= 4, 'NO_ACCESS', '试件尚未提交主业主验收。');
      const originalWrite = event.action === 'reportIssue' ||
        (event.action === 'prepareIssueMediaUpload' && event.mode === 'issueReport');
      if (originalWrite) {
        check(worker && !receipt, 'NO_ACCESS', '本次只登记一笔。');
        return createService(db, { ...options, siteMediaConfig: originalPhaseConfig(windowConfig) }).execute(event, wxContext);
      }
      if (event.action === 'getIssueContext') {
        check(event.issueId === undefined || target, 'NO_ACCESS', '问题不属于本次试件。');
        const context = await issueService.getContext(event, actor, true);
        context.sameIssuePhotos = true;
        context.canViewOwnerTasks = owner;
        context.actions.review = manager;
        context.actions.confirm = owner;
        context.actions.report = worker && !receipt && !event.issueId;
        if (context.actions.report) Object.assign(context, { originalReportTrial: true, originalMediaEnabled: true,
          originalReportClientKey: combined.clientKey, originalReportForm: { title: combined.title,
            location: combined.location, description: combined.description } });
        if (worker && target && issue.version === 3) context.trialRectRequestId = combined.rectRequestId;
        return context;
      }
      if (event.action === 'listIssues') return issueService.list(event, actor, owner ? null : issue);
      if (event.action === 'listMyIssueConfirmations' && owner) return issueService.listOwnerTasks(event, actor, issue);
      if (event.action === 'getIssue' && target) return issueService.getDetail(event, actor);
      if (event.action === 'getMembers' && manager && issue?.version === 2) {
        const m = await get('project_members', 'm_' + hash(project._id + ':' + combined.workerUserId).slice(0, 40));
        check(m?.status === 'active' && m.roles.includes('师傅'), 'NO_ACCESS', '原师傅已不在册。');
        return { project: publicProject(project, roles), members: [{ id: m._id, userId: m.userId,
          label: '成员 ' + m.userId.slice(-6), roles: m.roles, trades: m.trades, joinedAt: m.joinedAt }] };
      }
      if (target && manager && event.action === 'reviewIssue') return issueService.review(event, actor);
      if (target && manager && event.action === 'assignRectification') return issueService.assignRectification(event, actor);
      if (target && worker && event.requestId === combined.rectRequestId) {
        if (event.action === 'prepareIssueMediaUpload' && event.submissionRequestId === combined.rectRequestId &&
            event.declared?.contentType === 'image/jpeg') return issueService.prepareMedia(event, actor);
        if (event.action === 'submitRectification' && event.media?.length === 1) return issueService.submitRectification(event, actor, true);
      }
      if (target && owner && event.action === 'decideRectification') return issueService.decideRectification(event, actor);
      if (target && owner && issue.version === 4 && issue.currentRound === 1 && event.action === 'getIssueMediaAccess') {
        if (event.mode === 'issueReport') {
          const asset = await get('media_assets', issue.originalMedia[0].id);
          check(event.mediaId === asset?._id && originalReportTrialAssetMatches(asset, combined, receipt.ownerOpenid),
            'NO_ACCESS', '原始照片与本次登记不符。');
        } else {
          const row = await get('issue_rectifications', issue._id + ':r1');
          const image = row?.submission?.media?.[0];
          check(event.round === 1 && row?.status === 'submitted' && row.submission.media.length === 1 &&
            image?.id === event.mediaId, 'NO_ACCESS', '整改照片与本轮不符。');
          const asset = await get('media_assets', image.id);
          check(asset?.rectificationTrial === true && asset.status === 'confirmed' && image.fileID === asset.finalFileID &&
            asset.projectId === project._id && asset.issueId === issue._id && asset.ownerUserId === combined.workerUserId &&
            asset.requestId === combined.rectRequestId && asset.recordId === issue._id + ':r1',
            'NO_ACCESS', '整改照片与本轮不符。');
        }
        return issueService.mediaAccess(event, actor);
      }
      throw new AppError('ENTRY_DISABLED', '本次试件没有开放该操作。');
    }
    const originalMediaAction = (event.mode === 'issueReport' &&
      ['prepareIssueMediaUpload', 'getIssueMediaAccess'].includes(event.action)) ||
      (event.action === 'reportIssue' && Array.isArray(event.media) && event.media.length > 0);
    if (originalMediaAction) {
      check(windowProjectId == null && windowConfig?.rectificationTrial == null,
        'ENTRY_DISABLED', '受限整改窗口不接受登记影像。');
      if (event.action !== 'getIssueMediaAccess') {
        check(windowConfig?.enabled === true, 'ENTRY_DISABLED', '问题登记影像写入尚未开放。');
      }
    }
    const rectificationWrite = ['assignRectification', 'submitRectification',
      'decideRectification', 'prepareIssueMediaUpload'].includes(event.action) &&
      !(event.action === 'prepareIssueMediaUpload' && event.mode === 'issueReport');
    const trialAction = trialEnabledFor(windowConfig, event.projectId) &&
      ['reportIssue', 'reviewIssue', 'confirmIssueExplanation'].includes(event.action);
    const scopedRectification = rectificationWrite && windowProjectId !== undefined;
    const trustedWindow = typeof windowProjectId === 'string' && /^p_[A-Za-z0-9_-]{1,98}$/.test(windowProjectId) &&
        event.projectId === windowProjectId && windowConfig.enabled === true &&
        typeof windowConfig.envId === 'string' && Boolean(windowConfig.envId) &&
        options.envId === windowConfig.envId && wxContext?.ENV === windowConfig.envId;
    const platform = windowConfig?.platform || {};
    const lockedDependencies = !!(windowConfig?.bucket && windowConfig.tempPrefix && windowConfig.finalPrefix &&
        windowConfig.probeBinarySha256 && Number.isInteger(windowConfig.probeBinaryExpectedSize) &&
        windowConfig.probeBinaryExpectedSize > 0 &&
        Array.isArray(platform.tempUrlHostAllowlist) && platform.tempUrlHostAllowlist.length > 0);
    const verifiedPlatform = platform.rulesVerified === true && platform.tempUrlHostVerified === true &&
      platform.imageParamsVerified === true;
    const originalTrial = windowConfig?.originalReportTrial;
    if (originalTrial != null) {
      check(originalReportTrialConfigValid(windowConfig) && windowConfig.enabled === true &&
        windowConfig.envId && options.envId === windowConfig.envId && wxContext?.ENV === windowConfig.envId,
      'ENTRY_DISABLED', '本次原始照片试件窗口未开放。');
      const entry = ['identify', 'listMyProjects'].includes(event.action);
      check(entry ? event.projectId === undefined : event.projectId === originalTrial.projectId,
        'NO_ACCESS', '本次只允许访问指定项目。');
      const trialActor = await registeredActor(wxContext);
      if (event.action === 'setIssueWriteMode') return await issueService.setWriteMode(event, trialActor);
      check(lockedDependencies && verifiedPlatform, 'MEDIA_PLATFORM_NOT_VERIFIED', '试件媒体依赖尚未核实。');
      const { project, member } = await projectAccess(originalTrial.projectId, trialActor);
      const roles = member?.status === 'active' && Array.isArray(member.roles) ? member.roles : [];
      const worker = trialActor.user._id === originalTrial.workerUserId && roles.includes('师傅');
      let manager = false;
      if (!worker && roles.includes('管家')) {
        const evidence = await findPage('issue_history', {
          projectId: project._id, issueId: originalTrial.managerEvidenceIssueId, version: 3,
          action: 'assignRectification', actorRole: '管家'
        }, { limit: 2 });
        manager = evidence.length === 1 && evidence[0].actorUserId === trialActor.user._id;
      }
      check(worker || manager, 'NO_ACCESS', '当前账号不属于本次试件。');
      switch (event.action) {
        case 'identify': return { userId: trialActor.user._id, isAdmin: trialActor.isAdmin };
        case 'listMyProjects': return { projects: [publicProject(project, [worker ? '师傅' : '管家'])] };
        case 'getIssueContext': return await issueService.getContext(event, trialActor, true);
        case 'listIssues': return await issueService.list(event, trialActor);
        case 'getIssue': return await issueService.getDetail(event, trialActor);
        case 'getIssueMediaAccess':
          if (manager && event.mode === 'issueReport') return await issueService.mediaAccess(event, trialActor);
          break;
        case 'getIssueRequestResult':
          if (worker && event.requestId === originalTrial.reportRequestId) {
            return await issueService.requestResult(event, trialActor);
          }
          break;
        case 'reportIssue':
          if (worker) return await issueService.report(event, trialActor);
          break;
        case 'prepareIssueMediaUpload':
          if (worker && event.mode === 'issueReport') return await issueService.prepareMedia(event, trialActor);
          break;
      }
      throw new AppError('ENTRY_DISABLED', '该操作未纳入本次试件。');
    }
    if (scopedRectification || trialAction) {
      check(trustedWindow, 'ENTRY_DISABLED', '本项目整改窗口未开放。');
      check(lockedDependencies, 'DEPENDENCY_NOT_LOCKED', '整改照片所需的存储空间和检测依赖未锁定。');
      check(verifiedPlatform, 'MEDIA_PLATFORM_NOT_VERIFIED', '整改照片所需的平台依据尚未核实。');
      if (event.action === 'prepareIssueMediaUpload') {
        check(event.declared && event.declared.mediaType === 'image',
          'BAD_INPUT', '本次整改窗口仅接受照片。');
      }
      if (event.action === 'submitRectification') {
        check(Array.isArray(event.media) && event.media.length === 1,
          'BAD_INPUT', '本次整改窗口需要 1 张照片。');
      }
    }
    if (event.action === 'checkTransaction') {
      check(wxContext && wxContext.APPID === APPID &&
        typeof wxContext.OPENID === 'string' && wxContext.OPENID.length > 0,
      'IDENTITY_UNAVAILABLE', '无法确认当前小程序微信身份，请重新进入。');
      await transaction(async tx => { await get('app_admins', 'primary', tx); });
      return { transactionReady: true };
    }
    // 管家当日工种上报：纯只读动作，只核对已登记身份；不为该动作自动登记账号或写审计。
    // 其余动作的登记、审计与事务写保持原行为。
    if (event.action === 'getTodayTradeReport') {
      const reader = await registeredActor(wxContext);
      await projectAccess(event.projectId, reader);
      return await siteRecordService.todayTradeReport(event, reader);
    }
    if (event.action === 'listIssueRectifications') {
      return await issueService.listRectifications(event, await registeredActor(wxContext));
    }
    if (Object.hasOwn(siteRecordService.correctionActions, event.action)) {
      check(windowConfig?.enabled === true && !trial && windowConfig.rectificationProjectId == null &&
        !windowConfig.rectificationTrial && !windowConfig.originalReportTrial &&
        !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '当前窗口未开放师傅日常记录更正。');
      if (event.action === 'prepareSiteRecordCorrectionMedia') {
        const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig,
          event: { action: 'prepareSiteMediaUpload', declared: event.declared } });
        check(!gate, gate?.code, gate?.message);
        check(windowConfig.envId === options.envId && wxContext?.ENV === options.envId, 'ENTRY_DISABLED', '影像环境不符。');
      }
      const actor = await registeredActor(wxContext);
      check(event.expectedActorUserId === undefined || event.expectedActorUserId === actor.user._id,
        'NO_ACCESS', '页面账号已变化，请重新核对原笔。');
      return siteRecordService.correctionActions[event.action](event, actor);
    }
    if (Object.hasOwn(materials, event.action)) {
      check(!trial && windowConfig?.rectificationProjectId == null && !windowConfig?.rectificationTrial &&
        !windowConfig?.originalReportTrial && !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '专项核验窗口未开放材料业务。');
      if (event.action === 'prepareMaterialMedia') {
        const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig,
          event: { action: 'prepareSiteMediaUpload', declared: event.declared } });
        check(!gate, gate?.code, gate?.message);
        check(windowConfig.envId === options.envId && wxContext?.ENV === options.envId, 'ENTRY_DISABLED', '影像环境不符。');
      }
      return materials[event.action](event, await registeredActor(wxContext));
    }
    if (Object.hasOwn(extras, event.action)) {
      check(!trial && windowConfig?.rectificationProjectId == null && !windowConfig?.rectificationTrial &&
        !windowConfig?.originalReportTrial && !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '专项核验窗口未开放增项业务。');
      if (event.action === 'prepareExtraMedia') {
        const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig,
          event: { action: 'prepareSiteMediaUpload', declared: event.declared } });
        check(!gate, gate?.code, gate?.message);
        check(windowConfig.envId === options.envId && wxContext?.ENV === options.envId, 'ENTRY_DISABLED', '影像环境不符。');
      }
      return extras[event.action](event, await registeredActor(wxContext));
    }
    if (Object.hasOwn(designs, event.action)) {
      check(!trial && windowConfig?.rectificationProjectId == null && !windowConfig?.rectificationTrial &&
        !windowConfig?.originalReportTrial && !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '专项核验窗口未开放设计资料。');
      return designs[event.action](event, await registeredActor(wxContext));
    }
    if (Object.hasOwn(warranty, event.action)) {
      check(!trial && windowConfig?.rectificationProjectId == null && !windowConfig?.rectificationTrial &&
        !windowConfig?.originalReportTrial && !options.demolitionTrialContext && !options.explanationTrial,
      'ENTRY_DISABLED', '专项核验窗口未开放售后。');
      if (event.action === 'prepareWarrantyMedia') {
        const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig,
          event: { action: 'prepareSiteMediaUpload', declared: event.declared } });
        check(!gate, gate?.code, gate?.message);
        check(windowConfig.envId === options.envId && wxContext?.ENV === options.envId, 'ENTRY_DISABLED', '影像环境不符。');
      }
      return warranty[event.action](event, await registeredActor(wxContext));
    }
    if (event.action === 'listMyIssueConfirmations') {
      return await issueService.listOwnerTasks(event, await registeredActor(wxContext));
    }
    if (event.action === 'listMyIssueFollowups') {
      return await issueService.listManagerTasks(event, await registeredActor(wxContext));
    }
    if (event.action === 'classifyIssueStage') {
      return issueService.classifyStage(event, await registeredActor(wxContext));
    }
    if (completion || cleaning || installation || grouting || painting || carpentry || tiling || waterproof || utilities || masonry || ['getDemolitionAcceptance', 'prepareDemolitionMedia', 'saveDemolitionAcceptance', 'getDemolitionMedia',
      'stopDemolitionOwnerReview'].includes(event.action)) {
      check(windowConfig?.rectificationProjectId == null && windowConfig?.rectificationTrial == null &&
        !options.explanationTrial, 'ENTRY_DISABLED', '本窗口没有开放阶段验收。');
      if (['prepareDemolitionMedia','prepareMasonryMedia','prepareTilingMedia','prepareCarpentryMedia','prepareUtilitiesMedia','prepareWaterproofMedia','preparePaintingMedia','prepareGroutingMedia','prepareInstallationMedia','prepareCleaningMedia','prepareCompletionMedia'].includes(event.action)) {
        const gate = require('./site-media-runtime').siteMediaGate({ config: windowConfig, demolitionPrepare: true,
          event: { action: 'prepareSiteMediaUpload', declared: event.declared } });
        check(!gate, gate?.code, gate?.message);
        check(windowConfig.envId === options.envId && wxContext?.ENV === options.envId,
          'ENTRY_DISABLED', '验收影像与当前环境不一致。');
      }
      const [stage, apiName] = completion ? ['竣工验收与交付', 'Completion'] : cleaning ? ['保洁', 'Cleaning']
        : installation ? ['安装与收口', 'Installation']
        : grouting ? ['美缝', 'Grouting']
        : painting ? ['油漆施工', 'Painting']
        : carpentry ? ['木工施工', 'Carpentry']
        : tiling ? ['泥瓦铺贴', 'Tiling']
        : waterproof ? ['防水与闭水试验', 'Waterproof']
        : utilities ? ['水电隐蔽工程', 'Utilities']
        : masonry ? ['砌墙', 'Masonry'] : ['拆改', 'Demolition'];
      const stageService = require('./stage-service').createStageService({ db, get, add, update, transaction, at,
        check, hash, audit, projectAccess: !trial && (event.action.startsWith('get') || event.action === 'saveCompletionAcceptance')
          ? currentAccess : projectAccess, issueService, config: windowConfig, storage: options.storage, now,
        inspectTilingPhoto: options.inspectTilingPhoto, observeFinal: siteMediaPersist?.observeFinal }, stage);
      const actor = await registeredActor(wxContext);
      if (['uploadCarpentryPhoto', 'uploadTilingPhoto'].includes(event.action)) {
        return require('./carpentry-upload').uploadPhoto({ get, update, transaction, check, now, config: windowConfig,
          actor, event, post: event.action === 'uploadTilingPhoto' ? options.postTilingPhoto : options.postCarpentryPhoto });
      }
      if (apiName === 'Demolition') return stageService(event, actor);
      const result = await stageService({ ...event, action: event.action.replace(apiName, 'Demolition') }, actor);
      return { ...result, stage };
    }
    const actor = await (release || scopedRectification || trialAction || originalMediaAction
      ? registeredActor(wxContext) : identity(wxContext));
    const userId = actor.user._id;
    if (memberActions.has(event.action)) return executeMembership(event, actor);
    switch (event.action) {
      case 'setScheduleWriteMode': {
        // U2 维护切换：事务外鉴权只作为快速失败；setMaintenanceMode 内部会在
        // 事务内重新核验账号状态、管家角色与项目范围，不依赖这里的旧身份。
        // 恢复 ready 由 setMaintenanceMode 一律拒绝并返回 MAINTENANCE_RESTORE_BLOCKED。
        const { project } = await managerAccess(event.projectId, actor);
        check(event.mode === 'ready' || event.mode === 'maintenance', 'BAD_INPUT', '模式须为 ready 或 maintenance。');
        return await scheduleService.setMaintenanceMode(project._id, event.mode, actor);
      }
      case 'getScheduleContext': {
        await readProjectAccess(event.projectId, actor);
        const ctx = await scheduleService.getScheduleContext(event.projectId, { user: actor.user, isAdmin: actor.isAdmin, role: actor.isAdmin ? '负责人' : '成员' });
        return ctx;
      }
      case 'listSchedules': {
        await readProjectAccess(event.projectId, actor);
        return await scheduleService.listSchedules(event.projectId, { status: event.status, trade: event.trade, date: event.date, cursor: event.cursor, limit: event.limit });
      }
      case 'getSchedule': {
        await readProjectAccess(event.projectId, actor);
        return { schedule: await scheduleService.getSchedule(event.projectId, event.scheduleId) };
      }
      case 'listScheduleRevisions': {
        await readProjectAccess(event.projectId, actor);
        return await scheduleService.listScheduleRevisions(event.projectId, event.scheduleId, { cursor: event.cursor, limit: event.limit });
      }
      case 'createSchedule': {
        await managerAccess(event.projectId, actor);
        return await scheduleService.createSchedule(event.projectId, event.requestId, event.form, { user: actor.user, role: '管家' }, { expectedConfirmed: event.expectedConfirmed });
      }
      case 'updateSchedule': {
        await managerAccess(event.projectId, actor);
        return await scheduleService.updateSchedule(event.projectId, event.scheduleId, event.expectedVersion, event.requestId, event.form, event.reason, { user: actor.user, role: '管家' }, { expectedConfirmed: event.expectedConfirmed });
      }
      case 'reassignSchedule': {
        await managerAccess(event.projectId, actor);
        return await scheduleService.reassignSchedule(event.projectId, event.scheduleId, event.expectedVersion, event.requestId, event.workerUserId, event.reason, { user: actor.user, role: '管家' });
      }
      case 'cancelSchedule': {
        await managerAccess(event.projectId, actor);
        return await scheduleService.cancelSchedule(event.projectId, event.scheduleId, event.expectedVersion, event.requestId, event.reason, { user: actor.user, role: '管家' });
      }
      // 现场记录模块自身的就绪准备：必须由负责人在管理端显式写入 ready + 认可的结构版本。
      // 默认缺失/未知值一律拒绝（见 site-record-service.assertSiteRecordWritable）。
      // 本动作不修改 scheduleWriteMode，也不解除 A/B 的施工安排 maintenance 停写。
      case 'setSiteRecordWriteMode': {
        check(actor.isAdmin, 'NO_ACCESS', '仅负责人可准备现场记录模块。');
        check(event.mode === 'ready' || event.mode === 'maintenance' || event.mode === 'stopped',
          'BAD_INPUT', '模式须为 ready、maintenance 或 stopped。');
        check(typeof event.projectId === 'string' && event.projectId.length < 100,
          'BAD_INPUT', '项目编号无效。');
        return await transaction(async tx => {
          await requireAdmin(userId, tx);
          const project = await get('projects', event.projectId, tx);
          check(project && project.scope === 'identity-test' && project.status === 'active',
            'NO_ACCESS', '无法访问此测试项目。');
          // 现场记录并发版本：仅由负责人显式就绪动作幂等准备；已初始化则保持原值，
          // 不重置、不因媒体接线自动迁移，也不把 maintenance/stopped 误置为 ready。
          const epoch = Number.isInteger(project.siteRecordEpoch) && project.siteRecordEpoch >= 0
            ? project.siteRecordEpoch : 0;
          await update('projects', event.projectId, {
            siteRecordWriteMode: event.mode,
            siteRecordSchemaVersion: siteRecordService.SITE_RECORD_SCHEMA_VERSION,
            siteRecordEpoch: epoch
          }, tx);
          await audit(tx, actor.user, '负责人', 'setSiteRecordWriteMode', event.projectId, null,
            { siteRecordWriteMode: project.siteRecordWriteMode || null,
              siteRecordSchemaVersion: project.siteRecordSchemaVersion || null,
              siteRecordEpoch: project.siteRecordEpoch === undefined ? null : project.siteRecordEpoch },
            { siteRecordWriteMode: event.mode,
              siteRecordSchemaVersion: siteRecordService.SITE_RECORD_SCHEMA_VERSION,
              siteRecordEpoch: epoch });
          return { projectId: event.projectId, siteRecordWriteMode: event.mode,
            siteRecordSchemaVersion: siteRecordService.SITE_RECORD_SCHEMA_VERSION,
            siteRecordEpoch: epoch };
        });
      }
      // 现场记录 MVP：每个入口先走既有 projectAccess（可信 WX 上下文 + active 成员），
      // 具体权限/工种/安排/维护/媒体归属由 site-record-service 在事务内再次核验。
      case 'getSiteRecordContext': {
        await readProjectAccess(event.projectId, actor);
        return await siteRecordService.getContext(event, actor);
      }
      case 'prepareSiteMediaUpload': {
        await projectAccess(event.projectId, actor);
        return await siteRecordService.prepareUpload(event, actor);
      }
      // 旧确认入口已收敛到与 siteMedia 同源的固化服务（site-record-service.confirmUpload）：
      // 不再用 headObject 自证后直接写 confirmed，必须完成同一份字节检测、正式候选单次写与回读。
      // 客户端正式链路直接原生调用 siteMedia 窄函数；此入口只作兼容与集中回归，
      // 未注入固化服务/配置关闭时一律 MEDIA_CONFIRM_UNAVAILABLE，绝无旁路。
      case 'confirmSiteMediaUpload': {
        await projectAccess(event.projectId, actor);
        return await siteRecordService.confirmUpload(event, actor);
      }
      // 只读核对原固化尝试：查无结果不证明旧写未发生，不换路径、不覆盖、不重发。
      case 'getSiteMediaUploadResult': {
        await projectAccess(event.projectId, actor);
        return await siteRecordService.uploadResult(event, actor);
      }
      case 'publishSiteRecord': {
        await projectAccess(event.projectId, actor);
        return await siteRecordService.publish(event, actor);
      }
      case 'listSiteRecords': {
        await readProjectAccess(event.projectId, actor);
        return await siteRecordService.list(event, actor);
      }
      case 'getSiteRecord': {
        await readProjectAccess(event.projectId, actor);
        return await siteRecordService.getDetail(event, actor);
      }
      case 'getSiteRecordMediaAccess': {
        await readProjectAccess(event.projectId, actor);
        return await siteRecordService.mediaAccess(event, actor);
      }
      // 问题登记与检查确认 MVP：每个入口先走既有 projectAccess（可信 WX 上下文 + active 成员），
      // 角色、当前主业主、停写、版本与幂等由 issue-service 在事务内再次核验。
      // setIssueWriteMode 为负责人管理端动作，不接受普通页面开关，事务内复核管理员资格。
      case 'setIssueWriteMode': {
        return await issueService.setWriteMode(event, actor);
      }
      case 'getIssueContext': {
        await readProjectAccess(event.projectId, actor);
        return await issueService.getContext(event, actor,
          trustedWindow && lockedDependencies && verifiedPlatform);
      }
      case 'listIssues': {
        await readProjectAccess(event.projectId, actor);
        return await issueService.list(event, actor);
      }
      case 'listMyIssueRectifications': {
        return await issueService.listMyRectifications(event, actor);
      }
      case 'getIssue': {
        await readProjectAccess(event.projectId, actor);
        return await issueService.getDetail(event, actor);
      }
      case 'getIssueRequestResult': {
        await readProjectAccess(event.projectId, actor);
        return await issueService.requestResult(event, actor);
      }
      case 'reportIssue': {
        await projectAccess(event.projectId, actor);
        return await issueService.report(event, actor);
      }
      case 'reviewIssue': {
        await projectAccess(event.projectId, actor);
        return await issueService.review(event, actor);
      }
      case 'confirmIssueExplanation': {
        await projectAccess(event.projectId, actor);
        return await issueService.confirm(event, actor);
      }
      // 整改派工、师傅提交与主业主验收：角色、责任人、当前主业主、停写与版本由服务在事务内复核。
      case 'assignRectification': {
        await projectAccess(event.projectId, actor);
        return await issueService.assignRectification(event, actor);
      }
      case 'submitRectification': {
        await projectAccess(event.projectId, actor);
        return await issueService.submitRectification(event, actor, scopedRectification);
      }
      case 'decideRectification': {
        await projectAccess(event.projectId, actor);
        return await issueService.decideRectification(event, actor);
      }
      case 'prepareIssueMediaUpload': {
        await projectAccess(event.projectId, actor);
        return await issueService.prepareMedia(event, actor);
      }
      case 'getIssueMediaAccess': {
        await readProjectAccess(event.projectId, actor);
        return await issueService.mediaAccess(event, actor);
      }
      default: throw new AppError('BAD_INPUT', '不支持的操作。');
    }
  }
  if (options.managerInboxReadsOnly === true) {
    return { registeredActor, projectAccess, listManagerTasks: issueService.listManagerTasks };
  }
  if (options.explanationTrial) {
    return { registeredActor, projectAccess, setMode: issueService.setWriteMode,
      report: issueService.report, review: issueService.review, confirm: issueService.confirm,
      detail: issueService.getDetail, managerTasks: issueService.listManagerTasks,
      ownerTasks: issueService.listOwnerTasks };
  }
  if (options.textHandoffTrial === true) {
    return { registeredActor, projectAccess, setMode: issueService.setWriteMode,
      report: issueService.report, review: issueService.review, assign: issueService.assignRectification,
      detail: issueService.getDetail, workerTasks: issueService.listMyRectifications };
  }
  if (release) {
    const tasks = require('./release-tasks').createTasks({config,currentAccess,check,now,findPage,hash});
    const reminders = require('./release-reminders').createReminders({config,envId:options.envId,appId:APPID,
      hash,check,now,get,add,update,transaction,registeredActor,currentAccess,tasks,send:options.sendSubscription});
    const dispatch = require('./release-entry').createReleaseEntry({
      config, envId: options.envId, appId: APPID, check, hash, get, registeredActor, readProjectAccess,
      transaction, guardAndBumpEpoch, checkPilotIdentity, requireAdmin, update, audit, nextId, commandSet,
      insertProject: (tx, actor, id, name) => insertProjectRecords(tx, actor, id, name, false,
        { add, at, audit, hash, schemaVersion: SCHEDULE_SCHEMA_VERSION, production: true }),
      execute, executeMembership, siteRecordService, scheduleService, findPage, now, tasks, reminders, archiveReady:typeof options.readArchiveMedia==='function'
    });
    return { runReminders: reminders.tick, async execute(input, wx) {
      const result = await dispatch(input,wx);
      try { await reminders.after(input,result); } catch { /* 消息故障不能改变已提交的业务结果。 */ }
      return result;
    } };
  }
  return { execute };
}

module.exports = { createService, AppError, APPID };
