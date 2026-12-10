import assert from 'node:assert/strict';

const uiLink=(id,origin_id,origin_slot,target_id,target_slot)=>({id,origin_id,origin_slot,target_id,target_slot,type:'IMAGE'});
export const nestedInvertCanvas=()=>{
  const inner={id:'inner',name:'Double nest inner',
    inputs:[{name:'image',type:'IMAGE',linkIds:[31]}],
    outputs:[{name:'image',type:'IMAGE',linkIds:[32]}],
    nodes:[{id:1,type:'ImageInvert',inputs:[{name:'image',link:31}],outputs:[{name:'image',links:[32]}]}],
    links:[uiLink(31,-10,0,1,0),uiLink(32,1,0,-20,0)]};
  const outer={id:'outer',name:'Double nest outer',
    inputs:[{name:'image',type:'IMAGE',linkIds:[21]}],
    outputs:[{name:'image',type:'IMAGE',linkIds:[22]}],
    nodes:[{id:1,type:'inner',inputs:[{name:'image',link:21}],outputs:[{name:'image',links:[22]}]}],
    links:[uiLink(21,-10,0,1,0),uiLink(22,1,0,-20,0)],
    definitions:{subgraphs:[inner]}};
  return {nodes:[
    {id:1,type:'EmptyImage',widgets_values:[64,64,1,0],outputs:[{name:'IMAGE',links:[11]}]},
    {id:2,type:'outer',inputs:[{name:'image',link:11}],outputs:[{name:'image',links:[12]}]},
    {id:3,type:'SaveImage',widgets_values:['nested-round27'],inputs:[{name:'images',link:12}]},
  ],links:[[11,1,0,2,0,'IMAGE'],[12,2,0,3,0,'IMAGE']],definitions:{subgraphs:[outer]}};
};
export function assertNestedGraph(graph){
  assert.equal(Object.keys(graph).length,3);
  assert.equal(graph['1'].class_type,'EmptyImage');
  assert.equal(graph['3'].class_type,'SaveImage');
  const [id,slot]=graph['3'].inputs.images;
  assert.equal(slot,0);
  assert.equal(graph[id].class_type,'ImageInvert');
  assert.deepEqual(graph[id].inputs.image,['1',0]);
}
