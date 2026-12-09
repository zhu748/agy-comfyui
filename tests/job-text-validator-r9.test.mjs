import test from 'node:test';
import assert from 'node:assert/strict';
import { jobTextViewSchema } from '../src/mcp/job-text-schema.ts';
import { parseJobTextView } from '../src/shared/job-text-view.ts';

const revision='9a'.repeat(32);

test('the MCP schema and dependency-free Sidecar wire validator agree on valid and invalid nested views',()=>{
  const cases=[
    ['omitted selectors',{},true],
    ['exact catalogue', {kind:'catalog',offset:0,limit:20,revision},true],
    ['chunk and supported legacy cursor alias', {kind:'chunk',nodeId:'loader.reference:125-24',offset:8192,limit:2048,expectedRevision:revision},true],
    ['shorthand and optional undefined',{nodeId:'123',limit:undefined},true],
    ['cross-field evidence conflicts left to formatter', {nodeId:'12',kind:'catalog',limit:1,revision,expectedRevision:'fe'.repeat(32)},true],
    ['null',null,false], ['array',[],false], ['string','{}',false], ['boolean',true,false],
    ['unknown field',{outputPath:'no'},false], ['ordinary unknown selector',{kind:'all'},false],
    ['wrong type',{kind:{view:'chunk'}},false], ['invalid node ID',{nodeId:'../relative'},false],
    ['reserved node ID',{nodeId:'constructor'},false], ['too long node ID',{nodeId:'x'.repeat(241)},false],
    ['negative offset',{offset:-1},false], ['overflow offset',{offset:8193},false],
    ['fractional offset',{offset:0.25},false], ['decimal string limit',{limit:'1024'},false],
    ['oversize limit',{limit:2049},false], ['zero limit',{limit:0},false],
    ['infinite number',{limit:Infinity},false], ['null field',{revision:null},false],
    ['bad revision casing',{revision:'AB'.repeat(32)},false], ['bad revision length',{expectedRevision:'b'.repeat(63)},false],
    ['untrusted prototype key',JSON.parse('{"__proto__":{}}'),false],
  ];
  for(const [name,input,expected] of cases){
    const sdk=jobTextViewSchema.safeParse(input);
    assert.equal(sdk.success,expected,name+' (MCP)');
    if(sdk.success)assert.deepEqual(parseJobTextView(input),sdk.data,name+' (Sidecar)');
    else assert.throws(()=>parseJobTextView(input),undefined,name+' (Sidecar)');
  }
});

test('the Sidecar validator rejects non-wire objects, rather than inspecting inherited fields or invoking an accessor',()=>{
  const getter={get limit(){assert.fail('wire validation invoked a getter');}};
  for(const input of [getter,new Date(0),Object.create({limit:3}),{'[Symbol]':1,[Symbol.toStringTag]:'danger'}])
    assert.throws(()=>parseJobTextView(input),/无效/);
  assert.deepEqual(parseJobTextView(Object.assign(Object.create(null),{limit:3})),{limit:3});
});
