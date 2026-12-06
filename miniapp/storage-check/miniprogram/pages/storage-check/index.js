// 隔离测试页（本地准备件）：独立小程序包内唯一页面，不接生产首页。
// 真实模块引用：../../config.js 位于本包根内；显式目标环境、本地版本门槛、固定清单 objectId。
// S1：上传入口与动作入口共用会话动作上限；每次发送冻结对象/素材/返回路径；
// 每个异步后续发送点核对页面世代与有效性；离页不继续上传；失败/未知停同路径重发。
'use strict';
const config = require('../../config.js');

const RESULT_KEYS = ['ok', 'code', 'message', 'action', 'objectId', 'projectId',
  'cloudPath', 'digest', 'bytes', 'storageAttempts', 'databaseAttempts'];

Page({
  data: {
    enabled: false,
    envAllowed: false,
    notice: '验证入口默认关闭：本地准备包，真实执行未放行。',
    objectIds: config.objectIds.slice(),
    selectedObjectId: config.objectIds[0],
    actions: [
      { key: 'issueTempUpload', label: 'G1 取清单临时路径', enabled: true },
      { key: 'verifyMedia', label: 'G2 同一内容校验（未实现）', enabled: false },
      { key: 'authorizeRead', label: 'G4 按清单授权读取（准备）', enabled: true }
    ],
    steps: config.steps,
    assets: [],
    busy: false,
    actionsUsed: 0,
    maxActionsPerPageSession: config.maxActionsPerPageSession,
    uploadBlocked: false,
    lastUpload: null,
    resultText: '',
    result: null
  },
  onLoad() {
    // 页面世代：异步返回后据此判断页面是否仍有效；重新进入属人工执行清单，不建持久恢复框架。
    this.active = true;
    this.epoch = (this.epoch || 0) + 1;
    // 零请求：关闭状态不初始化云环境、不调用任何 wx.cloud 接口。
    if (config.enabled !== true) {
      this.setData({ enabled: false });
      return;
    }
    let info = null;
    try {
      info = wx.getAccountInfoSync && wx.getAccountInfoSync().miniProgram;
    } catch (error) { info = null; }
    // 本地版本门槛：客户端 envVersion 只是本地条件，不是服务端可信版本证明。
    const envAllowed = !!info && info.appId === config.appId &&
      config.allowedVersions.includes(info.envVersion);
    if (!envAllowed) {
      this.setData({ enabled: false, envAllowed: false,
        notice: '仅目标小程序开发版/体验版可用；本地门槛不满足，零请求。' });
      return;
    }
    wx.cloud.init({ env: config.envId });
    this.setData({ enabled: true, envAllowed: true,
      notice: '显式目标环境已绑定；会话动作上限仅本地节流，总次数由受控执行页人工记账。' });
  },
  onUnload() {
    this.active = false;
    this.epoch = (this.epoch || 0) + 1;
    this.setData({ busy: false, resultText: '页面已卸载，本次上传停止；不继续发送。' });
  },
  pageValid(epoch) { return this.active === true && this.epoch === epoch; },
  // 会话内本地节流上限：两个发送入口共用，人工总预算不在此处强制。
  canSendAction() {
    return this.data.enabled === true && this.active === true && !this.data.busy &&
      config.objectIds.includes(this.data.selectedObjectId) &&
      this.data.actionsUsed < config.maxActionsPerPageSession;
  },
  canUpload() {
    return this.canSendAction() && !this.data.uploadBlocked && this.data.assets.length > 0 &&
      !!this.data.assets[0].tempFilePath;
  },
  beginAction(extra) {
    this.setData({ busy: true, actionsUsed: this.data.actionsUsed + 1,
      resultText: '', result: null, ...(extra || {}) });
  },
  stopUpload(message) {
    // 失败或结果未知后停住本次上传：不自动清除、不换号、不重发同路径。
    this.setData({ uploadBlocked: true, busy: false, resultText: message });
  },
  onSelectObject(event) {
    const index = Number(event.detail.value);
    this.setData({ selectedObjectId: this.data.objectIds[index] || this.data.objectIds[0] });
  },
  // 素材注入仅限隔离测试页；保留 tempFilePath 供 G1 上传，只读取官方返回的大小/时长。
  chooseAssets() {
    if (!this.data.enabled || this.data.busy || typeof wx.chooseMedia !== 'function') return;
    wx.chooseMedia({
      count: config.maxObjects, mediaType: ['image', 'video'], sourceType: ['album', 'camera'],
      success: result => {
        const files = (result.tempFiles || []).map(item => ({
          tempFilePath: item.tempFilePath,
          bytes: Number(item.size) || 0,
          mediaType: item.fileType === 'video' ? 'video' : 'image',
          durationSeconds: item.fileType === 'video' ? Number(item.duration) || 0 : 0
        }));
        const invalid = files.some(item => !item.tempFilePath || item.bytes <= 0 ||
          item.bytes > config.maxFileBytes ||
          (item.mediaType === 'video' && item.durationSeconds > config.maxVideoSeconds));
        if (invalid || files.length > config.maxObjects) {
          this.setData({ assets: [], resultText: '素材超出上限或缺少临时路径，已在发送前拒绝，未发起云调用。' });
          return;
        }
        this.setData({ assets: files, resultText: '' });
      },
      fail: () => this.setData({ resultText: '未选择素材，未发起云调用。' })
    });
  },
  callCheck(data, objectId) {
    return new Promise(resolve => {
      wx.cloud.callFunction({
        name: config.functionName,
        config: { env: config.envId },
        data: { ...data, objectId,
          envVersion: (wx.getAccountInfoSync && wx.getAccountInfoSync().miniProgram.envVersion) || '' },
        success: res => resolve((res && res.result) || {}),
        fail: () => resolve({ ok: false, code: 'CALL_FAILED', message: '云调用结果未知，已停止。' })
      });
    });
  },
  // G1：冻结本次对象/素材 → 取清单路径 → 后续异步发送前核对页面有效性与冻结对应关系 → 上传一次。
  async uploadTemp() {
    if (!this.canUpload()) return;
    const epoch = this.epoch;
    const objectId = this.data.selectedObjectId;
    const filePath = this.data.assets[0].tempFilePath;
    this.beginAction();
    const issued = await this.callCheck({ action: 'issueTempUpload' }, objectId);
    // 离页、世代变化、对象/素材变化都不继续发送，且不让旧请求串用新素材。
    if (!this.pageValid(epoch) || this.data.selectedObjectId !== objectId ||
        !this.data.assets[0] || this.data.assets[0].tempFilePath !== filePath) {
      this.stopUpload('页面已失效或对象／素材已变化，本次上传停止，零重发。');
      return;
    }
    if (!issued.ok || !issued.cloudPath || typeof wx.cloud.uploadFile !== 'function') {
      this.stopUpload(`${issued.code || 'NOT_IMPLEMENTED'}：未取得清单路径，停止上传，不重发同路径。`);
      return;
    }
    const cloudPath = issued.cloudPath;
    wx.cloud.uploadFile({
      cloudPath, filePath,
      success: res => {
        if (!this.pageValid(epoch)) return; // 离页晚回：不写页面、不继续
        const fileID = res && res.fileID ? String(res.fileID) : '';
        this.setData({ busy: false,
          lastUpload: { objectId, cloudPath, returnedFileID: fileID, status: 'success' },
          resultText: `上传已执行并收到实际返回结果：fileID=${fileID || '（未返回）'}；对象=${objectId}；路径=${cloudPath}。` });
      },
      fail: error => {
        if (!this.pageValid(epoch)) return;
        this.stopUpload(`上传失败或结果未知，已停止同路径重发；原因=${(error && error.errMsg) || '未知'}。请由受控执行页人工核对后再决定。`);
      }
    });
  },
  async onAction(event) {
    const action = event.currentTarget.dataset.action;
    if (!this.canSendAction()) return;
    if (!['issueTempUpload', 'authorizeRead'].includes(action)) {
      this.setData({ resultText: '该步骤未实现或缺官方 API 依据，已在发送前拒绝。' });
      return;
    }
    const epoch = this.epoch;
    const objectId = this.data.selectedObjectId;
    this.beginAction();
    const raw = await this.callCheck({ action }, objectId);
    if (!this.pageValid(epoch)) return; // 离页晚回不写页面
    const safe = {};
    for (const key of RESULT_KEYS) if (raw[key] !== undefined) safe[key] = raw[key];
    // 不展示短链、签名、fileID、完整身份或摘要以外的内容。
    this.setData({ busy: false, result: safe,
      resultText: `${raw.code || 'OK'}：${raw.message || '动作已完成'}` });
  }
});
