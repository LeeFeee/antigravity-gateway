'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GatewayError } = require('../src/protocol');
const { ModelStore, ModelConfigError } = require('../src/model-store');

function makeStore(envAliases = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-store-'));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    store: new ModelStore({ configDir: dir, envAliases: () => envAliases, ...extra })
  };
}

test('默认空态加载与 patchOverride 原子持久化', (t) => {
  const { dir, cleanup, store } = makeStore();
  t.after(cleanup);

  // 缺失时惰性加载，不提前创建 models-config.json
  const configFile = path.join(dir, 'models-config.json');
  assert.equal(fs.existsSync(configFile), false);
  assert.deepEqual(store.snapshot().overrides, {});
  assert.deepEqual(store.snapshot().customModels, {});

  store.patchOverride('gemini-3.8-flash-high', {
    displayName: 'Flash High Pro',
    contextWindow: 1048576,
    maxOutputTokens: 32768,
    defaultTemperature: 0.6,
    defaultMaxTokens: 4096,
    aliases: ['flash-h', 'gpt-4o-mini'],
    note: '主力模型',
    disabledAccounts: ['acc-1']
  }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);

  assert.equal(fs.existsSync(configFile), true);
  // 确认无残留 .tmp 临时文件
  const files = fs.readdirSync(dir);
  assert.deepEqual(files, ['models-config.json']);

  const reloaded = new ModelStore({ configDir: dir });
  const item = reloaded.getOverride('gemini-3.8-flash-high');
  assert.equal(item.displayName, 'Flash High Pro');
  assert.equal(item.contextWindow, 1048576);
  assert.deepEqual(item.aliases, ['flash-h', 'gpt-4o-mini']);
  assert.equal(reloaded.isAllowedOnAccount('acc-1', 'gemini-3.8-flash-high'), false);
  assert.equal(reloaded.isAllowedOnAccount('acc-2', 'gemini-3.8-flash-high'), true);
});

test('别名优先级与重名冲突拦截', (t) => {
  const { cleanup, store } = makeStore({ 'shared-alias': 'claude-sonnet-4-6', 'env-only': 'claude-sonnet-4-6' });
  t.after(cleanup);

  store.patchOverride('gemini-3.8-flash-low', { aliases: ['shared-alias'] }, ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
  assert.equal(store.resolveModelId('shared-alias').effectiveModel, 'gemini-3.8-flash-low');
  assert.equal(store.resolveModelId('env-only').effectiveModel, 'claude-sonnet-4-6');

  assert.throws(() => {
    store.patchOverride('gemini-3.8-flash-low', { aliases: ['claude-sonnet-4-6'] }, ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
  }, (err) => err instanceof ModelConfigError && err.code === 'alias_conflict' && err.status === 409);

  assert.throws(() => {
    store.patchOverride('claude-sonnet-4-6', { aliases: ['shared-alias'] }, ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
  }, (err) => err instanceof ModelConfigError && err.code === 'alias_conflict' && err.status === 409);
});

test('自定义模型增删、两层路由与全局停用拦截', (t) => {
  const { cleanup, store } = makeStore();
  t.after(cleanup);

  store.createCustomModel({
    id: 'sonnet-creative',
    providerType: 'cloudcode',
    targetModel: 'claude-sonnet-4-6',
    displayName: 'Sonnet Creative',
    defaultTemperature: 0.9,
    defaultMaxTokens: 2048
  }, ['claude-sonnet-4-6']);

  const resolved = store.resolveModelId('sonnet-creative');
  assert.equal(resolved.effectiveModel, 'sonnet-creative');
  assert.equal(resolved.upstreamModel, 'claude-sonnet-4-6');
  assert.equal(store.providerFor('sonnet-creative'), 'cloudcode');
  assert.equal(store.providerFor('claude-sonnet-4-6'), null);
  assert.deepEqual(store.applyCatalog(['claude-sonnet-4-6']), ['claude-sonnet-4-6', 'sonnet-creative']);
  assert.equal(store.listCustomModels().length, 1);

  const prepared = store.prepareTurn({ generationConfig: {} }, 'sonnet-creative');
  assert.equal(prepared.upstreamModel, 'claude-sonnet-4-6');
  assert.equal(prepared.normalized.generationConfig.temperature, 0.9);
  assert.equal(prepared.normalized.generationConfig.maxOutputTokens, 2048);

  // 客户端显式传 temperature 时不覆盖，但 maxOutputTokens 超过覆盖上限时钳制
  store.patchOverride('sonnet-creative', { maxOutputTokens: 1024 }, ['claude-sonnet-4-6']);
  const clamped = store.prepareTurn({ generationConfig: { temperature: 0.2, maxOutputTokens: 4096 } }, 'sonnet-creative');
  assert.equal(clamped.normalized.generationConfig.temperature, 0.2);
  assert.equal(clamped.normalized.generationConfig.maxOutputTokens, 1024);

  // 全局停用后从目录隐藏且 prepareTurn / assertEnabled 抛 403（兼容 GatewayError）
  store.patchOverride('sonnet-creative', { enabled: false }, ['claude-sonnet-4-6']);
  assert.deepEqual(store.applyCatalog(['claude-sonnet-4-6']), ['claude-sonnet-4-6']);
  assert.throws(() => store.assertEnabled('sonnet-creative'), (err) => (
    err instanceof ModelConfigError
    && err instanceof GatewayError
    && err.code === 'model_disabled'
    && err.status === 403
    && err.message === '模型 sonnet-creative 已在看板停用。'
  ));
  assert.throws(() => store.prepareTurn({ generationConfig: {} }, 'sonnet-creative'), (err) => (
    err.code === 'model_disabled' && err.status === 403
  ));
  // bypassDisable: true 允许管理员测试已停用模型
  const bypassed = store.prepareTurn({ generationConfig: {} }, 'sonnet-creative', { bypassDisable: true });
  assert.equal(bypassed.upstreamModel, 'claude-sonnet-4-6');

  store.deleteCustomModel('sonnet-creative');
  assert.equal(store.getCustomModel('sonnet-creative'), null);
  assert.equal(store.getOverride('sonnet-creative'), null);
});

test('setAccountEnabled 切换单账号屏蔽与直通自定义模型识别', (t) => {
  const { cleanup, store } = makeStore();
  t.after(cleanup);

  store.createCustomModel({ id: 'gemini-3.9-exp', providerType: 'cloudcode', targetModel: '' }, []);
  assert.equal(store.isDirectCustomModel('gemini-3.9-exp'), true);
  store.setAccountEnabled('gemini-3.9-exp', 'acc-9', false);
  assert.equal(store.isAllowedOnAccount('acc-9', 'gemini-3.9-exp'), false);
  store.setAccountEnabled('gemini-3.9-exp', 'acc-9', true);
  assert.equal(store.isAllowedOnAccount('acc-9', 'gemini-3.9-exp'), true);
});

test('数值与字符串边界校验（400 invalid_model_config）及 null 清空恢复', (t) => {
  const { cleanup, store } = makeStore();
  t.after(cleanup);

  const badCases = [
    { contextWindow: 1023 },
    { contextWindow: 10000001 },
    { contextWindow: 2048.5 },
    { contextWindow: '1048576' },
    { maxOutputTokens: 0 },
    { maxOutputTokens: 1000001 },
    { maxOutputTokens: 12.3 },
    { defaultTemperature: -0.1 },
    { defaultTemperature: 2.01 },
    { defaultTemperature: Number.NaN },
    { defaultTemperature: Number.POSITIVE_INFINITY },
    { defaultMaxTokens: 0 },
    { defaultMaxTokens: 1000001 },
    { displayName: 'x'.repeat(101) },
    { note: 'n'.repeat(201) },
    { aliases: ['bad/slash'] },
    { aliases: ['bad space'] },
    { aliases: Array.from({ length: 33 }, (_, i) => `alias-${i}`) },
    { enabled: 'yes' },
    { disabledAccounts: 'acc-1' }
  ];

  for (const patch of badCases) {
    assert.throws(
      () => store.patchOverride('gemini-3.8-flash-low', patch, ['gemini-3.8-flash-low']),
      (err) => err instanceof ModelConfigError && err.code === 'invalid_model_config' && err.status === 400,
      `expected 400 for patch: ${JSON.stringify(patch)}`
    );
  }

  assert.throws(
    () => store.patchOverride('invalid/model id', { note: 'ok' }),
    (err) => err instanceof ModelConfigError && err.code === 'invalid_model_config' && err.status === 400
  );

  // 合法极值与 null 清空恢复
  store.patchOverride('gemini-3.8-flash-low', {
    displayName: '  Trimmed Name  ',
    contextWindow: 1024,
    maxOutputTokens: 1000000,
    defaultTemperature: 0,
    defaultMaxTokens: 1,
    note: '  备注  '
  });
  let ov = store.getOverride('gemini-3.8-flash-low');
  assert.equal(ov.displayName, 'Trimmed Name');
  assert.equal(ov.contextWindow, 1024);
  assert.equal(ov.maxOutputTokens, 1000000);
  assert.equal(ov.defaultTemperature, 0);
  assert.equal(ov.defaultMaxTokens, 1);
  assert.equal(ov.note, '备注');

  store.patchOverride('gemini-3.8-flash-low', {
    displayName: '',
    contextWindow: null,
    maxOutputTokens: null,
    defaultTemperature: null,
    defaultMaxTokens: null
  });
  ov = store.getOverride('gemini-3.8-flash-low');
  assert.equal(ov.displayName, '');
  assert.equal(ov.contextWindow, null);
  assert.equal(ov.maxOutputTokens, null);
  assert.equal(ov.defaultTemperature, null);
  assert.equal(ov.defaultMaxTokens, null);
});

test('自定义模型重复创建 409、-g 后缀 provider 校验与删除保护', (t) => {
  const { cleanup, store } = makeStore();
  t.after(cleanup);

  // targetModel 以 -g 结尾必须搭配 gemini providerType
  assert.throws(() => {
    store.createCustomModel({
      id: 'my-gemini-app',
      providerType: 'cloudcode',
      targetModel: 'gemini-4-hydrogen-low-g'
    }, ['gemini-4-hydrogen-low-g']);
  }, (err) => err instanceof ModelConfigError && err.code === 'invalid_model_config' && err.status === 400);

  store.createCustomModel({
    id: 'my-gemini-app',
    providerType: 'gemini',
    targetModel: 'gemini-4-hydrogen-low-g'
  }, ['gemini-4-hydrogen-low-g']);
  assert.equal(store.providerFor('my-gemini-app'), 'gemini');
  assert.equal(store.isDirectCustomModel('my-gemini-app'), false);

  // 与已有 customModel 重名 -> 409 model_already_exists
  assert.throws(() => {
    store.createCustomModel({ id: 'my-gemini-app', providerType: 'gemini' }, []);
  }, (err) => err instanceof ModelConfigError && err.code === 'model_already_exists' && err.status === 409);

  // 与上游已发现模型重名 -> 409 model_already_exists
  assert.throws(() => {
    store.createCustomModel({ id: 'claude-sonnet-4-6', providerType: 'cloudcode' }, ['claude-sonnet-4-6']);
  }, (err) => err instanceof ModelConfigError && err.code === 'model_already_exists' && err.status === 409);

  // 创建时初始覆盖参数非法不得残留脏 customModel
  assert.throws(() => {
    store.createCustomModel({ id: 'dirty-model', providerType: 'cloudcode', contextWindow: 10 }, []);
  }, (err) => err.code === 'invalid_model_config' && err.status === 400);
  assert.equal(store.getCustomModel('dirty-model'), null);

  // 删除非自定义模型抛 400 not_custom_model
  assert.throws(() => {
    store.deleteCustomModel('claude-sonnet-4-6');
  }, (err) => err instanceof ModelConfigError && err.code === 'not_custom_model' && err.status === 400);
});

test('自指别名静默剔除、级联停用、autoMode 豁免与 applyModelInfo 覆盖', (t) => {
  const { cleanup, store } = makeStore();
  t.after(cleanup);

  // 自指别名静默剔除 + 去重 + 空串过滤
  store.patchOverride('claude-sonnet-4-6', {
    displayName: 'Claude Sonnet Custom',
    contextWindow: 500000,
    maxOutputTokens: 16384,
    defaultTemperature: 0.5,
    aliases: ['claude-sonnet-4-6', '  sonnet-alias  ', 'sonnet-alias', '']
  }, ['claude-sonnet-4-6']);
  assert.deepEqual(store.getOverride('claude-sonnet-4-6').aliases, ['sonnet-alias']);

  // applyModelInfo 元数据叠加
  const info = store.applyModelInfo('claude-sonnet-4-6', {
    slug: 'claude-sonnet-4-6',
    display_name: 'Upstream Sonnet',
    context_window: 200000,
    max_context_window: 200000,
    max_output_tokens: 8192
  });
  assert.equal(info.display_name, 'Claude Sonnet Custom');
  assert.equal(info.context_window, 500000);
  assert.equal(info.max_context_window, 500000);
  assert.equal(info.max_output_tokens, 16384);

  // targetModel 全局停用时，绑定它的自定义模型同步停用并报 403
  store.createCustomModel({
    id: 'sonnet-wrapper',
    providerType: 'cloudcode',
    targetModel: 'claude-sonnet-4-6'
  }, ['claude-sonnet-4-6']);
  store.patchOverride('claude-sonnet-4-6', { enabled: false }, ['claude-sonnet-4-6']);
  assert.equal(store.isEnabled('sonnet-wrapper'), false);
  assert.deepEqual(store.applyCatalog(['claude-sonnet-4-6']), []);
  assert.throws(
    () => store.assertEnabled('sonnet-alias'),
    (err) => err.code === 'model_disabled' && err.status === 403
  );
  assert.throws(
    () => store.assertEnabled('sonnet-wrapper'),
    (err) => err.code === 'model_disabled' && err.status === 403 && err.message === '模型 claude-sonnet-4-6 已在看板停用。'
  );

  // autoMode 与 serverAutoReview 内部辅助请求跳过停用拦截与默认温度注入
  const autoTurn = store.prepareTurn({ autoMode: true, generationConfig: null }, 'claude-sonnet-4-6');
  assert.equal(autoTurn.normalized.generationConfig, null);
  const reviewTurn = store.prepareTurn({ serverAutoReview: true, generationConfig: null }, 'claude-sonnet-4-6');
  assert.equal(reviewTurn.normalized.generationConfig, null);
});

test('原子写使用 0o600 临时文件并 renameSync 落盘', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-store-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const fsSpy = {
    ...fs,
    mkdirSync: (...args) => fs.mkdirSync(...args),
    readFileSync: (...args) => fs.readFileSync(...args),
    writeFileSync: (file, data, options) => {
      calls.push({ op: 'write', file, mode: options?.mode });
      return fs.writeFileSync(file, data, options);
    },
    chmodSync: (...args) => fs.chmodSync(...args),
    renameSync: (from, to) => {
      calls.push({ op: 'rename', from, to });
      return fs.renameSync(from, to);
    }
  };

  const store = new ModelStore({ configDir: dir, fsImpl: fsSpy });
  store.patchOverride('gemini-3.8-flash-low', { displayName: 'Atomic Check' });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].op, 'write');
  assert.equal(calls[0].mode, 0o600);
  assert.ok(calls[0].file.endsWith('.tmp'));
  assert.equal(calls[1].op, 'rename');
  assert.equal(calls[1].from, calls[0].file);
  assert.equal(calls[1].to, path.join(dir, 'models-config.json'));
});
