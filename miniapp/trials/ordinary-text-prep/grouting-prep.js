'use strict';

const validProject = id => typeof id === 'string' && /^p_[a-f0-9]{32}$/.test(id);
const validAttempt = attempt => Number.isSafeInteger(attempt) && attempt >= 0;

module.exports = function withProjectPreparation(page, scope) {
  const api = scope.preparation || 'Grouting';
  const storagePrefix = api.toLowerCase() + '-01-prep';
  const closed = scope.preparation && scope.enabled !== true;
  const stops = {
    issue: { target: 'issueStopTarget', input: 'issueStopInput', notice: 'issueStopNotice', status: 'prepIssueStop', label: '问题', user: scope.ownerId },
    schedule: { target: 'stopTarget', input: 'stopInput', notice: 'stopNotice', status: 'prepScheduleStop', label: '施工安排', user: scope.managerId }
  };
  function currentIdentity(p, user) {
    const identity = p.trustedIdentity();
    return !p.abandoned && !p.stopHidden && p.data.testEntryAllowed && p.data.identified &&
      p.data.transactionReady && identity?.userId === user ? identity : null;
  }
  function key(identity, subject, operation) {
    return [storagePrefix, identity.envId, identity.userId, subject, operation].join('/');
  }
  function stored(recordKey) {
    const value = wx.getStorageSync(recordKey);
    return value ? JSON.parse(value) : null;
  }
  function remember(recordKey, value) {
    const serialized = JSON.stringify(value);
    wx.setStorageSync(recordKey, serialized);
    if (wx.getStorageSync(recordKey) !== serialized) throw new Error('本机原笔保存待核对。');
  }
  function isCurrent(p, identity, validate) {
    const epoch = p.selectionEpoch, generation = p.stopGeneration;
    return () => currentIdentity(p, identity.userId)?.envId === identity.envId &&
      p.selectionEpoch === epoch && p.stopGeneration === generation && validate();
  }
  function projectReply(result, identity) {
    const { project } = result;
    if (result.actorUserId !== identity.userId || result.name !== scope.projectName || (project !== null &&
        (!validProject(project?.id) || project.ownerUserId !== identity.userId ||
          typeof project.eligible !== 'boolean'))) throw new Error('本批建项回执待核对。');
    return project;
  }
  async function projectAction(p, readOnly) {
    const identity = currentIdentity(p, scope.ownerId);
    if (!identity || !p.data.isAdmin || p.data.busy) return;
    const recordKey = key(identity, scope.projectName, 'create');
    const current = isCurrent(p, identity, () => p.data.isAdmin);
    const body = { expectedActor: identity.userId };
    if (!readOnly && p.data.prepProjectStatus === 'done') return;
    // 原编号留在本机原笔。重读期间及失败后收起交接资料。
    p.setData({ busy: true, error: '', prepProject: null, prepProjectStatus: 'checking', prepProjectNotice: '' });
    try {
      const prior = stored(recordKey);
      let project = projectReply(await p.call('get' + api + 'PrepProject', body), identity);
      if (!current()) return;
      if (!project && prior?.id) throw new Error('此前已核实项目编号，请继续核对本批项目。');
      if (!project && (readOnly || prior?.status === 'pending')) {
        if (prior?.status === 'pending') remember(recordKey, { status: 'ready' });
        p.setData({ prepProjectStatus: 'ready', prepProjectNotice: '已核实当前同名项目，可主动办理本批建项。' });
        return;
      }
      if (!project) {
        remember(recordKey, { status: 'pending' });
        project = projectReply(await p.call('create' + api + 'PrepProject', body), identity);
        if (!current()) return;
        if (!project) throw new Error('本批建项回执待核对。');
      }
      if (prior?.id && prior.id !== project.id) throw new Error('返回项目与已核实原编号不一致，请联系负责人核对。');
      remember(recordKey, { status: 'done', id: project.id });
      p.setData({ prepProject: project.eligible ? project : null, prepProjectStatus: 'done',
        prepProjectNotice: project.eligible ? '已核实本批项目和负责人。' : '已核实项目归属，当前项目暂不可作为本批新项目。' });
      await p.loadProjects();
    } catch (error) {
      if (current()) p.setData({ prepProjectStatus: 'pending', prepProjectNotice: error.message || '本批建项结果待核对。' });
    } finally {
      if (!p.abandoned) p.setData({ busy: false });
    }
  }
  function stopRecord(identity, projectId, kind) {
    const recordKey = key(identity, projectId, kind);
    const legacyKey = (kind === 'issue' ? 'ordinary-issue-stop:' : 'ordinary-text-stop:') + identity.userId + ':' + projectId;
    const prior = stored(recordKey) || (wx.getStorageSync(legacyKey) ? { status: 'legacy' } : null);
    if (prior && !(['done', 'legacy'].includes(prior.status) ||
        ['pending', 'retry'].includes(prior.status) && validAttempt(prior.attempt))) throw new Error('原停写尝试编号待核对。');
    return { recordKey, prior };
  }
  function stopReply(result, body, statuses) {
    if (result.projectId !== body.projectId || result.actorUserId !== body.expectedActor || result.kind !== body.kind ||
        !statuses.includes(result.status) || !validAttempt(result.attempt) ||
        (result.status === 'retry' && result.attempt <= body.attempt)) throw new Error('本批停写回执待核对。');
    return result;
  }
  async function stopAction(p, kind, checking) {
    const stop = stops[kind];
    if (!Object.hasOwn(stops, kind) || p.data.busy || p.stopPrompt) return;
    const projectId = p.data[stop.target];
    const identity = currentIdentity(p, stop.user);
    if (!identity || !validProject(projectId) || (!checking && p.data[stop.input].trim() !== projectId)) return;
    const current = isCurrent(p, identity, () => p.data[stop.target] === projectId &&
      (checking || p.data[stop.input].trim() === projectId));
    const body = { projectId, expectedActor: identity.userId, kind };
    p.stopPrompt = true;
    try {
      const { recordKey, prior } = stopRecord(identity, projectId, kind);
      if (!checking && ['done', 'legacy', 'pending'].includes(prior?.status)) {
        p.setData({ [stop.status]: prior.status, [stop.notice]: '请先核对本笔停写。' });
        return;
      }
      let result;
      if (checking || !prior) {
        const lookup = prior?.status === 'pending' ? { ...body, attempt: prior.attempt } : body;
        result = stopReply(await p.call('check' + api + 'PrepStop', lookup), lookup,
          prior?.status === 'pending' ? ['maintenance', 'retry'] : ['maintenance', 'open']);
        if (!current()) return;
      }
      if (result?.status === 'maintenance') {
        remember(recordKey, { status: 'done' });
        p.setData({ [stop.status]: 'done', [stop.notice]: stop.label + '已停写。' });
        return;
      }
      if (checking) {
        if (result.status === 'retry') remember(recordKey, { status: 'retry', attempt: result.attempt });
        const status = result.status === 'retry' ? 'retry' : prior?.status || '';
        const notice = status === 'retry' ? '原尝试已封存，可由本人主动继续停写。' :
          prior ? '原笔尚不能核实，请继续保留。' : '本项当前未停写。';
        p.setData({ [stop.status]: status, [stop.notice]: notice });
        return;
      }
      const answer = await wx.showModal({ title: '停止本批' + stop.label + '写入？',
        content: scope.projectName + '\n' + projectId + '\n停写后无法从此页恢复。', confirmText: '确认停写' });
      if (!answer.confirm || !current() || p.data.busy) return;
      const attempt = prior?.attempt ?? result.attempt;
      const latest = stopRecord(identity, projectId, kind).prior;
      if (JSON.stringify(latest) !== JSON.stringify(prior)) throw new Error('本机已有更新的停写尝试，请核对。');
      remember(recordKey, { status: 'pending', attempt });
      p.setData({ [stop.status]: 'pending' });
      stopReply(await p.call('stop' + api + 'Prep', { ...body, attempt }), body, ['maintenance']);
      if (!current()) return;
      remember(recordKey, { status: 'done' });
      p.setData({ [stop.status]: 'done', [stop.notice]: stop.label + '已停写。' });
    } catch {
      if (current()) p.setData({ [stop.notice]: '停写结果待核对。请保留本笔，核对后再继续。' });
    } finally {
      p.stopPrompt = false;
    }
  }
  return {
    ...page,
    data: { ...page.data, prepProject: null, prepProjectNotice: '', prepProjectStatus: '', prepIssueStop: '', prepScheduleStop: '' },
    onShow() {
      if (closed) return this.setData({ testEntryAllowed: false, testEntryMessage: '本批成员准备入口当前关闭。' });
      return page.onShow.call(this);
    },
    call(action, body) {
      if (closed) return Promise.reject(new Error('本批成员准备入口当前关闭。'));
      return page.call.call(this, action, body);
    },
    onHide() {
      this.setData({ prepProject: null, prepProjectNotice: '', prepProjectStatus: '' });
      page.onHide.call(this);
    },
    refreshMvpVisibility() {
      const identity = currentIdentity(this, scope.ownerId);
      if (!identity || !this.data.isAdmin) this.setData({ prepProject: null, prepProjectNotice: '', prepProjectStatus: '' });
      page.refreshMvpVisibility.call(this);
      try {
        if (identity && this.data.isAdmin && !this.data.prepProject) {
          const prior = stored(key(identity, scope.projectName, 'create'));
          if (prior) this.setData({ prepProjectStatus: prior.status === 'ready' ? 'ready' : 'pending' });
        }
        for (const [kind, stop] of Object.entries(stops)) {
          const user = currentIdentity(this, stop.user), id = this.data[stop.target];
          const prior = user && id ? stopRecord(user, id, kind).prior : null;
          this.setData({ [stop.status]: prior?.status || '' });
        }
      } catch { this.setData({ prepProjectNotice: '本机记录暂不能核实，请保留原笔。' }); }
    },
    createProject() { return projectAction(this, false); },
    checkGroutingProject() { return projectAction(this, true); },
    stopTrialSchedule() { return stopAction(this, 'schedule', false); },
    stopTrialIssue() { return stopAction(this, 'issue', false); },
    checkGroutingStop(event) { return stopAction(this, event.currentTarget.dataset.kind, true); }
  };
};
