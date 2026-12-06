const cloud = require('wx-server-sdk');
const { createService, AppError, APPID } = require('./service');

const envId = 'cloud1-d8gcq5ag39d847723';
const projectId = 'p_00000000000000000000000000000007';
const evidenceIssue = 'is_00000000000000000000000000000008';
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

function deny() {
  throw new AppError('NO_ACCESS', '当前身份、项目或停写状态不符合本次只读核对。');
}

exports.main = async event => {
  let stage = 'runtime_env';
  try {
    if ((process.env.TCB_ENV || process.env.SCF_NAMESPACE) !== envId) deny();
    stage = 'wechat_context';
    const wxContext = cloud.getWXContext();
    if (wxContext?.ENV !== envId || wxContext.APPID !== APPID) deny();
    // 只解析页面自有的业务对象，平台附带字段不进入查询、鉴权或日志。
    stage = 'request';
    if (!event || !Object.hasOwn(event, 'request') ||
        ['action', 'projectId', 'beforeId'].some(key => Object.hasOwn(event, key))) deny();
    const request = event.request;
    if (!request || typeof request !== 'object' || Array.isArray(request)) deny();
    const keys = Object.keys(request);
    if (keys.length !== 2 || !keys.includes('projectId') || !keys.includes('action') ||
        request.projectId !== projectId || !['getIssueContext', 'listMyIssueFollowups'].includes(request.action)) deny();
    stage = 'database';
    const db = cloud.database({ throwOnNotFound: false });
    const reads = createService(db, { managerInboxReadsOnly: true });
    async function checkManager() {
      stage = 'registered_actor';
      const actor = await reads.registeredActor(wxContext);
      stage = 'project_access';
      const { project, member } = await reads.projectAccess(projectId, actor);
      stage = 'maintenance';
      if (project.issueWriteMode !== 'maintenance' || project.issueSchemaVersion !== 1 ||
          project.issueEpoch !== 18 || project.scheduleWriteMode !== 'maintenance' ||
          project.scheduleSchemaVersion !== 1 || project.scheduleEpoch !== 5) deny();
      stage = 'manager_role';
      if (member?.status !== 'active' || !Array.isArray(member.roles) || !member.roles.includes('管家')) deny();
      return { project, actor };
    }
    const { project, actor } = await checkManager();
    stage = 'assignment_history';
    const history = await db.collection('issue_history').where({ projectId, issueId: evidenceIssue,
      version: 3, action: 'assignRectification', actorRole: '管家' }).limit(2).get();
    if (history.data.length !== 1 || history.data[0].actorUserId !== actor.user._id) deny();
    stage = 'first_page';
    const body = request.action === 'getIssueContext'
      ? { project: { id: projectId, name: project.name }, actorUserId: actor.user._id,
        canViewManagerTasks: true, actions: { review: true }, writable: { allowed: false } }
      : await reads.listManagerTasks({ projectId }, actor);
    await checkManager();
    return { ok: true, ...body };
  } catch (error) {
    console.warn('C_MANAGER_INBOX_STOP', stage);
    return { ok: false, code: error instanceof AppError ? error.code : 'SERVER_ERROR',
      message: error instanceof AppError ? error.message : '只读查询失败，本次核对已停止。' };
  }
};
