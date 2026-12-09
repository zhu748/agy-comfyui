// Compact live-/object_info-shaped fixtures. No user's model, audio file or Windows install is required.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowLibrary, applyOverrides, validateWorkflow, safeComfyName } from '../../../src/scoped/library/index.js';
const info = (inputs: Record<string, unknown>, output: string[] = [], output_node = true) => ({ input: { required: inputs }, output, output_node });
const graph = (name: string) => ({ a: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: name } } });
const catalog = (choices: unknown) => ({ CheckpointLoaderSimple: info({ ckpt_name: choices }) });
test('Windows and POSIX submodel separators resolve to the one exact installed entry without mutating the imported snapshot', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'agy-interop-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const lib = await WorkflowLibrary.open(tmp), source = 'artist/set/a.safetensors', native = 'artist\\set\\a.safetensors', live = catalog([[native]]);
    const saved = await lib.import({ name: '分目录模型', graph: graph(source) });
    const prepared = lib.prepare(saved.id, {}, live);
    assert.equal(prepared.graph.a.inputs.ckpt_name, native);
    assert.equal(lib.get(saved.id).graph.a.inputs.ckpt_name, source);
    assert.deepEqual(applyOverrides(graph(source), { 'a.ckpt_name': 'artist/set/a.safetensors' }, live), prepared.graph);
    assert.equal(applyOverrides(graph(native), {}, catalog([['artist/set/a.safetensors']])).a.inputs.ckpt_name, source);
    assert.throws(() => lib.prepare(saved.id, { 'a.ckpt_name': 'artist\\wrong\\a.safetensors' }, live));
    assert.throws(() => lib.prepare(saved.id, { 'a.ckpt_name': 'artist/../set/a.safetensors' }, live));
    assert.throws(() => lib.prepare(saved.id, { 'a.ckpt_name': 'Artist/set/a.safetensors' }, live));
    assert.throws(() => lib.prepare(saved.id, { 'a.ckpt_name': 'artist/set\\a.safetensors' }, catalog([[native, source]])));
});
test('a free-string field is not evidence a model or input file exists; only exact matching upload receipt may replace enumeration', () => {
    const looseModel = catalog(['STRING']), g = graph('missing.safetensors');
    assert.equal(validateWorkflow(g, looseModel).valid, false);
    const media = (name: string) => ({ i: { class_type: 'LoadImage', inputs: { image: name } } });
    const live = { LoadImage: info({ image: ['STRING'] }) };
    assert.equal(validateWorkflow(media('not-listed.png'), live).valid, false);
    const own = 'agy-comfyui/studio-a/x.png';
    assert.equal(validateWorkflow(media(own), live, { uploadedMedia: [{ relativePath: own, mime: 'image/png' }] }).valid, true);
    assert.equal(validateWorkflow(media(own), live, { uploadedMedia: [{ relativePath: own, mime: 'video/mp4' }] }).valid, false);
});
const combo = (...branches: [
    string,
    Record<string, unknown>?
][]) => ['COMFY_DYNAMICCOMBO_V3', { options: branches.map(([key, required]) => ({ key, inputs: { required: required || {} } })) }];
const meta = { SaveVideo: info({ format: combo(['mp4', { codec: combo(['h264', { encoding: combo(['custom', { crf: ['FLOAT', { min: 0, max: 51 }] }]) }], ['auto']) }], ['webm', { codec: combo(['av1']) }]) }) };
const video = { v: { class_type: 'SaveVideo', inputs: { format: 'mp4', 'format.codec': 'h264', 'format.codec.encoding': 'custom', 'format.codec.encoding.crf': 18 } } };
test('changing a V3 codec drops only formerly approved inactive descendants; explicit obsolete fields and unknown inputs stay rejected', () => {
    const toWebm = { 'v.format': 'webm', 'v.format.codec': 'av1' };
    const webm = applyOverrides(video, toWebm, meta);
    assert.deepEqual(webm.v.inputs, { format: 'webm', 'format.codec': 'av1' });
    assert.equal(validateWorkflow(webm, meta).valid, true);
    assert.deepEqual(applyOverrides(video, { 'v.format.codec': 'av1', 'v.format': 'webm' }, meta), webm);
    const shallow = applyOverrides(video, { 'v.format.codec': 'auto' }, meta);
    assert.equal(validateWorkflow(shallow, meta).valid, true);
    assert.throws(() => applyOverrides(video, { ...toWebm, 'v.format.codec.encoding.crf': 24 }, meta));
    const untrusted = { v: { ...video.v, inputs: { ...video.v.inputs, 'format.codec.never-advertised': 'x' } } };
    assert.equal(validateWorkflow(applyOverrides(untrusted, toWebm, meta), meta).valid, false);
});
test('live type validation rejects an IMAGE linked into a combo chooser, recognizes compatible union sockets, and denies Windows device components', () => {
    const g = { src: { class_type: 'EmptyImage', inputs: {} }, out: { class_type: 'SaveWEBM', inputs: { codec: ['src', 0] } } };
    for (const spec of [['COMBO', { options: ['vp9', 'av1'] }], [['vp9', 'av1']]])
        assert.equal(validateWorkflow(g, { EmptyImage: info({}, ['IMAGE'], false), SaveWEBM: info({ codec: spec }) }).valid, false);
    assert.equal(validateWorkflow(g, { EmptyImage: info({}, ['IMAGE'], false), SaveWEBM: info({ codec: ['AUDIO,*'] }) }).valid, true);
    assert.equal(validateWorkflow(g, { EmptyImage: info({}, ['COMBO'], false), SaveWEBM: info({ codec: ['COMBO', { options: ['vp9'] }] }) }).valid, true);
    const scalar = { out: { class_type: 'SaveWEBM', inputs: { codec: 'untyped text' } } };
    assert.equal(validateWorkflow(scalar, { SaveWEBM: info({ codec: ['IMAGE,AUDIO'] }) }).valid, false);
    assert.equal(validateWorkflow(scalar, { SaveWEBM: info({ codec: ['STRING,INT'] }) }).valid, true);
    assert.equal(validateWorkflow(scalar, { SaveWEBM: info({ codec: ['COMBO'] }) }).valid, false);
    for (const v of ['sub/COM¹.png', 'LPT².wav', 'conout$.txt', 'ok/CONIN$', 'COM³.safetensors'])
        assert.equal(safeComfyName(v), false);
    assert.equal(safeComfyName('models/COMETA-1.safetensors'), true);
});
