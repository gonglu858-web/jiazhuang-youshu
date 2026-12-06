// 现场照片本机验证页回归：真实 Page + 真实 utils/site-media.js，只替换微信 API 与计时边界。
// 不读取真实照片、不执行媒体二进制、不触云/网络/业务存储（替身后者并设为「意外调用即失败」）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE_PATH = require.resolve('../miniprogram/pages/photo-local-check/index.js');
const CONFIG_PATH = require.resolve('../miniprogram/config/photo-local-check.js');

const ORIGINAL = 'wxfile://tmp/original-photo-1.jpg';
const COMPRESSED = 'wxfile://tmp/compressed-1.jpg';
const EXPORT = 'wxfile://tmp/exported-watermark-1.jpg';

// 真实配置（enabled=false）留作原样参照；测试需要开启时只替换模块导出，不改产品文件。
const realConfig = require(CONFIG_PATH);

let cachedDefinition = null;

function setConfig(patch) {
  require.cache[CONFIG_PATH].exports = Object.freeze({ ...realConfig, ...patch });
}

function resetConfig() {
  delete require.cache[CONFIG_PATH];
  require(CONFIG_PATH);
}

function makeCanvas(params) {
  const { width, height } = params || {};
  const ctx = {
    fillStyle: '', font: '',
    drawImage() {}, fillRect() {}, fillText() {}
  };
  return {
    width, height,
    getContext: () => ctx,
    createImage: () => ({
      onload: null, onerror: null, _src: '',
      get src() { return this._src; },
      set src(value) {
        this._src = value;
        setImmediate(() => { if (typeof this.onload === 'function') this.onload({}); });
      }
    })
  };
}

function buildWx(options = {}) {
  const counts = {
    accountInfo: 0, chooseMedia: 0, compressImage: 0, getImageInfo: 0, getFileInfo: 0,
    canvas: 0, canvasToTempFilePath: 0, previewImage: 0,
    cloud: 0, upload: 0, database: 0, request: 0, storage: 0
  };
  const state = { order: [], preview: null, imageInfoSrcs: [], size: 1234567 };
  const mark = name => state.order.push(name);
  const accountInfo = options.accountInfo ||
    (() => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } }));
  const api = {
    getAccountInfoSync: () => { counts.accountInfo += 1; return accountInfo(); },
    chooseMedia: params => {
      counts.chooseMedia += 1; mark('chooseMedia');
      if (options.chooseMedia) return options.chooseMedia(params);
      return Promise.resolve({ tempFiles: [{ tempFilePath: ORIGINAL, size: 4000000, duration: 0 }] });
    },
    compressImage: params => {
      counts.compressImage += 1; mark('compressImage');
      if (options.compressImage) return options.compressImage(params);
      return Promise.resolve({ tempFilePath: COMPRESSED });
    },
    getImageInfo: params => {
      counts.getImageInfo += 1; mark('getImageInfo');
      state.imageInfoSrcs.push(params && params.src);
      if (options.getImageInfo) return options.getImageInfo(params);
      // 产品内部：压缩后文件只取宽高；导出文件额外核对实际类型。
      return Promise.resolve(params && params.src === EXPORT
        ? { width: 3024, height: 4032, type: 'jpeg' }
        : { width: 3024, height: 4032 });
    },
    createOffscreenCanvas: params => { counts.canvas += 1; mark('createOffscreenCanvas'); return makeCanvas(params); },
    canvasToTempFilePath: params => {
      counts.canvasToTempFilePath += 1; mark('canvasToTempFilePath');
      if (options.canvasToTempFilePath) return options.canvasToTempFilePath(params);
      return Promise.resolve({ tempFilePath: EXPORT });
    },
    getFileSystemManager: () => ({
      getFileInfo: ({ success }) => {
        counts.getFileInfo += 1; mark('getFileInfo');
        success({ size: state.size });
      }
    }),
    previewImage: params => {
      counts.previewImage += 1; mark('previewImage');
      state.preview = params;
      if (params && typeof params.success === 'function') params.success({});
    },
    // 以下都属「意外调用即失败」：本页不得触云业务、上传、网络或业务存储。
    cloud: {
      callFunction: () => { counts.cloud += 1; throw new Error('unexpected cloud.callFunction'); },
      uploadFile: () => { counts.upload += 1; throw new Error('unexpected cloud.uploadFile'); },
      database: () => { counts.database += 1; throw new Error('unexpected cloud.database'); }
    },
    request: () => { counts.request += 1; throw new Error('unexpected request'); },
    setStorageSync: () => { counts.storage += 1; throw new Error('unexpected setStorageSync'); },
    getStorageSync: () => { counts.storage += 1; throw new Error('unexpected getStorageSync'); },
    showToast: () => {}
  };
  api.__counts = counts;
  api.__state = state;
  return api;
}

function loadPage(options = {}) {
  if (options.config) setConfig(options.config);
  const api = options.wx && options.wx.__counts ? options.wx : buildWx(options.wx || {});
  global.wx = api;
  if (options.fresh !== false || !cachedDefinition) {
    let definition;
    global.Page = value => { definition = value; };
    delete require.cache[PAGE_PATH];
    require(PAGE_PATH);
    cachedDefinition = definition;
  }
  let setDataCalls = 0;
  const instance = {
    ...cachedDefinition,
    __wx: api,
    data: JSON.parse(JSON.stringify(cachedDefinition.data)),
    setData(values) { setDataCalls += 1; Object.assign(this.data, values); },
    __setDataCalls: () => setDataCalls
  };
  if (typeof instance.onLoad === 'function') instance.onLoad(options.pageOptions || {});
  return instance;
}

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
};

// 只替换计时边界：记录页面实际排定的定时器、清除调用与可控时钟，用来核对
// 「一个总截止、不按阶段重新计时、收尾清理」。
function installClock() {
  const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, now: Date.now };
  const timers = [];
  const cleared = [];
  let clock = 1700000000000;
  global.setTimeout = (fn, ms) => { const item = { fn, ms }; timers.push(item); return item; };
  global.clearTimeout = handle => { cleared.push(handle); };
  Date.now = () => clock;
  return {
    timers, cleared,
    advance(ms) { clock += ms; },
    fire(index = 0) { timers[index].fn(); },
    restore() {
      global.setTimeout = real.setTimeout;
      global.clearTimeout = real.clearTimeout;
      Date.now = real.now;
    }
  };
}

test('默认关闭：真实配置下页面与两个入口都不执行，零相机与零预览', async () => {
  resetConfig();
  assert.equal(realConfig.enabled, false);
  const page = loadPage();
  assert.equal(page.data.allowed, false);
  assert.match(page.data.gateMessage, /默认关闭/);
  await page.capture();
  page.preview();
  const counts = page.__wx.__counts;
  assert.equal(counts.accountInfo, 0);
  assert.equal(counts.chooseMedia, 0);
  assert.equal(counts.compressImage, 0);
  assert.equal(counts.getImageInfo, 0);
  assert.equal(counts.previewImage, 0);
});

test('门槛：错 AppID、release、未知版本、账号信息缺失与环境不符都拒绝，直接调用同样无效', async () => {
  const variants = [
    { name: '错 AppID', wx: { accountInfo: () => ({ miniProgram: { appId: 'wrong', envVersion: 'develop' } }) } },
    { name: 'release', wx: { accountInfo: () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'release' } }) } },
    { name: '未知版本', wx: { accountInfo: () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'unknown' } }) } },
    { name: '账号信息缺失', wx: { accountInfo: () => { throw new Error('unavailable'); } } },
    { name: '环境不符', config: { envId: 'cloud1-other-env' } }
  ];
  for (const variant of variants) {
    resetConfig();
    const page = loadPage({ config: { enabled: true, ...(variant.config || {}) }, wx: variant.wx });
    assert.equal(page.data.allowed, false, variant.name);
    assert.ok(page.data.gateMessage, variant.name);
    await page.capture();
    page.preview();
    assert.equal(page.__wx.__counts.chooseMedia, 0, variant.name);
    assert.equal(page.__wx.__counts.compressImage, 0, variant.name);
    assert.equal(page.__wx.__counts.previewImage, 0, variant.name);
  }
});

test('良形全链：真实 site-media 的拍摄→压缩→Canvas→导出→信息两次→大小一次，预览指向导出文件', async () => {
  resetConfig();
  const page = loadPage({ config: { enabled: true } });
  assert.equal(page.data.allowed, true);
  await page.capture();
  const counts = page.__wx.__counts;
  const state = page.__wx.__state;
  assert.deepEqual(state.order, ['chooseMedia', 'compressImage', 'getImageInfo',
    'createOffscreenCanvas', 'canvasToTempFilePath', 'getFileInfo', 'getImageInfo']);
  assert.deepEqual(state.imageInfoSrcs, [COMPRESSED, EXPORT]);
  assert.equal(counts.chooseMedia, 1);
  assert.equal(counts.compressImage, 1);
  assert.equal(counts.canvas, 1);
  assert.equal(counts.canvasToTempFilePath, 1);
  assert.equal(counts.getFileInfo, 1);
  assert.equal(counts.getImageInfo, 2);
  assert.equal(page.data.resultVisible, true);
  assert.equal(page.data.canPreview, true);
  assert.equal(page.data.contentType, 'jpeg');
  assert.equal(page.data.width, 3024);
  assert.equal(page.data.height, 4032);
  assert.equal(page.data.bytes, 1234567);
  assert.match(page.data.capturedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(page.data.flagsText, /压缩已应用/);
  assert.match(page.data.flagsText, /水印已绘制/);
  assert.match(page.data.flagsText, /大小已核对/);
  page.preview();
  assert.equal(counts.previewImage, 1);
  assert.deepEqual(state.preview.urls, [EXPORT]);
  assert.equal(state.preview.current, EXPORT);
  assert.notEqual(EXPORT, ORIGINAL);
  const visible = JSON.stringify(page.data);
  assert.equal(visible.includes('wxfile://'), false);
  assert.equal(visible.includes(EXPORT), false);
});

test('双击同一 tick 只拍一次，随后不再产生相机与处理调用', async () => {
  resetConfig();
  const page = loadPage({ config: { enabled: true } });
  await Promise.all([page.capture(), page.capture()]);
  assert.equal(page.__wx.__counts.chooseMedia, 1);
  assert.equal(page.__wx.__counts.compressImage, 1);
});

test('拍摄挂起时页面重建，本运行期仍只拍一次', async () => {
  resetConfig();
  let release;
  const api = buildWx({ chooseMedia: () => new Promise(resolve => { release = resolve; }) });
  const first = loadPage({ config: { enabled: true }, wx: api });
  const pending = first.capture();
  await flush(2);
  const second = loadPage({ config: { enabled: true }, wx: api, fresh: false });
  await second.capture();
  assert.equal(api.__counts.chooseMedia, 1);
  assert.match(second.data.summary, /已拍摄过一次/);
  release({ tempFiles: [{ tempFilePath: ORIGINAL, size: 4000000 }] });
  await pending;
  await flush(6);
  assert.equal(api.__counts.compressImage, 1);
  assert.equal(first.data.resultVisible, true);
});

test('拍摄取消：记录拍摄阶段与产品处理链来源，锁定后不能重拍或看图', async () => {
  resetConfig();
  const page = loadPage({
    config: { enabled: true },
    wx: { chooseMedia: () => Promise.reject({ errMsg: 'chooseMedia:fail cancel' }) }
  });
  await page.capture();
  assert.equal(page.data.errorStage, '拍摄');
  // 设备拒绝经 utils/site-media 透出，本页不据字段存在性反推归属。
  assert.equal(page.data.errorSource, '产品处理链返回');
  assert.equal(page.data.canPreview, false);
  assert.ok(page.data.errorMessage);
  page.preview();
  await page.capture();
  assert.equal(page.__wx.__counts.previewImage, 0);
  assert.equal(page.__wx.__counts.chooseMedia, 1);
  assert.equal(page.__wx.__counts.compressImage, 0);
});

test('产品处理失败：只标产品处理链返回，不再取导出信息也不预览', async () => {
  resetConfig();
  const page = loadPage({
    config: { enabled: true },
    wx: {
      compressImage: () => Promise.reject(
        new Error('照片压缩未返回有效文件，已保留原素材并停止上传。'))
    }
  });
  await page.capture();
  assert.equal(page.data.errorStage, '产品处理');
  assert.equal(page.data.errorSource, '产品处理链返回');
  assert.match(page.data.errorMessage, /压缩/);
  assert.equal(page.__wx.__counts.getImageInfo, 0);
  assert.equal(page.__wx.__counts.previewImage, 0);
});

test('导出信息核对：类型、单边、总像素与路径相同都拒绝，且不预览', async () => {
  const variants = [
    {
      name: '类型非 JPEG', code: 'EXPORT_TYPE',
      wx: { getImageInfo: params => Promise.resolve(params.src === EXPORT
        ? { width: 3024, height: 4032, type: 'png' } : { width: 3024, height: 4032 }) }
    },
    {
      name: '单边越界', code: 'EXPORT_DIMENSION_LIMIT',
      wx: { getImageInfo: params => Promise.resolve(params.src === EXPORT
        ? { width: 8193, height: 4032, type: 'jpeg' } : { width: 3024, height: 4032 }) }
    },
    {
      name: '总像素越界', code: 'EXPORT_PIXELS_LIMIT',
      wx: { getImageInfo: params => Promise.resolve(params.src === EXPORT
        ? { width: 8000, height: 5000, type: 'jpeg' } : { width: 3024, height: 4032 }) }
    },
    {
      name: '导出路径与原路径相同', code: 'EXPORT_PATH_SAME',
      wx: {
        canvasToTempFilePath: () => Promise.resolve({ tempFilePath: ORIGINAL }),
        getImageInfo: () => Promise.resolve({ width: 3024, height: 4032, type: 'jpeg' })
      }
    }
  ];
  for (const variant of variants) {
    resetConfig();
    const page = loadPage({ config: { enabled: true }, wx: variant.wx });
    await page.capture();
    assert.equal(page.data.errorStage, '导出信息', variant.name);
    assert.equal(page.data.errorCode, variant.code, variant.name);
    assert.equal(page.data.canPreview, false, variant.name);
    page.preview();
    assert.equal(page.__wx.__counts.previewImage, 0, variant.name);
  }
});

test('单边 8192 与总像素 3200 万含等号通过', async () => {
  const variants = [
    { name: '单边恰 8192（总像素 31,997,952）', width: 8192, height: 3906 },
    { name: '总像素恰 3200 万', width: 8000, height: 4000 }
  ];
  for (const variant of variants) {
    resetConfig();
    const page = loadPage({
      config: { enabled: true },
      wx: {
        getImageInfo: params => Promise.resolve(params.src === EXPORT
          ? { width: variant.width, height: variant.height, type: 'jpeg' }
          : { width: variant.width, height: variant.height })
      }
    });
    await page.capture();
    assert.equal(page.data.canPreview, true, variant.name);
    assert.equal(page.data.width, variant.width, variant.name);
    assert.equal(page.data.height, variant.height, variant.name);
  }
});

test('导出文件超过 20MiB 时在产品处理阶段即拒绝，不进入导出核对', async () => {
  resetConfig();
  const api = buildWx();
  api.getFileSystemManager = () => ({
    getFileInfo: ({ success }) => { api.__counts.getFileInfo += 1; success({ size: 21 * 1024 * 1024 }); }
  });
  const page = loadPage({ config: { enabled: true }, wx: api });
  await page.capture();
  assert.equal(page.data.errorStage, '产品处理');
  assert.equal(page.data.canPreview, false);
  assert.equal(api.__counts.getImageInfo, 1);
  assert.equal(api.__state.imageInfoSrcs.includes(EXPORT), false);
});

test('60 秒未见结果：只停止，迟到结果不改写状态且不追加预览', async () => {
  resetConfig();
  const clock = installClock();
  let release;
  let pending;
  try {
    const api = buildWx({ compressImage: () => new Promise(resolve => { release = resolve; }) });
    const page = loadPage({ config: { enabled: true }, wx: api });
    pending = page.capture();
    await flush(4);
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0].ms, 60000);
    clock.fire(0);
    await pending;
    assert.equal(page.data.timeoutUnconfirmed, true);
    assert.equal(page.data.busy, false);
    assert.equal(page.data.canPreview, false);
    assert.match(page.data.summary, /60 秒/);
    const before = JSON.stringify(page.data);
    release({ tempFilePath: COMPRESSED });
    await flush(10);
    assert.equal(JSON.stringify(page.data), before);
    assert.equal(page.data.resultVisible, false);
    assert.equal(api.__state.imageInfoSrcs.includes(EXPORT), false);
    assert.equal(api.__counts.previewImage, 0);
  } finally {
    clock.restore();
  }
});

test('R2 总截止：导出查询挂起时按同一 60 秒停止，迟到失败不改写状态', async () => {
  resetConfig();
  const clock = installClock();
  try {
    let failInfo;
    const api = buildWx({
      getImageInfo: params => (params.src === EXPORT
        ? new Promise((resolve, reject) => { failInfo = reject; })
        : Promise.resolve({ width: 3024, height: 4032 }))
    });
    const page = loadPage({ config: { enabled: true }, wx: api });
    const pending = page.capture();
    await flush(8);
    // 只有进入处理时排定的那一个 60 秒截止，导出阶段不再新排定时器。
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0].ms, 60000);
    assert.equal(page.data.busy, true);
    assert.equal(page.data.stage, 'info');
    assert.equal(page.data.timeoutUnconfirmed, false);
    clock.fire(0);
    await pending;
    assert.equal(page.data.timeoutUnconfirmed, true);
    assert.equal(page.data.busy, false);
    assert.equal(page.data.canPreview, false);
    assert.equal(page.data.resultVisible, false);
    assert.equal(page.timer, null);
    const before = JSON.stringify(page.data);
    failInfo({ errMsg: 'getImageInfo:fail timeout' });
    await flush(10);
    assert.equal(JSON.stringify(page.data), before);
    assert.equal(api.__counts.getImageInfo, 2);
    page.preview();
    assert.equal(api.__counts.previewImage, 0);
    assert.equal(api.__counts.getImageInfo, 2);
  } finally {
    clock.restore();
  }
});

test('R2 总截止：前阶段已耗时，不重新计时且到期后不再发起导出查询', async () => {
  resetConfig();
  const clock = installClock();
  try {
    const api = buildWx({
      getImageInfo: params => {
        if (params.src === COMPRESSED) {
          // 产品内部取压缩图信息时已越过进入处理起的总截止。
          clock.advance(61000);
          return Promise.resolve({ width: 3024, height: 4032 });
        }
        return Promise.resolve({ width: 3024, height: 4032, type: 'jpeg' });
      }
    });
    const page = loadPage({ config: { enabled: true }, wx: api });
    await page.capture();
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0].ms, 60000);
    assert.equal(api.__counts.getImageInfo, 1);
    assert.equal(api.__state.imageInfoSrcs.includes(EXPORT), false);
    assert.equal(page.data.timeoutUnconfirmed, true);
    assert.equal(page.data.busy, false);
    assert.equal(page.data.resultVisible, false);
    assert.equal(page.data.canPreview, false);
    assert.equal(page.timer, null);
    assert.equal(api.__counts.previewImage, 0);
  } finally {
    clock.restore();
  }
});

test('R2 总截止：及时完成时收尾计时并给出结果', async () => {
  resetConfig();
  const clock = installClock();
  try {
    const api = buildWx();
    const page = loadPage({ config: { enabled: true }, wx: api });
    const pending = page.capture();
    await flush(8);
    assert.equal(clock.timers.length, 1);
    clock.advance(30000);
    await pending;
    await flush(4);
    assert.equal(page.data.resultVisible, true);
    assert.equal(page.data.timeoutUnconfirmed, false);
    assert.equal(page.data.canPreview, true);
    assert.equal(api.__counts.getImageInfo, 2);
    assert.equal(page.timer, null);
    assert.equal(clock.cleared.length, 1);
    assert.equal(clock.cleared[0], clock.timers[0]);
  } finally {
    clock.restore();
  }
});

test('R2-a 截止已到但 timer 尚未执行：迟到成功与迟到拒绝都归为未确认', async () => {
  const cases = [
    { name: '59000ms 及时成功', offset: 59000, outcome: 'ok', unconfirmed: false },
    { name: '60000ms 恰达截止成功', offset: 60000, outcome: 'ok', unconfirmed: true },
    { name: '61000ms 迟到成功', offset: 61000, outcome: 'ok', unconfirmed: true },
    { name: '61000ms 迟到拒绝', offset: 61000, outcome: 'fail', unconfirmed: true }
  ];
  for (const item of cases) {
    resetConfig();
    const clock = installClock();
    try {
      let settle;
      const api = buildWx({
        getImageInfo: params => (params.src === EXPORT
          ? new Promise((resolve, reject) => {
            settle = item.outcome === 'ok'
              ? () => resolve({ width: 3024, height: 4032, type: 'jpeg' })
              : () => reject({ errMsg: 'getImageInfo:fail timeout' });
          })
          : Promise.resolve({ width: 3024, height: 4032 }))
      });
      const page = loadPage({ config: { enabled: true }, wx: api });
      const pending = page.capture();
      await flush(8);
      assert.equal(page.data.stage, 'info', item.name);
      assert.equal(page.data.busy, true, item.name);
      assert.equal(clock.timers.length, 1, item.name);
      assert.equal(clock.timers[0].ms, 60000, item.name);
      // 只推进时钟、刻意不触发 timer 回调：模拟截止已过但回调尚未执行的真实窗口。
      clock.advance(item.offset);
      settle();
      await pending;
      await flush(6);
      assert.equal(page.timer, null, item.name);
      assert.equal(clock.cleared.length, 1, item.name);
      assert.equal(clock.cleared[0], clock.timers[0], item.name);
      assert.equal(page.data.busy, false, item.name);
      assert.equal(page.data.timeoutUnconfirmed, item.unconfirmed, item.name);
      assert.equal(page.data.canPreview, !item.unconfirmed, item.name);
      assert.equal(page.data.resultVisible, !item.unconfirmed, item.name);
      if (item.unconfirmed) {
        assert.equal(page.data.stageLabel, '结果未确认', item.name);
        assert.equal(page.data.errorStage, '', item.name);
        assert.equal(page.data.errorMessage, '', item.name);
        assert.match(page.data.summary, /60 秒/, item.name);
      } else {
        assert.equal(page.data.stageLabel, '本机检查完成', item.name);
        assert.equal(page.data.contentType, 'jpeg', item.name);
      }
      assert.equal(api.__counts.chooseMedia, 1, item.name);
      assert.equal(api.__counts.compressImage, 1, item.name);
      assert.equal(api.__counts.getImageInfo, 2, item.name);
      page.preview();
      assert.equal(api.__counts.previewImage, item.unconfirmed ? 0 : 1, item.name);
      assert.equal(api.__counts.cloud + api.__counts.upload + api.__counts.database +
        api.__counts.request + api.__counts.storage, 0, item.name);
    } finally {
      clock.restore();
    }
  }
});

test('R2-a 接收通过但结算前跨过截止：同样不写成功、不开放预览', async () => {
  resetConfig();
  const clock = installClock();
  try {
    const base = 1700000000000;
    let armed = false;
    // 页面内部接收核对通过之后、写成功之前，时钟跨过同一截止（同步收尾窗口）。
    Date.now = () => (armed ? base + 60000 : base);
    let settle;
    const api = buildWx({
      getImageInfo: params => (params.src === EXPORT
        ? new Promise(resolve => {
          settle = () => {
            resolve({ width: 3024, height: 4032, type: 'jpeg' });
            queueMicrotask(() => { armed = true; });
          };
        })
        : Promise.resolve({ width: 3024, height: 4032 }))
    });
    const page = loadPage({ config: { enabled: true }, wx: api });
    const pending = page.capture();
    await flush(8);
    assert.equal(page.data.stage, 'info');
    assert.equal(page.data.busy, true);
    settle();
    await pending;
    await flush(6);
    assert.equal(page.data.timeoutUnconfirmed, true);
    assert.equal(page.data.resultVisible, false);
    assert.equal(page.data.canPreview, false);
    assert.equal(page.data.stageLabel, '结果未确认');
    assert.equal(page.timer, null);
    assert.equal(clock.cleared.length, 1);
    assert.equal(api.__counts.chooseMedia, 1);
    assert.equal(api.__counts.getImageInfo, 2);
    page.preview();
    assert.equal(api.__counts.previewImage, 0);
  } finally {
    clock.restore();
  }
});

test('离页晚回：不再写页面、不追加取信息或预览，并收尾计时', async () => {
  resetConfig();
  // 一、拍摄阶段离页：尚未进入处理，不排定总截止，也不产生后续调用。
  {
    const clock = installClock();
    try {
      let release;
      const api = buildWx({ chooseMedia: () => new Promise(resolve => { release = resolve; }) });
      const page = loadPage({ config: { enabled: true }, wx: api });
      const pending = page.capture();
      await flush(2);
      const callsBefore = page.__setDataCalls();
      page.onUnload();
      assert.equal(clock.timers.length, 0);
      release({ tempFiles: [{ tempFilePath: ORIGINAL, size: 4000000 }] });
      await pending;
      await flush(6);
      assert.equal(page.__setDataCalls(), callsBefore);
      assert.equal(page.data.resultVisible, false);
      assert.equal(page.data.canPreview, false);
      assert.equal(api.__counts.compressImage, 0);
      assert.equal(api.__counts.getImageInfo, 0);
      assert.equal(api.__counts.previewImage, 0);
    } finally {
      clock.restore();
    }
  }
  // 二、处理阶段离页：总截止计时被清理，迟到返回不写页面、不追加查询或预览。
  {
    const clock = installClock();
    try {
      let releaseCompress;
      const api = buildWx({
        compressImage: () => new Promise(resolve => { releaseCompress = resolve; })
      });
      const page = loadPage({ config: { enabled: true }, wx: api });
      const pending = page.capture();
      await flush(4);
      assert.equal(clock.timers.length, 1);
      assert.equal(page.data.stage, 'process');
      const callsBefore = page.__setDataCalls();
      page.onUnload();
      assert.equal(page.timer, null);
      assert.equal(clock.cleared.length, 1);
      assert.equal(clock.cleared[0], clock.timers[0]);
      releaseCompress({ tempFilePath: COMPRESSED });
      await pending;
      await flush(6);
      assert.equal(page.__setDataCalls(), callsBefore);
      assert.equal(page.data.resultVisible, false);
      assert.equal(page.data.canPreview, false);
      assert.equal(page.data.timeoutUnconfirmed, false);
      // 已启动的产品处理不可取消，会在系统内继续；本页不得再发起导出查询或预览。
      assert.equal(api.__state.imageInfoSrcs.includes(EXPORT), false);
      assert.equal(api.__counts.previewImage, 0);
    } finally {
      clock.restore();
    }
  }
});

test('R1 错误投影：路径、链接与凭据五个反例都不外泄', async () => {
  const cases = [
    {
      name: 'Windows 盘符路径',
      error: { errMsg: 'chooseMedia:fail 打开 C:\\Users\\30591\\Pictures\\测试纸.jpg 失败' },
      forbid: ['Users', 'C:\\', '测试纸.jpg']
    },
    {
      name: 'cloud 协议链接',
      error: { errMsg: 'chooseMedia:fail upload cloud://env-1.bucket/tmp/a.jpg rejected' },
      forbid: ['cloud://', 'env-1.bucket', 'a.jpg']
    },
    {
      name: 'AKID 样式短码',
      error: { errMsg: 'chooseMedia:fail', code: 'AKIDEXAMPLE1234567890' },
      forbid: ['AKID'],
      expectCode: ''
    },
    {
      name: 'POSIX 绝对路径',
      error: { errMsg: 'chooseMedia:fail /data/user/0/tmp/camera/out.jpg unavailable' },
      forbid: ['/data/user', 'out.jpg']
    },
    {
      name: 'UNC 路径与 secretKey 赋值',
      error: { errMsg: 'chooseMedia:fail \\\\fileserver\\share\\a.jpg secretKey=abcd1234efgh' },
      forbid: ['fileserver', 'abcd1234efgh', 'secretKey=']
    }
  ];
  for (const item of cases) {
    resetConfig();
    const page = loadPage({
      config: { enabled: true },
      wx: { chooseMedia: () => Promise.reject(item.error) }
    });
    await page.capture();
    const visible = JSON.stringify(page.data);
    for (const token of item.forbid) {
      assert.equal(visible.includes(token), false, `${item.name} 泄露 ${token}`);
    }
    assert.equal(page.data.errorStage, '拍摄', item.name);
    assert.equal(page.data.canPreview, false, item.name);
    assert.ok(page.data.errorMessage, item.name);
    if (Object.prototype.hasOwnProperty.call(item, 'expectCode')) {
      assert.equal(page.data.errorCode, item.expectCode, item.name);
    }
    page.preview();
    assert.equal(page.__wx.__counts.previewImage, 0, item.name);
    assert.equal(page.__wx.__counts.getImageInfo, 0, item.name);
  }
});

test('R1 有限码与来源：整数码与安全短码保留，来源只按调用位置标注', async () => {
  // 整数错误码不再丢失。
  resetConfig();
  const integerPage = loadPage({
    config: { enabled: true },
    wx: { chooseMedia: () => Promise.reject({ errMsg: 'chooseMedia:fail system error', errCode: -503002 }) }
  });
  await integerPage.capture();
  assert.equal(integerPage.data.errorCode, '-503002');
  assert.equal(integerPage.data.errorSource, '产品处理链返回');

  // 安全短码原样保留；无敏感内容的提示不被误屏蔽。
  resetConfig();
  const codePage = loadPage({
    config: { enabled: true },
    wx: { chooseMedia: () => Promise.reject({ errMsg: 'chooseMedia:fail auth deny', code: 'CAMERA_DENIED' }) }
  });
  await codePage.capture();
  assert.equal(codePage.data.errorCode, 'CAMERA_DENIED');
  assert.match(codePage.data.errorMessage, /auth deny/);

  // 只有自身 message 的原生边界拒绝：不假称「产品提示」，标产品处理链返回。
  resetConfig();
  const plainPage = loadPage({
    config: { enabled: true },
    wx: { chooseMedia: () => Promise.reject(new Error('camera is busy')) }
  });
  await plainPage.capture();
  assert.equal(plainPage.data.errorMessage, 'camera is busy');
  assert.equal(plainPage.data.errorSource, '产品处理链返回');

  // 导出信息阶段由本页直呼平台接口，失败标「设备返回」。
  resetConfig();
  const infoPage = loadPage({
    config: { enabled: true },
    wx: {
      getImageInfo: params => (params.src === EXPORT
        ? Promise.reject({ errMsg: 'getImageInfo:fail file not found' })
        : Promise.resolve({ width: 3024, height: 4032 }))
    }
  });
  await infoPage.capture();
  assert.equal(infoPage.data.errorStage, '导出信息');
  assert.equal(infoPage.data.errorSource, '设备返回');
  assert.match(infoPage.data.errorMessage, /file not found/);

  // 敌意对象：message/stack 为抛错 getter，读取零触发、不展开。
  resetConfig();
  const hostile = { errMsg: 'chooseMedia:fail url=http://tmp.example.com/a.jpg path=wxfile://tmp/a.jpg' };
  Object.defineProperty(hostile, 'message', {
    enumerable: true, get() { throw new Error('getter touched'); }
  });
  Object.defineProperty(hostile, 'stack', {
    enumerable: true, get() { throw new Error('stack touched'); }
  });
  const hostilePage = loadPage({
    config: { enabled: true },
    wx: { chooseMedia: () => Promise.reject(hostile) }
  });
  await hostilePage.capture();
  const text = JSON.stringify(hostilePage.data);
  assert.equal(/wxfile:\/\//.test(text), false);
  assert.equal(/https?:\/\//.test(text), false);
  assert.equal(/getter touched|stack touched/.test(text), false);
  assert.match(hostilePage.data.errorMessage, /已隐藏/);
  assert.ok(hostilePage.data.errorMessage.length <= 121);
});

test('预览最多一次：成功后再点不重复打开，云/网络/业务存储零调用', async () => {
  resetConfig();
  const page = loadPage({ config: { enabled: true } });
  await page.capture();
  page.preview();
  page.preview();
  const counts = page.__wx.__counts;
  assert.equal(counts.previewImage, 1);
  assert.equal(counts.cloud, 0);
  assert.equal(counts.upload, 0);
  assert.equal(counts.database, 0);
  assert.equal(counts.request, 0);
  assert.equal(counts.storage, 0);
  assert.match(page.data.summary, /已查看过一次/);
  assert.match(page.data.summary, /不重复打开/);
  assert.equal(/重新启动/.test(page.data.summary), false);
});

test('WXML：交互只在门槛通过的分支内，且只有拍摄与预览两个动作', () => {
  const file = path.join(__dirname, '../miniprogram/pages/photo-local-check/index.wxml');
  const content = fs.readFileSync(file, 'utf8');
  const start = content.indexOf('<block wx:if="{{allowed}}">');
  const end = content.lastIndexOf('</block>');
  assert.ok(start >= 0 && end > start);
  const outside = content.slice(0, start) + content.slice(end + '</block>'.length);
  assert.equal(/\s(bindtap|bindinput|bindchange|bindconfirm)\s*=/.test(outside), false);
  const handlers = [...content.matchAll(/bindtap\s*=\s*"([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(handlers, ['capture', 'preview']);
  // 失败文案不再引导重启重试；跨进程限制如实注明。
  assert.equal(content.includes('重新启动'), false);
  assert.equal(content.includes('不重试'), true);
  assert.equal(content.includes('不跨进程'), true);
});

test('app.json 只在末尾新增本页路由，旧路由顺序与全局设置不变', () => {
  const file = path.join(__dirname, '../miniprogram/app.json');
  const appJson = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(appJson.pages, [
    'pages/index/index',
    'pages/project/project',
    'pages/schedule/schedule',
    'pages/schedule-detail/schedule-detail',
    'pages/record/record',
    'pages/members/members',
    'pages/access/access',
    'pages/permission-check/permission-check',
    'pages/schedule-sandbox/schedule-sandbox',
    'pages/issues/index',
    'pages/issue-detail/index',
    'pages/photo-local-check/index'
  ]);
  assert.deepEqual(Object.keys(appJson), ['pages', 'window']);
});
