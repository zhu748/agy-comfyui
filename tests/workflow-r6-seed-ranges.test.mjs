import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import { deviceSeedRange, MAX_SEED, parseObjectInfoJson, randomSeedInRange, validateSeed, wirePromptSeeds } from '../src/workflows/seed.ts';

const live = (meta, name = 'seed', type = 'INT') =>
  ({ KSampler: { input: { required: { [name]: [type, meta] } } } });

test('implicit random seeds fit zero-only and narrow inclusive integer ranges', () => {
  assert.equal(randomSeedInRange(deviceSeedRange(live({ min: 0, max: 0 }), 'KSampler', 'seed')), 0);
  const range = deviceSeedRange(live({ min: 17, max: 19 }), 'KSampler', 'seed');
  assert.deepEqual(range, { min: 17n, max: 19n });
  for (let i = 0; i < 24; i++) assert.ok([17, 18, 19].includes(randomSeedInRange(range)));
  assert.deepEqual(deviceSeedRange(live({}), 'KSampler', 'seed'), { min: 0n, max: MAX_SEED });
  assert.deepEqual(deviceSeedRange(live({ min: -12, max: 2.5 }), 'KSampler', 'seed'), { min: 0n, max: 2n });
  assert.throws(() => deviceSeedRange(live({ min: 6, max: 4 }), 'KSampler', 'seed'), /有效/);
  assert.throws(() => deviceSeedRange(live({ max: 1e18 }), 'KSampler', 'seed'), /精确/);
  assert.throws(() => deviceSeedRange(live({}, 'seed', 'STRING'), 'KSampler', 'seed'), /整数输入/);
});

test('only live INT seed metadata preserves unsafe integer bounds exactly', () => {
  const schema = parseObjectInfoJson(`{"RandomNoise":{"input":{"optional":{"noise_seed":["INT",{
    "min":18446744073709551613,"max":18446744073709551614
  }],"other":["INT",{"max":18446744073709551614}],
  "random_seed":["STRING",{"max":18446744073709551614}]}}}}`);
  const fields = schema.RandomNoise.input.optional;
  assert.deepEqual(fields.noise_seed[1], { min: '18446744073709551613', max: '18446744073709551614' });
  assert.equal(typeof fields.other[1].max, 'number');
  assert.equal(typeof fields.random_seed[1].max, 'number');
  const range = deviceSeedRange(schema, 'RandomNoise', 'noise_seed');
  assert.deepEqual(range, { min: 18446744073709551613n, max: 18446744073709551614n });
  const selected = randomSeedInRange(range);
  assert.ok(['18446744073709551613', '18446744073709551614'].includes(selected));
  assert.equal(validateSeed('18446744073709551615', fields.noise_seed[1].min, fields.noise_seed[1].max), false);
  const prompt = { a: { class_type: 'RandomNoise', inputs: { noise_seed: selected } } };
  assert.match(JSON.stringify(wirePromptSeeds(prompt, schema)), new RegExp('"noise_seed":' + selected + '(?=[,}])'));
});

test('a runtime seed resolver receives the real input for aliases without ever replacing explicit values', () => {
  const prompt = { '3': { class_type: 'RandomNoise', inputs: { noise_seed: 12 } } };
  const { params } = extractWorkflowParams(prompt);
  const calls = [];
  const options = { randomSeed: target => { calls.push(target); return '18446744073709551614'; } };
  for (const [key, value] of [['seed', -1], ['3.noise_seed', 'random'], ['noise_seed', '-1']]) {
    const resolved = applyWorkflowParams(prompt, params, { [key]: value }, options);
    assert.equal(resolved.prompt['3'].inputs.noise_seed, '18446744073709551614');
    assert.equal(resolved.resolvedParams.seed, '18446744073709551614');
  }
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ({ nodeId: '3', nodeType: 'RandomNoise', inputName: 'noise_seed' })));
  const explicit = applyWorkflowParams(prompt, params, { '3.noise_seed': 0 }, options);
  assert.equal(explicit.prompt['3'].inputs.noise_seed, 0);
  assert.equal(prompt['3'].inputs.noise_seed, 12);
  assert.equal(calls.length, 3);
});

test('Comfy client remembers exact bounds from /object_info but leaves other JSON unchanged', async t => {
  const payload = '{"KSampler":{"input":{"required":{"seed":["INT",{"min":9007199254740993,"max":9007199254740997}]}}}}';
  const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(payload));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new ComfyClient(`http://127.0.0.1:${server.address().port}`);
  const catalog = await client.getObjectInfo();
  assert.deepEqual(deviceSeedRange(catalog, 'KSampler', 'seed'), { min: 9007199254740993n, max: 9007199254740997n });
  assert.equal(await client.catalogForSubmit(catalog), catalog);
  const ordinary = await client.requestJson('/some_other_endpoint');
  assert.equal(typeof ordinary.KSampler.input.required.seed[1].min, 'number');
});

test('Seed aliases in one layer are normalized before drawing, and a later layer wins without an obsolete draw', () => {
  const prompt = { '3': { class_type: 'RandomNoise', inputs: { noise_seed: 12 } } };
  const { params } = extractWorkflowParams(prompt);
  let draws = 0;
  const options = { randomSeed: () => { draws++; return 40; } };
  assert.throws(() => applyWorkflowParams(prompt, params, { seed: 'random', '3.noise_seed': 42 }, options), /指定了冲突的值/);
  assert.equal(draws, 0);
  const equal = applyWorkflowParams(prompt, params, { seed: '0042', '3.noise_seed': 42 }, options);
  assert.equal(equal.prompt['3'].inputs.noise_seed, 42);
  const random = applyWorkflowParams(prompt, params, { seed: 'random', noise_seed: '-1', '3.noise_seed': -1 }, options);
  assert.equal(random.prompt['3'].inputs.noise_seed, 40);
  assert.equal(random.resolvedParams['3.noise_seed'], 40);
  assert.equal(draws, 1);
  const layered = applyWorkflowParams(prompt, params, { '3.noise_seed': 'random' },
    { ...options, additionalOverrideLayers: [{ seed: 17 }] });
  assert.equal(layered.prompt['3'].inputs.noise_seed, 17);
  assert.equal(layered.resolvedParams['3.noise_seed'], 17);
  assert.equal(draws, 1);
  assert.equal(prompt['3'].inputs.noise_seed, 12);
});
