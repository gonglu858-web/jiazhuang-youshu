// Local browser smoke test. The disposable browser serves only the checked-in prototype files.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { crc32, deflateSync } = require('node:zlib');
const { chromium } = require('playwright');

function samplePhoto() {
  const header = Buffer.from('00000020000000200802000000','hex');
  const chunk = (type, payload) => {
    const data = Buffer.concat([Buffer.from(type),payload]);
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(payload.length);
    crc.writeUInt32BE(crc32(data));
    return Buffer.concat([length,data,crc]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc(32*(1+32*3)))),chunk('IEND',Buffer.alloc(0))]);
}

test('网页防水：从待办进入、师傅申请、四节点、九项送审和主业主通过', async () => {
  const browser = await chromium.launch({ executablePath: process.env.WATERPROOF_TEST_BROWSER });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = 'http://127.0.0.1:4173';
    const dist = path.join(__dirname,'../dist');
    const types = { '/index.html':'text/html', '/styles.css':'text/css', '/ui.mjs':'text/javascript',
      '/model.mjs':'text/javascript','/waterproof-media.mjs':'text/javascript','/assets/design-poster.png':'image/png' };
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const file = url.pathname === '/' ? '/index.html' : url.pathname;
      const type = Object.hasOwn(types,file) ? types[file] : '';
      return url.origin === origin && type
        ? route.fulfill({ path:path.join(dist,file.slice(1)),contentType:type })
        : route.abort();
    });
    await page.goto(origin);
    const control = name => page.locator('[data-role="'+name+'"]');
    const action = name => page.locator('#app [data-action="'+name+'"]');
    const form = page.locator('#action-form');
    const png = samplePhoto();
    const photos = async prefix => {
      await form.locator('input[name="'+prefix+'-photos"]').setInputFiles([1,2,3].map(i=>({
        name:prefix+'-'+i+'.png',mimeType:'image/png',buffer:png
      })));
      await page.locator('#preview-'+prefix+'-photos img').nth(2).waitFor();
    };
    async function openStage() {
      await page.locator('#bottom-nav [data-go="todos"]').click();
      await page.locator('#app [data-go="stages"]').click();
      await page.locator('#app [data-go="stage"][data-id="st-waterproof"]').click();
    }
    async function submit() {
      await form.locator('button[type="submit"]').click();
      await page.locator('#dialog[open]').waitFor({state:'hidden'});
    }
    const read = () => page.evaluate(() => JSON.parse(localStorage.getItem('renovation-prototype-v1'))
      .projects.find(row=>row.id==='p1').stages.find(row=>row.id==='st-waterproof'));

    await control('worker').click();
    await page.locator('#worker-picker').selectOption('w6');
    await openStage();
    await action('request-stage').click();
    await form.locator('textarea[name="note"]').fill('原师傅申请');
    await photos('stage-application');
    await submit();
    assert.equal((await read()).applications[0].photos,3);

    await control('keeper').click();
    await openStage();
    for (const [id,time,note] of [
      ['first-start','2026-09-10T09:00','已注水 5 厘米'],
      ['first-end','2026-09-13T09:00','实测 5 厘米，楼下与邻墙无渗漏'],
      ['backfill','2026-09-13T12:00','记录回填前后'],
      ['second-coat','2026-09-14T09:00','管根和门槛完整，防水范围符合要求']
    ]) {
      const next = action('waterproof-node');
      assert.equal(await next.getAttribute('data-id'), id);
      await next.click();
      await form.locator('input[name="occurredAt"]').fill(time);
      await form.locator('textarea[name="note"]').fill(note);
      const outcome = form.locator('select[name="outcome"]');
      if (id === 'first-end') await outcome.selectOption('passed');
      else assert.equal(await outcome.count(),0);
      await photos('waterproof-node');
      await submit();
    }
    await action('submit-stage').click();
    assert.equal(await form.locator('input[type="file"]').count(),0);
    const checks = await form.locator('input[type="checkbox"]').all();
    assert.equal(checks.length,9);
    for (const check of checks) await check.check();
    await form.locator('textarea[name="note"]').fill('九项检查一致');
    await submit();
    const review = await read();
    assert.equal(review.status,'review');
    assert.equal(review.submission.waterproof.firstHours,72);
    assert.equal('secondHours' in review.submission.waterproof,false);
    assert.deepEqual(review.media,review.waterproofNodes[3].media);
    assert.equal(await action('accept-stage').count(),0);

    await control('owner').click();
    await openStage();
    await action('accept-stage').click();
    await submit();
    const passed = await read();
    assert.equal(passed.status,'passed');
    assert.equal(passed.snapshots[0].actorId,'owner');
    assert.equal(passed.submission.actorId,'keeper');
    assert.deepEqual(errors,[]);
    console.log('网页防水 p1：师傅 3 图，管家 4×3 图，第 4 节点复用 3 图，九项通过');
  } finally {
    await browser.close();
  }
});
