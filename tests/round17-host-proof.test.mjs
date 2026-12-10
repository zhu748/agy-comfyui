import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {crc32,deflateSync} from 'node:zlib';
import {once} from 'node:events';
import {prepare,check} from '../scripts/windows/host-proof.mjs';

test('offline host prompt pins the input, endpoint and key; no credential URL or arbitrary device',()=>{
  const token='c'.repeat(32),s=prepare('http://localhost:8188/api',token);
  assert.ok(s.includes('http://127.0.0.1:8188/api')); assert.ok(s.includes('"host-'+token+'"'));
  for(const url of ['https://example.com','http://user@localhost:8188','http://127.0.0.1:8188/jobs','http://127.0.0.1/?key=abc'])
    assert.throws(()=>prepare(url,token));
});
test('operator verifier reads only one named history and artifact; wrong job or token never requests an image',async t=>{
  const token='a'.repeat(32),jobId='job_'+'b'.repeat(32),promptId='fixture-prompt-id';
  const graph=JSON.parse(prepare('http://127.0.0.1',token).split('\n').find(s=>s.startsWith('{')));
  const row={status:{completed:true,status_str:'success'},prompt:[1,promptId,graph,{agy_job_id:jobId}],outputs:{
    '2':{images:[{filename:'host-'+token+'_00001_.png',type:'output',subfolder:'agy-studio'}]}}};
  const requests=[], ihdr=Buffer.alloc(13);
  ihdr.writeUInt32BE(128); ihdr.writeUInt32BE(96,4); ihdr[8]=8; ihdr[9]=2;
  const chunk=(name,data)=>{
    const b=Buffer.alloc(12+data.length); b.writeUInt32BE(data.length); b.write(name,4); data.copy(b,8);
    b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);return b;
  };
  const pixels=Buffer.alloc(96*385);
  for(let y=0;y<96;y++)for(let i=0;i<384;i++) pixels[y*385+1+i]=[40,41,44][i%3];
  const png=()=>Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
  let bytes=png();
  const s=createServer((req,res)=>{assert.equal(req.method,'GET'); requests.push(req.url);
    if(req.url==='/api/history/'+promptId) res.end(JSON.stringify({[promptId]:row}));
    else if(req.url.startsWith('/api/view?'))res.end(bytes);else{res.writeHead(404);res.end();}});
  s.listen(0,'127.0.0.1'); await once(s,'listening'); t.after(()=>{s.closeAllConnections();return new Promise(r=>s.close(r));});
  const url='http://127.0.0.1:'+s.address().port+'/api';
  const ok=await check(url,token,jobId,promptId);assert.equal(ok.width,128);assert.equal(ok.deviceBytes,bytes.length);
  assert.equal(requests.length,2); assert.ok(requests[1].includes('filename=host-'+token));
  await assert.rejects(check(url,'f'.repeat(32),jobId,promptId),/色卡/);
  await assert.rejects(check(url,token,'job_'+'f'.repeat(32),promptId),/不属于/);
  assert.deepEqual(requests.slice(2),Array(2).fill('/api/history/'+promptId));
  pixels[50]++;bytes=png(); await assert.rejects(check(url,token,jobId,promptId),/色卡/);
  bytes=bytes.subarray(0,-12); await assert.rejects(check(url,token,jobId,promptId),/色卡/);
});
