const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac, randomBytes } = require('node:crypto');
const { APPID, hash } = require('../cloudfunctions/memberAccess/site-media-access');
const { createLocalRelay, photoSlots } = require('../trials/stage-photo-upload/local-relay.cjs');

function fixture(operation = 'apply') {
  const start = Date.UTC(2026, 10, 30, 8);
  const context = { APPID, OPENID: 'synthetic-' + operation };
  const userId = 'u_' + hash(APPID + ':' + context.OPENID).slice(0, 40);
  const plan = { projectId: 'synthetic-wood', projectVersion: 6, stageVersion: operation === 'apply' ? 0 : 1,
    operation, requestId: 'synthetic-' + operation, userId, startsAtMs: start, endsAtMs: start + 60000, digests: {} };
  const project = { scope: 'identity-test', status: 'active', stageAcceptanceWriteMode: 'ready', version: 6,
    issueWriteMode: 'maintenance', scheduleWriteMode: 'maintenance', carpentryVersion: plan.stageVersion,
    carpentryStatus: operation === 'apply' ? 'working' : 'applied' };
  const member = { status: 'active', roles: [operation === 'apply' ? '师傅' : '管家'], trades: ['木工'] };
  const tables = { users: new Map([[userId, { openid: context.OPENID, status: 'active' }]]),
    project_members: new Map([['m_' + hash(plan.projectId + ':' + userId).slice(0, 40), member]]),
    projects: new Map([[plan.projectId, project]]), media_assets: new Map() };
  const clock = { value: start };
  const credentials = { id: 'synthetic-id', token: 'synthetic-token', secret: randomBytes(32), expiresAtMs: start + 120000 };
  const slots = photoSlots(plan);
  const events = slots.map(({ uploadId, key }, i) => {
    const file = Buffer.alloc(133525 + i, i + 1);
    plan.digests[uploadId] = createHash('sha256').update(file).digest('hex');
    tables.media_assets.set(uploadId, { _id: uploadId, projectId: plan.projectId, requestId: plan.requestId,
      stage: '木工施工', stageVersion: plan.stageVersion, operation, mode: 'stageAcceptance',
      ownerOpenid: context.OPENID, ownerUserId: userId, status: 'pending', mediaType: 'image', source: 'camera',
      declared: { contentType: 'image/jpeg', bytes: file.length }, cloudPath: key, expiresAt: new Date(start + 90000).toISOString() });
    return { uploadId, photoBase64: file.toString('base64') };
  });
  const objects = new Map();
  const posts = [];
  // 只实现本试件用到的 COS 条件。时间取模拟存储的收件时刻。
  function receive(bucket, form) {
    const raw = Buffer.from(form.policy, 'base64');
    const policy = JSON.parse(raw);
    const signingKey = createHmac('sha1', credentials.secret).update(form['q-key-time']).digest('hex');
    const signature = createHmac('sha1', signingKey).update(createHash('sha1').update(raw).digest('hex')).digest('hex');
    const keyTime = form['q-key-time'].split(';').map(Number);
    if (signature !== form['q-signature'] || clock.value < keyTime[0] * 1000 ||
      clock.value >= Date.parse(policy.expiration) || clock.value >= (keyTime[1] + 1) * 1000) return 403;
    const fields = { ...form, bucket, 'q-sign-time': form['q-key-time'] };
    for (const cond of policy.conditions) {
      if (Array.isArray(cond)) {
        if (cond[0] !== 'content-length-range' || form.file.length < cond[1] || form.file.length > cond[2]) return 403;
      } else if (Object.entries(cond).some(([k, v]) => fields[k] !== v)) return 403;
    }
    if (form['Content-MD5'] !== createHash('md5').update(form.file).digest('base64')) return 400;
    if (objects.has(form.key) && form['x-cos-forbid-overwrite'] === 'true') return 409;
    objects.set(form.key, Buffer.from(form.file));
    return 204;
  }
  const options = { plan, get: async (table, key) => tables[table].get(key), clock: () => clock.value,
    bucket: 'synthetic-bucket', versioning: 'disabled', credentials,
    post: async (bucket, form) => { posts.push(form); return receive(bucket, form); } };
  return { start, context, plan, member, project, tables, clock, credentials, slots, events, objects, posts,
    receive, options, upload: createLocalRelay(options) };
}

test('木工云函数实际发送的 multipart 表单绑定文件、禁覆盖和到期时间', async t => {
  const { postPhoto } = require('../cloudfunctions/memberAccess/carpentry-upload');
  const { EventEmitter } = require('node:events');
  let capture;
  t.mock.method(require('node:https'), 'request', (options, onResponse) => {
    const req = new EventEmitter();
    req.end = body => {
      capture = { options, body };
      onResponse({ statusCode: 204, resume() {} });
      req.emit('close');
    };
    return req;
  });
  const f = fixture();
  const bytes = Buffer.from([255, 216, 10, 0, 128, 255, 217]);
  const key = f.slots[0].key;
  assert.equal(await postPhoto({ bucket: 'synthetic-123', key, bytes, start: f.start, end: f.plan.endsAtMs }, f.credentials), 204);
  const { options, body } = capture;
  assert.equal(options.hostname, 'synthetic-123.cos.ap-shanghai.myqcloud.com');
  assert.equal(options.headers['Content-Length'], body.length);
  const form = await new Response(body, { headers: options.headers }).formData();
  assert.equal(form.get('key'), key);
  assert.equal(form.get('x-cos-forbid-overwrite'), 'true');
  assert.equal([...form.keys()].at(-1), 'file');
  assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), bytes);
  const policy = JSON.parse(Buffer.from(form.get('policy'), 'base64'));
  assert.equal(Date.parse(policy.expiration), f.plan.endsAtMs);
  assert.ok(policy.conditions.some(condition => condition.key === key));
});

test('木工师傅、管家的独立三张照片仅写入各自的原编号，手机只收到结果', async () => {
  const keys = new Set();
  for (const operation of ['apply', 'submit']) {
    const f = fixture(operation);
    for (const event of f.events) {
      assert.deepEqual(await f.upload(f.context, event), { uploadId: event.uploadId, outcome: 'written' });
    }
    assert.equal(f.objects.size, 3);
    for (const key of f.objects.keys()) keys.add(key);
  }
  assert.equal(keys.size, 6);
});

test('非原账号、退出成员、工种不符、客户端自报身份均在签发前拒绝', async () => {
  const f = fixture();
  const [event] = f.events;
  const other = 'synthetic-other';
  f.tables.users.set('u_' + hash(APPID + ':' + other).slice(0, 40), { openid: other, status: 'active' });
  await assert.rejects(f.upload({ APPID, OPENID: other }, event), /WRONG_ACTOR/);
  await assert.rejects(f.upload({ ...f.context, APPID: 'other' }, event), /IDENTITY_UNAVAILABLE/);
  await assert.rejects(f.upload(f.context, { ...event, userId: f.plan.userId }), /BAD_INPUT/);
  f.member.trades = ['泥瓦'];
  await assert.rejects(f.upload(f.context, event), /WRONG_ROLE/);
  f.member.status = 'left';
  await assert.rejects(f.upload(f.context, event), /NO_ACCESS/);
  assert.equal(f.posts.length, 0);
});

test('错项目、错路径、已确认、第四张、过期阶段、同长度替换均拒绝', async () => {
  const f = fixture();
  const [event] = f.events;
  const asset = f.tables.media_assets.get(event.uploadId);
  for (const patch of [{ projectId: 'other' }, { requestId: 'other' }, { status: 'confirmed' }, { cloudPath: f.slots[1].key }]) {
    f.tables.media_assets.set(event.uploadId, { ...asset, ...patch });
    await assert.rejects(f.upload(f.context, event), /WRONG_ASSET/);
  }
  f.tables.media_assets.set(event.uploadId, asset);
  await assert.rejects(f.upload(f.context, { ...event, uploadId: 'fourth' }), /WRONG_SLOT/);
  const swapped = Buffer.alloc(asset.declared.bytes, 99).toString('base64');
  await assert.rejects(f.upload(f.context, { ...event, photoBase64: swapped }), /WRONG_BYTES/);
  f.project.carpentryVersion++;
  await assert.rejects(f.upload(f.context, event), /WRONG_STAGE/);
  assert.equal(f.posts.length, 0);
});

test('服务器以窗口、原资产、临时凭证三者最早截止时间为准', async () => {
  for (const first of ['window', 'asset', 'credentials']) {
    const f = fixture();
    const end = f.start + 30500;
    if (first === 'window') f.plan.endsAtMs = end;
    if (first === 'asset') f.tables.media_assets.get(f.events[0].uploadId).expiresAt = new Date(end).toISOString();
    if (first === 'credentials') f.credentials.expiresAtMs = end;
    f.clock.value = f.start - 1;
    await assert.rejects(f.upload(f.context, f.events[0]), /WINDOW_CLOSED/);
    f.clock.value = end - 1;
    await f.upload(f.context, f.events[0]);
    const policy = JSON.parse(Buffer.from(f.posts[0].policy, 'base64'));
    assert.equal(Date.parse(policy.expiration), end);
    for (const at of [end, end + 1]) {
      f.clock.value = at;
      await assert.rejects(f.upload(f.context, f.events[0]), /WINDOW_CLOSED/);
    }
    assert.equal(f.posts.length, 1);
  }
});

test('签发后晚到的请求在存储替身处被拒，改桶、改对象、改策略也被拒', async () => {
  const f = fixture();
  const probe = createLocalRelay({ ...f.options, post: (bucket, form) => {
    assert.equal(f.receive('other', form), 403);
    assert.equal(f.receive(bucket, { ...form, key: f.slots[1].key }), 403);
    assert.equal(f.receive(bucket, { ...form, 'x-cos-forbid-overwrite': 'false' }), 403);
    const policy = JSON.parse(Buffer.from(form.policy, 'base64'));
    policy.expiration = new Date(f.plan.endsAtMs + 60000).toISOString();
    assert.equal(f.receive(bucket, { ...form, policy: Buffer.from(JSON.stringify(policy)).toString('base64') }), 403);
    f.clock.value = f.plan.endsAtMs;
    return f.receive(bucket, form);
  } });
  await assert.rejects(probe(f.context, f.events[0]), /STORAGE_REFUSED/);
  assert.equal(f.objects.size, 0);
});

test('并发重复上传保留首份，丢回包只返回待核对', async () => {
  const f = fixture();
  const outcomes = await Promise.all([f.upload(f.context, f.events[0]), f.upload(f.context, f.events[0])]);
  assert.deepEqual(outcomes.map(o => o.outcome).sort(), ['verify', 'written']);
  let sends = 0;
  const lost = createLocalRelay({ ...f.options, post: (bucket, form) => {
    sends++;
    assert.equal(f.receive(bucket, form), 204);
    throw new Error('synthetic-lost');
  } });
  assert.equal((await lost(f.context, f.events[1])).outcome, 'verify');
  assert.equal(sends, 1);
  assert.equal(f.objects.size, 2);
});

test('桶版本状态未知或启用、超过试件单图上限时，停止写入', async () => {
  const f = fixture();
  for (const versioning of [undefined, 'enabled']) {
    await assert.rejects(createLocalRelay({ ...f.options, versioning })(f.context, f.events[0]), /STORAGE_UNVERIFIED/);
  }
  f.tables.media_assets.get(f.events[0].uploadId).declared.bytes = 512 * 1024 + 1;
  await assert.rejects(f.upload(f.context, f.events[0]), /BAD_SIZE/);
  assert.equal(f.posts.length, 0);
});
