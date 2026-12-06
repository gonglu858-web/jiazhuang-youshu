// 服务端固定测试对象清单（冻结，R1/R2/R3 的唯一对象事实来源）。
// event 只选择 objectId：项目、路径、fileID、允许参与人、允许动作、已核验状态、
// 冻结字节/格式/时长/内容摘要/版本都不由调用方声明，也不由客户端布尔打开。
// 清单字段是「执行页人工核验素材后冻结的受审值」，不是平台对象事实；
// verifyMedia 必须用官方同源快照与之比对，缺能力即阻断（G2 未实现）。
'use strict';
const crypto = require('node:crypto');

const ENV = 'cloud1-d8gcq5ag39d847723';
const TEMP = 'temp/site-storage-check/20261105/';
const FINAL = 'final/site-storage-check/20261105/';
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function fixedObject(spec) {
  const content = Buffer.from(`synthetic-storage-check-${spec.id}-content`);
  const cloudPath = `${spec.zone === 'final' ? FINAL : TEMP}${spec.id}.${spec.ext || 'jpg'}`;
  return Object.freeze({
    id: spec.id,
    envId: ENV,
    zone: spec.zone,
    cloudPath,
    // 合成占位：官方 fileID 完整格式（可能含 env.bucket）未验证，不据此声称可部署。
    fileID: `cloud://${ENV}/${cloudPath}`,
    fileIDFormatVerified: false,
    projectId: spec.projectId,
    purpose: spec.purpose,
    allowedOpenids: Object.freeze(spec.allowedOpenids.slice()),
    allowedActions: Object.freeze(spec.allowedActions.slice()),
    verified: spec.verified === true,
    version: 'synthetic-v1',
    mediaType: spec.mediaType,
    bytes: content.byteLength,
    contentType: spec.contentType,
    durationSeconds: spec.durationSeconds,
    content,
    digest: sha256(content)
  });
}

const objects = Object.freeze([
  fixedObject({ id: 'photo-a-1', zone: 'temp', projectId: 'synthetic-project-a',
    purpose: 'A 项目师傅首次上传归属与本人可读',
    allowedOpenids: ['synthetic-openid-a'],
    allowedActions: ['issueTempUpload', 'verifyMedia', 'authorizeRead'], verified: true,
    mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }),
  fixedObject({ id: 'photo-a-2', zone: 'temp', projectId: 'synthetic-project-a',
    purpose: 'A 项目同批照片',
    allowedOpenids: ['synthetic-openid-a'],
    allowedActions: ['issueTempUpload', 'verifyMedia'], verified: true,
    mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }),
  fixedObject({ id: 'photo-a-3', zone: 'temp', projectId: 'synthetic-project-a',
    purpose: 'A 项目同批照片',
    allowedOpenids: ['synthetic-openid-a'],
    allowedActions: ['issueTempUpload', 'verifyMedia'], verified: true,
    mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }),
  fixedObject({ id: 'video-a-1', zone: 'temp', projectId: 'synthetic-project-a',
    purpose: 'A 项目已知时长短视频',
    allowedOpenids: ['synthetic-openid-a'],
    allowedActions: ['issueTempUpload', 'verifyMedia'], verified: true,
    mediaType: 'video', contentType: 'video/mp4', durationSeconds: 15, ext: 'mp4' }),
  fixedObject({ id: 'photo-b-1', zone: 'temp', projectId: 'synthetic-project-b',
    purpose: '仅 B 成员可读的对照素材',
    allowedOpenids: ['synthetic-openid-b'],
    allowedActions: ['issueTempUpload', 'authorizeRead'], verified: true,
    mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }),
  fixedObject({ id: 'final-a-1', zone: 'final', projectId: 'synthetic-project-a',
    purpose: 'A 项目已核验候选正式对象（G4 短链对照）',
    allowedOpenids: ['synthetic-openid-a'],
    allowedActions: ['authorizeRead'], verified: true,
    mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }),
  fixedObject({ id: 'final-unverified', zone: 'final', projectId: 'synthetic-project-a',
    purpose: '未核验对象反例：不得换链',
    allowedOpenids: ['synthetic-openid-a'],
    allowedActions: [], verified: false,
    mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 })
]);

module.exports = Object.freeze({
  schema: 'storage-check-manifest/1',
  envId: ENV,
  batchId: '20261105',
  tempPrefix: TEMP,
  finalPrefix: FINAL,
  objects,
  note: '合成清单；字节/摘要/版本均为受审冻结值，不代表平台对象事实。'
});
