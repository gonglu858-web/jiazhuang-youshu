// 现场记录草稿：按可信账号/环境/项目隔离，独立于施工安排 pending 与预览停写台账。
//
// R3 返修：以明确状态区分「编辑中 / 上传失败可修复 / 发布已发送未决 / 已终结」：
// - draft / uploading / failed：发布请求尚未发出或已被明确拒绝，可补拍、复用部分文件、重新编辑；
// - publishSent + unknown：发布请求已发出、结果未决，publishPayload 与 requestId 不可变，只能同号同负载重试；
// - published：已终结，可归档并开启下一笔。
// S1 返修：published 是已确认的成功终态（即使 publishSent 仍为 true）——
// 不是未决，不阻断同作用域开启下一笔（下一笔必须换新编号）；
// 终态不可被迟到的未知/失败结果降级，finish 对 published 一律拒绝改写。
// 原发布负载（含安排版本与影像声明）在发送 publish 之前落盘，恢复只用它，不重拼当前页面值。
// 写盘失败一律返回 false / 抛错，调用方必须停止下一发送；未知结果不提供清槽换号捷径。

const { validDeclaredMedia } = require('./site-media');
const { validDay } = require('./date');

const KEY = 'site.record.draft.v1';
const SCHEMA = 'site-record-draft/2';
const STATES = ['draft', 'uploading', 'failed', 'unknown', 'published'];
// 本机结束失败草稿：只保留本机快照并解除当前占用，不删除云端意图/文件、不标记发布成功。
// 新增一个专用键存放已结束草稿的完整快照（按原 requestId 分条），
// 不改写、不枚举、不清理其他存储键，也不动既有草稿键的旧 schema。
const ARCHIVE_KEY = 'site.record.draft.finished.v1';
const ARCHIVE_SCHEMA = 'site-record-finished/1';
const FINISH_REASON = 'LOCAL_FAILED_BEFORE_PUBLISH';
const FINISH_TIME_SOURCE = 'device-clock';
// 本机运行期协调：只存放「解除过程」与「整表写入前的核验依据」两类事实。
// 跨页在途占位不另写键——它随草稿自身的既有写入落盘（record.live），
// 因此提交开始时不需要额外一次写盘，也不会改变原有写盘顺序。
const RUNTIME_KEY = 'site.record.draft.runtime.v1';
const RUNTIME_SCHEMA = 'site-record-runtime/3';
const LEGACY = { draft: KEY, archive: ARCHIVE_KEY, runtime: RUNTIME_KEY };
// 本 JS 实例标识：只作「这条占位是哪个实例写下的」诊断标记，参与日志/排查，
// 不参与任何放行判断——换实例、缺字段、时间前进都不能证明在途请求已结束（R1-d）。
const SESSION = `ss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
// 解除过程的两个阶段：REMOVING=已写下快照、解除未确认；RELEASED=已把「解除完成」写入磁盘。
// R2-f：RELEASED 只是「写入完成候选」，不等于本机已核对完成——是否完成由本实例的
// CONFIRMED 判定（见 confirmRelease/isConfirmed），重建实例不得凭该值自动宣称完成。
const RELEASE_PHASES = Object.freeze({ REMOVING: 'REMOVING', RELEASED: 'RELEASED' });
// 结束准入的上传行：只允许「确证尚未发送」「已上传」「已确认」三种；
// sending / upload_unknown（已占用发送、可能已发生）一律仍锁定。
const FINISHABLE_UPLOAD_STAGES = ['prepared', 'uploaded', 'confirmed'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}
function shortText(value, max) { return typeof value === 'string' && value.length > 0 && value.length <= max; }
function api() {
  if (typeof wx === 'undefined' || !wx || typeof wx.getStorageSync !== 'function' ||
      typeof wx.setStorageSync !== 'function') throw new Error('本机存储不可用，已停止发送。');
  return wx;
}
function occupied(message, code) {
  const error = new Error(message);
  error.code = code || 'DRAFT_OCCUPIED';
  return error;
}

function validMediaItem(item) {
  return isPlainObject(item) && shortText(item.id, 160) &&
    (item.mediaType === 'image' || item.mediaType === 'video') &&
    item.source === 'camera' && shortText(item.path, 500) && shortText(item.capturedAt, 60) &&
    validDeclaredMedia(item.declared);
}
// R6-b：上传阶段是单调的。prepared 只表示「已签发、确证尚未发送」，可发送一次；
// 一旦进入 sending（已占用发送、可能已发生），之后任何旧页面都不得退回、重发或改号改路径。
const UPLOAD_STAGES = Object.freeze({ prepared: 0, sending: 1, upload_unknown: 2,
  uploaded: 3, confirmed: 4 });
function uploadStage(item) {
  return item && Object.prototype.hasOwnProperty.call(UPLOAD_STAGES, item.status)
    ? UPLOAD_STAGES[item.status] : -1;
}
function validUploadItem(item) {
  if (!isPlainObject(item) || !shortText(item.mediaId, 160) || !shortText(item.uploadId, 160) ||
      !shortText(item.cloudPath, 300) || !validDeclaredMedia(item.declared)) return false;
  if (uploadStage(item) < 0) return false;
  // R6-a/R6-b：未取得可信上传返回坐标的阶段（prepared / sending / upload_unknown）
  // 只允许以空字符串占位，绝不用猜测坐标代替服务端事实。
  if (item.status === 'prepared' || item.status === 'sending' || item.status === 'upload_unknown') {
    return item.fileID === '';
  }
  return shortText(item.fileID, 300);
}
// 旧快照不得把已占用发送/已上传/已确认的进度降级，也不得换号换路径；
// 同样不得把这段进度整行丢弃（旧页面用更短的快照覆盖新页面已落盘的未知/成功事实）。
function progressRegressed(oldUploads, nextUploads) {
  const before = new Map(oldUploads.map(item => [item.mediaId, item]));
  const after = new Map(nextUploads.map(item => [item.mediaId, item]));
  for (const [mediaId, row] of after) {
    const prev = before.get(mediaId);
    if (!prev) continue;
    if (uploadStage(row) < uploadStage(prev)) return true;
    if (uploadStage(prev) >= UPLOAD_STAGES.sending &&
        (row.uploadId !== prev.uploadId || row.cloudPath !== prev.cloudPath)) return true;
  }
  for (const [mediaId, prev] of before) {
    if (uploadStage(prev) >= UPLOAD_STAGES.sending && !after.has(mediaId)) return true;
  }
  return false;
}
// 原发布负载：发送 publish 之前冻结，恢复只按它重试，不重拼当前页面值。
function validPublishPayload(payload) {
  if (!isPlainObject(payload)) return false;
  if (payload.businessDate !== undefined && !validDay(payload.businessDate)) return false;
  // 巡检负载用类别＋阶段＋工种绑定对象；师傅记录沿用安排与版本。
  const binding = payload.mode === 'inspection'
    ? shortText(payload.stage, 40) && shortText(payload.trade, 20)
    : shortText(payload.scheduleId, 100) && Number.isInteger(payload.scheduleVersion) &&
      payload.scheduleVersion >= 1;
  return shortText(payload.requestId, 160) && binding &&
    typeof payload.location === 'string' && typeof payload.note === 'string' &&
    Array.isArray(payload.media) && payload.media.length > 0 &&
    payload.media.every(item => isPlainObject(item) && shortText(item.uploadId, 160) &&
      shortText(item.fileID, 300) && validDeclaredMedia(item.declared));
}
function validDraft(value) {
  if (!isPlainObject(value) || value.schema !== SCHEMA) return false;
  if (value.businessDate !== undefined && !validDay(value.businessDate)) return false;
  if (!shortText(value.envId, 100) || !shortText(value.userId, 100) ||
      !shortText(value.projectId, 100) || !shortText(value.requestId, 160)) return false;
  // 巡检草稿用 mode＋stage＋trade 绑定对象（没有师傅安排）；缺任一字段即视为不完整。
  const inspection = value.mode === 'inspection';
  if (inspection) {
    if (!shortText(value.stage, 40) || !shortText(value.trade, 20)) return false;
  } else if (!shortText(value.scheduleId, 100) || !Number.isInteger(value.scheduleVersion) ||
      value.scheduleVersion < 1) return false;
  if (typeof value.location !== 'string' || value.location.length > 120 ||
      typeof value.note !== 'string' || value.note.length > 1000) return false;
  if (!Array.isArray(value.media) || !value.media.every(validMediaItem) ||
      !Array.isArray(value.uploads) || !value.uploads.every(validUploadItem)) return false;
  if (!STATES.includes(value.state) || !shortText(value.createdAt, 60) || !shortText(value.updatedAt, 60)) return false;
  // 跨页在途占位：可选字段，缺省即「没有占位」，旧记录照常可读。
  if (value.live !== undefined && (!Array.isArray(value.live) ||
      value.live.some(item => !isPlainObject(item) || !shortText(item.token, 80) || !Number.isFinite(item.at) ||
        (item.session !== undefined && !shortText(item.session, 80))))) return false;
  if (value.publishSent !== undefined && typeof value.publishSent !== 'boolean') return false;
  if (value.publishPayload !== undefined && !validPublishPayload(value.publishPayload)) return false;
  // 发布已发送未决必须有原负载；反之一旦有负载就必须标记为已发送。
  if (value.state === 'unknown' || value.publishSent === true) {
    if (value.publishSent !== true || !validPublishPayload(value.publishPayload)) return false;
    if (value.publishPayload.requestId !== value.requestId || value.publishPayload.businessDate !== value.businessDate) return false;
    if (inspection) {
      if (value.publishPayload.mode !== 'inspection' ||
          value.publishPayload.stage !== value.stage || value.publishPayload.trade !== value.trade) return false;
    } else if (value.publishPayload.scheduleId !== value.scheduleId ||
        value.publishPayload.scheduleVersion !== value.scheduleVersion) return false;
  }
  return true;
}

function readSlot(slot) {
  let raw;
  try { raw = api().getStorageSync(slot.draft); }
  catch (error) { return { state: 'corrupt', reason: '本机现场记录草稿无法读取，已停止。' }; }
  if (raw === undefined || raw === null || raw === '') return { state: 'none' };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch (error) { return { state: 'corrupt', reason: '本机现场记录草稿格式异常，已停止。' }; }
  }
  if (!validDraft(value) || (slot.scope && !matches(value, slot.scope))) {
    return { state: 'corrupt', reason: '本机现场记录草稿内容异常，已停止。' };
  }
  return { state: 'ok', record: value };
}

// 保留旧槽和已有快照。已有独立槽沿用自己的键；旧槽由草稿或待核对标记占用时，
// 其他作用域另开独立槽，新写和回调均不搬迁或改写旧笔。
function slotFor(scope) {
  if (!scope) return LEGACY;
  const suffix = ':' + JSON.stringify([scope.envId, scope.userId, scope.projectId]);
  const slot = { draft: KEY + suffix, archive: ARCHIVE_KEY + suffix, runtime: RUNTIME_KEY + suffix, scope };
  const storage = api();
  if ([slot.draft, slot.runtime, slot.archive].some(key => {
    const raw = storage.getStorageSync(key);
    return raw !== undefined && raw !== null && raw !== '';
  })) return slot;
  const legacy = readSlot(LEGACY);
  if (legacy.state === 'corrupt') throw occupied(legacy.reason, 'DRAFT_CORRUPT');
  if (legacy.state === 'ok' && matches(legacy.record, scope)) return LEGACY;
  const runtime = readRuntime(LEGACY);
  if (runtime.state !== 'ok') throw occupied('本机发送协调记录无法读取，已停止。', 'DRAFT_RUNTIME_CORRUPT');
  const { release, guard } = runtime.value;
  if (matches(release, scope) || matches(guard, scope)) return LEGACY;
  return legacy.state === 'ok' || release || guard ? slot : LEGACY;
}

function read(scope) {
  try {
    const stored = readSlot(slotFor(scope));
    return scope && stored.state === 'ok' && !matches(stored.record, scope) ? { state: 'none' } : stored;
  } catch (error) {
    return { state: 'corrupt', reason: error.message };
  }
}

// ===== 本机运行期协调（解除阶段 / 整表写入前的核验依据） =====
// 形状：{ schema, release: null | {requestId,envId,userId,projectId,at,phase},
//        guard: null | {envId,userId,projectId,adding,at,entries} }
// guard.entries 是「覆盖整表之前」的完整旧表副本：写前落盘，恢复时据此重新完整核对。
// 读取失败或结构不合规一律 corrupt：无法证明状态时一律停手。
function readRuntime(slot = LEGACY) {
  let raw;
  try { raw = api().getStorageSync(slot.runtime); }
  catch (error) { return { state: 'corrupt' }; }
  const empty = { schema: RUNTIME_SCHEMA, release: null, guard: null };
  if (raw === undefined || raw === null || raw === '') return { state: 'ok', value: empty };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch (error) { return { state: 'corrupt' }; }
  }
  if (!isPlainObject(value) || value.schema !== RUNTIME_SCHEMA) return { state: 'corrupt' };
  const release = value.release === undefined ? null : value.release;
  if (release !== null) {
    if (!isPlainObject(release) || !shortText(release.requestId, 160) || !shortText(release.envId, 100) ||
        !shortText(release.userId, 100) || !shortText(release.projectId, 100) ||
        !Number.isFinite(release.at) || (release.phase !== RELEASE_PHASES.REMOVING &&
        release.phase !== RELEASE_PHASES.RELEASED) || (slot.scope && !matches(release, slot.scope))) return { state: 'corrupt' };
  }
  const guard = value.guard === undefined ? null : value.guard;
  if (guard !== null) {
    if (!isPlainObject(guard) || !shortText(guard.envId, 100) || !shortText(guard.userId, 100) ||
        !shortText(guard.projectId, 100) || !shortText(guard.adding, 160) ||
        !Number.isFinite(guard.at) || !isPlainObject(guard.entries) ||
        (slot.scope && !matches(guard, slot.scope))) return { state: 'corrupt' };
  }
  return { state: 'ok', value: { schema: RUNTIME_SCHEMA, release, guard } };
}
function writeRuntime(value, slot) {
  try { api().setStorageSync(slot.runtime, JSON.stringify(value)); return true; }
  catch (error) { return false; }
}
// 写入后按「完整预期内容」回读核对，不能只比某几个字段。
function runtimeMatches(expected, actual) {
  return JSON.stringify(expected.release || null) === JSON.stringify(actual.release || null) &&
    JSON.stringify(expected.guard || null) === JSON.stringify(actual.guard || null);
}
// ===== 本实例的「已核对完成」事实（不落盘） =====
// R2-f：持久值 RELEASED 可能是在本机读不回来的情况下写下的（甚至回退也失败），
// 因此它只能算「写入完成候选」。只有本实例真正走完「快照 + 槽 + 回读」全部核对，
// 才把该标记记为已确认；进程重建后这份事实不存在，一律回到「须用户主动核对」。
const CONFIRMED_RELEASES = new Set();
function releaseKey(marker) {
  return JSON.stringify([marker.envId, marker.userId, marker.projectId, marker.requestId]);
}
function isConfirmed(marker) {
  return !!marker && CONFIRMED_RELEASES.has(releaseKey(marker));
}
function confirmRelease(marker) { CONFIRMED_RELEASES.add(releaseKey(marker)); }
// 清掉解除标记（保留 guard），并按完整预期内容回读；清除不清除得掉都如实返回。
function clearRelease(current, slot) {
  const next = { schema: RUNTIME_SCHEMA, release: null, guard: current.guard || null };
  if (!writeRuntime(next, slot)) return false;
  const back = readRuntime(slot);
  const cleaned = back.state === 'ok' && runtimeMatches(next, back.value);
  if (cleaned && current.release) CONFIRMED_RELEASES.delete(releaseKey(current.release));
  return cleaned;
}
// ===== 跨页在途占位（随草稿落盘） =====
// record.live = [{ token, at, session? }]。
// R1-d：占位一旦落盘就代表「某次提交已开始」。前端实例是否还能回调、模块是否重建、
// 设备时间走了多久，都不能证明已经交给传输的请求在服务端结束——因此任何持久占位
// 都按「可能仍在途」处理：不按 session 过滤、不按时间过期、不顺手删除别的占位。
function liveList(record) {
  if (!record || !Array.isArray(record.live)) return [];
  return record.live.filter(item => isPlainObject(item) && shortText(item.token, 80) && Number.isFinite(item.at));
}
function mergeLive(base, token, now) {
  const map = new Map();
  // 已有占位一律原样保留（含更早实例写下的），只追加本页这一次的占位。
  // session 只作诊断记录，读取侧不据此判活。
  for (const item of liveList(base)) map.set(item.token, item);
  map.set(token, { token, at: now, session: SESSION });
  return [...map.values()];
}
// 除本页自己这一次之外仍存在的占位数：>0 即无法证明没有在途请求，禁止结束。
function liveOthers(record, ownToken) {
  return liveList(record).filter(item => item.token !== ownToken).length;
}
function newLiveToken() {
  return `lt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
// 只释放本页自己的占位（按归属）；草稿已被替换/结束时不动作。
function leaveLive(requestId, token, scope) {
  if (!shortText(requestId, 160) || !shortText(token, 80)) return false;
  const current = read(scope);
  if (current.state !== 'ok' || current.record.requestId !== requestId) return false;
  const before = liveList(current.record);
  const after = before.filter(item => item.token !== token);
  if (after.length === before.length) return false;
  return finish(requestId, { live: after }, scope);
}
// ===== 解除标记 =====
function releaseMarker(scope) {
  let slot;
  try { slot = slotFor(scope); } catch (error) { return { state: 'corrupt' }; }
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') return { state: 'corrupt' };
  return { state: 'ok', marker: runtime.value.release };
}
function markerFor(scope) {
  const found = releaseMarker(scope);
  if (found.state !== 'ok' || !found.marker) return null;
  const marker = found.marker;
  return marker.envId === scope.envId && marker.userId === scope.userId &&
    marker.projectId === scope.projectId ? marker : null;
}
// ===== 整表写入前落盘的核验依据（R2-g） =====
// 覆盖整表之前先把「当时的完整旧表 + 本次新增编号」写进运行期键；
// 之后无论回读失败、校验失败还是进程退出，恢复时都能据此重新做完整核对，
// 不依赖「出错之后再写一次阻断标记」——那次写入本身也可能失败。
function writeGuard(scope, adding, prior, slot) {
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') return false;
  if (runtime.value.guard) return false;
  const guard = { envId: scope.envId, userId: scope.userId, projectId: scope.projectId,
    adding, at: Date.now(), entries: prior };
  const next = { ...runtime.value, guard };
  if (!writeRuntime(next, slot)) return false;
  const back = readRuntime(slot);
  return back.state === 'ok' && runtimeMatches(next, back.value);
}
function clearGuard(slot) {
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') return false;
  if (!runtime.value.guard) return true;
  const next = { ...runtime.value, guard: null };
  if (!writeRuntime(next, slot)) return false;
  const back = readRuntime(slot);
  return back.state === 'ok' && runtimeMatches(next, back.value);
}
// 只有两种情形可以继续：
// 1) 旧表与依据完全一致 —— 上次的整表写入没有落盘，按依据重试；
// 2) 旧表 = 依据 + 本次新增条目 —— 上次写入已生效且未丢历史。
// 其他差异（丢历史、被改写、无法回读）一律持续阻断，且不重写旧表掩盖差异。
//
// R2-i：核对本身只读——checkGuard 只判断形态，不清任何依据；
// 清理（reconcileGuard）只在用户确认后的 finishLocal 同步段里发生。
function checkGuard(slot, preread) {
  const runtime = preread || readRuntime(slot);
  if (runtime.state !== 'ok') {
    return { state: 'corrupt', code: 'DRAFT_RUNTIME_CORRUPT',
      message: '本机发送协调记录无法读取，未结束；本机草稿保持不变。' };
  }
  const guard = runtime.value.guard;
  if (!guard) return { state: 'none' };
  const archives = readArchives(slot);
  if (archives.state !== 'ok') {
    return { state: 'blocked', code: 'DRAFT_ARCHIVE_CORRUPT',
      message: '本机已结束草稿的记录无法核对，未结束；本机草稿保持不变。' };
  }
  const table = archives.entries;
  const unchanged = sameEntries(guard.entries, table);
  const landed = Object.prototype.hasOwnProperty.call(table, guard.adding) &&
    sameEntriesExcept(guard.entries, table, guard.adding);
  if (!unchanged && !landed) {
    return { state: 'blocked', code: 'DRAFT_ARCHIVE_INTEGRITY_FAILED',
      message: '本机归档核验不一致，已停止结束；本机不会覆盖旧表，请交维护人员核对。' };
  }
  return { state: 'consistent', form: unchanged ? 'unchanged' : 'landed' };
}
// 写路径：仅在用户确认后的结束流程中调用，把已核对一致的依据清掉。
function reconcileGuard(slot) {
  const checked = checkGuard(slot);
  if (checked.state !== 'consistent') return checked;
  if (!clearGuard(slot)) {
    return { state: 'blocked', code: 'DRAFT_ARCHIVE_GUARD_STUCK',
      message: '本机归档核验依据未能清除，未结束；请稍后重试。' };
  }
  return { state: 'cleared' };
}

// 页面加载时的只读判定：
// - pending（REMOVING，或 RELEASED 但本实例没有亲自核对过）：须用户按原快照主动核对；
// - released（本实例已核对完成）：只做标记清理，清理失败也不阻塞新建（新建时会再试）。
function resolveReleased(scope) {
  let slot;
  try { slot = slotFor(scope); } catch (error) { return { state: 'none' }; }
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok' || !runtime.value.release) return { state: 'none' };
  const marker = runtime.value.release;
  if (marker.envId !== scope.envId || marker.userId !== scope.userId ||
      marker.projectId !== scope.projectId) return { state: 'foreign' };
  if (marker.phase !== RELEASE_PHASES.RELEASED || !isConfirmed(marker)) {
    return { state: 'pending', marker };
  }
  return { state: 'released', marker, cleaned: clearRelease(runtime.value, slot) };
}

// 本请求是否仍是本机唯一当前草稿且未被结束（旧页异步返回到下一发送前的终止判断）。
function requestAlive(scope, requestId) {
  if (!isPlainObject(scope) || !shortText(requestId, 160)) return false;
  let slot;
  try { slot = slotFor(scope); } catch (error) { return false; }
  const current = readSlot(slot);
  if (current.state !== 'ok' || current.record.requestId !== requestId ||
      !matches(current.record, scope)) return false;
  const archived = archivedIds(slot);
  return archived.state === 'ok' && !archived.ids.has(requestId);
}

// 归档是否与本机预期完全一致（含全部历史条目，不只新增行）。
function sameEntries(expected, actual) {
  const keys = Object.keys(expected).sort();
  if (keys.length !== Object.keys(actual).length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) return false;
  }
  return true;
}
// 除本次新增编号外，其余条目必须逐字节一致（用于判断「上次整表写入是否已生效」）。
function sameEntriesExcept(expected, actual, exceptId) {
  const keep = id => id !== exceptId;
  const expectedKeys = Object.keys(expected).filter(keep).sort();
  const actualKeys = Object.keys(actual).filter(keep).sort();
  if (expectedKeys.length !== actualKeys.length) return false;
  for (let i = 0; i < expectedKeys.length; i += 1) {
    if (expectedKeys[i] !== actualKeys[i]) return false;
    if (JSON.stringify(expected[expectedKeys[i]]) !== JSON.stringify(actual[actualKeys[i]])) return false;
  }
  return true;
}
// 解除未确认后的受控收尾：绑定原编号与完整作用域 → 核对完整快照 → 槽已空 → 标记 RELEASED。
// 快照缺失/损坏/错号/错作用域一律零完成、零清除；不重发业务、不新建。
function completeRelease(apiRef, marker, scope, storageSlot) {
  if (!isPlainObject(marker) || marker.envId !== scope.envId || marker.userId !== scope.userId ||
      marker.projectId !== scope.projectId) {
    return { ok: false, code: 'DRAFT_RELEASE_SCOPE_MISMATCH',
      message: '本机未确认的结束不属于当前账号或项目，未核对。' };
  }
  const archives = readArchives(storageSlot);
  if (archives.state !== 'ok') {
    return { ok: false, code: 'DRAFT_ARCHIVE_CORRUPT', message: '本机已结束草稿的记录无法核对，未完成核对。' };
  }
  const entry = archives.entries[marker.requestId];
  if (!entry) {
    return { ok: false, code: 'DRAFT_RELEASE_SNAPSHOT_MISSING',
      message: '本机找不到这笔记录的本机快照，未完成核对，也不清除解除标记。' };
  }
  if (entry.envId !== marker.envId || entry.userId !== marker.userId ||
      entry.projectId !== marker.projectId || entry.draft.requestId !== marker.requestId) {
    return { ok: false, code: 'DRAFT_RELEASE_SNAPSHOT_MISMATCH',
      message: '本机快照与原编号或作用域不一致，未完成核对，也不清除解除标记。' };
  }
  const slot = readSlot(storageSlot);
  if (slot.state === 'corrupt') {
    return { ok: false, code: 'DRAFT_CORRUPT', message: '本机草稿槽无法识别，未完成核对。' };
  }
  if (slot.state === 'ok') {
    if (slot.record.requestId !== marker.requestId || !matches(slot.record, scope)) {
      return { ok: false, code: 'DRAFT_RELEASE_SLOT_OCCUPIED', message: '本机草稿槽已被另一笔占用，未完成核对。' };
    }
    if (!isFinishable(slot.record)) {
      return { ok: false, code: 'DRAFT_NOT_FINISHABLE', message: '这一笔已不满足本机结束条件，未完成核对。' };
    }
    try { apiRef.removeStorageSync(storageSlot.draft); }
    catch (error) {
      return { ok: false, code: 'DRAFT_RELEASE_FAILED', message: '本机草稿未能解除占用，未完成核对；完整快照已保留。' };
    }
    if (readSlot(storageSlot).state !== 'none') {
      return { ok: false, code: 'DRAFT_RELEASE_UNVERIFIED',
        message: '本机草稿解除后未确认清空，未完成核对；请稍后重试。' };
    }
  }
  return markReleased(marker, entry, storageSlot);
}

// 把解除标记推进到 RELEASED，并按完整预期内容回读；不一致即退回 REMOVING，不算完成。
// R2-f：这里的 RELEASED 只是「写入完成候选」；只有回读一致后本实例才记为已确认。
// 回读失败（甚至回退也失败，磁盘停在 RELEASED）时，本实例不记确认——重建后必须重新核对。
function markReleased(marker, entry, slot) {
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') {
    return { ok: false, code: 'DRAFT_RUNTIME_CORRUPT', message: '本机发送协调记录无法读取，未完成核对。' };
  }
  const current = runtime.value.release;
  if (!current || current.requestId !== marker.requestId || current.envId !== marker.envId ||
      current.userId !== marker.userId || current.projectId !== marker.projectId) {
    return { ok: false, code: 'DRAFT_RELEASE_MISSING', message: '本机解除标记已变化，未完成核对。' };
  }
  // 已经是 RELEASED：可能是本实例核对成功后留下的候选，也可能是上次写入未能回读。
  // 调用方（completeRelease）刚刚重新核对过快照与槽，因此这里可以确认并只报告已完成；
  // 不写任何存储，同一笔被两页各确认一次时保持幂等。
  if (current.phase === RELEASE_PHASES.RELEASED) {
    confirmRelease(current);
    return { ok: true, requestId: marker.requestId, archivedAt: entry ? entry.archivedAt : '',
      existing: !!entry, mode: 'release', alreadyDone: true };
  }
  const next = { ...runtime.value, release: { ...current, phase: RELEASE_PHASES.RELEASED } };
  if (!writeRuntime(next, slot)) {
    return { ok: false, code: 'DRAFT_RELEASE_MARK_FAILED', message: '本机解除标记未能保存，未确认完成。' };
  }
  const back = readRuntime(slot);
  if (back.state !== 'ok' || !runtimeMatches(next, back.value)) {
    // 回读不一致：把标记退回 REMOVING，绝不让「未确认」被后续页面当成已完成。
    const rolled = rollbackRelease(current, slot);
    return { ok: false, code: rolled ? 'DRAFT_RELEASE_UNVERIFIED' : 'DRAFT_RELEASE_MARK_UNVERIFIED',
      message: rolled
        ? '本机解除标记回读不一致，已退回未确认状态；请稍后重试核对。'
        : '本机解除标记回读不一致且无法退回，未确认完成；请再次确认核对或交维护人员核对。' };
  }
  confirmRelease(next.release);
  return { ok: true, requestId: marker.requestId, archivedAt: entry ? entry.archivedAt : '',
    existing: !!entry, mode: 'release' };
}

// 回读失败时把阶段退回 REMOVING：只回退同一个标记，不叠加第二个清理标记。
function rollbackRelease(marker, slot) {
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') return false;
  const next = { ...runtime.value, release: { ...marker, phase: RELEASE_PHASES.REMOVING } };
  if (!writeRuntime(next, slot)) return false;
  const back = readRuntime(slot);
  return back.state === 'ok' && runtimeMatches(next, back.value);
}

// 结束准入：只接受「明确停在发布前」的失败草稿。
// publishSent 必须是明确的 false（缺失或 undefined 不补成 false），
// publishPayload 属性必须不存在，上传行只允许 prepared / uploaded / confirmed。
function isFinishable(record) {
  if (!isPlainObject(record) || !validDraft(record)) return false;
  if (record.state !== 'failed') return false;
  if (!Object.prototype.hasOwnProperty.call(record, 'publishSent') || record.publishSent !== false) return false;
  if (Object.prototype.hasOwnProperty.call(record, 'publishPayload')) return false;
  return record.uploads.every(item => FINISHABLE_UPLOAD_STAGES.includes(item.status));
}

// 已结束快照表：{ schema, entries: { [requestId]: entry } }。
// 每条 entry 保存原草稿完整快照与结束原因/本机时间；同一编号重复结束不覆盖不同快照。
// 读取失败或内容不合规一律返回 corrupt —— 无法证明「该编号未结束」时不得放行保存/发送。
function readArchives(slot = LEGACY) {
  let raw;
  try { raw = api().getStorageSync(slot.archive); }
  catch (error) { return { state: 'corrupt' }; }
  if (raw === undefined || raw === null || raw === '') return { state: 'ok', entries: {} };
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch (error) { return { state: 'corrupt' }; }
  }
  if (!isPlainObject(value) || value.schema !== ARCHIVE_SCHEMA || !isPlainObject(value.entries)) {
    return { state: 'corrupt' };
  }
  const entries = {};
  for (const [requestId, entry] of Object.entries(value.entries)) {
    if (!isPlainObject(entry) || entry.requestId !== requestId || !shortText(entry.envId, 100) ||
        !shortText(entry.userId, 100) || !shortText(entry.projectId, 100) ||
        !shortText(entry.archivedAt, 60) || entry.timeSource !== FINISH_TIME_SOURCE ||
        entry.reason !== FINISH_REASON || !isFinishable(entry.draft) ||
        entry.draft.requestId !== requestId || !matches(entry.draft, entry) ||
        (slot.scope && !matches(entry, slot.scope))) return { state: 'corrupt' };
    entries[requestId] = entry;
  }
  return { state: 'ok', entries };
}

// save / finish / markPublishSent 共用：已结束编号是本机不可复活的事实。
function archivedIds(slot) {
  const archives = readArchives(slot);
  if (archives.state === 'corrupt') return archives;
  if (slot === LEGACY) return { state: 'ok', ids: new Set(Object.keys(archives.entries)) };
  const legacy = readArchives();
  if (legacy.state === 'corrupt') return legacy;
  // 旧归档仍是原作用域的不可复活事实，使用新槽也必须识别旧笔。
  const entries = Object.values(legacy.entries).filter(entry => matches(entry, slot.scope));
  return { state: 'ok', ids: new Set([...Object.keys(archives.entries), ...entries.map(entry => entry.requestId)]) };
}
function assertNotArchived(requestId, slot) {
  const archived = archivedIds(slot);
  if (archived.state === 'corrupt') {
    throw occupied('本机已结束草稿的记录无法核对，已停止保存与发送。', 'DRAFT_ARCHIVE_CORRUPT');
  }
  if (archived.ids.has(requestId)) {
    throw occupied('该提交编号已在本机结束并保留快照，不能再用原编号保存；请新建一笔。', 'DRAFT_ARCHIVED');
  }
}
// 上一次「解除」未被确认时，本机草稿槽的真实状态未知：一律不允许开始新笔或覆盖。
// R2-f：RELEASED 只是写入完成候选——只有本实例亲自核对过（CONFIRMED）才算完成，
// 重建实例必须回到用户主动核对，不能凭该值清掉唯一待核对事实并放行新笔。
// 独立槽的结束流程只阻塞自身。旧槽上的解除标记仍只由原作用域完成和清除。
function sameScope(entry, scope) {
  return !!entry && !!scope && entry.envId === scope.envId && entry.userId === scope.userId &&
    entry.projectId === scope.projectId;
}
function assertNoPendingRelease(scope, slot) {
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') {
    throw occupied('本机发送协调记录无法读取，已停止保存与发送。', 'DRAFT_RUNTIME_CORRUPT');
  }
  // 整表写入的依据还在：归档尚未确认，先停手（核对入口见 inspectFinish）。
  if (runtime.value.guard) {
    throw occupied('本机归档写入尚未确认完成，已停止保存与发送；请回到原记录完成核对。',
      'DRAFT_ARCHIVE_UNCONFIRMED');
  }
  const release = runtime.value.release;
  if (!release) return;
  if (!sameScope(release, scope)) {
    throw occupied('本机草稿与结束记录的归属不一致，已停止保存与发送。', 'DRAFT_RELEASE_FOREIGN_PENDING');
  }
  if (release.phase !== RELEASE_PHASES.RELEASED) {
    throw occupied('本机上一次「结束草稿」尚未确认完成，请回到原记录完成核对后再新建。', 'DRAFT_RELEASE_UNRESOLVED');
  }
  if (!isConfirmed(release)) {
    throw occupied('本机上一次「结束草稿」的完成状态未确认，请回到原记录再次确认核对后再新建。',
      'DRAFT_RELEASE_UNCONFIRMED');
  }
  // 已确认完成：顺手清掉标记；清不掉就明说，不能带着旧标记开始新笔。
  if (!clearRelease(runtime.value, slot)) {
    throw occupied('本机上一次「结束草稿」已核对完成，但解除标记未能清理，暂不能新建；请稍后重试。',
      'DRAFT_RELEASE_CLEANUP_FAILED');
  }
}

// 结束前的只读核对（同步重读磁盘，不接受页面旧快照）。
// R2-i：这里不得产生任何持久写入——按钮展示、弹确认前的预检、他人作用域探测都走这条路径；
// guard 的清理只在用户确认后的 finishLocal 同步段里做。
function inspectFinish(scope, requestId) {
  if (!isPlainObject(scope) || !shortText(scope.envId, 100) || !shortText(scope.userId, 100) ||
      !shortText(scope.projectId, 100) || !shortText(requestId, 160)) {
    return { ok: false, code: 'DRAFT_FINISH_INPUT_INVALID', message: '本机草稿信息不完整，未结束；本机草稿保持不变。' };
  }
  let slot;
  try { slot = slotFor(scope); } catch (error) {
    return { ok: false, code: error.code || 'DRAFT_STORAGE_UNAVAILABLE', message: error.message };
  }
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') {
    return { ok: false, code: 'DRAFT_RUNTIME_CORRUPT', message: '本机发送协调记录无法读取，未结束。' };
  }
  // 旧草稿与解除标记发生归属冲突时，保留证据并停手。
  if (runtime.value.release && !sameScope(runtime.value.release, scope)) {
    return { ok: false, code: 'DRAFT_RELEASE_FOREIGN_PENDING',
      message: '本机还有另一账号或项目的「结束草稿」记录未清理，这里不能结束；本机不会读取或清除它。' };
  }
  // 上次整表写入留下的核验依据：只读判断形态，不一致就持续阻断。
  const guard = checkGuard(slot, runtime);
  if (guard.state === 'corrupt' || guard.state === 'blocked') {
    return { ok: false, code: guard.code, message: guard.message };
  }
  const current = readSlot(slot);
  if (current.state === 'corrupt') {
    return { ok: false, code: 'DRAFT_CORRUPT', message: '本机现场记录草稿无法识别，未结束；本机草稿保持不变。' };
  }
  if (current.state !== 'ok') {
    // 上次解除未被确认：草稿槽可能已空，但必须按原编号与完整快照再做一次受控核对。
    const marker = matches(runtime.value.release, scope) ? runtime.value.release : null;
    if (marker) {
      // 恢复必须绑定原编号：调用方传入的编号必须就是这次未完成解除的编号。
      if (marker.requestId !== requestId) {
        return { ok: false, code: 'DRAFT_RELEASE_MISMATCH',
          message: '本机未确认的结束属于另一笔记录，未核对；本机草稿保持不变。' };
      }
      return { ok: true, mode: 'release', marker, slot };
    }
    return { ok: false, code: 'DRAFT_NOT_FOUND', message: '本机没有可结束的现场记录草稿。' };
  }
  const record = current.record;
  if (!matches(record, scope)) {
    return { ok: false, code: 'DRAFT_FOREIGN', message: '本机草稿属于其他账号、环境或项目，未结束。' };
  }
  if (record.requestId !== requestId) {
    return { ok: false, code: 'DRAFT_REQUEST_MISMATCH', message: '本机草稿已不是当前这一笔，未结束。' };
  }
  if (!isFinishable(record)) {
    return { ok: false, code: 'DRAFT_NOT_FINISHABLE',
      message: '这笔草稿不满足本机结束条件：仅限明确停在发布前、且没有已发送或结果未知的影像。' };
  }
  // 同一笔提交仍在其他页面进行中（未过期占位）：不得结束，也不得凭磁盘 failed 放行。
  if (liveOthers(record) > 0) {
    return { ok: false, code: 'DRAFT_IN_FLIGHT',
      message: '同一笔提交仍在其他页面进行中，暂不能结束；请等它结束后再试，本机草稿保持不变。' };
  }
  const archives = readArchives(slot);
  if (archives.state === 'corrupt') {
    return { ok: false, code: 'DRAFT_ARCHIVE_CORRUPT', message: '本机已结束草稿的记录无法核对，未结束。' };
  }
  const existing = archives.entries[requestId];
  if (existing && JSON.stringify(existing.draft) !== JSON.stringify(record)) {
    return { ok: false, code: 'DRAFT_ARCHIVE_CONFLICT',
      message: '本机已存在同一编号的不同快照，未结束，也不覆盖原快照。' };
  }
  return { ok: true, mode: 'draft', record, existing: !!existing, slot };
}

// 同步结束：先写入完整快照并回读一致，再解除当前占用。
// 写入/回读/解除任一失败都不解锁，也不报告已完成；已写入的快照保留（可按原编号继续重试）。
function finishLocal(scope, requestId) {
  let apiRef;
  try { apiRef = api(); }
  catch (error) { return { ok: false, code: 'DRAFT_STORAGE_UNAVAILABLE', message: '本机存储不可用，未结束；本机草稿保持不变。' }; }
  if (typeof apiRef.removeStorageSync !== 'function') {
    return { ok: false, code: 'DRAFT_RELEASE_UNAVAILABLE', message: '本机存储不支持解除草稿占用，未结束；本机草稿保持不变。' };
  }
  const inspected = inspectFinish(scope, requestId);
  if (!inspected.ok) return inspected;
  const { slot } = inspected;
  // R2-i：只读预检已通过（作用域、原编号、当前状态都核对过），到这里才推进依据清理。
  const guard = reconcileGuard(slot);
  if (guard.state === 'corrupt' || guard.state === 'blocked') {
    return { ok: false, code: guard.code, message: guard.message };
  }
  if (inspected.mode === 'release') return completeRelease(apiRef, inspected.marker, scope, slot);
  const archives = readArchives(slot);
  if (archives.state !== 'ok') {
    return { ok: false, code: 'DRAFT_ARCHIVE_CORRUPT', message: '本机已结束草稿的记录无法核对，未结束。' };
  }
  const prior = archives.entries;
  let entry = prior[requestId];
  if (entry && JSON.stringify(entry.draft) !== JSON.stringify(inspected.record)) {
    return { ok: false, code: 'DRAFT_ARCHIVE_CONFLICT',
      message: '本机已存在同一编号的不同快照，未结束，也不覆盖原快照。' };
  }
  if (!entry) {
    entry = { requestId, envId: scope.envId, userId: scope.userId, projectId: scope.projectId,
      archivedAt: new Date().toISOString(), timeSource: FINISH_TIME_SOURCE, reason: FINISH_REASON,
      draft: inspected.record };
    // R2-g：覆盖整表之前，先把「完整旧表 + 本次新增编号」落盘为核验依据。
    // 依据写不下去就先停手——绝不在没有依据的情况下覆盖旧表。
    if (!writeGuard(scope, requestId, prior, slot)) {
      return { ok: false, code: 'DRAFT_ARCHIVE_GUARD_FAILED',
        message: '本机归档核验依据未能保存，未结束；本机草稿与旧表保持不变。' };
    }
    const expected = { ...prior, [requestId]: entry };
    try { apiRef.setStorageSync(slot.archive, JSON.stringify({ schema: ARCHIVE_SCHEMA, entries: expected })); }
    catch (error) {
      return { ok: false, code: 'DRAFT_ARCHIVE_WRITE_FAILED', message: '本机快照未能保存，未结束；本机草稿保持不变。' };
    }
    // 回读必须覆盖本次预期写入的完整归档（含历史条目），不能只比较新增条目。
    const verify = readArchives(slot);
    if (verify.state !== 'ok' || !sameEntries(expected, verify.entries)) {
      // 依据仍在：下次进入会先按它重新完整核对，不一致即持续阻断，且绝不重写旧表。
      return { ok: false, code: 'DRAFT_ARCHIVE_VERIFY_FAILED',
        message: '本机归档与其他历史快照不一致或无法回读，已停止结束；本机不会覆盖旧表，请交维护人员核对。' };
    }
    // 核对通过才清依据；清不掉就不启动解除（下次进入按依据重做一次核对）。
    if (!clearGuard(slot)) {
      return { ok: false, code: 'DRAFT_ARCHIVE_GUARD_STUCK',
        message: '本机归档已核对，但核验依据未能清除，未结束；请稍后重试。' };
    }
  }
  // 已有条目：写入时已通过完整回读核对并清掉依据；若上次未通过，依据会留在本机，
  // 上面的 reconcileGuard 会先阻断，绝不会因为「本条已存在」而跳过整表核验。
  // 解除前先落盘 REMOVING 标记：移除后一旦回读失败或进程退出，重建可识别。
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') {
    return { ok: false, code: 'DRAFT_RUNTIME_CORRUPT', message: '本机在途记录无法核对，未结束；本机草稿保持不变。' };
  }
  const marker = { requestId, envId: scope.envId, userId: scope.userId, projectId: scope.projectId,
    at: Date.now(), phase: RELEASE_PHASES.REMOVING };
  const next = { ...runtime.value, release: marker };
  if (!writeRuntime(next, slot)) {
    return { ok: false, code: 'DRAFT_RELEASE_MARK_FAILED', message: '本机解除标记未能保存，未结束；本机草稿保持不变。' };
  }
  const marked = readRuntime(slot);
  if (marked.state !== 'ok' || !runtimeMatches(next, marked.value)) {
    return { ok: false, code: 'DRAFT_RELEASE_MARK_UNVERIFIED', message: '本机解除标记回读不一致，未结束；本机草稿保持不变。' };
  }
  try { apiRef.removeStorageSync(slot.draft); }
  catch (error) {
    return { ok: false, code: 'DRAFT_RELEASE_FAILED', message: '本机草稿未能解除占用，未结束；完整快照已保留，可稍后重试。' };
  }
  if (readSlot(slot).state !== 'none') {
    return { ok: false, code: 'DRAFT_RELEASE_UNVERIFIED',
      message: '本机草稿解除后未确认清空，未完成；完整快照与解除标记已保留，请稍后重试核对。' };
  }
  // 槽已确认清空 → 把标记推进到 RELEASED 并按完整预期回读；失败即退回 REMOVING。
  const done = markReleased(marker, entry, slot);
  if (!done.ok) return done;
  return { ok: true, requestId, archivedAt: entry.archivedAt, existing: !!archives.entries[requestId], mode: 'draft' };
}

function sameRequest(a, b) {
  return a.requestId === b.requestId && a.envId === b.envId && a.userId === b.userId &&
    a.projectId === b.projectId && a.scheduleId === b.scheduleId &&
    a.scheduleVersion === b.scheduleVersion && a.mode === b.mode && a.stage === b.stage &&
    a.trade === b.trade && a.location === b.location && a.note === b.note &&
    JSON.stringify(a.media) === JSON.stringify(b.media) &&
    JSON.stringify(a.uploads) === JSON.stringify(b.uploads) &&
    a.state === b.state && a.publishSent === b.publishSent &&
    JSON.stringify(a.publishPayload || null) === JSON.stringify(b.publishPayload || null);
}

// 发布已发送未决：内容与原负载不可变，只允许同号同负载原样重写。
// S1 返修：published 是成功终态而不是未决——publishSent 残留为 true 不影响判定；
// 未决指「结果未知」或「原负载已冻结但发布尚未出结果」两种状态。
function immutable(record) {
  return record.state === 'unknown' ||
    (record.publishSent === true && record.state === 'uploading');
}

function save(snapshot, liveToken) {
  if (!validDraft(snapshot)) throw new Error('现场记录草稿内容不完整，已停止发送。');
  const token = shortText(liveToken, 80) ? liveToken : '';
  const slot = slotFor(snapshot);
  assertNotArchived(snapshot.requestId, slot);
  assertNoPendingRelease(snapshot, slot);
  const current = readSlot(slot);
  if (current.state === 'corrupt') {
    throw occupied('本机存在无法识别的现场记录草稿，已停止发送。', 'DRAFT_CORRUPT');
  }
  if (current.state === 'ok') {
    const old = current.record;
    // 其他账号/环境/项目：不展示、不覆盖、不发送。
    if (old.userId !== snapshot.userId || old.envId !== snapshot.envId || old.projectId !== snapshot.projectId) {
      throw occupied('本机存在其他账号、环境或项目的未提交草稿，已停止发送。', 'DRAFT_FOREIGN');
    }
    if (old.requestId === snapshot.requestId) {
      if (old.businessDate !== snapshot.businessDate) {
        throw occupied('原提交的报工日期不可修改，请核对原笔。', 'DRAFT_IMMUTABLE');
      }
      if (old.state === 'published') {
        // S1：成功终态同号重放一律拒绝——原编号已确认发布，改内容重发会被服务端判重，
        // 开启下一笔必须走新编号的新草稿。
        throw occupied('该提交编号已发布成功；请新建一条现场记录，不要重复使用原编号。', 'DRAFT_ALREADY_PUBLISHED');
      }
      if (immutable(old)) {
        // 未知结果不得换内容、不得换号；只允许原样重写。
        if (!sameRequest(old, snapshot)) {
          throw occupied('发布结果未知，原提交编号与原内容不可修改；请用原编号核对。', 'DRAFT_IMMUTABLE');
        }
      } else if (old.publishPayload !== undefined && snapshot.publishPayload !== undefined &&
                 JSON.stringify(old.publishPayload) !== JSON.stringify(snapshot.publishPayload)) {
        throw occupied('已有发布负载，不能改写原提交内容。', 'DRAFT_IMMUTABLE');
      }
      // R6-b：旧页面持有的旧快照不得把已占用发送/已上传/已确认的上传进度降级或丢弃。
      if (progressRegressed(old.uploads, snapshot.uploads)) {
        throw occupied('本机已有更靠后的影像上传进度，旧页面不能覆盖或退回；请用原编号核对。',
          'DRAFT_PROGRESS_REGRESSION');
      }
      // 同号且发布未决以外：允许补拍、部分文件复用、重新编辑与进度更新。
      // 本页占位随同一次写入落盘，不额外增加写盘次数。
      const next = token ? { ...snapshot, live: mergeLive(old, token, Date.now()) } : snapshot;
      api().setStorageSync(slot.draft, JSON.stringify(next));
      return next;
    }
    // 另一类记录（巡检 / 师傅日常记录）的未完成草稿必须保留：早先打开的页面不得以新编号
    // 覆盖它。已发布是成功终态，允许用新编号开始另一类；失败可恢复、编辑中与发送未决都保留。
    const oldKind = old.mode === 'inspection' ? 'inspection' : 'worker';
    const newKind = snapshot.mode === 'inspection' ? 'inspection' : 'worker';
    if (oldKind !== newKind && old.state !== 'published') {
      throw occupied('本机存在另一类记录（' + (oldKind === 'inspection' ? '现场巡检' : '师傅日常记录') +
        '）的未完成草稿，请先从对应入口继续或结束它。', 'DRAFT_OTHER_KIND');
    }
    if (immutable(old)) {
      throw occupied('本机已有结果未知的发布，不换号、不清除、不重复发送。', 'DRAFT_OCCUPIED');
    }
    // 业务发布前的失败也可能有照片仍在投递，或已收件但回执未到。
    if (old.state !== 'published' && (liveList(old).length ||
        old.uploads.some(row => row.status === 'sending' || row.status === 'upload_unknown'))) {
      throw occupied('原施工记录仍有提交或影像收件待核实，请返回原排工卡按原编号核对。');
    }
    // published / failed / 编辑中：允许开启下一笔（明确拒绝后的重新编辑路径）。
    if (old.state !== 'published' && old.state !== 'failed' && old.state !== 'draft') {
      throw occupied('本机已有未完成的现场记录草稿，不重复发送、不覆盖。');
    }
  }
  const fresh = token ? { ...snapshot, live: mergeLive(null, token, Date.now()) } : snapshot;
  api().setStorageSync(slot.draft, JSON.stringify(fresh));
  return fresh;
}

// 只更新同一 requestId 的草稿（上传进度、状态、发布负载）；不换号、不删除。
// 返回 false 表示写盘失败或状态迁移非法，调用方必须停止下一发送。
// S1 迁移守卫：
// - published 是成功终态：拒绝任何改写，迟到的未知/失败结果不得降级已确认成功；
// - unknown 未决不得重新冻结发送、不得改原负载，只能被核对结果终结；
// - 冻结原负载（publishSent=true）只能从可编辑状态 draft/uploading/failed 进入，不得对未决重复冻结。
// S3-a 纵深防御：发布已发送后的任何调用方都不得清除冻结负载或解除发送标记；
// 迟到拒绝不能清掉其他页面正在恢复的同号请求依据，只有核对成功（→published）能终结。
function finish(requestId, patch, scope) {
  if (!shortText(requestId, 160) || !isPlainObject(patch)) return false;
  let slot;
  try { slot = slotFor(scope); } catch (error) { return false; }
  // 已结束编号不可复活：迟到回调、旧页快照、冻结发送一律到此为止。
  const archived = archivedIds(slot);
  if (archived.state === 'corrupt' || archived.ids.has(requestId)) return false;
  // 本请求已进入「解除未确认」，或整表写入尚未核对完成：不接受任何进度写入。
  const runtime = readRuntime(slot);
  if (runtime.state !== 'ok') return false;
  if (runtime.value.guard) return false;
  if (runtime.value.release && runtime.value.release.requestId === requestId) return false;
  const allowed = ['uploads', 'state', 'publishSent', 'publishPayload', 'live'];
  if (Object.keys(patch).some(key => !allowed.includes(key))) return false;
  const current = readSlot(slot);
  if (current.state !== 'ok' || current.record.requestId !== requestId || (scope && !matches(current.record, scope))) return false;
  const old = current.record;
  if (old.state === 'published') return false;
  // R6-b：同一提交的旧快照（更晚恢复的页面、迟到的旧页回调）不得降级或丢弃已发送进度。
  if (Array.isArray(patch.uploads) && progressRegressed(old.uploads, patch.uploads)) return false;
  if (old.state === 'unknown' || old.publishSent === true) {
    // 已发送未决：禁止清除原负载（publishPayload: undefined）或解除冻结（publishSent: false）。
    // 这条守卫不依赖调用页面是否仍活动，旧页迟到的拒绝也无法改写跨页面的恢复依据。
    if (patch.publishSent === false ||
        (Object.prototype.hasOwnProperty.call(patch, 'publishPayload') && patch.publishPayload === undefined)) {
      return false;
    }
  }
  if (old.state === 'unknown') {
    if (patch.publishSent === true) return false;
    if (patch.publishPayload !== undefined &&
        JSON.stringify(patch.publishPayload) !== JSON.stringify(old.publishPayload)) return false;
    if (patch.state !== undefined && patch.state !== 'unknown' &&
        patch.state !== 'published' && patch.state !== 'failed') return false;
  } else if (patch.publishSent === true) {
    if (old.publishSent === true) return false;
    if (old.state !== 'draft' && old.state !== 'uploading' && old.state !== 'failed') return false;
    if (!isPlainObject(patch.publishPayload) || !validPublishPayload(patch.publishPayload)) return false;
  }
  const next = { ...old, ...patch, updatedAt: new Date().toISOString() };
  if (!validDraft(next)) return false;
  try { api().setStorageSync(slot.draft, JSON.stringify(next)); }
  catch (error) { return false; }
  return true;
}

// 发送 publish 之前冻结原负载；写盘失败必须零发送。
function markPublishSent(requestId, publishPayload, scope) {
  return finish(requestId, { state: 'uploading', publishSent: true, publishPayload }, scope);
}

function matches(record, scope) {
  return isPlainObject(record) && !!scope && record.envId === scope.envId &&
    record.userId === scope.userId && record.projectId === scope.projectId;
}

function pendingWorkerPublish(scope) {
  const stored = read(scope);
  if (stored.state !== 'ok') return null;
  const record = stored.record;
  return matches(record, scope) && record.mode !== 'inspection' && record.state !== 'published' &&
    record.publishSent === true && record.publishPayload ? record : null;
}

// 临时文件三态：readable（可读取）/ missing（确认不存在）/ unverified（暂时查不到）。
// 只有「确认不存在」可以走补拍；接口缺失、权限、I/O 异常一律按「暂时无法核对」，
// 不能把「查不到」当成「文件已失效」，也不能据此丢掉原草稿的影像条目。
// 判定只认「原因位上的标准原因」：结构化 code 为 ENOENT，或错误原因紧跟 xxx:fail 之后；
// 文件名/路径里出现的同名字样不算证据，也不需要按路径切分（路径可能带空格）。
const MISSING_ERROR_PHRASES = ['no such file or directory', 'file not found', 'does not exist', 'not exist'];
// 原因位：消息开头，或标准前缀 `模块:fail ` 之后；短语后必须是分隔符或结尾。
const MISSING_REASON_RE = new RegExp(
  '^(?:(?:[a-z][a-z0-9]*:)?fail:?\\s*)?(' +
  MISSING_ERROR_PHRASES.map(phrase => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
  ')(?=$|[^a-z])');
// 与「文件不存在」互斥的明确原因：同一次访问不可能既是缺失又是权限/I/O/只读等。
const CONFLICT_ERROR_HINTS = ['permission denied', 'operation not permitted', 'input/output error',
  'i/o error', 'read-only', 'is a directory', 'not a directory', 'too many open files',
  'no space', 'resource busy', 'invalid argument'];
function accessErrorCode(error) {
  try {
    const value = error && error.code;
    return typeof value === 'string' && value ? value.trim().toLowerCase() : '';
  } catch (ignored) { return ''; }
}
function accessErrorText(error, filePath) {
  const parts = [];
  for (const field of ['errMsg', 'message']) {
    try {
      const value = error[field];
      if (typeof value === 'string' && value) parts.push(value);
    } catch (ignored) { /* 取不到的字段忽略，不影响判定 */ }
  }
  // 用本次正在检查的确切路径把路径参数从文本里剔除：报错里回显的文件名不参与缺失/冲突判定
  // （photo.jpg 与 read-only.jpg 这类文件名差异不应改变分类）。仅剔除完整路径，不做路径切分。
  let text = parts.join(' ').trim().toLowerCase();
  const needle = typeof filePath === 'string' ? filePath.trim().toLowerCase() : '';
  if (needle && needle.length >= 4) text = text.split(needle).join(' ');
  return text.replace(/\s+/g, ' ').trim();
}
// 冲突原因优先：只要出现互斥原因，即使是 ENOENT 也不判缺失（字段互相矛盾时保留待核对）。
function isMissingError(error, filePath) {
  if (!error) return false;
  const text = accessErrorText(error, filePath);
  if (CONFLICT_ERROR_HINTS.some(hint => text.includes(hint))) return false;
  const code = accessErrorCode(error);
  if (code) return code === 'enoent';
  // 无 code：只认原因位上的标准原因；未识别格式一律保留待核对。
  return MISSING_REASON_RE.test(text);
}
// 临时路径状态：不能检查时不得当成可提交，也不得当成已失效。
function checkPaths(record) {
  const media = (record && Array.isArray(record.media)) ? record.media : [];
  let fsApi = null;
  try { fsApi = (wx.getFileSystemManager && wx.getFileSystemManager()) || null; }
  catch (error) { fsApi = null; }
  if (!fsApi || typeof fsApi.accessSync !== 'function') {
    // 检查接口不可用：全部按「暂时无法核对」保留，不提示补拍、不丢条目。
    return { usable: [], stale: [], unverified: media.map(item => item.id), verifiable: false };
  }
  const usable = [], stale = [], unverified = [];
  for (const item of media) {
    let state = 'unverified';
    try { fsApi.accessSync(item.path); state = 'usable'; }
    catch (error) { state = isMissingError(error, item.path) ? 'stale' : 'unverified'; }
    if (state === 'usable') usable.push(item.id);
    else if (state === 'stale') stale.push(item.id);
    else unverified.push(item.id);
  }
  return { usable, stale, unverified, verifiable: true };
}

module.exports = { KEY, SCHEMA, STATES, ARCHIVE_KEY, ARCHIVE_SCHEMA, RUNTIME_KEY, pendingWorkerPublish,
  read, save, finish, markPublishSent, matches, checkPaths, isMissingError, validDraft, validPublishPayload,
  isFinishable, readArchives, inspectFinish, finishLocal, requestAlive,
  liveOthers, newLiveToken, leaveLive, releaseMarker, markerFor, resolveReleased,
  RELEASE_PHASES, SESSION };
