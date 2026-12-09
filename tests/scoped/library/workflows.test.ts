import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink, readFile, mkdir, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowLibrary, applyOverrides, inspectWorkflow, normalizeWorkflow, safeComfyName, validateWorkflow, workflowFormat } from '../../../src/scoped/library/index.js';
const load = (path: string) => readFile(new URL('../../../examples/' + path, import.meta.url), 'utf8').then(JSON.parse);
const smoke = await load('01-local-smoke.api.json');
const image = await load('02-local-checkpoint.api.json');
const edit = await load('03-local-variation.api.json');
const info = {
    EmptyImage: { input: { required: { width: ['INT', { min: 1, max: 8192 }], height: ['INT', { min: 1, max: 8192 }], batch_size: ['INT', { min: 1, max: 4096 }], color: ['INT', { min: 0, max: 16777215 }] } }, output: ['IMAGE'], output_node: false },
    SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output: [], output_node: true },
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['local/photo.safetensors']] } }, output: ['MODEL', 'CLIP', 'VAE'], output_node: false },
    CLIPTextEncode: { input: { required: { clip: ['CLIP'], text: ['STRING'] } }, output: ['CONDITIONING'], output_node: false },
    EmptyLatentImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'] } }, output: ['LATENT'], output_node: false },
    KSampler: { input: { required: { model: ['MODEL'], seed: ['INT'], steps: ['INT', { min: 1, max: 100 }], cfg: ['FLOAT'], sampler_name: [['euler', 'heun']], scheduler: ['COMBO', { options: ['normal'] }], positive: ['CONDITIONING'], negative: ['CONDITIONING'], latent_image: ['LATENT'], denoise: ['FLOAT', { min: 0, max: 1 }] } }, output: ['LATENT'], output_node: false },
    VAEDecode: { input: { required: { samples: ['LATENT'], vae: ['VAE'] } }, output: ['IMAGE'], output_node: false },
    LoadImage: { input: { required: { image: [['input-test.png']] } }, output: ['IMAGE', 'MASK'], output_node: false },
    VAEEncode: { input: { required: { pixels: ['IMAGE'], vae: ['VAE'] } }, output: ['LATENT'], output_node: false }
};
const select = { '1.ckpt_name': 'local/photo.safetensors' };
test('distinguishes API prompt, request wrapper and UI editor document', () => {
    assert.equal(workflowFormat(smoke), 'api');
    assert.equal(workflowFormat({ prompt: smoke, client_id: 'ignored' }), 'api');
    assert.equal(workflowFormat({ nodes: [], links: [] }), 'ui');
    assert.equal(workflowFormat({}), 'unknown');
    assert.throws(() => normalizeWorkflow({ nodes: [{}], links: [] }), /API Format/);
    assert.throws(() => normalizeWorkflow("{"), /JSON/);
    const submission = normalizeWorkflow({ prompt: smoke, client_id: 'never reuse', extra_data: {} });
    assert.deepEqual(Object.keys(submission), ['1', '2']);
});
test('valid local smoke workflow with bound slots; no invented sampling labels', () => {
    assert.deepEqual(validateWorkflow(smoke, info), { valid: true, errors: [], warnings: [], liveValidated: true });
    const keys = inspectWorkflow(smoke, info).parameters.map(p => p.key);
    assert.deepEqual(keys, ['1.width', '1.height', '1.batch_size']);
    assert.ok(!keys.includes('2.filename_prefix'));
});
test('empty or partial object_info is not offline validation; static result is labeled', () => {
    assert.equal(validateWorkflow(smoke).liveValidated, false);
    assert.equal(validateWorkflow(smoke).valid, true);
    assert.equal(validateWorkflow(smoke, {}).valid, false);
    assert.equal(validateWorkflow(smoke, { EmptyImage: {} }).valid, false);
    assert.equal(validateWorkflow(smoke, { EmptyImage: info.EmptyImage }).valid, false);
});
test('model and media choices must exist in the actual instance; valid replacement goes through', () => {
    assert.match(validateWorkflow(image, info).errors.join('；'), /模型/);
    const picked = applyOverrides(image, select, info);
    assert.equal(validateWorkflow(picked, info).valid, true);
    assert.equal(image['1'].inputs.ckpt_name, 'SELECT_YOUR_LOCAL_CHECKPOINT.safetensors');
    const edited = applyOverrides(edit, { ...select, '8.image': 'input-test.png' }, info);
    assert.equal(validateWorkflow(edited, info).valid, true);
    assert.throws(() => applyOverrides(edit, { ...select, '8.image': 'not-on-server.png' }, info), /选项或模型/);
});
test('prompt roles are inferred from actual conditioning wires, not node order/title', () => {
    const p = Object.fromEntries(inspectWorkflow(image, info).parameters.map(p => [p.key, p]));
    assert.equal(p['2.text'].kind, 'positive');
    assert.equal(p['3.text'].kind, 'negative');
    assert.equal(p['5.steps'].integer, true);
    assert.equal(p['5.steps'].max, 100);
    assert.ok(p['5.sampler_name'].options!.includes('heun'));
    const g = structuredClone(image);
    g['5'].inputs.positive = ['3', 0];
    g['5'].inputs.negative = ['2', 0];
    const r = Object.fromEntries(inspectWorkflow(g).parameters.map(p => [p.key, p.kind]));
    assert.equal(r['2.text'], 'negative');
    assert.equal(r['3.text'], 'positive');
    const shared = structuredClone(image);
    shared['5'].inputs.negative = ['2', 0];
    assert.equal(inspectWorkflow(shared).parameters.find(p => p.key === '2.text')!.kind, 'prompt');
});
test('known conditioning transforms preserve roles by output slot, not all inputs', () => {
    const g = structuredClone(image);
    g['10'] = { class_type: 'ControlNetApplyAdvanced', inputs: { positive: ['2', 0], negative: ['3', 0] } };
    g['5'].inputs.positive = ['10', 0];
    g['5'].inputs.negative = ['10', 1];
    const p = Object.fromEntries(inspectWorkflow(g).parameters.map(p => [p.key, p.kind]));
    assert.equal(p['2.text'], 'positive');
    assert.equal(p['3.text'], 'negative');
});
test('rejects arbitrary or linked overrides, type coercion, unsafe seed and resource bounds', () => {
    for (const v of [{ '2.clip': 'other' }, { '5.denoise': 1.5 }, { '5.steps': 101 }, { '5.steps': 4.5 }, { '4.width': true }, { '5.seed': -1 }, { '5.seed': Number.MAX_SAFE_INTEGER + 1 }, { '4.batch_size': 1000 }, { '5.steps': '3' }, { '5.sampler_name': 'absent' }])
        assert.throws(() => applyOverrides(image, v, info));
    assert.equal(applyOverrides(image, { '5.steps': 25.0, '5.seed': 0, '5.denoise': 0.25 }, info)['5'].inputs.seed, 0);
});
test('node and input shape validation rejects dangling, cyclic, out-of-bounds and incompatible links', () => {
    const broken = structuredClone(smoke);
    broken['2'].inputs.images = ['1', 12];
    assert.match(validateWorkflow(broken, info).errors.join(), /槽位/);
    broken['2'].inputs.images = ['no', 0];
    assert.equal(validateWorkflow(broken, info).valid, false);
    broken['2'].inputs.images = ['2', 0];
    assert.match(validateWorkflow(broken, info).errors.join(), /循环/);
    const g = structuredClone(image);
    g['5'].inputs.positive = ['1', 0];
    assert.match(validateWorkflow(g, info).errors.join(), /类型/);
    const req = structuredClone(smoke);
    delete req['1'].inputs.color;
    assert.match(validateWorkflow(req, info).errors.join(), /必填/);
    const invalid = structuredClone(smoke);
    invalid['1'].inputs.color = { __value__: 'cannot execute' };
    assert.equal(validateWorkflow(invalid, info).valid, false);
    const unknown = structuredClone(smoke);
    unknown['2'].inputs.extra = ['1', 0];
    assert.match(validateWorkflow(unknown, info).errors.join(), /未声明/);
});
test('allowlist gates installed custom nodes and live cloud metadata, never auto-installs', () => {
    const g = { foo: { class_type: 'MyLocalPixel', inputs: {} } };
    const custom = { MyLocalPixel: { input: { required: {} }, output: [], output_node: true } };
    assert.equal(validateWorkflow(g, custom).valid, false);
    assert.equal(validateWorkflow(g, custom, { trustedClasses: ['MyLocalPixel'] }).valid, true);
    const cloud = { MyLocalPixel: { ...custom.MyLocalPixel, api_node: true } };
    assert.match(validateWorkflow(g, cloud, { trustedClasses: ['MyLocalPixel'] }).errors.join(), /云端/);
    const module = { MyLocalPixel: { ...custom.MyLocalPixel, python_module: 'comfy_api_nodes.nodes_vendor' } };
    assert.equal(validateWorkflow(g, module, { trustedClasses: ['MyLocalPixel'] }).valid, false);
    const replaced = { ...info, EmptyImage: { ...info.EmptyImage, python_module: 'custom_nodes.my_replacement' } };
    assert.match(validateWorkflow(smoke, replaced).errors.join(), /自定义扩展/);
    assert.equal(validateWorkflow({ n: { class_type: 'constructor', inputs: { width: 42 } } }).valid, false);
});
test('relative reference checks use Windows and POSIX semantics independent of OS', () => {
    for (const n of ['C:\\secret.txt', 'C:relative.png', '../x', 'in\\..\\x', '/srv/out', '\\\\server\\share', '/', '~/.x', 'https://host/image', 'media/img [output]', 'sub/NUL.bmp', 'con', 'COM1.mp4', 'file:stream', 'file.', 'name '])
        assert.equal(safeComfyName(n), false, n);
    for (const n of ['文件夹/好图.png', 'local\\sub\\photo.safetensors', 'sub/output 01', 'foo-1.png'])
        assert.equal(safeComfyName(n), true, n);
    const g = structuredClone(smoke);
    g['2'].inputs.filename_prefix = ['1', 0];
    assert.equal(validateWorkflow(g, info).valid, false);
});
test('raw imports bounded; unsafe keys and precision loss rejected', () => {
    assert.throws(() => normalizeWorkflow(' '.repeat(1024 * 1024 + 1)), /1 MiB/);
    const bad = '{"__proto__":{"class_type":"EmptyImage","inputs":{}}}';
    assert.throws(() => normalizeWorkflow(bad), /字段/);
    const g = structuredClone(image);
    g['5'].inputs.seed = 2 ** 60;
    assert.throws(() => normalizeWorkflow(g), /精确/);
});
test('persist, search, immutability, tags, per-workflow skill and safe references', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'agy-library-test-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const lib = await WorkflowLibrary.open(tmp);
    const [a, b] = await Promise.all([lib.import({ name: '蓝杯', category: '图像', tags: ['摄影', '摄影'], graph: image, notes: '建议柔和布光', references: { '参数备注.md': '只使用本地模型' } }), lib.import({ name: '蓝杯', graph: image })]);
    assert.notEqual(a.id, b.id);
    assert.equal(lib.list({ query: '摄影', tag: '摄影', category: '图像' }).length, 1);
    assert.equal(lib.list()[0].format, 'api');
    assert.ok(!('graph' in lib.list()[0]));
    assert.match(lib.skill(a.id), /2.text/);
    assert.ok(lib.reference(a.id, '参数备注.md').includes('本地模型'));
    assert.equal(lib.reference(a.id, 'notes.md'), '建议柔和布光');
    assert.deepEqual(a.tags, ['摄影']);
    a.graph['5'].inputs.steps = 2;
    assert.equal(lib.get(a.id).graph['5'].inputs.steps, 20);
    assert.throws(() => lib.prepare(a.id, select), /静态/);
    assert.throws(() => lib.prepare(a.id, {}, info), /模型/);
    assert.equal(lib.prepare(a.id, select, info).validation.valid, true);
    const restored = await WorkflowLibrary.open(tmp);
    assert.equal(restored.list().length, 2);
    assert.equal(restored.get(a.id).sha256, a.sha256);
    for (const bad of ['../workflow.json', 'notes.md/../', 'NUL.md'])
        assert.throws(() => restored.reference(a.id, bad));
    assert.throws(() => restored.get('../outside'));
    await assert.rejects(lib.import({ name: '违规', graph: image, references: { '../../note.md': 'foo' } }));
    await assert.rejects(lib.import({ name: '违规', graph: image, references: { 'Notes.MD': 'foo' } }));
    assert.equal(lib.list().length, 2);
});
test('isolates workflow scopes and ignores (never overwrites) incomplete package', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'agy-library-iso-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const a = await WorkflowLibrary.open(join(tmp, 'A')), b = await WorkflowLibrary.open(join(tmp, 'B'));
    const wa = await a.import({ name: '静态工作流', graph: smoke });
    assert.throws(() => b.get(wa.id), /没有/);
    const incomplete = join(tmp, 'A', 'workflows', 'wf_45bcd976-2324-4f9c-9207-4b9391e0accd');
    await mkdir(incomplete);
    await writeFile(join(incomplete, 'keep.txt'), 'unchanged');
    const again = await WorkflowLibrary.open(join(tmp, 'A'));
    assert.equal(again.list().length, 1);
    assert.ok(again.warnings.length);
    assert.equal(await readFile(join(incomplete, 'keep.txt'), 'utf8'), 'unchanged');
});
test('tampered graphs, linked workflow files and references are not followed', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'agy-library-safety-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const lib = await WorkflowLibrary.open(tmp);
    const w = await lib.import({ name: '静态', graph: smoke });
    const dir = join(tmp, 'workflows', w.id);
    await writeFile(join(dir, 'workflow.json'), JSON.stringify(image));
    assert.throws(() => lib.get(w.id), /快照/);
    // A new reference not listed on import still cannot escape the trusted root.
    const out = join(tmp, 'outside.txt');
    await writeFile(out, 'private');
    await link(out, join(dir, 'references', 'hard.md'));
    assert.throws(() => lib.reference(w.id, 'hard.md'), /独立普通文件/);
    try {
        await symlink(out, join(dir, 'references', 'alias.md'));
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EPERM') {
            return;
        }
        throw e;
    }
    assert.throws(() => lib.reference(w.id, 'alias.md'), /符号链接/);
    assert.equal(await readFile(out, 'utf8'), 'private');
});
test('only scope-bound, typed, exact upload receipts can satisfy omitted Comfy input subfolders', () => {
    const path = 'agy-comfyui/local-a/blue.png', other = 'agy-comfyui/local-b/blue.png';
    const options = { uploadedMedia: [{ relativePath: path, mime: 'image/png' }] };
    const overrides = { ...select, '8.image': path };
    assert.throws(() => applyOverrides(edit, overrides, info), /回执/);
    const ready = applyOverrides(edit, overrides, info, options);
    assert.equal(validateWorkflow(ready, info, options).valid, true);
    assert.equal(validateWorkflow(ready, info).valid, false);
    assert.throws(() => applyOverrides(edit, { ...select, '8.image': other }, info, options), /回执/);
    assert.throws(() => applyOverrides(edit, overrides, info, { uploadedMedia: [{ relativePath: path, mime: 'audio/wav' }] }), /回执/);
    assert.throws(() => applyOverrides(edit, { ...select, '8.image': 'agy-comfyui/local-a/../local-b/blue.png' }, info, options), /相对/);
    // Even a catalog that enumerates managed files must not authorize another workspace's file.
    const enumerates = { ...info, LoadImage: { ...info.LoadImage, input: { required: { image: [[path, other]] } } } };
    assert.throws(() => applyOverrides(edit, { ...select, '8.image': other }, enumerates, options), /回执/);
    assert.throws(() => applyOverrides(edit, { ...select, '8.image': 'some-unowned-folder/blue.png' }, info, options), /没有/);
});
const combo = (...options: [
    string,
    Record<string, unknown>?
][]) => ['COMFY_DYNAMICCOMBO_V3', { options: options.map(([key, required]) => ({ key, inputs: { required: required || {} } })) }];
const format = combo(['mp4', { codec: combo(['auto'], ['h264', { encoding: combo(['auto'], ['re-encode', { crf: ['FLOAT', { min: 0, max: 51 }] }]) }]) }], ['webm', { codec: combo(['auto'], ['av1']) }]);
const videoInfo = { ...info,
    CreateVideo: { input: { required: { images: ['IMAGE'], fps: ['FLOAT', { min: 1, max: 120 }] } }, output: ['VIDEO'], output_node: false },
    SaveVideo: { input: { required: { video: ['VIDEO'], filename_prefix: ['STRING'], format } }, output: ['VIDEO'], output_node: true },
};
test('current SaveVideo V3 codec/encoding branches follow live selected option, never arbitrary nested/path input', () => {
    const v = { '1': smoke['1'], '2': { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 12 } }, '3': { class_type: 'SaveVideo', inputs: { video: ['2', 0], filename_prefix: 'agy-studio/clip', format: 'mp4', 'format.codec': 'h264', 'format.codec.encoding': 're-encode', 'format.codec.encoding.crf': 18 } } };
    assert.equal(validateWorkflow(v, videoInfo).valid, true);
    assert.deepEqual(inspectWorkflow(v, videoInfo).parameters.find(p => p.key === '3.format.codec')!.options, ['auto', 'h264']);
    const changed = applyOverrides(v, { '3.format.codec.encoding.crf': 26 }, videoInfo);
    assert.equal(validateWorkflow(changed, videoInfo).valid, true);
    assert.throws(() => applyOverrides(v, { '3.format.codec': '../../some/url' }, videoInfo), /没有/);
    for (const inputs of [{ ...v['3'].inputs, filename_prefix: '..\\outside' }, { ...v['3'].inputs, 'format.codec.encoding.crf': 99 },
        { ...v['3'].inputs, 'format.callback_url': 'https://invalid.example' }, { ...v['3'].inputs, format: ['1', 0] },
        { ...v['3'].inputs, format: { format: 'mp4', codec: { codec: 'h264' } } }, { ...v['3'].inputs, 'format.codec': 'av1' },
        { video: ['2', 0], filename_prefix: 'ok', format: 'mp4' }]) {
        assert.equal(validateWorkflow({ ...v, '3': { class_type: 'SaveVideo', inputs } }, videoInfo).valid, false);
    }
    const simple = { '1': smoke['1'], '2': v['2'], '3': { class_type: 'SaveVideo', inputs: { video: ['2', 0], filename_prefix: 'clip', format: 'mp4', 'format.codec': 'auto' } } };
    for (const overrides of [{ '3.format.codec': 'av1', '3.format': 'webm' }, { '3.format': 'webm', '3.format.codec': 'av1' }]) {
        const g = applyOverrides(simple, overrides, videoInfo);
        assert.equal(validateWorkflow(g, videoInfo).valid, true);
    }
});
test('video and audio model-free smoke examples use upstream node shapes with resource bounds', async () => {
    const vid = await load('04-local-video-check.api.json'), aud = await load('05-local-audio-check.api.json');
    const av = { ...info,
        ImageBatch: { input: { required: { image1: ['IMAGE'], image2: ['IMAGE'] } }, output: ['IMAGE'], output_node: false },
        SaveWEBM: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'], codec: ['COMBO', { options: ['vp9', 'av1'] }], fps: ['FLOAT'], crf: ['FLOAT', { min: 0, max: 63 }] } }, output: ['IMAGE'], output_node: true },
        EmptyAudio: { input: { required: { duration: ['FLOAT'], sample_rate: ['INT'], channels: ['INT'] } }, output: ['AUDIO'], output_node: false },
        SaveAudioAdvanced: { input: { required: { audio: ['AUDIO'], filename_prefix: ['STRING'], format: combo(['flac'], ['mp3', { quality: ['COMBO', { options: ['V0', '320k'] }] }]) } }, output: ['AUDIO'], output_node: true },
    };
    assert.equal(validateWorkflow(vid, av).valid, true);
    assert.equal(validateWorkflow(aud, av).valid, true);
    assert.throws(() => applyOverrides(aud, { '1.duration': 86400 }, av));
    assert.throws(() => applyOverrides(vid, { '4.crf': 75 }, av));
});
