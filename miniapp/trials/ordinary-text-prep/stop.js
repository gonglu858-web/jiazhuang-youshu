'use strict';

// 仅装入本批预览副本。项目完整编号取自项目列表及建项回执。
module.exports = function withTrialStop(page, scope) {
  function target(p, issue = false) {
    const d = p.data;
    const project = d.selectedProject;
    const user = issue ? scope.ownerId : scope.managerId;
    const role = issue ? '负责人' : '管家';
    if (p.abandoned || p.stopHidden || !d.transactionReady || !d.identified || !d.testEntryAllowed ||
        !user || p.trustedIdentity()?.userId !== user || !(issue ? d.isAdmin : d.isManager) || !project ||
        project.name !== scope.projectName || (scope.projectId && project.id !== scope.projectId) ||
        scope.existingProjectIds.includes(project.id) ||
        !/^p_[a-f0-9]{32}$/.test(project.id)) return '';
    const matches = d.projects.filter(row => row.name === scope.projectName);
    return matches.length === 1 && matches[0].id === project.id &&
      matches[0].roles.includes(role) ? project.id : '';
  }
  async function stop(p, issue) {
    const id = target(p, issue);
    const input = issue ? 'issueStopInput' : 'stopInput';
    const notice = issue ? 'issueStopNotice' : 'stopNotice';
    const label = issue ? '问题' : '施工';
    if (!id || p.data.busy || p.stopPrompt || p.data[input].trim() !== id) return;
    const generation = p.stopGeneration || 0;
    const epoch = p.selectionEpoch;
    const key = issue ? 'ordinary-issue-stop:' + scope.ownerId + ':' + id : 'ordinary-text-stop:' + scope.managerId + ':' + id;
    p.stopPrompt = true;
    const current = () => target(p, issue) === id && p.selectionEpoch === epoch &&
      (p.stopGeneration || 0) === generation && p.data[input].trim() === id;
    try {
      if (wx.getStorageSync(key)) {
        p.setData({ [notice]: '本机已发送过停写。请负责人读回项目状态。' });
        return;
      }
      const answer = await wx.showModal({ title: '停止新项目的' + label + '写入？',
        content: scope.projectName + '\n' + id + '\n停写后无法从此页恢复。', confirmText: '确认停写' });
      if (!answer.confirm || !current() || p.data.busy || wx.getStorageSync(key)) return;
      wx.setStorageSync(key, 'sent');
      if (wx.getStorageSync(key) !== 'sent') throw new Error();
      const result = await p.call(issue ? 'setIssueWriteMode' : 'setScheduleWriteMode', { projectId: id, mode: 'maintenance' });
      if (result.projectId !== id || result[issue ? 'issueWriteMode' : 'scheduleWriteMode'] !== 'maintenance') throw new Error();
      if (current()) p.setData({ [notice]: label + '停写已返回，请负责人读回后再退出。' });
    } catch {
      if (current()) p.setData({ [notice]: '停写结果待核对，请停在本页，由负责人读回。' });
    } finally {
      p.stopPrompt = false;
    }
  }
  return {
    ...page,
    data: { ...page.data, projectName: scope.projectName, stopTarget: '', stopInput: '', stopNotice: '',
      issueStopTarget: '', issueStopInput: '', issueStopNotice: '' },
    refreshMvpVisibility() {
      page.refreshMvpVisibility.call(this);
      const id = target(this);
      if (id !== this.data.stopTarget) this.setData({ stopTarget: id, stopInput: '', stopNotice: '' });
      const issueId = target(this, true);
      if (issueId !== this.data.issueStopTarget) this.setData({ issueStopTarget: issueId, issueStopInput: '', issueStopNotice: '' });
    },
    createProject() {
      if (scope.ownerId && (this.trustedIdentity()?.userId !== scope.ownerId ||
          this.data.projects.some(project => project.name === scope.projectName))) {
        this.setData({ error: '请由本批负责人核对同名项目及完整编号后再建项。' });
        return;
      }
      return page.createProject.call(this);
    },
    onShow() {
      this.stopHidden = false;
      return page.onShow.call(this);
    },
    onHide() {
      this.stopHidden = true;
      this.stopGeneration = (this.stopGeneration || 0) + 1;
      if (page.onHide) page.onHide.call(this);
    },
    stopTrialSchedule() { return stop(this, false); },
    stopTrialIssue() { return stop(this, true); }
  };
};
