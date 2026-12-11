'use strict';

const { MEDIA_RULES } = require('./site-media-service');

const beijingDayOf = instant => new Date(instant.getTime() + 8 * 60 * 60 * 1000)
  .toISOString().slice(0, 10);

const safeLabel = value => {
  if (typeof value !== 'string' || !value) return '历史成员';
  // 完整内部编号只在展示层收敛为尾号；底层存储与身份判断不改动。
  return /^u_[0-9a-f]{20,}$/i.test(value) || /^o_[A-Za-z0-9_-]{16,}$/.test(value)
    ? `成员 ${value.slice(-6)}` : value;
};

// 管家当日工种汇总的单一投影：应报＝当天在起止范围内、非休息/停工日（restDays）且状态
// active 的安排，按工种去重；已报＝上述工种中，同项目同一业务日已有正式师傅记录
// （kind='worker'）的工种，按发布时的安排快照取工种；巡检等其他类别、草稿与未发布影像
// 不进入记录集合，因此不计。上下文与独立只读入口共用这一个函数，不各自维护一套口径。
function buildTodayReport(all, records, today) {
  const dueTrades = [];
  for (const item of all) {
    if (!item || item.status !== 'active') continue;
    if (!(today >= item.startDate && today <= item.endDate)) continue;
    if ((item.restDays || []).includes(today)) continue;
    if (typeof item.trade !== 'string' || !item.trade || dueTrades.includes(item.trade)) continue;
    dueTrades.push(item.trade);
  }
  const dueSet = new Set(dueTrades);
  const doneSet = new Set();
  for (const item of records) {
    if (!item || item.kind !== 'worker' || item.date !== today) continue;
    const snapshot = item.scheduleSnapshot;
    const trade = snapshot && typeof snapshot.trade === 'string' ? snapshot.trade : '';
    if (trade && dueSet.has(trade)) doneSet.add(trade);
  }
  return {
    date: today,
    dueCount: dueTrades.length,
    doneCount: dueTrades.filter(trade => doneSet.has(trade)).length,
    pendingCount: dueTrades.filter(trade => !doneSet.has(trade)).length,
    // 逐工种的展示状态；顺序取安排的首现顺序，保证同一份数据每次一致。
    trades: dueTrades.map(trade => ({ trade, state: doneSet.has(trade) ? 'updated' : 'pending' }))
  };
}

function publicMedia(item) {
  return { id: item.id, mediaType: item.mediaType, capturedAt: item.capturedAt,
    durationSeconds: item.durationSeconds === undefined ? 0 : item.durationSeconds,
    watermarkText: item.watermarkText || '' };
}

function publicRecord(record, photosOnly = false) {
  // 展示层收敛完整内部编号：数据库里的冻结快照保持原始字段不变。
  const snap = { ...(record.scheduleSnapshot || {}) };
  const workerLabel = safeLabel(snap.workerUserId);
  delete snap.workerUserId;
  snap.workerLabel = workerLabel;
  return {
    id: record._id, projectId: record.projectId, date: record.date,
    publishedAt: record.publishedAt, location: record.location, note: record.note,
    authorLabel: safeLabel(record.authorLabel || record.authorUserId), actorRole: record.actorRole,
    kind: record.kind,
    scheduleSnapshot: snap,
    media: (record.media || []).filter(item => !photosOnly || item.mediaType === 'image').map(publicMedia),
    ...(record.mediaVersion !== undefined ? { mediaVersion: record.mediaVersion } : {}),
    ...(record.correctionPending === true ? { correctionPending: true } : {})
  };
}

const byIdAsc = [{ field: '_id', direction: 'asc' }];

function createSiteRecordRead({ get, findPage, now, AppError, check, storage, projectAccess, resolveMedia, photosOnly, historyQuery,
  hasRole = (member, role) => member?.status === 'active' && Array.isArray(member.roles) && member.roles.includes(role) }) {
  // R4：有界全量读取。任何超过上限的集合都明确报错，不把「默认一页」当全量。
  const READ_PAGE = 100;
  const MAX_READ_PAGES = 20;
  async function fetchAll(name, where, orderBy, source) {
    const result = [];
    for (let page = 0; page < MAX_READ_PAGES; page++) {
      const rows = await findPage(name, where,
        { orderBy, skip: page * READ_PAGE, limit: READ_PAGE }, source);
      result.push(...rows);
      if (rows.length < READ_PAGE) return result;
    }
    throw new AppError('DATASET_TOO_LARGE', '只读上下文超过有界查询上限，已停止，不把部分结果当全量。');
  }

  // 管家当日工种上报的独立只读入口。媒体固化关闭时仍可用：本动作不在媒体写动作表内，
  // 也只读取安排与已发布记录，不查媒体资产、不返回上传意图/路径/正文/链接/成员编号，
  // 不进入媒体上下文、检测或发布流程。
  // 项目访问权之外再确认「当前有效成员确有管家角色」；负责人特权只保证项目可访问，
  // 不等于具备管家角色，因此负责人本身不满足该入口。
  async function todayTradeReport(event, actor) {
    const { project, member } = await projectAccess(event.projectId, actor);
    check(member && member.status === 'active' && Array.isArray(member.roles) &&
      member.roles.includes('管家'), 'NO_ACCESS', '仅该项目管家可查看今日工种上报。');
    const today = beijingDayOf(now());
    const all = await fetchAll('schedules', { projectId: event.projectId, status: 'active' }, byIdAsc);
    // 只取本项目、服务器当天、师傅记录：日筛选在查询条件里完成，历史记录不再进入
    // 有界读取的页数预算；超过上限仍按 DATASET_TOO_LARGE 拒绝，不把部分结果当全量。
    const records = await fetchAll('site_records',
      { projectId: event.projectId, kind: 'worker', date: today }, byIdAsc);
    return {
      project: { id: project._id, name: project.name },
      today,
      todayReport: buildTodayReport(all, records, today)
    };
  }

  async function list(event, actor) {
    const { member } = await projectAccess(event.projectId, actor);
    const where = { projectId: event.projectId };
    if (event.correctionPending === true) {
      check(hasRole(member, '管家'), 'NO_ACCESS', '仅在册管家可查看待确认更正。');
      where.correctionPending = true;
    }
    if (event.date !== undefined) {
      const date = typeof event.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(event.date)
        ? Date.parse(event.date + 'T00:00:00Z') : NaN;
      check(Number.isFinite(date) && new Date(date).toISOString().slice(0, 10) === event.date,
        'BAD_INPUT', '施工记录日期无效。');
      where.date = event.date;
    }
    const cursor = event.cursor;
    const start = !historyQuery && Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const limit = Number.isInteger(event.limit) ? Math.max(1, Math.min(event.limit, 50)) : 20;
    let query = where;
    if (historyQuery && cursor !== undefined) {
      check(cursor && typeof cursor.publishedAt === 'string' && cursor.publishedAt.length > 0 &&
        cursor.publishedAt.length <= 60 && typeof cursor.id === 'string' && cursor.id.length > 0 &&
        cursor.id.length <= 160, 'BAD_INPUT', '施工记录翻页位置无效，请重新读取。');
      // 日常历史按最后一条的完整排序键翻页。该条之前插入新记录也不会移动旧页边界。
      query = historyQuery.anyOf([
        { ...where, publishedAt: historyQuery.lessThan(cursor.publishedAt) },
        { ...where, publishedAt: cursor.publishedAt,
          _id: event.includeCursor === true ? historyQuery.lessOrEqual(cursor.id) : historyQuery.lessThan(cursor.id) }
      ]);
    }
    const rows = await findPage('site_records', query,
      { orderBy: [{ field: 'publishedAt', direction: 'desc' }, { field: '_id', direction: 'desc' }],
        skip: start, limit: limit + 1 });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = historyQuery ? (hasMore ? { publishedAt: last.publishedAt, id: last._id } : null) : start + page.length;
    return { records: page.map(record => ({
      ...publicRecord(record, photosOnly),
      ...(record.kind === 'inspection' && record.pendingCorrectionId && hasRole(member, '管家')
        ? { pendingInspectionCorrectionId: record.pendingCorrectionId } : {})
    })),
    pagination: { hasMore, nextCursor, limit } };
  }

  async function getDetail(event, actor) {
    await projectAccess(event.projectId, actor);
    const record = await get('site_records', event.recordId);
    check(record && record.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的现场记录。');
    return { record: publicRecord(record) };
  }

  async function mediaAccess(event, actor) {
    // 每次换取访问方式都先校验当前成员；只从「已发布记录」解析正式候选对象，
    // 不接受客户端任意 fileID；未发布候选不签发链接。
    check(event.expectedActorUserId === undefined || event.expectedActorUserId === actor.user._id,
      'NO_ACCESS', '页面账号已变化，请重新打开原记录。');
    await projectAccess(event.projectId, actor);
    check(storage && typeof storage.createTempURL === 'function',
      'STORAGE_UNAVAILABLE', '对象存储边界未接入，已停止。');
    const record = await get('site_records', event.recordId);
    check(record && record.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的现场记录。');
    const exact = event.mediaVersion !== undefined || event.correctionId !== undefined;
    const media = exact ? await resolveMedia(event, actor, record)
      : (record.media || []).find(item => item.id === event.mediaId);
    check(media && media.finalFileID && (!photosOnly || media.mediaType === 'image'), 'NO_ACCESS', '找不到该记录下已固化的正式影像。');
    const temp = await storage.createTempURL({ fileID: media.finalFileID,
      maxAgeSeconds: MEDIA_RULES.TEMP_URL_MAX_AGE_SECONDS });
    check(temp && typeof temp.url === 'string' && temp.url, 'SERVER_ERROR', '临时链接换取失败。');
    const requestedMaxAgeSeconds = MEDIA_RULES.TEMP_URL_MAX_AGE_SECONDS;
    // 三分列：请求期限、平台返回值、实际过期验证。真实 SDK 只返回请求参数，
    // 不提供「平台已核实的到期时间」；未取得平台证明时平台值一律 null，不把请求 600 秒
    // 当作平台返回 600 秒，也不写保证到期时间。
    const platformMaxAgeSeconds = temp.platformMaxAgeSeconds !== undefined &&
      temp.platformMaxAgeVerified === true ? temp.platformMaxAgeSeconds : null;
    return {
      url: temp.url, mediaId: media.id, mediaType: media.mediaType,
      ...(exact ? { projectId: event.projectId, recordId: record._id, mediaVersion: event.mediaVersion,
        ...(record.kind === 'inspection' ? { recordKind: record.kind } : {}),
        ...(event.correctionId !== undefined ? { correctionId: event.correctionId } : {}) } : {}),
      maxAgeSeconds: requestedMaxAgeSeconds,
      requestedMaxAgeSeconds, platformMaxAgeSeconds,
      expiresAtVerified: false,
      expiresAt: null,
      expiryEvidence: '请求期限与平台返回期限分列；实际到期时间未经平台验证，不保证该时间点失效。',
      boundary: '链接为短期授权；已发出链接在有效期内仍可访问，成员被移出或权限变化不能抹除已发出的链接或本机已下载副本。'
    };
  }

  return { fetchAll, todayTradeReport, list, getDetail, mediaAccess };
}

module.exports = { createSiteRecordRead, beijingDayOf, byIdAsc, safeLabel, buildTodayReport, publicMedia, publicRecord };
