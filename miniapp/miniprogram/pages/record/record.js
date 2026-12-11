const store = require('../../utils/store');
const business = require('../../utils/business');
const { SPACES } = require('../../utils/seed');
const { day, time, validDay } = require('../../utils/date');
const { fail, context } = require('../../utils/ui');
const { persist } = require('../../utils/media');
const siteMedia = require('../../utils/site-media');
const siteClient = require('../../utils/site-record-client');
const draft = require('../../utils/site-record-draft');

Page({
  data: {
    error: '', options: [], optionIndex: 0, spaces: SPACES.map(name => ({ name, selected: false })),
    location: '', note: '', media: [], images: [], videos: [], modeIndex: 0,
    modes: ['模拟拍摄（电脑试用）', '设备相机（待真机核验）'], saving: false, capturing: false,
    submitError: '', mediaHint: '还需 3 张照片，或录制 1 段视频', saveProgress: '',
    cloudMode: false, uploads: [], draftNotice: '', unknownResult: false, draftBlocked: false,
    draftLocked: false, canFinishDraft: false, draftFinished: false, writableBlocked: false,
    // 临时文件暂时无法核对：保留原草稿条目，但当作「暂不可提交」，不上传、不发布。
    mediaUnverified: false,
    // 缺项未决上传：本机草稿缺少影像条目但发送占用仍在，保留原始事实并停止继续准备上传。
    uploadAnomaly: false, uploadAnomalyCount: 0,
    // 管家现场巡检：与师傅日常记录共用拍摄与提交链路，只换发布身份、类别和关联对象。
    inspectionMode: false, inspectionStages: [], inspectionTrades: [],
    inspectionStage: '', inspectionTrade: '', inspectionStageIndex: 0, inspectionTradeIndex: 0
  },
  onLoad(options) {
    this.projectId = options.projectId;
    this.cloudMode = options.mode === 'site';
    this.inspectionMode = options.inspection === '1';
    this.receiptScheduleId = options.review === '1' ? options.scheduleId : '';
    this.epoch = 0;
    this.abandoned = false;
    this.trusted = null;
    this.entry = null;
    this.completed = false;
    // 本机结束失败草稿只作用于本页内存：结束成功后本页不再发送、不再新建。
    this.finishedLocal = false;
    this.finishing = false;
    this.liveToken = '';
    // 发布已发送未决的原负载；恢复只用它，不重拼当前页面值。
    this.publishPayload = null;
    this.publishSent = false;
    this.setData({ cloudMode: this.cloudMode, inspectionMode: this.inspectionMode && this.cloudMode });
    if (this.cloudMode) {
      this.requestId = `site-req-${siteMedia.uid()}`;
      this.setData({ modes: ['设备相机（云端记录）'], modeIndex: 0, uploads: [],
        mediaHint: '还需 3 张照片，或录制 1 段视频' });
      this.initCloud();
      return;
    }
    this.requestId = store.uid('request');
    try {
      const state = store.read();
      const current = context(state, this.projectId);
      const plans = state.schedules.filter(item => item.projectId === this.projectId && business.workerCanPost(state, item, day())).map(item => ({ ...item, label: `${item.trade} · ${item.stage} · ${item.content}` }));
      if (!plans.length) throw new Error('今天没有本人获授权工种的施工安排，或今天为休息／停工日。');
      this.authorId = state.currentUserId;
      this.setData({ ...current, options: plans, schedule: plans[0], today: day() });
    } catch (error) { this.setData({ error: error.message, project: null }); }
  },
  onUnload() { this.abandoned = true; this.epoch += 1; },

  // ===== 云端现场记录模式 =====
  // 可信完整账号只从服务端 getSiteRecordContext 取得，保存在页面内部状态；
  // 页面数据里不出现完整编号。切项目/身份/离页都推进世代，迟到响应不写页面。
  pageActive(snapshot) {
    return !this.abandoned && !!snapshot && this.epoch === snapshot.epoch &&
      !!this.trusted && this.trusted.userId === snapshot.userId &&
      this.trusted.envId === snapshot.envId && this.projectId === snapshot.projectId;
  },
  // 发送前的终止判断：页面仍有效，且这一笔仍是本机唯一当前草稿、未被结束或被新一笔替换。
  // 另一页结束本笔后，本页即便未离页也不得再追加 prepare/upload/confirm/publish。
  requestActive(snapshot) {
    if (!this.pageActive(snapshot)) return false;
    return draft.requestAlive({ envId: snapshot.envId, userId: snapshot.userId, projectId: snapshot.projectId },
      snapshot.requestId);
  },
  async initCloud() {
    const entry = siteClient.checkEntry(this.projectId);
    if (!entry.allowed) {
      this.setData({ error: entry.reason, project: null });
      return;
    }
    this.entry = entry;
    this.setData({ controlledPhotos: entry.cfg.controlledPhotos === true });
    const epoch = ++this.epoch;
    try {
      const ctx = await siteClient.getContext(this.projectId);
      if (!this.pageActive({ epoch, userId: ctx.actorUserId, envId: entry.envId, projectId: this.projectId })) {
        // initCloud 的 trusted 尚未建立，用世代与离页单独判定。
        if (this.abandoned || epoch !== this.epoch) return;
      }
      if (typeof ctx.actorUserId !== 'string' || !ctx.actorUserId) {
        throw new Error('无法确认当前微信身份，已停止。');
      }
      this.trusted = { userId: ctx.actorUserId, envId: entry.envId };
      const pending = entry.cfg.pilotRecord && !this.inspectionMode &&
        (this.receiptScheduleId || !ctx.siteRecordWritable.allowed || entry.cfg.dailyPhotos) &&
        draft.pendingWorkerPublish({ ...this.trusted, projectId: this.projectId });
      if (entry.cfg.dailyPhotos && (ctx.dailyPhotos !== true || !validDay(ctx.today))) {
        throw new Error('按日收件配置待核实，请保留原笔。');
      }
      this.businessDate = entry.cfg.dailyPhotos ? ctx.today : undefined;
      if (this.receiptScheduleId || (entry.cfg.pilotRecord && !ctx.siteRecordWritable.allowed) ||
          (entry.cfg.dailyPhotos && pending && pending.businessDate !== ctx.today)) {
        if (pending && (!this.receiptScheduleId || pending.scheduleId === this.receiptScheduleId)) {
          const frozen = pending.publishPayload;
          this.requestId = pending.requestId;
          this.publishPayload = frozen;
          this.publishSent = true;
          this.setData({ project: ctx.project, account: { name: `成员 ${ctx.actorUserId.slice(-6)}` }, today: ctx.today,
            reviewOnly: true, draftLocked: true, requestId: pending.requestId, location: frozen.location, note: frozen.note,
            schedule: { id: frozen.scheduleId, version: frozen.scheduleVersion } });
          return;
        }
        if (this.receiptScheduleId) throw new Error('当前账号没有这项施工安排的待核对原笔。');
      }
      const plans = (ctx.schedules || []).map(item => ({
        id: item.id, version: item.version, trade: item.trade, stage: item.stage,
        content: item.content, expected: item.expectedDate,
        label: `${item.trade} · ${item.stage} · ${item.content}`
      }));
      // S2：先建立可信上下文并恢复本人既有未决草稿，再检查新写门槛——
      // 「核对本人既有未决结果」不等同于「允许新写入」：当天停写、休息或取消安排
      // 不得阻断未决请求的安全核对；失权（无访问权）在 getContext 即被服务端拒绝，
      // 不会走到这里，草稿零展示。
      // 管家巡检选项只由服务端在有效管家时下发；没有该字段即无权发巡检，不靠页面猜测。
      const inspection = ctx.inspection && Array.isArray(ctx.inspection.stages) &&
        Array.isArray(ctx.inspection.trades)
        ? { stages: ctx.inspection.stages, trades: ctx.inspection.trades } : null;
      this.setData({
        project: { id: ctx.project.id, name: ctx.project.name },
        account: { name: `成员 ${ctx.actorUserId.slice(-6)}` },
        today: ctx.today, options: plans, schedule: plans[0] || null, error: '',
        writableBlocked: false,
        ...(this.data.inspectionMode ? {
          inspectionStages: inspection ? inspection.stages : [],
          inspectionTrades: inspection ? inspection.trades : [],
          inspectionStage: inspection && inspection.stages.length ? inspection.stages[0] : '',
          inspectionTrade: inspection && inspection.trades.length ? inspection.trades[0] : '',
          inspectionStageIndex: 0, inspectionTradeIndex: 0
        } : {})
      });
      this.restoreDraft();
      // 已恢复的未决草稿进入受控核对模式：不检查新写门槛，不开放新编辑。
      if (this.data.draftLocked || this.data.writableBlocked) return;
      const writableReason = (!ctx.siteRecordWritable || !ctx.siteRecordWritable.allowed)
        ? ((ctx.siteRecordWritable && ctx.siteRecordWritable.reason) || '现场记录暂不可写。') : '';
      const blockedReason = this.data.inspectionMode
        ? ((inspection ? '' : '当前账号不是该项目管家，不能发布现场巡检。') || writableReason)
        : ((!ctx.isWorker || !plans.length)
          ? '今天没有本人获授权工种的施工安排，或今天为休息／停工日。'
          : writableReason);
      if (blockedReason) {
        // 已恢复到发布前失败的草稿：即使当前不能新写，也保留页面与「纯本机结束」入口；
        // 不把「今天没有安排／项目停写」当成可以重新提交，提交由 writableBlocked 与安排校验拦住。
        if (this.data.canFinishDraft) {
          // 停写是恢复之后才知道的事实：普通编辑草稿的提示要按最终停写状态重算，
          // 不能沿用「可以发布」。但「上一次结束尚待确认」的说明由恢复分支直接给出，
          // 没有普通草稿的提示字段——此时不得用空字段重算成空字符串，否则用户只看到结束按钮、
          // 看不到上次操作状态与再次确认的原因。
          const patch = { error: blockedReason, writableBlocked: true };
          if (this.noticeBase) {
            patch.mediaHint = this.composeMediaHint(this.data.media, this.data.uploads, false, true);
            patch.draftNotice = this.composeDraftNotice(this.data.media, this.data.uploads, true);
          }
          this.setData(patch);
          return;
        }
        throw new Error(blockedReason);
      }
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      this.setData({ error: error.message || '现场记录入口加载失败。', project: null });
    }
  },
  restoreDraft() {
    if (!this.trusted) return;
    const scope = { envId: this.trusted.envId, userId: this.trusted.userId, projectId: this.projectId };
    const loaded = draft.read(scope);
    if (loaded.state === 'corrupt') {
      this.setData({ draftBlocked: true, draftNotice: loaded.reason });
      return;
    }
    // 上一次解除已由本实例完整核对过：只清理标记，不阻塞新建；清理失败留到下一次新建时再试。
    const resolved = draft.resolveReleased(scope);
    if (resolved.state === 'released') {
      this.setData({ draftNotice: resolved.cleaned
        ? '上一次「结束本机草稿」已核对完成，本机草稿槽已解除，可新建下一笔。'
        : '上一次「结束本机草稿」已核对完成；本机解除标记未能清理，新建时会再次尝试。' });
    } else if (resolved.state === 'pending') {
      // REMOVING，或「已写入 RELEASED 但本实例从未核对过」：都不能自动当成完成。
      // 一律绑定原编号并等用户主动核对；此时新建会被 DRAFT_RELEASE_UNRESOLVED /
      // DRAFT_RELEASE_UNCONFIRMED 拦住，不会静默开放新笔。
      const marker = resolved.marker;
      this.requestId = marker.requestId;
      this.setData({ canFinishDraft: true,
        draftNotice: marker.phase === draft.RELEASE_PHASES.RELEASED
          ? '上一次「结束本机草稿」的完成状态未确认：完整快照仍在，本机草稿槽可能已解除。' +
            '请再次确认核对后，再新建下一笔。'
          : '上一次「结束本机草稿」未确认完成：完整快照已保留，本机草稿槽可能已解除。' +
            '请再次确认完成核对后，再新建下一笔。' });
    }
    if (loaded.state !== 'ok') return;
    const record = loaded.record;
    if (record.state === 'published') {
      // 成功终态不占用草稿槽：兼任账号可以以新编号开始另一类记录。
      this.setData({ draftNotice: '上一笔' + (record.mode === 'inspection' ? '巡检' : '现场记录') +
        '已发布，可开始新的一笔。' });
      return;
    }
    // 兼任账号的草稿槽按账号共享：另一类发布的未完成草稿不得在本页被改写或清除，只提示去对应入口。
    const recordKind = record.mode === 'inspection' ? 'inspection' : 'worker';
    if (recordKind !== (this.data.inspectionMode ? 'inspection' : 'worker')) {
      this.foreignDraft = true;
      this.setData({ draftNotice: '本机草稿属于' + (recordKind === 'inspection'
        ? '现场巡检' : '师傅日常记录') + '，请从对应入口继续；本页不改写、不清除另一类草稿。' });
      return;
    }
    // 发布已发送未决：原编号与原负载锁定，恢复只按原负载核对，不用当前页面值。
    const publishSent = record.publishSent === true || record.state === 'unknown';
    if (publishSent && record.publishPayload) {
      this.requestId = record.requestId;
      this.publishPayload = record.publishPayload;
      this.publishSent = true;
    } else {
      this.requestId = record.requestId;
    }
    const paths = draft.checkPaths(record);
    const stale = new Set(paths.stale);
    const unverified = new Set(paths.unverified);
    const rowById = new Map(record.uploads.map(item => [item.mediaId, item]));
    // 只有「云端已有事实」的上传行才能脱离本机文件：sending/upload_unknown/uploaded/confirmed。
    // prepared 只表示「确证尚未发送」，复核与发送仍要读本机文件，不能仅凭存在上传行就保留失效条目。
    const hasCloudFact = id => {
      const row = rowById.get(id);
      return !!row && row.status !== 'prepared';
    };
    // 已确认上传/已占用发送的影像即使临时路径不可用也保留（云端已有事实，不再需要本地文件）；
    // 确认不存在且仍需本机文件的才移出列表并提示补拍；暂时查不到的条目原样保留，等文件可读后继续。
    const media = record.media.filter(item => !stale.has(item.id) || hasCloudFact(item.id));
    const keptIds = new Set(media.map(item => item.id));
    // 缺项的未决上传行（sending/upload_unknown）：说明磁盘上「影像条目已缺、发送占用仍在」。
    // 这类事实不能静默隐藏，也不能在它未核对前准备新的上传——保留原始行并停止继续发送。
    const orphanPending = record.uploads.filter(item => !keptIds.has(item.mediaId) &&
      (item.status === 'sending' || item.status === 'upload_unknown'));
    const uploadAnomaly = orphanPending.length > 0;
    // 被移出条目的 prepared 行随之丢弃（确证未发送，不留空壳意图）；
    // 其他阶段的行只会出现在保留条目上，按 keptIds 过滤不会丢云端事实。
    // 出现缺项未决行时保留全部原始行：页面据此展示并阻止继续准备上传，不改写磁盘事实。
    const uploads = uploadAnomaly ? record.uploads.slice() : record.uploads.filter(item => keptIds.has(item.mediaId));
    const dropped = record.media.length - media.length;
    // 仍需本机临时文件的条目：没有上传行，或只到 prepared（确证尚未发送）。
    // sending / upload_unknown / uploaded / confirmed 都已有云端事实，
    // 复核它们只走原编号核对，不读本地文件，因此不因「查不到」而阻塞。
    const needsLocalFile = id => {
      const row = rowById.get(id);
      return !row || row.status === 'prepared';
    };
    // 仍需本机文件、但此刻无法核对的条目：保留内容但不当作可提交（不上传、不发布、不换号）。
    const pendingUnverified = media.filter(item => unverified.has(item.id) && needsLocalFile(item.id)).length;
    // 本次核对不到的条目集合：同页移除/补拍后按当前影像与上传阶段重新计算（见 unverifiedPending），
    // 不能让恢复时的旧结论一直挂在页面上。
    this.unverifiedIds = unverified;
    // 提示按当前状态拼装：失效条数与待核对条数随同页编辑变化，冻结/未决上传/收尾提示保持原文。
    this.noticeBase = publishSent
      ? '上次发布结果未知：原提交编号与原负载已锁定，只能用原编号核对，不能换号或修改内容。'
      : record.state === 'failed' ? '上次提交被明确拒绝或被中断，已确认的影像可复用；可修改内容或补拍后继续。'
        : '未完成的草稿已恢复，已确认的影像不会重复上传。';
    this.noticeDropped = dropped;
    // 恢复当时的选择数量：缺项提示据此说明「原有 / 缺失 / 当前」，补拍补足后自动消失。
    this.noticeOriginal = record.media.length;
    this.noticeAnomaly = uploadAnomaly;
    // R6-b：已占用发送/结果未知的影像不再提供「重新上传」，恢复时明确告知只能按原编号核对。
    const sendUnknown = uploads.filter(item => item.status === 'sending' ||
      item.status === 'upload_unknown').length;
    this.noticeSendUnknown = sendUnknown > 0;
    const schedule = this.data.options.find(item => item.id === record.scheduleId) ||
      { id: record.scheduleId, version: record.scheduleVersion };
    this.setData({
      // S2：未决核对卡片回读原提交编号；仅未决锁定态展示，不开放编辑。
      ...(publishSent ? { requestId: record.requestId } : {}),
      // 结束入口只在本机准入真实成立时出现（含在途占位与归档校验事实）；按钮之外的方法入口再同步重读磁盘校验。
      canFinishDraft: draft.inspectFinish(scope, record.requestId).ok,
      location: record.location, note: record.note, media,
      images: media.filter(item => item.mediaType === 'image'),
      videos: media.filter(item => item.mediaType === 'video'),
      uploads,
      schedule: publishSent ? { ...schedule, version: record.scheduleVersion } : schedule,
      ...(record.mode === 'inspection' ? {
        inspectionStage: record.stage || '',
        inspectionTrade: record.trade || '',
        inspectionStageIndex: Math.max(0, this.data.inspectionStages.indexOf(record.stage)),
        inspectionTradeIndex: Math.max(0, this.data.inspectionTrades.indexOf(record.trade))
      } : {}),
      optionIndex: this.data.options.findIndex(item => item.id === record.scheduleId) >= 0
        ? this.data.options.findIndex(item => item.id === record.scheduleId) : 0,
      mediaHint: this.composeMediaHint(media, uploads, uploadAnomaly),
      unknownResult: publishSent,
      draftLocked: publishSent,
      // 暂时无法核对的条目：保留原编号与内容，但不开放提交。
      mediaUnverified: pendingUnverified > 0,
      // 缺项未决行：保留原始事实并阻止继续准备上传（见 submitCloud）。
      uploadAnomaly,
      uploadAnomalyCount: orphanPending.length,
      draftNotice: this.composeDraftNotice(media, uploads)
    });
    if (this.businessDate && record.businessDate !== this.businessDate) {
      this.setData({ writableBlocked: true, draftNotice: '本机保留了其他日期或待核实日期的原笔，请先核对原笔。' });
    }
  },
  // ===== 本机结束失败草稿：只结束本机编辑并保留完整快照 =====
  // 准入与结束一律同步重读磁盘，不接受页面旧快照；零云调用，不自动开启下一笔。
  // 结束成功后本页不再发送任何 prepare/upload/confirm/publish，旧编号由草稿模块拒绝复用。
  finishFailedDraft() {
    if (this.finishedLocal || this.data.draftFinished || this.finishing) return;
    if (!this.cloudMode || this.abandoned || this.data.saving || this.data.capturing || !this.trusted) return;
    const entry = siteClient.checkEntry(this.projectId);
    if (!entry.allowed) { this.setData({ submitError: entry.reason, canFinishDraft: false }); return; }
    const scope = { envId: this.trusted.envId, userId: this.trusted.userId, projectId: this.projectId };
    const inspected = draft.inspectFinish(scope, this.requestId);
    if (!inspected.ok) { this.setData({ submitError: inspected.message, canFinishDraft: false }); return; }
    // 同步置忙：双击不会开出第二个确认框，也不会重复写快照。
    this.finishing = true;
    const release = inspected.mode === 'release';
    const token = { epoch: this.epoch, requestId: this.requestId, userId: scope.userId,
      envId: scope.envId, projectId: scope.projectId, mode: inspected.mode };
    try {
      wx.showModal({
        title: release ? '完成上次未确认的结束' : '结束本机失败草稿',
        content: release
          ? '本机上次「结束」已保留完整快照，但解除未被确认完成。这里只按已保存快照核对并完成本机解除；' +
            '不会重发上传或发布，也不会删除云端旧意图。'
          : '只结束本机这笔尚未发出发布的编辑，并保留完整本机快照；云端旧意图与已上传文件不会删除，也不会改绑原安排。' +
            '结束后需按新的有效安排重新拍摄新建，本机临时影像可能已失效。',
        // 原生契约：confirmText/cancelText 最多 4 个字符，超限会导致弹窗不可用。
        confirmText: release ? '完成核对' : '结束保留',
        cancelText: '取消',
        success: result => this.applyFinishDraft(token, !!(result && result.confirm)),
        fail: () => this.failFinishDraft(token)
      });
    } catch (error) {
      this.failFinishDraft(token);
    }
  },
  // 确认窗口未能打开：只在本页仍有效时提示；失效页静默收尾（只收本实例的忙标志）。
  failFinishDraft(token) {
    this.finishing = false;
    if (!this.pageAliveFor(token)) return;
    this.setData({ submitError: '确认窗口未能打开，本机草稿保持不变。' });
  },
  // 回调归属判断：离页、世代变化、换身份、换项目任一不成立即视为失效页。
  pageAliveFor(token) {
    return !!token && !this.abandoned && token.epoch === this.epoch &&
      token.requestId === this.requestId && this.projectId === token.projectId &&
      !!this.trusted && this.trusted.userId === token.userId && this.trusted.envId === token.envId;
  },
  applyFinishDraft(token, confirmed) {
    try {
      // 失效页的迟到回调（success/fail/异常）：零 setData、整份 data 不变、零持久写、零新增请求。
      if (!this.pageAliveFor(token)) return;
      if (!confirmed) return; // 取消：零持久写、零云调用
      if (this.finishedLocal || this.data.draftFinished || this.data.saving || this.data.capturing) {
        this.setData({ submitError: '确认期间已开始新的操作，未结束；本机草稿保持不变。' });
        return;
      }
      const entry = siteClient.checkEntry(this.projectId);
      if (!entry.allowed) { this.setData({ submitError: entry.reason, canFinishDraft: false }); return; }
      // 同步段内完成：重读磁盘 → 核对准入 → 落归档核验依据 → 写快照并完整回读 →
      // 落解除标记 → 解除 → 推进阶段并按完整预期回读。
      const out = draft.finishLocal({ envId: token.envId, userId: token.userId, projectId: token.projectId },
        token.requestId);
      if (!out.ok) { this.setData({ submitError: out.message }); return; }
      this.finishedLocal = true;
      this.publishPayload = null;
      this.publishSent = false;
      // 本机结束后本页不再有可提交的影像，核对结论一并作废。
      this.unverifiedIds = new Set();
      this.setData({
        draftFinished: true, canFinishDraft: false, draftLocked: false, unknownResult: false,
        saving: false, saveProgress: '', submitError: '', mediaUnverified: false,
        uploadAnomaly: false, uploadAnomalyCount: 0,
        media: [], images: [], videos: [], uploads: [], location: '', note: '',
        spaces: SPACES.map(name => ({ name, selected: false })),
        mediaHint: siteMedia.mediaError([]) || '影像数量已满足，可以发布到云端',
        draftNotice: out.mode === 'release'
          ? '上次「结束本机草稿」已核对完成；云端旧意图未删除。请按有效安排重新拍摄，新建一笔现场记录。'
          : '本机失败草稿已结束并保留；云端旧意图未删除。请返回后按有效安排重新拍摄，新建一笔现场记录。'
      });
    } finally { this.finishing = false; }
  },
  // 「结束本机失败草稿」此刻是否真的可用：同步重读磁盘，与按钮使用同一套准入判定，
  // 避免在入口未渲染时引导用户去点它。
  canFinishNow() {
    if (!this.cloudMode || this.abandoned || !this.trusted || !this.requestId) return false;
    if (this.finishedLocal || this.data.draftFinished) return false;
    return draft.inspectFinish({ envId: this.trusted.envId, userId: this.trusted.userId,
      projectId: this.projectId }, this.requestId).ok;
  },
  // 仍需本机文件（无上传行或只到 prepared）且本次核对不到的条目数。
  // 只按「当前选中的影像 + 当前上传阶段」计算：同页移除、补拍后立即反映到提示与提交条件，
  // 不依赖重进页面，也不因移除无关项而解除对其他条目的保护。
  unverifiedPending(media, uploads) {
    const ids = this.unverifiedIds;
    if (!ids || !ids.size) return 0;
    const rows = new Map((uploads || this.data.uploads || []).map(item => [item.mediaId, item]));
    return (media || []).filter(item => ids.has(item.id) &&
      (!rows.has(item.id) || rows.get(item.id).status === 'prepared')).length;
  },
  // 媒体提示：缺项未决异常优先（本页已暂停），其次停写，再次待核对，最后才落到数量判定。
  // 异常与停写都不得再出现「可以发布」这类会引导用户去提交的提示。
  composeMediaHint(media, uploads, anomaly, writableBlocked) {
    const list = media || this.data.media || [];
    const blocked = anomaly === undefined ? this.data.uploadAnomaly : anomaly;
    if (blocked) {
      return '本页已暂停：草稿缺少影像条目但仍有未决上传，已保留原始事实，不会继续上传或发布。';
    }
    const frozen = writableBlocked === undefined ? this.data.writableBlocked : writableBlocked;
    if (frozen) {
      return '当前不能发布：今天没有可用施工安排或现场记录停写，发布按钮已禁用；草稿内容仍可查看。';
    }
    if (this.unverifiedPending(list, uploads) > 0) {
      return '部分影像的临时文件暂时无法核对，核对通过前不能发布；重新进入本页会重新核对。';
    }
    const rest = this.cloudMode ? siteMedia.mediaError(list) : business.mediaError(list);
    return rest || (this.cloudMode ? '影像数量已满足，可以发布到云端' : '影像数量已满足，可以发布到本机');
  },
  // 提示按当前状态拼装：失效条数、缺项未决行、待核对条数随同页编辑变化；
  // 冻结/未决上传/收尾等仍然成立的提示保持原文，不做整体覆盖。
  // 缺项未决异常是终态：只说明本页已暂停与保留事实，不给本页无法执行的核对指引。
  composeDraftNotice(media, uploads, writableBlocked) {
    const list = media || this.data.media || [];
    const rows = uploads || this.data.uploads || [];
    const frozen = writableBlocked === undefined ? this.data.writableBlocked : writableBlocked;
    if (this.noticeAnomaly) {
      return '本页已暂停：草稿缺少影像条目但仍有未决上传，已保留原始事实，不会继续上传或发布；' +
        '当前没有可在此页执行的核对操作，请保留本机草稿。';
    }
    const parts = [this.noticeBase || ''];
    // 缺项提示不因数量合格而隐藏：给出原有、缺失与当前数量，并按「当前草稿实际的提交条件」说明下一步。
    if (this.noticeDropped > 0 && list.length < this.noticeOriginal) {
      const shortage = this.cloudMode ? siteMedia.mediaError(list) : business.mediaError(list);
      const pending = this.unverifiedPending(list, rows);
      // 停写时发布按钮已禁用：不能再说「可用剩余影像直接发布」，只保留数量事实与停写说明。
      const next = frozen
        ? '当前不能发布：今天没有可用施工安排或现场记录停写，发布按钮已禁用；恢复可写后可继续。'
        : shortage
          ? `还不能发布：${shortage}可补拍补足。`
          : pending ? '暂时无法核对的影像核对通过前不能发布。'
            : '可用剩余影像直接发布。';
      parts.push(`本次恢复原有 ${this.noticeOriginal} 张，其中 ${this.noticeDropped} 张影像的临时文件已失效、未纳入；` +
        `当前 ${list.length} 张。` + next);
    }
    if (this.noticeSendUnknown) {
      parts.push('有影像已进入发送、结果未知：原编号与路径已保留，不会重复上传，请用原编号核对。');
    }
    const pendingCount = this.unverifiedPending(list, rows);
    if (pendingCount) {
      parts.push(`有 ${pendingCount} 个影像的临时文件暂时无法核对，已保留原编号、位置说明与影像条目；` +
        '重新进入本页会重新核对，核对通过前暂不能提交。');
    }
    return parts.filter(Boolean).join('');
  },
  setMedia(media, uploads) {
    const rows = Array.isArray(uploads) ? uploads : (this.data.uploads || []);
    const images = media.filter(item => item.type === 'image' || item.mediaType === 'image');
    const videos = media.filter(item => item.type === 'video' || item.mediaType === 'video');
    const pending = this.unverifiedPending(media, rows);
    this.setData({
      media, images, videos, uploads: rows,
      mediaHint: this.composeMediaHint(media, rows),
      mediaUnverified: pending > 0,
      draftNotice: this.composeDraftNotice(media, rows),
      submitError: ''
    });
  },
  changePlan(event) {
    if (this.data.saving || this.data.capturing || this.data.draftLocked) return;
    const index = Number(event.detail.value);
    if (this.data.media.length) return fail(new Error('已有影像，请先移除后再切换施工安排，避免记录归错工种。'));
    this.setData({ optionIndex: index, schedule: this.data.options[index] });
  },
  // 巡检的关联阶段／工种：与施工安排一样，已有影像后不再切换，避免记录归错对象。
  changeInspectionStage(event) {
    if (this.data.saving || this.data.capturing || this.data.draftLocked) return;
    if (this.data.media.length) return fail(new Error('已有影像，请先移除后再切换巡检阶段。'));
    const index = Number(event.detail.value);
    this.setData({ inspectionStageIndex: index, inspectionStage: this.data.inspectionStages[index] });
  },
  changeInspectionTrade(event) {
    if (this.data.saving || this.data.capturing || this.data.draftLocked) return;
    if (this.data.media.length) return fail(new Error('已有影像，请先移除后再切换巡检工种。'));
    const index = Number(event.detail.value);
    this.setData({ inspectionTradeIndex: index, inspectionTrade: this.data.inspectionTrades[index] });
  },
  inputLocation(event) {
    if (this.data.saving || this.data.draftLocked) return;
    this.updateLocation(event.detail.value);
  },
  updateLocation(location) {
    const parts = location.split(/[、，,；;\n]/).map(value => value.trim()).filter(Boolean);
    this.setData({ location, spaces: SPACES.map(name => ({ name, selected: parts.includes(name) })) });
  },
  toggleSpace(event) {
    if (this.data.saving || this.data.draftLocked) return;
    const name = event.currentTarget.dataset.name;
    const parts = this.data.location.split(/[、，,；;\n]/).map(value => value.trim()).filter(Boolean);
    const next = parts.includes(name) ? parts.filter(value => value !== name) : parts.concat(name);
    this.updateLocation([...new Set(next)].join('、'));
  },
  inputNote(event) { if (!this.data.saving && !this.data.draftLocked) this.setData({ note: event.detail.value }); },
  changeMode(event) {
    if (this.cloudMode) return; // 云模式不提供模拟拍摄切换
    if (this.data.saving || this.data.capturing) return;
    if (this.data.media.length) return fail(new Error('请先移除当前影像，再切换拍摄方式。'));
    this.setData({ modeIndex: Number(event.detail.value) });
  },
  capture(event) {
    if (this.finishedLocal) return; // 已结束本机草稿的旧页不再拍摄，避免看起来像新笔
    if (this.data.saving || this.data.capturing || this.data.draftLocked) return;
    if (this.cloudMode) return this.captureCloud(event);
    return this.captureLocal(event);
  },
  captureLocal(event) {
    const type = event.currentTarget.dataset.type;
    if (type === 'image' && this.data.images.length >= 9) return fail(new Error('每次最多 9 张照片，请先移除再重拍。'));
    if (this.data.modeIndex === 0) {
      this.setMedia(this.data.media.concat({ id: store.uid('media'), type, source: 'simulated', capturedAt: time(), path: '', duration: type === 'video' ? 15 : 0 }));
      return;
    }
    if (typeof wx.chooseMedia !== 'function') return fail(new Error('当前基础库不支持此相机接口，请用模拟拍摄试用，设备拍摄另行核验。'));
    this.setData({ capturing: true });
    wx.chooseMedia({
      count: type === 'image' ? 9 - this.data.images.length : 1, mediaType: [type], sourceType: ['camera'], maxDuration: 60, sizeType: ['compressed'], camera: 'back',
      success: result => {
        const additions = (result.tempFiles || []).map(file => ({ id: store.uid('media'), type, source: 'camera', capturedAt: time(), path: file.tempFilePath, duration: type === 'video' ? Number(file.duration) : 0 }));
        if (!additions.length) return;
        const combined = this.data.media.concat(additions);
        if (combined.filter(item => item.type === 'image').length > 9) return fail(new Error('每次最多 9 张照片。'));
        if (additions.some(item => !item.path || (type === 'video' && (!Number.isFinite(item.duration) || item.duration <= 0 || item.duration > 60)))) return fail(new Error('影像无效或视频超过 60 秒，请重新拍摄。'));
        this.setMedia(combined);
      },
      fail: error => {
        if (/cancel/.test(error.errMsg || '')) return;
        fail(new Error('相机未能打开。请检查设备授权；模拟器请切换为模拟拍摄。已填内容保留。'));
      },
      complete: () => this.setData({ capturing: false })
    });
  },
  // R5：照片/视频走原生处理链，上传的是「处理后导出文件」；
  // 处理失败保留原素材、标记失败并阻断提交（不会上传未经处理的文件）。
  async captureCloud(event) {
    const type = event.currentTarget.dataset.type;
    if (this.data.controlledPhotos && (type !== 'image' || this.data.images.length >= 3)) {
      return fail(new Error('本次开工记录只收三张现场照片。'));
    }
    if (type === 'image' && this.data.images.length >= siteMedia.MEDIA_RULES.MAX_IMAGES) {
      return fail(new Error(`每次最多 ${siteMedia.MEDIA_RULES.MAX_IMAGES} 张照片，请先移除再重拍。`));
    }
    this.setData({ capturing: true, submitError: '' });
    try {
      const additions = await siteMedia.capture(type);
      if (!additions.length) return;
      const prepared = [];
      for (const item of additions) {
        const originalPath = item.path;
        try {
          let out;
          if (this.data.controlledPhotos) {
            out = await siteMedia.processCarpentryPhoto(item, this.data.images.length + prepared.length + 1);
            Object.assign(out, { compressionApplied: true, watermarkApplied: true, sizeVerified: true });
          } else {
            out = item.mediaType === 'image' ? await siteMedia.processPhoto(item) : await siteMedia.processVideo(item);
          }
          item.path = out.path;
          item.originalPath = originalPath;
          item.declared = { ...item.declared, bytes: out.bytes, contentType: out.contentType,
            durationSeconds: out.durationSeconds };
          item.compressionApplied = out.compressionApplied;
          item.watermarkApplied = out.watermarkApplied;
          item.sizeVerified = out.sizeVerified;
          item.processingFailed = false;
        } catch (error) {
          // 原素材保留在页面供移除/重拍；不生成可上传导出文件，也不沿用失效声明。
          item.processingFailed = true;
          item.originalPath = originalPath;
          item.processError = error.message || '影像处理失败。';
        }
        item.watermarkText = item.mediaType === 'image'
          ? siteMedia.photoWatermarkText(item.capturedAt)
          : siteMedia.videoTimeText(item.capturedAt, item.declared.durationSeconds);
        prepared.push(item);
      }
      const combined = this.data.media.concat(prepared);
      const error = siteMedia.mediaError(combined);
      const overLimit = combined.filter(item => item.mediaType === 'image').length > siteMedia.MEDIA_RULES.MAX_IMAGES;
      // 处理失败的影像仍保留在页面供移除/重拍（提交时由 mediaError 阻断）；
      // 只有数量超限或来源/声明非法才整批拒绝。
      if (overLimit || (error && !prepared.some(item => item.processingFailed) &&
          /最多|只允许|重复|不完整|不符合/.test(error))) {
        throw new Error(error || '影像数量超限。');
      }
      this.setMedia(combined);
      const failed = prepared.find(item => item.processingFailed);
      if (failed) this.setData({ submitError:
        `影像处理失败：原素材已保留，请移除后重新拍摄；该影像不会上传。原因：${failed.processError}` });
    } catch (error) {
      this.setData({ submitError: error.message || '设备拍摄未完成，已保留已拍影像。' });
    } finally {
      this.setData({ capturing: false });
    }
  },
  removeMedia(event) {
    if (this.data.saving || this.data.capturing || this.data.draftLocked) return;
    const id = event.currentTarget.dataset.id;
    const row = (this.data.uploads || []).find(item => item.mediaId === id);
    // 已进入发送且结果未知的条目必须保留：移除会丢掉唯一可用来核对的原上传意图，
    // 页面也会在缺项后继续准备新上传。这里拒绝移除并说明按原编号核对。
    if (row && (row.status === 'sending' || row.status === 'upload_unknown')) {
      this.setData({ submitError: '这张影像的上传已进入发送、结果未知：已保留影像与原上传意图，暂不能移除。' +
        '请按原编号核对结果后再处理，不要换号或删除本机草稿。' });
      return;
    }
    // 已完成上传/确认的条目也不能在此移除：丢掉上传行会让进度回退，写盘守卫会拒绝保存，
    // 提交会零请求失败。这里当场保留条目，并按「结束本机草稿」的实际可用状态说明处置：
    // 只有页面确实渲染了该入口、且点击时磁盘准入仍成立，才推荐去点击它；
    // 页面停留期间准入变化（如未决行被其他页面推进为已确认）时按钮仍未渲染，不能引导点击。
    if (row && (row.status === 'uploaded' || row.status === 'confirmed')) {
      const shown = this.data.canFinishDraft === true;
      const fresh = this.canFinishNow();
      const advice = shown && fresh
        ? '若确实要换掉，可先「结束本机失败草稿」保留本机快照，再按有效安排新建一笔。'
        : shown
          ? '「结束本机失败草稿」当前不可用；请保留条目，按原编号核对后再处理，不要换号或删除本机草稿。'
          : '本页没有显示「结束本机失败草稿」入口；请保留草稿，按原编号核对后再处理，' +
            '重新进入本页后按届时显示的操作继续，不要换号或删除本机草稿。';
      this.setData({ submitError: '这张影像已完成上传' + (row.status === 'confirmed' ? '并确认' : '') +
        '：本机不会删除云端文件，直接移除会让已完成的进度回退，所以这里不能移除。' + advice });
      return;
    }
    const media = this.data.media.filter(item => item.id !== id);
    // 只随移除丢掉「确证尚未发送」的 prepared 意图；无行的条目本来就没有上传事实。
    const uploads = (this.data.uploads || []).filter(item => item.mediaId !== id);
    // 移除后立即按当前影像与上传阶段刷新提示与提交条件（不依赖重进页面）。
    this.setMedia(media, uploads);
  },
  previewImage(event) { const urls = this.data.images.filter(item => item.path).map(item => item.path); if (urls.length) wx.previewImage({ current: event.currentTarget.dataset.path, urls }); },

  // 成功文件复用，只重试失败文件；每个确认完成后立即落盘，
  // 写盘失败必须停止下一发送（不继续上传、不发布）。
  // 媒体固化：prepare→落盘上传意图→占用发送→临时上传→确认。
  // R6-b：prepared 只表示「确证尚未发送」；发起 upload 之前先落盘并回读 sending
  // （已占用发送、可能已发生），写盘失败零发送；回调落盘失败也停在 sending，不退回可重发。
  // R6-a：固化查无结果不证明临时上传未完成，sending/upload_unknown 只核对原意图与
  // 可确认事实，不重传、不换号、不换路径、不覆盖；明确发送前失败仍可修复。
  // 每次异步返回到下一远端动作之前都核对页面世代与完整作用域，
  // 离页晚回只保存落盘事实、不发起新固化。
  async uploadAll(media, snapshot) {
    const controlled = siteClient.checkEntry(this.projectId).cfg.controlledPhotos === true;
    const dailyBinding = snapshot.businessDate ? { businessDate: snapshot.businessDate } : {};
    const binding = { scheduleId: snapshot.scheduleId, scheduleVersion: snapshot.scheduleVersion,
      trade: snapshot.trade, expectedActorUserId: snapshot.userId, requestId: snapshot.requestId, ...dailyBinding };
    const sendPhoto = async (row, item) => {
      if (!controlled) return siteMedia.upload(row.cloudPath, item.path, snapshot.envId);
      const bytes = wx.getFileSystemManager().readFileSync(item.path);
      const response = await siteClient.call('receiveSiteRecordPhoto', this.projectId, { ...binding,
        uploadId: row.uploadId, photoBase64: wx.arrayBufferToBase64(bytes) });
      return response.fileID;
    };
    const existing = new Map((this.data.uploads || []).map(item => [item.mediaId, item]));
    const uploads = [];
    const stale = () => { const e = new Error('页面已失效'); e.kind = 'stale'; throw e; };
    const recoverable = message => {
      const e = new Error(message); e.kind = 'recoverable'; return e;
    };
    const persistUploads = () => {
      const saved = draft.finish(snapshot.requestId, { uploads: uploads.slice(), state: 'uploading' }, snapshot);
      if (!saved) {
        const e = new Error('本机上传进度无法保存，已停止后续上传与发布；请返回核对后再试。');
        e.kind = 'durable'; throw e;
      }
      if (this.pageActive(snapshot)) {
        this.setData({ uploads: uploads.slice(),
          saveProgress: '影像已上传并确认 ' + uploads.length + '/' + media.length });
      }
    };
    // R6-b：发送前先把「已占用发送、可能已发生」落盘并回读核对同一作用域/编号/路径/阶段；
  // 写盘失败或回读不一致一律零发送（磁盘仍停在 prepared，属明确未发送的可修复状态）。
  // 回调落盘失败时磁盘停在 sending，同样不允许重发——绝不退回可重发状态。
  // R6-c：发送占用必须独占。两个页面可能各持 prepared 并同时等待只读核对返回，因此先在同一
  // 同步操作内读磁盘、按完整作用域与原意图确认该行仍是 prepared，再写 sending——中间没有任何
  // await，另一页无法靠「同阶段重写」插进来取得发送资格。磁盘已在 sending/upload_unknown/
  // uploaded/confirmed 的调用只能观测，不得发送。
  const diskRow = () => {
    const disk = draft.read(snapshot);
    const inScope = disk.state === 'ok' && disk.record.requestId === snapshot.requestId &&
      disk.record.envId === snapshot.envId && disk.record.userId === snapshot.userId &&
      disk.record.projectId === snapshot.projectId;
    return inScope ? disk.record.uploads : null;
  };
  const occupySend = index => {
    const staged = { ...uploads[index], status: 'sending' };
    const before = diskRow();
    const current = before ? before.find(item => item.mediaId === staged.mediaId) : null;
    if (!current || current.status !== 'prepared' ||
        current.uploadId !== staged.uploadId || current.cloudPath !== staged.cloudPath) {
      const e = new Error('该影像的发送占用已由其他页面取得或上传进度已前移，本次不再发送；请用原编号核对，不重传、不换路径。');
      e.kind = 'occupied'; throw e;
    }
    uploads[index] = staged;
    persistUploads();
    const after = diskRow();
    const row = after ? after.find(item => item.mediaId === staged.mediaId) : null;
    if (!row || row.status !== 'sending' || row.uploadId !== staged.uploadId ||
        row.cloudPath !== staged.cloudPath) {
      const e = new Error('无法确认本机已记录本次上传占用，已停止发送；请返回核对后再试。');
      e.kind = 'durable'; throw e;
    }
    return staged;
  };
  const confirmBody = row => ({
      requestId: snapshot.requestId, uploadId: row.uploadId, fileID: row.fileID, ...dailyBinding,
      ...(snapshot.mode === 'inspection'
        ? { mode: 'inspection', stage: snapshot.stage, trade: snapshot.trade }
        : { scheduleId: snapshot.scheduleId, scheduleVersion: snapshot.scheduleVersion,
          trade: snapshot.trade })
    });
    const resultBody = row => ({ requestId: snapshot.requestId, uploadId: row.uploadId, ...dailyBinding });
    const finalize = async (row, index) => {
      if (!this.requestActive(snapshot)) stale();
      let confirmed;
      try {
        confirmed = await siteClient.confirmUpload(this.projectId, confirmBody(row));
      } catch (error) {
        if (!this.requestActive(snapshot)) stale();
        let check = null;
        try { check = await siteClient.uploadResult(this.projectId, resultBody(row)); }
        catch (ignored) { check = null; }
        if (!this.requestActive(snapshot)) stale();
        if (check && check.found && check.state === 'confirmed') {
          uploads[index] = { ...row, status: 'confirmed',
            fileID: row.fileID || check.uploadFileID || '',
            attemptId: check.attemptId || null };
          persistUploads();
          return;
        }
        throw recoverable('正式固化结果未知：原编号与原上传路径已保留，请稍后用原编号核对，不换路径、不重发。');
      }
      if (!this.requestActive(snapshot)) stale();
      uploads[index] = { ...row, status: 'confirmed',
        attemptId: confirmed.attemptId || null };
      persistUploads();
    };
    for (const item of media) {
      if (item.processingFailed) {
        throw recoverable('存在处理失败的影像，已保留原素材并停止上传。');
      }
      const known = existing.get(item.id);
      if (known && known.status === 'confirmed') { uploads.push(known); continue; }
      if (!this.requestActive(snapshot)) stale();
      let row;
      if (known && known.uploadId) {
        // 已有原意图：先只读核对；已确认则复用，不重传、不换路径。
        let check;
        try { check = await siteClient.uploadResult(this.projectId, resultBody(known)); }
        catch (error) {
          throw recoverable('固化结果仍未知：原编号与原路径已保留，请稍后用原编号核对，不要重传或换号。');
        }
        if (!this.requestActive(snapshot)) stale();
        if (check && check.found && check.state === 'confirmed') {
          uploads.push({ ...known, status: 'confirmed',
            fileID: known.fileID || check.uploadFileID || '',
            attemptId: check.attemptId || known.attemptId });
          persistUploads();
          continue;
        }
        // R6-a/R6-b：固化查无结果只说明「尚无确认回执」，不证明临时上传未完成。
        // sending / upload_unknown 都属「已占用发送、可能已发生」：只保留原意图与可确认事实，
        // 不重传、不换号、不换路径、不覆盖。
        if (known.status === 'sending' || known.status === 'upload_unknown') {
          throw recoverable('上传结果仍未知：原上传编号与路径已保留，请稍后用原编号核对；不重传、不换号、不覆盖。');
        }
        row = { ...known };
        if (known.status === 'prepared') {
          // 明确「尚未发送」：先占用发送再发送一次（发送前失败仍可修复）。
          uploads.push(row);
          row = occupySend(uploads.length - 1);
          let fileID;
          try { fileID = await sendPhoto(row, item); }
          catch (error) {
            row = { ...row, status: 'upload_unknown' };
            uploads[uploads.length - 1] = row;
            persistUploads();
            throw recoverable('上传结果未知：原上传编号与路径已保留，请稍后用原编号核对，不要重传或换号。');
          }
          row = { ...row, fileID, status: 'uploaded' };
          uploads[uploads.length - 1] = row;
          persistUploads();
        } else {
          // uploaded：上传已明确成功，继续原有确认流程，不重传。
          uploads.push(row);
        }
      } else {
        const prepared = await siteClient.prepareUpload(this.projectId, {
          requestId: snapshot.requestId, declared: item.declared, ...dailyBinding,
          ...(controlled ? { photoSlot: media.indexOf(item), expectedActorUserId: snapshot.userId,
            photoDigest: siteClient.photoDigest(item.path) } : {}),
          ...(snapshot.mode === 'inspection'
            ? { mode: 'inspection', stage: snapshot.stage, trade: snapshot.trade }
            : { scheduleId: snapshot.scheduleId, scheduleVersion: snapshot.scheduleVersion,
              trade: snapshot.trade })
        });
        if (controlled && prepared.controlledPhotos !== true) throw recoverable('当前收件窗口尚未就绪，请保留原照片。');
        if (!this.requestActive(snapshot)) stale();
        // 发送上传前先落盘原意图（明确尚未发送）；写盘失败直接停止，零上传调用。
        row = { mediaId: item.id, uploadId: prepared.uploadId,
          cloudPath: prepared.cloudPath, fileID: '', declared: item.declared, status: 'prepared' };
        uploads.push(row);
        persistUploads();
        if (!this.requestActive(snapshot)) stale();
        // 真正发送之前再占用一次：此后即使响应丢失/晚回，磁盘也不会停在可重发的 prepared。
        row = occupySend(uploads.length - 1);
        let fileID;
        try { fileID = await sendPhoto(row, item); }
        catch (error) {
          // 已发送但结果未知：改记 upload_unknown 并落盘，保留原编号与原路径；
          // 该次落盘若失败，磁盘仍为 sending，同样不允许重发——不换路径、不重传、不静默解锁。
          row = { ...row, status: 'upload_unknown' };
          uploads[uploads.length - 1] = row;
          persistUploads();
          throw recoverable('上传结果未知：原上传编号与路径已保留，请稍后用原编号核对，不要重传或换号。');
        }
        row = { ...row, fileID, status: 'uploaded' };
        uploads[uploads.length - 1] = row;
        persistUploads();
      }
      if (!this.requestActive(snapshot)) stale(); // 上传返回后、发起确认之前
      await finalize(row, uploads.length - 1);
    }
    return uploads;
  },
  // 发布已发送未决：只用持久化的原负载核对，不重新上传、不重拼当前页面值、不换号。
  // S3-a：核对请求一律以磁盘上的同一冻结负载为准，页面内可能被改写的负载不参与核对，
  // 也不得充当原请求恢复正例；核对阶段的任何服务端拒绝都不解锁、不清负载、不自动重发。
  async retryPublish(snapshot, reviewOnly = false) {
    const scope = { envId: this.trusted ? this.trusted.envId : '',
      userId: this.trusted ? this.trusted.userId : '', projectId: this.projectId };
    const stored = draft.read(scope);
    const frozen = stored.state === 'ok' && stored.record.requestId === this.requestId &&
      draft.matches(stored.record, scope) && stored.record.publishPayload &&
      stored.record.publishPayload.requestId === this.requestId
      ? stored.record.publishPayload : null;
    if (!frozen || !this.publishPayload || this.publishPayload.requestId !== this.requestId) {
      return this.rejectSubmit('原发布负载缺失，已停止，不换号重发。');
    }
    // 页面内存负载与冻结负载不一致时，以冻结负载覆盖，绝不按页面当前值恢复或重拼。
    this.publishPayload = frozen;
    this.setData({ saving: true, submitError: '', saveProgress: '用原编号核对上次发布结果…' });
    try {
      if (reviewOnly) {
        await siteClient.call('getSiteRecordReceipt', this.projectId, { ...frozen, expectedActorUserId: snapshot.userId });
        if (!this.requestActive(snapshot)) return;
      } else {
        await siteClient.publish(this.projectId, frozen);
      }
      const saved = draft.finish(snapshot.requestId, { state: 'published' }, scope);
      if (!this.pageActive(snapshot)) return; // 迟到成功不写页面、不导航
      if (reviewOnly && !saved) return this.rejectSubmit('已核实发布回执，本机原笔暂未结束，请再次核对。');
      this.completed = true;
      this.publishSent = false;
      this.setData({ saving: false, saveProgress: '', unknownResult: false, draftLocked: false,
        canFinishDraft: false,
        draftNotice: saved ? '同编号结果已核对，未重复发布。' : '同编号结果已核对；本机记录未能更新，请返回列表核对。' });
      wx.showToast({ title: '已发布', icon: 'success' });
      this.backToRecords();
    } catch (error) {
      if (!this.pageActive(snapshot)) return; // 迟到结果只终结原请求
      // S3-a：核对阶段的显式拒绝一律不能证明原提交未生效——两笔同号同负载请求
      // 都可能在回执查询后交错，原请求随后提交成功，核对请求在事务内被拒绝。
      // 不解锁、不改写草稿、不清除冻结负载、不自动重发；保留主动同号核对入口。
      const kind = error && error.kind ? error.kind : 'unknown';
      this.setData({ saving: false, saveProgress: '', submitError: (kind === 'unknown'
        ? '结果仍未知：'
        : '服务端拒绝但无法确认上次提交结果：') +
        '原编号与原负载已保留，请稍后用原编号核对，请勿换号或清除草稿。' });
    }
  },
  rejectSubmit(message) { this.setData({ saving: false, submitError: message }); },
  backToRecords() {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    const previous = pages[pages.length - 2];
    if (previous && previous.route === 'pages/project/project') {
      previous.setData({ tab: 'records', recordDate: '' });
    }
    wx.navigateBack();
  },
  async submitCloud() {
    if (this.data.saving || this.data.capturing || this.completed || this.data.draftBlocked) return;
    if (this.data.reviewOnly) {
      if (!this.trusted) return;
      const snapshot = { ...this.trusted, projectId: this.projectId, requestId: this.requestId, epoch: this.epoch };
      if (this.requestActive(snapshot)) return this.retryPublish(snapshot, true);
      return;
    }
    if (this.receiptScheduleId) return;
    // 本机草稿已结束：旧页只保留结果，不得再发起 prepare/upload/confirm/publish。
    if (this.finishedLocal || this.data.draftFinished) {
      this.setData({ submitError: '本机这笔草稿已结束并保留；请返回后按有效安排重新拍摄，新建一笔。' });
      return;
    }
    // 草稿属于另一类发布（巡检 / 师傅日常记录）：本页不改写、不清除，也不发布。
    if (this.foreignDraft) {
      this.setData({ submitError: '本机草稿属于另一类发布，请从对应入口继续；本页不会改写或清除它。' });
      return;
    }
    // 今天没有可用安排或项目停写：只保留「本机结束」这条纯本机处理，不得当作可以重新提交。
    if (this.data.writableBlocked) {
      this.setData({ submitError: '当前不能新建或重新提交（' + (this.data.error || '今天没有可用安排或项目暂不可写') +
        '）；本机失败草稿仍可结束并保留。' });
      return;
    }
    // 缺项未决行：本机已知「影像条目缺失但发送占用仍在」，不得在此之上准备新的上传。
    // 说明与本页媒体提示、草稿说明保持一致：已暂停、保留原始事实、本页无核对操作。
    if (this.data.uploadAnomaly) {
      this.setData({ submitError: '本页已暂停：草稿缺少影像条目但仍有未决上传，已保留原始事实，不会上传或发布；' +
        '当前没有可在此页执行的核对操作，请保留本机草稿。' });
      return;
    }
    // 临时文件暂时核对不到的草稿：按当前影像与上传阶段判断（移除/补拍后同步生效），
    // 这里先于任何准备/上传/发布动作返回。
    if (this.unverifiedPending(this.data.media, this.data.uploads) > 0) {
      this.setData({ submitError: '部分影像的临时文件暂时无法核对；已保留原编号、位置说明与影像条目，' +
        '请移除该条、补拍，或重新进入本页重新核对后再发布；核对通过前不会上传或发布。' });
      return;
    }
    const entry = siteClient.checkEntry(this.projectId);
    if (!entry.allowed || !this.trusted || !this.entry) {
      this.setData({ submitError: '现场记录入口或可信身份不可用，已停止；不会回落本机假成功。' });
      return;
    }
    const inspection = this.data.inspectionMode === true;
    if (entry.cfg.controlledPhotos && !this.publishPayload && (this.data.media.length !== 3 ||
        this.data.media.some(item => item.declared?.contentType !== 'image/jpeg' || item.declared.bytes > 512 * 1024))) {
      this.setData({ submitError: '本次请现场拍摄三张 JPEG 照片，每张处理后最多 512 KiB。' });
      return;
    }
    if (!inspection && (!this.data.schedule || !this.data.schedule.id)) {
      this.setData({ submitError: '今天没有可用的施工安排，不能发布；请返回后按有效安排新建。' });
      return;
    }
    if (inspection && (!this.data.inspectionStage || !this.data.inspectionTrade)) {
      this.setData({ submitError: '请选择本次巡检关联的施工阶段与工种。' });
      return;
    }
    const snapshot = inspection
      ? {
        requestId: this.requestId, projectId: this.projectId,
        mode: 'inspection', stage: this.data.inspectionStage, trade: this.data.inspectionTrade,
        scheduleId: null, scheduleVersion: null,
        userId: this.trusted.userId, envId: this.trusted.envId,
        epoch: this.epoch, location: this.data.location, note: this.data.note
      }
      : {
        requestId: this.requestId, projectId: this.projectId,
        ...(this.businessDate ? { businessDate: this.businessDate } : {}),
        scheduleId: this.publishPayload ? this.publishPayload.scheduleId : this.data.schedule.id,
        scheduleVersion: this.publishPayload ? this.publishPayload.scheduleVersion : this.data.schedule.version,
        trade: (this.data.schedule && this.data.schedule.trade) || '',
        userId: this.trusted.userId, envId: this.trusted.envId,
        epoch: this.epoch, location: this.data.location, note: this.data.note
      };
    if (this.publishSent && this.publishPayload) return this.retryPublish(snapshot);
    const mediaErrorText = siteMedia.mediaError(this.data.media);
    if (mediaErrorText) { this.setData({ submitError: mediaErrorText }); return; }
    if (!this.data.location.trim() || !this.data.note.trim()) {
      this.setData({ submitError: '请填写施工位置与现场说明。' }); return;
    }
    const record = {
      schema: draft.SCHEMA, envId: this.trusted.envId, userId: this.trusted.userId,
      projectId: this.projectId, requestId: this.requestId,
      ...(snapshot.businessDate ? { businessDate: snapshot.businessDate } : {}),
      ...(inspection
        ? { mode: 'inspection', stage: snapshot.stage, trade: snapshot.trade }
        : { scheduleId: snapshot.scheduleId, scheduleVersion: snapshot.scheduleVersion }),
      location: this.data.location, note: this.data.note,
      media: this.data.media.map(item => ({ id: item.id, mediaType: item.mediaType, source: item.source,
        path: item.path, capturedAt: item.capturedAt, declared: item.declared })),
      uploads: (this.data.uploads || []).slice(), state: 'uploading',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    // 本页在途占位随草稿同一次写入落盘（不额外增加写盘次数）：
    // 另一页结束本笔前必须看到该占位而拒绝结束，避免「一边结束、一边还在发送」。
    const liveToken = draft.newLiveToken();
    try {
      draft.save(record, liveToken);
    } catch (error) {
      this.setData({ submitError: error.message || '草稿无法保存到本机，已停止发送。' });
      return;
    }
    this.liveToken = liveToken;
    this.setData({ saving: true, submitError: '', unknownResult: false, saveProgress: '准备上传…' });
    try {
      const uploads = await this.uploadAll(this.data.media, snapshot);
      // uploadAll 返回后再次检查：覆盖「最后一个 confirm 期间离页」的窗口。
      if (!this.requestActive(snapshot)) { const e = new Error('页面已失效'); e.kind = 'stale'; throw e; }
      const payload = {
        requestId: this.requestId,
        ...(snapshot.businessDate ? { businessDate: snapshot.businessDate } : {}),
        ...(snapshot.mode === 'inspection'
          ? { mode: 'inspection', stage: snapshot.stage, trade: snapshot.trade }
          : { scheduleId: snapshot.scheduleId, scheduleVersion: snapshot.scheduleVersion }),
        location: snapshot.location.trim(),
        note: snapshot.note.trim(),
        media: uploads.map(item => ({ uploadId: item.uploadId, fileID: item.fileID, declared: item.declared }))
      };
      // 发送 publish 之前冻结原负载；写盘失败零发送。
      if (!draft.markPublishSent(snapshot.requestId, payload, snapshot)) {
        const e = new Error('本机发布负载无法保存，已停止发送；请返回核对后再试。');
        e.kind = 'durable'; throw e;
      }
      this.publishPayload = payload;
      this.publishSent = true;
      // 发送 publish 前最后一次检查页面/身份/项目世代。
      if (!this.requestActive(snapshot)) { const e = new Error('页面已失效'); e.kind = 'stale'; throw e; }
      const result = await siteClient.publish(this.projectId, payload);
      const saved = draft.finish(snapshot.requestId, { state: 'published' }, snapshot);
      if (!this.pageActive(snapshot)) return; // 迟到成功不写页面、不导航
      this.completed = true;
      this.publishSent = false;
      this.setData({ saving: false, saveProgress: '', canFinishDraft: false,
        draftNotice: saved ? '已发布，同项目成员可立即查看。' : '已发布；本机记录未能更新，请返回列表核对。' });
      wx.showToast({ title: '已发布', icon: 'success' });
      this.backToRecords();
    } catch (error) {
      if (error && error.kind === 'stale') return; // 离页/切项目/身份变化：只保留已落盘事实
      const kind = error && error.kind ? error.kind : 'unknown';
      const stored = draft.read(snapshot);
      const current = stored.state === 'ok' && stored.record.requestId === this.requestId
        ? stored.record : null;
      // S3-a：失败能否清除负载，判据是「发布请求是否已带着冻结负载发出、结果是否仍可能由
      // 同号调用完成」，不是「是不是首次调用」。磁盘是跨页面权威事实，旧页已卸载也成立。
      // 已确认成功终态：迟到拒绝不写盘、不写页面，不降级其他页面已核对的结果。
      if (current && current.state === 'published') return;
      // R6-c：本页没有取得发送占用（另一页面已占用或进度已前移）。不改写磁盘、不降级为
      // 「明确失败」以免把在途发送说成可修复重发；只在本页提示按原编号核对。
      if (error && error.kind === 'occupied') {
        if (!this.pageActive(snapshot)) return;
        this.setData({ saving: false, saveProgress: '', submitError: error.message });
        return;
      }
      const sent = !!(current && current.publishPayload &&
        current.publishPayload.requestId === this.requestId &&
        (current.publishSent === true || current.state === 'unknown'));
      if (sent) {
        // 已发送：本次响应无论是未知还是显式拒绝，都只描述这一次调用，不能证明同号请求
        // 未提交；保留原编号与冻结负载、维持未决，绝不清除其他页面正在恢复的依据。
        // finish 迁移守卫保证 published 终态不被降级。
        draft.finish(snapshot.requestId, { state: 'unknown' }, snapshot);
        if (!this.pageActive(snapshot)) return; // 迟到拒绝不写页面
        this.setData({ saving: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: (kind === 'unknown'
            ? '发布结果未知：'
            : '服务端拒绝但无法确认上次提交结果：') +
            '原编号与原负载已保留，请用原编号核对，请勿换号或清除草稿。' });
      } else {
        // 仅确证发生在发布发送前的可修复失败：保留已确认影像与内容，允许补拍/重新编辑，不自动重试。
        draft.finish(snapshot.requestId, { state: 'failed', publishSent: false, publishPayload: undefined }, snapshot);
        this.publishPayload = null;
        this.publishSent = false;
        if (!this.pageActive(snapshot)) return;
        // 本次失败后重新按磁盘事实判定「本机结束」入口，不靠页面猜测。
        const storedNow = draft.read(snapshot);
        const finishable = storedNow.state === 'ok' && storedNow.record.requestId === this.requestId &&
          draft.isFinishable(storedNow.record) && draft.liveOthers(storedNow.record, this.liveToken) === 0;
        this.setData({ saving: false, saveProgress: '', unknownResult: false, draftLocked: false,
          canFinishDraft: finishable,
          submitError: error.message || '提交失败，已填内容与已上传影像保留。' });
      }
    } finally {
      // 只释放本页自己的占位；失败/离页/异常都会走到这里，不清别的页面或别的请求。
      draft.leaveLive(snapshot.requestId, liveToken, snapshot);
      this.liveToken = '';
    }
  },
  async submit() {
    if (this.cloudMode) return this.submitCloud();
    if (this.data.saving || this.data.capturing || this.completed) return;
    const input = { requestId: this.requestId, projectId: this.projectId, scheduleId: this.data.schedule && this.data.schedule.id, scheduleVersion: this.data.schedule && this.data.schedule.version, location: this.data.location, note: this.data.note, media: this.data.media };
    try {
      const state = store.read();
      if (state.currentUserId !== this.authorId) throw new Error('试用身份已变化，请返回重新进入。');
      business.validateRecord(state, input, day());
      this.setData({ saving: true, submitError: '', saveProgress: '正在保存到本机…' });
      await persist(input.media, (done, total) => this.setData({ saveProgress: `本机影像保存 ${done}/${total}` }));
      const fresh = store.read();
      if (fresh.currentUserId !== this.authorId) throw new Error('试用身份已变化，请返回重新进入。');
      const next = business.publishRecord(fresh, input, day(), time(), store.uid('record'));
      store.write(next);
      this.completed = true;
      wx.showToast({ title: '已发布到本机', icon: 'success' });
      const pages = getCurrentPages();
      const previous = pages[pages.length - 2];
      if (previous && previous.route === 'pages/project/project') previous.setData({ tab: 'records', recordDate: '' });
      wx.navigateBack();
    } catch (error) {
      this.setMedia(input.media);
      this.setData({ submitError: error.message || '本机文件保存失败，已填内容和影像保留，请重试。', saveProgress: '', saving: false });
    }
  }
});
