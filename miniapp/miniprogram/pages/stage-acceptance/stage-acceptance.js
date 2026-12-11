const { stages: threePersonStages } = require('../../utils/stage-trial');
const store = require('../../utils/store');
const stage = require('../../utils/stage-acceptance');
const waterproof = require('../../utils/waterproof');
const completion = require('../../utils/completion');
const siteMedia = require('../../utils/site-media');
const { persist } = require('../../utils/media');
const { time, beijingTimeText } = require('../../utils/date');
const client = require('../../utils/issue-client');
const cloud = require('../../utils/stage-cloud');
const pilot = require('../../utils/pilot-admission');
const { STAGES } = require('../../utils/seed');

const blank = () => ({ note: '', checked: [], checkedFlags: [], media: [], handover: { items: '', date: '', people: '' },
  handoverErrors: {}, issueId: '', issueVersion: 0, issueNote: '', basis: '', correctVersion: 0, outcome: '', reason: '' });
const issueLabels = { awaiting_owner: '待主业主确认说明', checking: '待管家检查', closed: '已结束' };

function draftOperation(form) {
  if (form.canApply) return 'apply';
  if (form.canInspect) return form.nodeForm ? (form.correctVersion ? 'waterCorrect' : 'waterNode') : 'submit';
  if (form.canArrange) return 'arrange';
  if (form.canDecide) return form.cloudActions.reject ? 'reject' : 'accept';
  return '';
}
function completionBlocked(prerequisites, openCount) {
  return !!prerequisites && (openCount > 0 || prerequisites.phases.length > 0 ||
    !['zero', 'confirmed'].includes(prerequisites.materials.state));
}

function receiptState(pending, history) {
  if (!pending) return '';
  const own = history?.filter(h => h.ownRequestId === pending.requestId) || [];
  if (!own.length) return '';
  if (!cloud.requiresExactReceipt(pending)) return 'matched';
  // ownRequestId 仅来自当前账号、项目及阶段的服务端历史。
  const [entry] = own;
  const role = { apply: '师傅', submit: '管家', sendBack: '管家', arrange: '管家' }[pending.operation] || '主业主';
  if (own.length !== 1 || entry.version !== pending.expectedVersion + 1 || entry.role !== role ||
      entry.action !== pending.operation) return '原编号已归档的决定或版本与本机原笔不一致，原笔已保留。';
  if ((pending.pilotMode || cloud.isThreePersonDraft(pending)) && (!Array.isArray(entry.media) || entry.media.length !== pending.items.length ||
    !pending.items.every((item, i) => entry.media[i]?.id === item.uploadId && entry.media[i]?.capturedAt === item.declared.capturedAt))) {
    return '原编号已归档的影像与本机原笔不一致，原笔已保留。';
  }
  return entry.note === pending.note ? 'matched' : '原编号已归档的说明与本机原笔不一致，原笔已保留。';
}

function pilotResubmitted(pending, history, version) {
  if (!cloud.isPilotAccept(pending) || pending.expectedVersion >= version) return false;
  const original = history[pending.expectedVersion - 1];
  const returned = history[pending.expectedVersion];
  const latest = history[version - 1];
  // 服务只给本人历史附上 ownRequestId，所以可核实是本人从另一端退回原送审。
  return original?.version === pending.expectedVersion && original.action === 'submit' && original.role === '管家' &&
    returned?.version === pending.expectedVersion + 1 && returned.action === 'reject' && returned.role === '主业主' &&
    !!returned.ownRequestId && returned.ownRequestId !== pending.requestId &&
    latest?.version === version && latest.action === 'submit' && latest.role === '管家';
}

function pendingMediaText(pending) {
  if (!pending?.items.length) return '';
  const items = pending.items;
  const confirmed = items.filter(item => item?.phase === 'confirmed').length;
  const summary = `本笔影像已确认 ${confirmed}/${items.length} 份。`;
  if (confirmed === items.length) {
    return summary + (pending.businessSent ? '验收提交结果待核对。' : '验收记录待提交。');
  }
  const index = items.findIndex(item => item?.phase !== 'confirmed');
  const item = items[index];
  const type = { image: '照片', video: '视频' }[item?.declared?.mediaType] || '影像';
  const progress = { new: '待准备上传', prepared: '待上传', sending: '上传结果待核对', uploaded: '已上传，待确认' };
  const diagnostic = typeof item?.uploadErrorCode === 'string' && /^-?\d{1,10}$/.test(item.uploadErrorCode)
    ? `平台上传错误码 ${item.uploadErrorCode}。` : '';
  return summary + `第 ${index + 1} 份（${type}）${progress[item?.phase] || '进度待核对'}。` + diagnostic;
}

function reworkInstruction(status, version, history) {
  const last = history[history.length - 1];
  if (!last || last.version !== version || !last.note) return '';
  if (status === 'returned' && last.action === 'reject') return '主业主未通过原因：' + last.note;
  if (status === 'working' && last.action === 'sendBack') return '管家退回原因：' + last.note;
  if (status === 'working' && last.action === 'arrange') return '管家返工安排：' + last.note;
  return '';
}

function reworkEvidence(version, history) {
  const action = history[history.length - 1]?.action;
  if (action !== 'sendBack' && action !== 'arrange') return [];
  const steps = action === 'sendBack' ? ['apply', 'sendBack'] : ['apply', 'submit', 'reject', 'arrange'];
  const rows = history.slice(-steps.length);
  if (rows.length !== steps.length || rows.some((row, i) =>
    row.version !== version - steps.length + 1 + i || row.action !== steps[i])) return [];
  return rows.filter(row => (row.action === 'apply' || row.action === 'submit') && row.media?.length)
    .map(row => ({ version: row.version, label: row.action === 'apply' ? '师傅申请影像' : '管家检查影像' }));
}

Page({
  data: { ...blank(), stageName: '拆改', checks: stage.checks, stage: null, playing: null, actor: '', busy: false,
    error: '', notice: '', cleaningTrial: false },
  onLoad(options) {
    this.projectId = options.projectId;
    let stageName = options.stage ?? '拆改';
    if (typeof stageName === 'string' && stageName.includes('%')) {
      try {
        stageName = decodeURIComponent(stageName);
      } catch {
        // 保留非法编码，由 refresh 按未知阶段拦截。
      }
    }
    const definition = stage.definitions.get(stageName);
    const finalStage = stageName === completion.name;
    const todoVersion = Number(options.todoVersion);
    const pilotMode = options.mode === 'pilot';
    this.setData({ stageName, finalStage, pilotMode, singleDemolition: pilotMode && pilot.singleDemolition,
      cloudMode: options.mode === 'cloud' || pilotMode, todoVersion: Number.isSafeInteger(todoVersion) && todoVersion > 0 ? todoVersion : 0,
      checks: definition?.checks || [], photoGuide: definition?.photoGuide || '' });
    if (definition && stageName !== '拆改') wx.setNavigationBarTitle?.({ title: finalStage ? stageName : stageName + '阶段验收' });
  },
  onShow() { this.hidden = false; this.refresh(); },
  onUnload() { this.unloaded = true; this.interruptedDraft = null; },
  refresh() {
    if (!stage.definitions.has(this.data.stageName)) { this.setData({ error: '无法识别验收阶段。' }); return; }
    if (this.data.cloudMode) {
      this.readingPromise = this.readCloud();
      return this.readingPromise;
    }
    try {
      const state = store.read();
      const v = stage.view(state, this.projectId, this.data.stageName);
      const changed = this.data.actor !== state.currentUserId || this.data.stage?.version !== v.stage.version ||
        (this.data.canApply && !v.canApply) || (this.data.canInspect && !v.canInspect);
      const issues = v.issues.map(i => ({ ...i, unclassified: !STAGES.includes(i.stage) && i.stage !== '无关联阶段',
        statusText: issueLabels[i.status] || '未结束' }));
      const selected = issues.find(i => i.id === this.data.issueId);
      const resetIssue = this.data.issueId && selected?.version !== this.data.issueVersion;
      const correction = !changed && v.water?.editable.find(row => row.version === this.data.correctVersion);
      const nodeForm = v.canInspect && v.water ? correction || v.water.next : null;
      this.setData({ ...v, nodeForm, issues, completionBlocked: completionBlocked(v.prerequisites, v.openCount),
        localStages: [...STAGES, '无关联阶段'], actor: state.currentUserId, name: state.accounts.find(a => a.id === state.currentUserId).name,
        statusText: stage.statusText(v.stage.status, this.data.stageName), reworkInstruction: reworkInstruction(v.stage.status, v.stage.version, v.stage.history), error: '',
        reworkEvidence: v.canApply ? reworkEvidence(v.stage.version, v.stage.history) : [],
        ...(changed ? { ...blank(), notice: '' } : {}),
        ...(resetIssue ? { issueNote: '', basis: '', issueVersion: selected?.version || 0 } : {}) });
    } catch (e) {
      this.setData({ ...blank(), stage: null, issues: [], actor: '', error: e.message, notice: '' });
    }
  },
  async readCloud() {
    const seq = this.readSeq = (this.readSeq || 0) + 1;
    this.viewing = null;
    this.setData({ reading: true, playing: null, cloudWritable: false, canStopOwnerReview: false, canEndRejectedAccept: false,
      trialClosure: null, trialBatchId: '' });
    try {
      const r = await cloud.call(this.data.stageName, 'getDemolitionAcceptance', this.projectId, {}, this.data.pilotMode);
      if (this.unloaded || seq !== this.readSeq) return;
      const flow = threePersonStages.get(this.data.stageName);
      const trialBatchId = flow ? r[flow.field + 'TrialBatchId'] : '';
      const trialClosure = flow && r[flow.field + 'Closure'];
      // 只读展示随当前摘要更新，重读时继续保护仍在页面上的旧摘要。
      const cleaningTrial = this.data.stageName === '保洁' && !!trialBatchId;
      if (flow || this.data.pilotMode) cloud.retryTrialCleanup(this.projectId, r.actorUserId, this.data.stageName, undefined, this.data.pilotMode);
      if (flow && r[flow.field + 'ClosureOnly'] === true) {
        this.interruptedDraft = null;
        this.setData({ ...blank(), actor: r.actorUserId, name: '成员 ' + r.actorUserId.slice(-6), project: { name: r.name }, stage: null, issues: [],
          canApply: false, canInspect: false, canArrange: false, canDecide: false, error: '', reading: false,
          canStopOwnerReview: true, trialClosure, trialBatchId, cleaningTrial });
        return;
      }
      let pending = cloud.read(this.projectId, r.actorUserId, this.data.stageName, this.data.pilotMode);
      const receipt = receiptState(pending, r.history);
      const verifiedReceipt = receipt === 'matched' && cloud.requiresExactReceipt(pending);
      const receiptConflict = receipt === 'matched' ? '' : receipt;
      if (receipt === 'matched') {
        cloud.forget(pending);
        pending = null;
      }
      const actions = r.actions, enabled = r.writable && !pending;
      const operation = draftOperation(this.data);
      const changed = this.data.actor !== r.actorUserId || this.data.stage?.version !== r.version ||
        this.data.trialPlan?.requestId !== r.trialPlan?.requestId || (operation && (!enabled || !actions[operation]));
      const draft = this.interruptedDraft;
      const restore = draft && enabled && actions[draft.operation] && draft.projectId === this.projectId &&
        draft.actor === r.actorUserId && draft.version === r.version && draft.planId === r.trialPlan?.requestId;
      this.interruptedDraft = null;
      const water = this.data.stageName === waterproof.name ? waterproof.progress(r.history) : null;
      const correctVersion = restore ? draft.fields.correctVersion : changed ? 0 : this.data.correctVersion;
      const canInspect = enabled && (actions.submit || !!actions.waterNode || !!actions.waterCorrect);
      const nodeForm = water && canInspect ? water.editable.find(row => row.version === correctVersion) || water.next : null;
      const blocked = completionBlocked(r.prerequisites, r.blockers.length);
      const waterAccept = cloud.isWaterproofAccept(pending);
      const waterTrialDecision = cloud.isWindowWaterDecision(pending);
      const waterDecisionPlan = pending?.operation === 'reject' ? r.trialRejectPlan : r.trialPlan;
      const canResumeWaterDecision = waterTrialDecision &&
        [waterDecisionPlan?.requestId, waterDecisionPlan?.originalRequestId].includes(pending.requestId);
      // 通过凭据缺失时，获准的对应退回计划仍能证明本窗可核对这笔已拒写的通过。
      const canReviewWaterRejection = waterTrialDecision && cloud.isRejectedAccept(pending) &&
        r.trialRejectPlan?.version === pending.expectedVersion &&
        [r.trialRejectPlan.requestId, r.trialRejectPlan.originalRequestId].some(id =>
          id?.replace(/-reject$/, '-accept') === pending.requestId);
      const waitingWaterDecisionWindow = waterTrialDecision && (!r.writable || (!canResumeWaterDecision && !canReviewWaterRejection));
      const awaitingAcceptVersion = ((this.data.finalStage || waterAccept) && pending?.operation === 'accept' || waterTrialDecision) &&
        pending.expectedVersion > r.version;
      const canEndRejectedAccept = r.writable && !receiptConflict && !waitingWaterDecisionWindow && cloud.isRejectedAccept(pending) &&
        ((actions.reject === true && (pending.expectedVersion === r.version ||
          (waterAccept && r.trialPlan === undefined && pending.expectedVersion < r.version &&
            r.history[pending.expectedVersion - 1]?.action === 'submit' && r.history[r.version - 1]?.action === 'submit') ||
          (this.data.pilotMode && r.status === 'review' && pilotResubmitted(pending, r.history, r.version)))) ||
          (waterAccept && r.canRecoverWaterproofRework === true && actions.arrange === true &&
            pending.expectedVersion === r.version - 1));
      this.setData({ ...(changed ? blank() : {}), ...(restore ? draft.fields : {}), error: '', actor: r.actorUserId, name: '成员 ' + r.actorUserId.slice(-6),
        receiptConflict,
        ...(verifiedReceipt ? { notice: '已按原编号核实，验收操作已保存。' } : receiptConflict ? { notice: '' } : {}),
        water, nodeForm, project: { name: r.name, status: r.projectStatus }, stage: { version: r.version, status: r.status,
          history: r.history.map(h => ({ ...h, atText: beijingTimeText(h.at), label: h.label || cloud.labels[h.action] })) }, checks: r.checks,
        statusText: stage.statusText(r.status, this.data.stageName), reworkInstruction: reworkInstruction(r.status, r.version, r.history),
        reworkEvidence: enabled && actions.apply && r.trialPlan === undefined ? reworkEvidence(r.version, r.history) : [],
        issues: r.blockers, openCount: r.blockers.length, prerequisites: r.prerequisites || null, completionBlocked: blocked,
        cloudActions: actions, submitBlocked: r.submitBlocked || '', cloudWritable: r.writable, canStopOwnerReview: r.canStopOwnerReview === true, hasPending: !!pending,
        canEndRejectedAccept, trialBatchId: trialBatchId || '', cleaningTrial,
        pendingMediaText: pendingMediaText(pending),
        trialMissingNotice: cloud.trialMissingNotice(pending),
        pendingBlockedByIssues: pending?.operation === 'accept' && r.blockers.length > 0 ||
          ['submit', 'accept'].includes(pending?.operation) && blocked,
        trialWindow: r.trialPlan !== undefined, trialPlan: r.trialPlan || null, trialRejectPlan: r.trialRejectPlan || null, trialViewer: r.trialViewer === true,
        stalePending: !!pending && pending.expectedVersion !== r.version,
        awaitingAcceptVersion, waitingWaterDecisionWindow,
        canDiscard: !this.data.singleDemolition && !!pending && !awaitingAcceptVersion && !waterTrialDecision && !cloud.isThreePersonDraft(pending) &&
          !((waterAccept || cloud.isPilotAccept(pending)) && pending.businessSent) &&
          ((!pending.businessSent && r.trialPlan === undefined) || pending.expectedVersion !== r.version),
        canApply: enabled && actions.apply, canInspect, canArrange: enabled && actions.arrange,
        trialReworkReadback: r.trialReworkReadback === true,
        canDecide: enabled && (actions.accept || actions.reject), reading: false });
    } catch (err) {
      if (this.unloaded || seq !== this.readSeq) return;
      const { stage, actor, note, checked, checkedFlags, media, trialPlan, handover } = this.data;
      const operation = draftOperation(this.data);
      if (err.kind !== 'unknown' || client.isAccessDenied(err)) this.interruptedDraft = null;
      else if (stage && operation && (media.length || note || checked.length || Object.values(handover).some(Boolean))) {
        this.interruptedDraft = { projectId: this.projectId, actor, version: stage.version,
          operation, planId: trialPlan?.requestId, fields: { note, checked, checkedFlags, media, handover,
            correctVersion:this.data.correctVersion, reason:this.data.reason, outcome:this.data.outcome } };
      }
      this.setData({ ...blank(), actor: '', stage: null, issues: [], canApply: false, canInspect: false, canArrange: false, canDecide: false,
        reading: false, cloudWritable: false, cleaningTrial: false, error: this.interruptedDraft
          ? '验收信息读取失败，已在本页保留未提交内容。请点「重新读取验收」。' : err.message });
    }
  },
  async submitCloud(operation, resume) {
    if (!resume && operation === 'submit' && this.data.submitBlocked) return this.setData({ error: this.data.submitBlocked });
    if (this.data.busy || this.data.reading || !this.data.cloudWritable || !this.data.stage || this.data.receiptConflict) return;
    const { actor, stage: { version } } = this.data;
    this.setData({ busy: true, error: '', notice: '' });
    let row;
    try {
      if (this.data.trialPlan?.firstPhotoRecovery && !resume) throw new Error('本次仅可继续原笔验收。');
      row = resume ? cloud.read(this.projectId, actor, this.data.stageName, this.data.pilotMode) : cloud.freeze(this, operation);
      if (!row || row.expectedVersion !== version) throw new Error('原验收进度已变化，请核对历史。');
      if (cloud.isThreePersonDraft(row) && !this.data.trialWindow) throw new Error('本批验收已停写，原笔已保留。');
      if (resume && this.data.waitingWaterDecisionWindow) throw new Error('原笔防水决定需重新获准后续交。');
      if (row.operation === 'accept' && this.data.openCount > 0) {
        this.setData({ notice: '请先处理上方关联问题，再继续原笔验收。' });
        return;
      }
      if (this.data.completionBlocked && ['submit', 'accept'].includes(row.operation)) {
        this.setData({ notice: '请先处理项目竣工门槛，再继续原笔验收。' });
        return;
      }
      const getPlan = () => (row.operation === 'reject' && this.data.trialRejectPlan) || this.data.trialPlan;
      const resumeOriginalDecision = resume === true && cloud.isWindowWaterDecision(row) && getPlan()?.originalRequestId === row.requestId;
      await cloud.send(row, () => {
        if (this.unloaded || actor !== this.data.actor || !this.data.cloudWritable ||
            version !== this.data.stage?.version || !this.data.cloudActions[row.operation]) throw new Error('验收状态已变化，请重新读取。');
        const plan = getPlan();
        if (this.data.trialWindow && ((resumeOriginalDecision ? plan?.originalRequestId : plan?.requestId) !== row.requestId ||
          row.items.length !== plan.photos.length || row.items.some((item, i) => {
            const photo = plan.photos[i];
            return item.id !== photo.clientKey || item.expected?.cloudPath !== photo.cloudPath ||
              item.expected?.uploadId !== photo.uploadId || (item.phase !== 'new' &&
              (item.cloudPath !== photo.cloudPath || item.uploadId !== photo.uploadId));
          }))) throw new Error('本机验收记录与本批上传范围不符。');
      }, this.data.trialPlan?.firstPhotoRecovery === true, resumeOriginalDecision);
      if (!this.unloaded) {
        await this.readCloud();
        if (!this.unloaded && !cloud.requiresExactReceipt(row)) this.setData({ notice: '验收操作已保存。' });
      }
    } catch (err) {
      if (!this.unloaded) {
        if (row) await this.readCloud();
        if (!this.unloaded) {
          const receipt = this.data.actor === actor ? receiptState(row, this.data.stage?.history) : '';
          if (receipt === 'matched') this.setData({ notice: '已按原编号核实，验收操作已保存。' });
          else if (!receipt) this.setData({ error: err.message });
        }
      }
    } finally { if (!this.unloaded) this.setData({ busy: false }); }
  },
  continueCloud() { return this.submitCloud('', true); },
  async endRejectedAccept() {
    if (this.unloaded || (this.data.pilotMode && this.hidden) || this.data.busy || this.data.reading || !this.data.canEndRejectedAccept) return;
    const { actor, stageName } = this.data;
    this.setData({ busy: true });
    try {
      const row = cloud.read(this.projectId, actor, stageName, this.data.pilotMode);
      if (!cloud.isRejectedAccept(row)) return;
      await this.readCloud();
      if (this.unloaded || (this.data.pilotMode && this.hidden) || actor !== this.data.actor || !this.data.canEndRejectedAccept) return;
      const current = cloud.read(this.projectId, actor, stageName, this.data.pilotMode);
      if (current?.requestId !== row.requestId || !cloud.isRejectedAccept(current)) return;
      cloud.forget(row);
      this.setData(blank());
      await this.readCloud();
      if (!this.unloaded && this.data.canDecide) this.setData({ notice: '已核对原笔通过未生效，可以重新作出验收决定。' });
      else if (!this.unloaded && this.data.canArrange) this.setData({ notice: '已核对原笔通过未生效，可以填写并提交返工安排。' });
    } catch (error) {
      if (!this.unloaded) this.setData({ error: error.message });
    } finally {
      if (!this.unloaded) this.setData({ busy: false });
    }
  },
  async stopOwnerReview() {
    if (!this.data.canStopOwnerReview || this.data.busy || this.data.reading || this.unloaded) return;
    const { actor, trialBatchId } = this.data;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      const result = await cloud.call(this.data.stageName, 'stopDemolitionOwnerReview', this.projectId, { expectedActor: actor,
        ...(trialBatchId ? { expectedBatchId: trialBatchId } : {}) });
      const flow = threePersonStages.get(this.data.stageName);
      const receipt = flow && result[flow.field + 'Closure'];
      const note = receipt ? (receipt.schedule === 'maintenance' && receipt.issue === 'maintenance' ?
        '本批阶段验收、施工安排、问题均已停写。' : '本批阶段验收已停写，施工安排和问题请继续核对。') : '本次续验已停写。';
      if (!this.unloaded) this.setData({ notice: note });
    } catch (err) {
      if (!this.unloaded) this.setData({ notice: '停写结果请按项目状态核对。' });
    } finally {
      if (!this.unloaded) { await this.readCloud(); if (!this.unloaded) this.setData({ busy: false }); }
    }
  },
  discardCloud() {
    if (!this.data.canDiscard || this.data.busy || this.data.reading) return;
    const row = cloud.read(this.projectId, this.data.actor, this.data.stageName, this.data.pilotMode);
    if (row && !(cloud.isPilotAccept(row) && row.businessSent) && (!row.businessSent || row.expectedVersion !== this.data.stage.version)) {
      cloud.forget(row); this.setData(blank()); return this.readCloud();
    }
  },
  showReworkEvidence(e) {
    if (this.unloaded || this.data.reading || this.data.busy || !this.data.stage || !this.data.canApply) return;
    const version = Number(e.currentTarget.dataset.version);
    if (this.data.reworkEvidence.some(row => row.version === version)) {
      wx.pageScrollTo({ selector: '#stage-history-' + version, duration: 250 });
    }
  },
  async openCloudMedia(e) {
    if (this.hidden || this.unloaded || !this.data.cloudMode || this.data.reading || this.viewing || !this.data.stage ||
        (this.data.trialWindow && !this.data.trialViewer)) return;
    const { id, version } = e.currentTarget.dataset;
    const entry = this.data.stage.history.find(row => row.version === Number(version));
    const file = entry?.media?.find(item => item.id === id);
    if (this.data.trialWindow && this.data.stageName === '砌墙' && entry?.media?.[0]?.id !== id) return;
    if (!file || !['image', 'video'].includes(file.type)) return;
    const sequence = this.viewing = {}, actor = this.data.actor, readSeq = this.readSeq;
    if (this.data.playing) this.setData({ playing: null });
    try {
      const r = await cloud.call(this.data.stageName, 'getDemolitionMedia', this.projectId, { mediaId: id, expectedActor: actor,
        historyVersion: entry.version }, this.data.pilotMode);
      if (!this.unloaded && this.viewing === sequence && readSeq === this.readSeq && this.data.actor === actor) {
        if (file.type === 'video') this.setData({ playing: { version: entry.version, mediaId: id, url: r.url } });
        else wx.previewImage({ current: r.url, urls: [r.url] });
      }
    } catch (err) { if (!this.unloaded && this.viewing === sequence) this.setData({ error: err.message }); }
    finally { if (this.viewing === sequence) this.viewing = null; }
  },
  onHide() { this.hidden = true; this.viewing = null; if (this.data.cloudMode) this.setData({ playing: null }); },
  inputNote(e) { if (!this.data.busy) this.setData({ note: e.detail.value }); },
  inputHandover(e) {
    const key = e.currentTarget.dataset.key;
    if (!this.data.busy && this.data.finalStage && this.data.canInspect && ['items', 'date', 'people'].includes(key)) {
      const handoverErrors = { ...this.data.handoverErrors };
      delete handoverErrors[key];
      this.setData({ handover: { ...this.data.handover, [key]: e.detail.value }, handoverErrors });
    }
  },
  chooseOutcome(e) {
    if (!this.data.busy && this.data.nodeForm?.hours) this.setData({ outcome: e.detail.value });
  },
  inputReason(e) { if (!this.data.busy) this.setData({ reason: e.detail.value }); },
  pickCorrection(e) {
    const row = this.data.water?.editable[Number(e.detail.value)];
    if (row) this.setNodeEditor(row.version);
  },
  cancelCorrection() { this.setNodeEditor(0); },
  setNodeEditor(version) {
    if (this.data.busy || !this.data.canInspect || !this.data.water) return;
    const target = version ? this.data.water.editable.find(row => row.version === version) : this.data.water.next;
    if (version && !target) return;
    const old = version ? this.data.water.active[target.index] : null;
    this.setData({ correctVersion: version, nodeForm: target, reason: '', outcome: old?.outcome || '',
      note: old?.note || '', media: [], checked: [], checkedFlags: [], error: '', notice: '' });
  },
  inputIssueNote(e) { if (!this.data.busy) this.setData({ issueNote: e.detail.value }); },
  inputBasis(e) { if (!this.data.busy) this.setData({ basis: e.detail.value }); },
  check(e) {
    if (this.data.busy) return;
    const checked = e.detail.value;
    this.setData({ checked, checkedFlags: this.data.checks.map((_, i) => checked.includes(String(i))) });
  },
  toggleIssue(e) {
    if (this.data.busy || this.data.cleaningTrial || this.data.pilotMode) return;
    const row = this.data.issues.find(i => i.id === e.currentTarget.dataset.id);
    if (!row) return;
    if (this.data.cloudMode) {
      wx.navigateTo({ url: '/pages/issue-detail/index?projectId=' + encodeURIComponent(this.projectId) + '&issueId=' + encodeURIComponent(row.id) });
      return;
    }
    this.setData({ issueId: this.data.issueId === row.id ? '' : row.id, issueVersion: row.version,
      issueNote: '', basis: '', localStage: '', error: '', notice: '' });
  },
  selectLocalStage(e) { this.setData({ localStage: this.data.localStages[Number(e.detail.value)] || '' }); },
  processIssue(e) {
    if (this.data.busy || !this.data.issueId) return;
    try {
      const state = store.read();
      stage.decideIssue(state, this.projectId, this.data.actor, this.data.issueId, this.data.issueVersion,
        e.currentTarget.dataset.action, { note: this.data.issueNote, basis: this.data.basis, stage: this.data.localStage }, time(), this.data.stageName);
      store.write(state);
      this.refresh();
      this.setData({ notice: '问题处理结果已保存。' });
    } catch (err) { this.refresh(); this.setData({ error: err.message }); }
  },
  currentView(actor, version) {
    const state = store.read();
    const v = stage.view(state, this.projectId, this.data.stageName);
    if (this.unloaded || state.currentUserId !== actor || v.stage.version !== version) throw new Error('账号或验收进度已变化。');
    return v;
  },
  checkCaptureRole(actor, version, action) {
    if (this.data.cloudMode) {
      if (this.unloaded || this.data.reading || !this.data.cloudWritable || this.data.hasPending || this.data.actor !== actor ||
          this.data.stage?.version !== version || !this.data.cloudActions[action]) throw new Error('验收资格或进度已变化。');
      return;
    }
    const v = this.currentView(actor, version);
    if (!(action === 'apply' ? v.canApply : v.canInspect)) throw new Error('当前账号不能为本次验收提交影像。');
  },
  async capture(e) {
    if (this.data.busy || !(this.data.canApply || this.data.canInspect)) return;
    const type = e.currentTarget.dataset.type;
    if (!['image', 'video'].includes(type) || (this.data.pilotMode && type !== 'image')) return;
    const { actor, stage: { version }, media } = this.data;
    if ((this.data.trialWindow || this.data.singleDemolition) && (type !== 'image' || media.length >= 3)) {
      this.setData({ error: '本次现场核对限拍三张照片。' }); return;
    }
    const action = this.data.canApply ? 'apply' : this.data.nodeForm ? (this.data.correctVersion ? 'waterCorrect' : 'waterNode') : 'submit';
    this.setData({ busy: true, error: '', notice: '' });
    try {
      this.checkCaptureRole(actor, version, action);
      if (type === 'image' && media.filter(i => i.type === 'image').length >= 9) throw new Error('最多拍摄 9 张照片。');
      const [item] = await siteMedia.capture(type);
      if (!item) return;
      if (this.data.cloudMode && this.data.reading) await this.readingPromise;
      this.checkCaptureRole(actor, version, action);
      let out;
      if (type === 'image' && (this.data.pilotMode || this.data.trialWindow && this.data.stageName === '木工施工')) {
        try {
          out = await siteMedia.processCarpentryPhoto(item, media.length + 1);
        } catch (err) {
          if (this.data.reading) await this.readingPromise;
          this.checkCaptureRole(actor, version, action);
          this.setData({ error: err.message || `第 ${media.length + 1} 张照片处理失败，请重新拍摄这一张。` });
          return;
        }
      } else {
        out = type === 'image' ? await siteMedia.processPhoto(item) : await siteMedia.processVideo(item);
      }
      if (this.data.cloudMode && this.data.reading) await this.readingPromise;
      this.checkCaptureRole(actor, version, action);
      this.setData({ media: media.concat({
        type, id: item.id, source: 'camera', path: out.path, duration: out.durationSeconds,
        stage: this.data.stageName, capturedAt: item.capturedAt, projectId: this.projectId, actor, version,
        ...(this.data.cloudMode ? { declared: { mediaType: type, source: 'camera', bytes: out.bytes,
          durationSeconds: out.durationSeconds || 0, capturedAt: item.capturedAt, contentType: out.contentType } } : {})
      }) });
    } catch (err) {
      if (!this.unloaded && !/cancel/i.test(err.errMsg || err.message || '')) {
        await this.refresh();
        this.setData({ error: err.message || '拍摄未完成，请重拍。' });
      }
    } finally { if (!this.unloaded) this.setData({ busy: false }); }
  },
  remove(e) {
    if (!this.data.busy) this.setData({ media: this.data.media.filter(i => i.id !== e.currentTarget.dataset.id) });
  },
  preview(e) {
    const path = e.currentTarget.dataset.path;
    try {
      if (!this.data.cloudMode) {
        const v = this.currentView(this.data.actor, this.data.stage.version);
        if (!(this.data.media.some(item => item.path === path) ||
          v.stage.history.some(row => row.media?.some(item => item.path === path && item.type === 'image')))) return;
      }
      else if (!this.data.media.some(m => m.path === path)) return;
      if (path) wx.previewImage({ current: path, urls: [path] });
    } catch (err) { this.refresh(); this.setData({ error: err.message }); }
  },
  async submit(e) {
    if (this.unloaded || this.data.busy || !this.data.stage) return;
    const action = e.currentTarget.dataset.action;
    if (this.data.finalStage && !this.data.reading) {
      if (action === 'submit' && this.data.canInspect) {
        const { errors, handover } = completion.validateHandover(this.data.handover);
        this.setData({ handoverErrors: errors, ...(handover ? {} : { error: '', notice: '' }) });
        if (!handover) return;
      }
      if (action === 'reject' && this.data.canDecide && !this.data.note.trim()) {
        this.setData({ error: '请填写退回原因，再点「退回管家补充资料」。' });
        return;
      }
    }
    if (this.data.cloudMode) return this.submitCloud(action, false);
    const { actor, stage: { version }, note, media, checked, nodeForm, outcome, reason, correctVersion, handover } = this.data;
    const form = { note, media, checked, handover, nodeIndex: nodeForm?.index, outcome, reason, correctVersion,
      ...(nodeForm?.index === 3 ? { secondCoat: true } : {}) };
    this.setData({ busy: true, error: '', notice: '' });
    try {
      const nodeAction = action === 'waterNode' || action === 'waterCorrect';
      if (nodeAction) {
        const current = this.currentView(actor, version);
        if (!current.water || !current.canInspect) throw new Error('当前账号不能记录防水节点。');
        waterproof.record(current.water, action, form, Date.now());
      }
      if (action === 'apply' || nodeAction || (action === 'submit' && !this.data.water)) {
        this.checkCaptureRole(actor, version, action);
        if (!note.trim()) throw new Error('请填写本次验收说明。');
        if (media.filter(i => i.type === 'image').length < 3) throw new Error('本次至少需要 3 张现场照片。');
        if (action === 'submit' && !this.data.checks.every((_, i) => checked.includes(String(i)))) throw new Error('请逐项核对全部 ' + this.data.checks.length + ' 项' + this.data.stageName + '检查项。');
        await persist(media, () => {});
      }
      if (this.unloaded) return;
      const state = store.read();
      const now = Date.now();
      stage.apply(state, this.projectId, actor, version, action, form, time(new Date(now)), this.data.stageName, now);
      store.write(state);
      this.refresh();
      this.setData({ notice: '已保存。' });
    } catch (err) { if (!this.unloaded) { this.refresh(); this.setData({ error: err.message || '保存失败，请重试。' }); } }
    finally { if (!this.unloaded) this.setData({ busy: false }); }
  }
});
