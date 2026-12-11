const withWorker = rows => rows.map(row => ({ ...row,
  workerLabel: row.workerUserId ? '成员 ' + row.workerUserId.slice(-6) : '责任人待核实' }));
const blank = () => ({
  archiveNote: '', archiveReady:false, tasks: [], subscriptions: [], reminderNotice: '', taskError: '', subscribing: false,
  slots: [], selectedTrades: [], projects: [], project: null, members: [], invitations: [], schedules: [], records: [], history: [],
  canJoin: false, canBind: false, invite: '', number: '', date: '', cursor: null, scheduleCursor: null,
  report: null, blocked: '', role: '', trade: '', roles: [], loading: false, error: ''
});
const trades = ['拆改', '泥瓦', '水电', '防水', '木工', '油漆', '美缝', '安装', '保洁'];
Page({
  data: { ...blank(), trades, stageNames: require('../../utils/seed').STAGES, actions: { apply: '完工申请', submit: '提交验收', accept: '通过',
    reject: '退回', sendBack: '退回师傅', arrange: '安排返工' } },
  onLoad(options = {}) {
    this.seq = 0;
    if (options.projectId && options.task) this.message = { id:options.projectId, key:options.task };
  },
  onHide() {
    this.cleanArchive();
    this.seq++;
    this.actor = '';
    this.setData(blank());
  },
  onUnload() { this.resume = null; this.onHide(); },
  onShow() { return this.load(this.resume); },
  home() { return this.load(null); },
  refresh() { return this.load(this.target || null); },
  async load(target) {
    this.cleanArchive();
    const seq = ++this.seq;
    this.target = target;
    this.resume = null;
    this.actor = '';
    this.setData({ ...blank(), loading: true });
    try {
      const view = await getApp().request('listMyProjects', {});
      if (seq !== this.seq) return;
      this.actor = view.actorUserId;
      if (this.message && view.projects.some(p=>p.id===this.message.id))
        target = this.target = { id:this.message.id,actor:this.actor };
      if (!target || target.actor !== this.actor || !view.projects.some(p => p.id === target.id)) {
        this.target = null;
        this.setData({ slots: view.slots || [], projects: view.projects, canJoin: !!view.canJoin, canBind: !!view.canBind, loading: false });
        return;
      }
      const request = (name, payload = {}) => this.request(name, payload, seq);
      const { project, members } = await request('getMembers');
      const { schedules, pagination } = await request('listSchedules');
      let tasks = [], subscriptions = [], taskError = '', jobs = [];
      if (project.workflows) {
        try {
          ({tasks, subscriptions} = await request('listReleaseTasks'));
          if (!Array.isArray(tasks) || !Array.isArray(subscriptions)) throw Error('待办资料不完整');
        } catch (err) {
          if (['IDENTITY_UNAVAILABLE','NO_ACCESS','ENTRY_DISABLED'].includes(err.code)) throw err;
          tasks=[]; subscriptions=[]; taskError='待办未能核实，请重新读取。';
        }
        if (project.roles.includes('师傅')) jobs = (await request('getExtraSchedule')).tasks;
      }
      const stage = project.canReadStage && !project.workflows ? await request('getDemolitionAcceptance') : { history: [] };
      const report = project.canReadReport ? (await request('getTodayTradeReport')).todayReport : null;
      const invitations = project.canInvite ? (await request('listInvitations')).invitations : [];
      if (project.canAssign) invitations.push(...(await request('listInvitations', { role: '管家' })).invitations);
      const date = target.date || '';
      const records = [];
      let cursor;
      do {
        const page = await request('listSiteRecords', { ...(date ? { date } : {}), ...(cursor ? { cursor } : {}) });
        records.push(...page.records);
        cursor = page.pagination.hasMore ? page.pagination.nextCursor : null;
      } while (target.anchor && cursor && records.length < target.count && !records.some(r => r.id === target.anchor));
      if (seq !== this.seq) return;
      const roles = project.canInvite ? ['师傅', '设计师', '家庭成员'] : [];
      if (project.canAssign) roles.push('管家');
      if (project.canInvite && !project.hasOwner) roles.unshift('主业主');
      const arrangements = withWorker(schedules).concat(jobs.map(job=>({...job,startDate:job.start})))
        .sort((a,b)=>a.startDate.localeCompare(b.startDate));
      this.setData({ tasks, subscriptions, taskError, project: { ...project, worker: project.roles.includes('师傅'), manager: project.roles.includes('管家') },
        members: members.map(m => ({ ...m, removable: project.canInvite && !m.roles.some(r => ['负责人','管家','主业主'].includes(r)),
          candidate: project.canTransfer && !m.roles.includes('主业主') })), schedules: arrangements, invitations, roles, records, cursor, date, loading: false,
        scheduleCursor: pagination.nextCursor, report, history: stage.history, blocked: project.readOnly ? '' : stage.submitBlocked || '' }, () => {
        if (seq !== this.seq) return;
        if (this.message?.id===project.id) {
          const key = this.message.key;
          this.message=null;
          return this.openTask({currentTarget:{dataset:{key}}});
        }
        if (!target.anchor) return;
        const index = records.findIndex(r => r.id === target.anchor);
        if (index >= 0) wx.pageScrollTo({ selector: '#report-' + index, duration: 0 });
      });
    } catch (error) {
      if (seq === this.seq) this.fail(error, true);
    }
  },
  fail(error, clear) {
    if (clear || ['NO_ACCESS', 'IDENTITY_UNAVAILABLE', 'ENTRY_DISABLED'].includes(error.code)) {
      this.cleanArchive();
      this.seq++;
      this.actor = '';
      this.setData(blank());
    }
    this.setData({ loading: false, error: error.message || '暂时无法读取，请重试。' });
  },
  request(action, payload, seq) {
    if (seq !== this.seq) throw Error('页面已关闭。');
    return getApp().request(action, { ...payload, expectedActor: this.actor,
      ...(this.target ? { projectId: this.target.id } : {}) });
  },
  open(event) {
    const id = event.currentTarget.dataset.id;
    if (this.data.projects.some(p => p.id === id)) return this.load({ id, actor: this.actor });
  },
  filter(event) {
    if (this.data.project) return this.load({ id: this.data.project.id, actor: this.actor, date: event.detail.value || '' });
  },
  chooseRole(e) { this.setData({ role: this.data.roles[e.detail.value], trade: '', selectedTrades: [], invite: '' }); },
  chooseTrade(e) {
    const values = Array.isArray(e.detail.value) ? e.detail.value : [trades[e.detail.value]];
    this.setData({ selectedTrades: values, trade: values.join('、'), invite: '' });
  },
  create(e) {
    const projectId = e.currentTarget.dataset.id;
    if (this.data.slots.includes(projectId)) return this.run('createReleaseProject',
      { projectId, name: e.detail.value.name }, () => this.load({ id: projectId, actor: this.actor }));
  },
  memberAction(e) {
    const { action, user, label } = e.currentTarget.dataset;
    const project = this.data.project, seq = this.seq;
    if (!project || this.data.loading || project.readOnly) return;
    const text = { removeMember: '将' + label + '移出此项目？历史记录会保留。',
      requestOwnerChange: '邀请' + label + '接任主业主？原邀请将失效，对方接受后原主业主转为家庭成员。',
      acceptOwnerChange: '确认由本人接任本项目主业主，负责后续确认和验收？' };
    if (!text[action]) return;
    wx.showModal({ title: '请核对成员变更', content: text[action], success: res => {
      if (res.confirm && seq === this.seq) this.run(action, { userId: user, targetUserId: user,
        expectedVersion: project.version, offerId: project.offerId }, () => {
        if (action === 'requestOwnerChange') wx.showToast({ title: '等待本人接受', icon: 'none' });
        return this.refresh();
      });
    } });
  },
  async subscribe(e) {
    const spec = this.data.subscriptions.find(item=>item.kind===e.currentTarget.dataset.kind);
    if (!spec || this.data.subscribing || this.data.loading) return;
    const seq=this.seq;
    this.setData({subscribing:true,reminderNotice:''});
    try {
      const answer = await new Promise((success,fail)=>wx.requestSubscribeMessage({tmplIds:[spec.templateId],success,fail}));
      if (seq!==this.seq) return;
      const accepted = answer[spec.templateId]==='accept';
      await this.request('setReleaseSubscription',{kind:spec.kind,templateId:spec.templateId,accepted,
        requestId:'opt-'+Date.now()+'-'+Math.random().toString(36).slice(2)},seq);
      if (seq===this.seq) this.setData({reminderNotice:accepted?'已登记一次提醒。':'未订阅，仍可办理全部待办。'});
    } catch {
      if (seq===this.seq) this.setData({reminderNotice:'未能核实订阅结果，仍可办理全部待办。'});
    } finally { if (seq===this.seq) this.setData({subscribing:false}); }
  },
  async openTask(e) {
    const key = e.currentTarget.dataset.key;
    if (!this.data.project || this.data.loading) return;
    return this.run('listReleaseTasks',{},result=>{
      const task=result.tasks.find(row=>row.key===key);
      this.setData({tasks:result.tasks,taskError:task?'':'这条待办已处理或已变化，请查看最新列表。'});
      if (!task) return;
      const {kind,id,version,workerOnly,date}=task;
      if (kind==='correction') return this.visit({currentTarget:{dataset:{
        page:'correction',id,kind:task.recordKind,correctionId:task.correctionId
      }}});
      if (kind==='invite' || kind==='transfer') {
        const i=this.data.invitations.findIndex(row=>row.id===id);
        if (kind==='invite' && i<0) return this.refresh();
        wx.pageScrollTo({selector:kind==='invite'?'#approval-'+i:'#offer',duration:0});
        return;
      }
      const page={daily:'record',stage:'stage-acceptance',extra:'extras',warranty:'warranty',issue:'issue-detail',
        rectification:'issue-detail',material:'materials'}[kind];
      this.workflow({currentTarget:{dataset:{page,stage:kind==='stage'?id:'',id,version,workerOnly,date}}});
    });
  },
  workflow(e) {
    const { page, stage, id, version, workerOnly, date } = e.currentTarget.dataset;
    const project = this.data.project;
    if (!project?.workflows || !this.actor || this.data.loading || !['issues','materials','stage-acceptance','design','extras','warranty','issue-detail','record'].includes(page)) return;
    const acceptance = page === 'stage-acceptance';
    if (acceptance && (!project.canReadStage || !this.data.stageNames.includes(stage))) return;
    getApp().session = { actor: this.actor, projectId: project.id };
    this.resume = { ...this.target, date: this.data.date };
    const path = acceptance || page==='record' ? page+'/'+page : page + '/index';
    const key={warranty:'id',extras:'id',materials:'batchId','issue-detail':'issueId',record:'scheduleId'}[page];
    wx.navigateTo({ url: '/pages/' + path + '?mode=cloud&projectId=' + encodeURIComponent(project.id) +
      (acceptance ? '&stage=' + encodeURIComponent(stage) : '') +
      (key && id ? '&'+key+'='+encodeURIComponent(id) : '') + (workerOnly ? '&work=1' : '') +
      (version ? '&todoVersion='+version : '') + (date ? '&todoDate='+encodeURIComponent(date) : '') });
  },
  async visit(e) {
    const { page, id, inspection, kind } = e.currentTarget.dataset;
    const project = this.data.project;
    if (!project || this.data.loading || !['schedule','record','correction'].includes(page)) return;
    let query = '?projectId=' + encodeURIComponent(project.id);
    const seq = this.seq;
    if (page === 'correction') {
      query += '&recordId=' + encodeURIComponent(id) + '&recordKind=' + encodeURIComponent(kind || 'worker');
      if (kind === 'inspection' && project.manager) {
        const row = this.data.records.find(r => r.id === id);
        const correctionId = e.currentTarget.dataset.correctionId || row?.pendingInspectionCorrectionId;
        if (correctionId) query += '&reviewCorrectionId=' + encodeURIComponent(correctionId);
      }
    } else if (page === 'schedule' && id) query += '&scheduleId=' + encodeURIComponent(id);
    else if (inspection) query += '&inspection=1';
    getApp().session = { actor: this.actor, projectId: project.id };
    this.resume = { ...this.target, date: this.data.date, count: this.data.records.length,
      anchor: page === 'correction' ? id : '' };
    wx.navigateTo({ url: '/pages/' + page + '/' + page + query });
  },
  privacy() {
    const fail=()=>this.setData({error:'隐私保护指引暂时无法打开，请稍后重试。'});
    if (typeof wx.openPrivacyContract!=='function') return fail();
    this.setData({error:''});
    wx.openPrivacyContract({fail});
  },
  cleanArchive() {
    if (!this.archive) return;
    const {dir}=this.archive;
    this.archive=null;
    try { wx.getFileSystemManager().rmdirSync(dir,true); } catch { /* 目录可能尚未创建。 */ }
  },
  async exportArchive() {
    if (!this.data.project?.canExport || this.data.loading) return;
    const seq=this.seq;
    this.cleanArchive();
    this.setData({loading:true,archiveReady:false,error:'',archiveNote:'正在核对档案，请留在此页。'});
    try {
      const info=await this.request('exportProjectArchive',{},seq);
      if(seq!==this.seq) return;
      if(!/^archive_[a-zA-Z0-9_-]+$/.test(info.archiveId) || !/^[^\\/]+\.zip$/.test(info.filename) ||
        info.actorUserId!==this.actor || info.projectId!==this.data.project.id || !info.parts?.length)
        throw Error('档案信息不完整。');
      const fs=wx.getFileSystemManager(), {sha256Hex}=require('../../utils/sha256-hex');
      const dir=wx.env.USER_DATA_PATH+'/'+info.archiveId, path=dir+'/'+info.filename;
      fs.mkdirSync(dir);
      this.archive={dir,path,info};
      let size=0;
      for(let index=0;index<info.parts.length;index++) {
        const part=await this.request('readArchivePart',{archiveId:info.archiveId,index},seq);
        if(seq!==this.seq) return;
        const bytes=wx.base64ToArrayBuffer(part.base64);
        if(part.index!==index || part.archiveId!==info.archiveId || sha256Hex(new Uint8Array(bytes))!==info.parts[index])
          throw Error('分段核对失败，请重新导出。');
        if(index) fs.appendFileSync(path,bytes); else fs.writeFileSync(path,bytes);
        const saved=fs.readFileSync(path,undefined,size,bytes.byteLength);
        if(sha256Hex(new Uint8Array(saved))!==info.parts[index]) throw Error('保存不完整，请检查手机空间。');
        size+=bytes.byteLength;
        this.setData({archiveNote:'已核对 '+(index+1)+' / '+info.parts.length+' 段'});
      }
      if(size!==info.bytes) throw Error('档案不完整。');
      this.setData({archiveReady:true,archiveNote:'核对完成。含项目地址、费用和影像，请仅发送给获授权的人。离开页面将清理本机副本。'});
    } catch(e) {
      if(seq===this.seq) {
        this.cleanArchive();
        this.setData({archiveNote:'',error:e.code ? e.message : '未能完整导出，请检查空间和网络后重试。'});
      }
    } finally { if(seq===this.seq) this.setData({loading:false}); }
  },
  async shareArchive() {
    if(!this.data.archiveReady || !this.archive || this.data.loading) return;
    const {info,path}=this.archive, seq=this.seq;
    this.setData({loading:true});
    try {
      const result=await this.request('verifyProjectArchive',{archiveId:info.archiveId},seq);
      if(seq!==this.seq) return;
      if(result.sha256!==info.sha256 || result.actorUserId!==this.actor || result.projectId!==info.projectId)
        throw Error('档案归属已变化。');
      wx.shareFileMessage({filePath:path,fileName:info.filename,fail:()=>{
        if(seq===this.seq) this.setData({error:'未发送档案。'});
      }});
    } catch(e) {
      if(seq===this.seq) {
        this.cleanArchive();
        this.setData({error:'未核实档案或当前权限，已停止发送。',archiveNote:'',archiveReady:false});
      }
    } finally { if(seq===this.seq) this.setData({loading:false}); }
  },
  archiveDecision(e) {
    const project=this.data.project, decision=e.currentTarget.dataset.decision, seq=this.seq;
    if(!project?.canExport || project.archiveTier!=='期满待负责人决定') return;
    wx.showModal({title:'确认登记档案决定',content:decision==='retain'?'继续保留本项目档案？':'仅登记删除申请，本次不会删除资料。',
      success:r=>{if(r.confirm && seq===this.seq) this.run('decideArchive',{decision,version:project.version},()=>this.refresh());}});
  },
  async run(action, payload, success) {
    if (this.data.loading) return;
    const seq = this.seq;
    this.setData({ loading: true, error: '' });
    try {
      const result = await this.request(action, payload, seq);
      if (seq !== this.seq) return;
      this.setData({ loading: false });
      return success(result);
    } catch (error) {
      if (seq === this.seq) this.fail(error, false);
    }
  },
  join(e) {
    return this.run('applyInvitation', { invitationCode: e.detail.value.code }, () => this.home());
  },
  bindNumber() {
    if (this.data.canBind) return this.run('requestBindingNumber', {}, r => this.setData({ number: r.bindingNumber }));
  },
  invite() {
    const { role, trade, project } = this.data;
    if (!this.data.roles.includes(role) || !role || (role === '师傅' && !trade)) return;
    return this.run('createInvitation', { role, trades: this.data.selectedTrades },
      r => this.setData({ invite: r.invitationCode }));
  },
  approve(e) {
    const row = this.data.invitations.find(i => i.id === e.currentTarget.dataset.id);
    if (row) return this.run('approveInvitation',
      { invitationId: row.id, role: row.role, applicantNumber: e.detail.value.number }, () => this.refresh());
  },
  more() {
    const { cursor, date, records } = this.data;
    if (cursor) return this.run('listSiteRecords', { cursor, ...(date ? { date } : {}) },
      page => this.setData({ records: records.concat(page.records), cursor: page.pagination.hasMore ? page.pagination.nextCursor : null }));
  },
  moreSchedules() {
    const { scheduleCursor, schedules } = this.data;
    if (scheduleCursor) return this.run('listSchedules', { cursor: scheduleCursor },
      page => this.setData({ schedules: schedules.concat(withWorker(page.schedules)).sort((a,b)=>a.startDate.localeCompare(b.startDate)), scheduleCursor: page.pagination.nextCursor }));
  },
  preview(e) {
    const { record, media, version, type } = e.currentTarget.dataset;
    if (!this.data.project) return;
    const stage = !!version;
    return this.run(stage ? 'getDemolitionMedia' : 'getSiteRecordMediaAccess',
      { mediaId: media, ...(stage ? { historyVersion: Number(version) } : { recordId: record }) }, result => {
        this.resume = { id: this.data.project.id, actor: this.actor, date: this.data.date,
          anchor: record, count: this.data.records.length };
        const seq = this.seq;
        const fail = () => {
          if (seq === this.seq) this.setData({ error: '影像未打开，请再点一次。' });
        };
        if (type === 'video') wx.previewMedia({ sources: [{ url: result.url, type }], fail });
        else wx.previewImage({ urls: [result.url], fail });
      });
  }
});
