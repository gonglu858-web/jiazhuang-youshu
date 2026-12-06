const client = require('./issue-client');

const groups = [
  { kind: 'manager', label: '待我跟进', moreLabel: '查看更多跟进' },
  { kind: 'worker', label: '待我整改', moreLabel: '查看更多本人整改' },
  { kind: 'rectification', label: '整改验收', moreLabel: '查看更多整改验收' },
  { kind: 'stage', label: '阶段验收' },
  { kind: 'material', label: '材料确认' }
];
const issueRole = kind => kind === 'manager' || kind === 'worker';

function taskDetail(kind, task) {
  if (kind === 'manager') {
    if (task.kind === 'assign') return '首次派工';
    if (task.kind === 'reassign') return '退回后重新派工 · 第 ' + task.round + ' 轮';
    return task.isRecheck ? '业主异议后复查' : '首次检查';
  }
  if (kind === 'worker') return '第 ' + task.round + ' 轮整改';
  if (kind === 'rectification') return task.kind === 'explanation' ? '无需整改说明待认可' : '本轮整改待验收';
  return '第 ' + task.version + ' 版';
}

function scope(entry) {
  if (!entry?.allowed || entry.cfg?.originalReportTrial || entry.cfg?.sameIssuePhotos || typeof client.call !== 'function' ||
      !Array.isArray(entry.cfg?.allowedProjectIds) || !entry.cfg.allowedProjectIds.length) return null;
  const ids = [...new Set(entry.cfg.allowedProjectIds)];
  return { ids, key: JSON.stringify([entry.envId, ids]) };
}

async function read(projectId, kind, { previous, more = false, current } = {}) {
  // 刷新失败时，已读到的页数和先前展开的页数可能不同。
  let restore = previous?.restore || (previous?.eligible ? { actorUserId: previous.actorUserId, pages: previous.pages } : null);
  const roleTask = issueRole(kind);
  const action = roleTask ? 'listIssueRoleHomeTasks' : 'listPrimaryOwnerHomeTasks';
  let bucket = more ? { ...previous, restore: null, error: false } : { projectId, kind, tasks: [], pages: 0 };
  do {
    try {
      const beforeId = bucket.nextBeforeId;
      const view = await client.call(action, projectId, { kind, ...(beforeId ? { beforeId } : {}) });
      if (!current()) return bucket;
      if (bucket.actorUserId && bucket.actorUserId !== view.actorUserId) return { projectId, kind, actorUserId: view.actorUserId, changedActor: true };
      const eligible = roleTask ? view.eligible : view.owner;
      if (!eligible || view.actorUserId !== restore?.actorUserId) restore = null;
      const tasks = eligible ? [...bucket.tasks, ...view.tasks] : [];
      bucket = { projectId, kind, eligible, actorUserId: view.actorUserId, projectName: view.projectName,
        pages: bucket.pages + 1, nextBeforeId: view.nextBeforeId,
        tasks: roleTask ? [...new Map(tasks.map(task => [task.id, task])).values()] : tasks };
    } catch {
      return { ...bucket, restore, error: true };
    }
  } while (!more && bucket.nextBeforeId && bucket.pages < (restore?.pages || 1));
  if (bucket.nextBeforeId && bucket.pages < (restore?.pages || 1)) return { ...bucket, restore };
  return bucket;
}

function summarize(buckets) {
  const actors = new Set(buckets.map(bucket => bucket.actorUserId).filter(Boolean));
  const changed = actors.size > 1 || buckets.some(bucket => bucket.changedActor);
  const revoked = new Set(buckets.filter(bucket => !issueRole(bucket.kind) && bucket.eligible === false).map(bucket => bucket.projectId));
  return groups.map(group => {
    const selected = buckets.filter(bucket => bucket.kind === group.kind);
    const visible = changed ? [] : selected.filter(bucket => bucket.eligible && (issueRole(group.kind) || !revoked.has(bucket.projectId)));
    const rows = visible.flatMap(bucket => bucket.tasks.map(task => ({ ...task, projectName: bucket.projectName,
      projectId: bucket.projectId, key: JSON.stringify([bucket.projectId, task.id]),
      shortId: group.kind === 'material' ? task.id.slice(-6) : '',
      detail: taskDetail(group.kind, task) })));
    const failed = changed || selected.some(bucket => bucket.error ||
      (!issueRole(group.kind) && bucket.eligible && revoked.has(bucket.projectId)));
    return { ...group, rows, more: visible.some(bucket => bucket.nextBeforeId), show: visible.length > 0 || failed, failed };
  });
}

function route(kind, task) {
  const project = 'projectId=' + encodeURIComponent(task.projectId), id = encodeURIComponent(task.id);
  if (kind === 'rectification' || issueRole(kind)) return '/pages/issue-detail/index?' + project + '&issueId=' + id;
  if (kind === 'stage') return '/pages/stage-acceptance/stage-acceptance?mode=cloud&' + project + '&stage=' + id + '&todoVersion=' + task.version;
  return '/pages/materials/index?mode=cloud&tasks=1&' + project + '&batchId=' + id + '&todoVersion=' + task.version;
}

module.exports = { groups, scope, read, summarize, route };
