'use strict';
// 仅操作独立离线快照。输入导出器须保留数据库类型并在一致的检查点导出全部集合。
// 临时 ZIP 分段可重新生成，不纳入业务恢复。恢复输出只用于隔离核验，不连接生产。
const crypto=require('node:crypto');
const collections=Object.freeze(('users app_admins projects project_members invitations member_task_guard audit_events '+
  'schedules schedule_revisions schedule_receipts schedule_occupancy site_records site_record_receipts media_assets '+
  'site_record_corrections site_record_correction_receipts issues issue_history issue_receipts issue_rectifications '+
  'stage_acceptance_history material_batches material_receipts extra_work extra_work_files extra_work_file_parts '+
  'extra_work_receipts design_records design_files design_file_parts design_receipts warranty_records warranty_receipts '+
  'project_archive_exports release_reminder_grants release_reminder_history').split(' '));
const hash=data=>crypto.createHash('sha256').update(data).digest('hex');
function verify(snapshot) {
  const {source,checkpoint,db}=snapshot;
  if(!source || !Number.isFinite(Date.parse(checkpoint)) || !db || !db.projects?.length)
    throw Error('环境、检查点或项目缺失');
  const projects=new Set(db.projects.map(r=>r._id));
  for(const name of collections) {
    const rows=db[name];
    if(!Array.isArray(rows) || new Set(rows.map(r=>r._id)).size!==rows.length ||
      rows.some(r=>typeof r._id!=='string' || !r._id || (r.projectId && !projects.has(r.projectId))))
      throw Error('集合缺失、编号重复或项目归属错误 '+name);
  }
  const users=new Set(db.users.map(r=>r._id));
  if(db.project_members.some(r=>!projects.has(r.projectId) || !users.has(r.userId)) ||
    db.projects.some(r=>!users.has(r.ownerUserId))) throw Error('项目或成员缺少对应账号');
  const media=new Map(db.media_assets.map(r=>[r._id,r]));
  for(const row of db.site_records) for(const item of row.media||[]) {
    const asset=media.get(item.id);
    if(asset?.status!=='confirmed' || asset.recordId!==row._id || asset.projectId!==row.projectId)
      throw Error('施工记录缺少绑定影像');
  }
  function refs(row,items) {
    for(const item of items||[]) {
      if(item.kind==='file') continue;
      const asset=media.get(item.id);
      if(asset?.status!=='confirmed' || asset.projectId!==row.projectId ||
        (item.fileID && item.fileID!==asset.finalFileID)) throw Error('业务影像台账不完整');
    }
  }
  for(const row of db.stage_acceptance_history) refs(row,row.media);
  for(const row of db.issues) refs(row,row.originalMedia);
  for(const row of db.issue_rectifications) refs(row,row.submission?.media);
  for(const row of db.site_record_corrections)
    refs(row,[row.previous,row.replacement,...(row.previousMedia||[])].filter(Boolean));
  for(const row of [...db.warranty_records,...db.material_batches,...db.extra_work]) {
    refs(row,row.media);
    for(const entry of row.history||[]) refs(row,entry.media||entry.evidence);
  }
  for(const prefix of ['extra_work','design']) {
    const parts=db[prefix+'_file_parts'];
    for(const file of db[prefix+'_files']) {
      const rows=parts.filter(p=>(p.documentId||p.fileId)===file._id).sort((a,b)=>a.part-b.part);
      if(rows.length!==file.next || rows.some((r,i)=>r.part!==i) ||
        (file.recordId && rows.reduce((n,r)=>n+Buffer.from(r.base64,'base64').length,0)!==file.bytes))
        throw Error('资料分段缺失');
    }
  }
  const assets=db.media_assets.filter(r=>r.status==='confirmed' || r.finalFileID);
  if(assets.some(a=>!a.finalFileID || !projects.has(a.projectId) || !/^[a-f0-9]{64}$/.test(a.frozen?.sha256)))
    throw Error('影像缺少原件依据');
  return assets;
}
function crypt(key,label,bytes,open=false) {
  if(!Buffer.isBuffer(key)||key.length!==32) throw Error('需要独立的 32 字节备份密钥');
  const nonce=open?bytes.subarray(0,12):crypto.randomBytes(12);
  const cipher=(open?crypto.createDecipheriv:crypto.createCipheriv)('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(label));
  if(open) {
    cipher.setAuthTag(bytes.subarray(12,28));
    return Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]);
  }
  const body=Buffer.concat([cipher.update(bytes),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),body]);
}
function checkObject(asset,data) {
  if(!Buffer.isBuffer(data) || !data.length || hash(data)!==asset.frozen.sha256 ||
     (asset.frozen.length!=null && asset.frozen.length!==data.length)) throw Error('影像损坏或缺失');
}
async function backup({snapshot,key,readObject,writeExclusive}) {
  const bytes=Buffer.from(JSON.stringify(snapshot)), copy=JSON.parse(bytes), assets=verify(copy);
  const id=crypto.randomBytes(16).toString('hex');
  for(const asset of assets) {
    const data=await readObject(asset.finalFileID);
    checkObject(asset,data);
    const label=id+'/'+hash(asset.finalFileID);
    await writeExclusive(label,crypt(key,label,data));
  }
  // 所有对象完成后才写入已认证的完成标志。备份目录和密钥由独立保管方分开保存。
  const label=id+'/manifest';
  await writeExclusive(label,crypt(key,label,bytes));
  return {id,objects:assets.length,collections:collections.length};
}
async function restore({id,key,read,source,target,incidentAt,now=Date.now}) {
  if(!/^[0-9a-f]{32}$/.test(id)||!source||source===target?.name||target?.isolated!==true||
     !(await target.empty())) throw Error('必须使用独立空环境');
  const label=id+'/manifest';
  const snapshot=JSON.parse(crypt(key,label,await read(label),true));
  const assets=verify(snapshot), incident=Date.parse(incidentAt), gap=incident-Date.parse(snapshot.checkpoint);
  if(source!==snapshot.source || !Number.isFinite(gap) || gap<0 || now()<incident) throw Error('来源或恢复时间错误');
  // 先逐件核实，再写隔离区。中途故障不标为可用，禁止恢复到生产环境。
  async function load(asset) {
    const path=id+'/'+hash(asset.finalFileID);
    const data=crypt(key,path,await read(path),true);
    checkObject(asset,data);
    return data;
  }
  for(const asset of assets) await load(asset);
  for(const asset of assets) await target.putObject(asset.finalFileID,await load(asset));
  for(const name of collections) await target.putCollection(name,snapshot.db[name]);
  for(const name of collections) {
    const restored=await target.readCollection(name);
    if(hash(JSON.stringify(restored))!==hash(JSON.stringify(snapshot.db[name]))) throw Error('回读集合不一致 '+name);
  }
  for(const asset of assets) checkObject(asset,await target.readObject(asset.finalFileID));
  const elapsed=now()-incident;
  return {collections:collections.length,objects:assets.length,gapMs:gap,recoveryMs:elapsed,
    withinTarget:gap<=3600000 && elapsed>=0 && elapsed<=86400000};
}
function operationalAlerts({now,lastVerifiedCheckpoint,lastBackupSucceeded,restoreDrill,quota,errors}) {
  const alerts=[];
  const age=Date.parse(now)-Date.parse(lastVerifiedCheckpoint);
  if(lastBackupSucceeded!==true || !Number.isFinite(age) || age<0 || age>3600000) alerts.push('BACKUP_AT_RISK');
  if(restoreDrill?.isolated!==true || restoreDrill.withinTarget!==true ||
    restoreDrill.coreAccessVerified!==true) alerts.push('RECOVERY_UNVERIFIED');
  if(!Number.isFinite(quota?.used) || quota.used<0 || !Number.isFinite(quota?.limit) ||
    quota.limit<=0 || quota.used>=quota.limit) alerts.push('QUOTA_UNAVAILABLE');
  if(!Number.isSafeInteger(errors) || errors!==0) alerts.push('CHECK_SERVICE_ERRORS');
  return alerts;
}
module.exports={collections,backup,restore,operationalAlerts};
