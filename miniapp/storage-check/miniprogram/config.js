// 客户端自包含配置：位于独立小程序包根内，页面只引用本文件（R4）。
// 仅含本地可确定的公开常量；不含 fileID、摘要、允许参与人、已核验状态或凭据。
// 服务端权威配置与固定对象清单只存在于 cloudfunctions/storageCheck/ 内。
'use strict';

module.exports = Object.freeze({
  enabled: false,
  appId: 'wxfb4db1615ac15531',
  envId: 'cloud1-d8gcq5ag39d847723',
  allowedVersions: Object.freeze(['develop', 'trial']),
  batchId: '20261105',
  functionName: 'storageCheck',
  maxObjects: 12,
  maxFileBytes: 20 * 1024 * 1024,
  maxVideoSeconds: 60,
  // 页面会话内本地节流上限（S1）：动作入口与上传入口共用；只代表本次页面打开的本地动作数。
  // 不是批次/总预算硬上限，也不是跨调用计费请求数；总函数次数由受控执行页逐次人工记账。
  maxActionsPerPageSession: 5,
  // 固定清单的 id 投影：event 只允许选择 objectId，不声明项目/路径/归属/可读状态。
  objectIds: Object.freeze(['photo-a-1', 'photo-a-2', 'photo-a-3', 'video-a-1',
    'photo-b-1', 'final-a-1', 'final-unverified']),
  // 各步骤实现状态（供页面如实标注，不把按钮当可部署闭环，R4）。
  steps: Object.freeze({
    G1: '本地准备：chooseMedia → issueTempUpload(清单) → wx.cloud.uploadFile；会话动作上限、离页零上传、失败/未知停同路径重发，成功回调如实记录实际返回；默认关闭不执行',
    G2: '未实现：缺官方同源对象快照/条件写 API，执行阻断',
    G3: '未实现：正式区固化与服务端写保护缺官方 API 依据，执行阻断',
    G4: '本地准备：authorizeRead 仅按清单 objectId 授权；fileID 完整格式、短链期限与媒体查看未验证'
  })
});
