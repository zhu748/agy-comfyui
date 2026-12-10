// Complement to smoke.mjs: *prepare* an interactive AGY action; *check* only its exact device record.
// Does not sign in, start AGY, submit jobs, list history, or read credentials.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { crc32, inflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const usage = [
  'node scripts/windows/host-proof.mjs prepare http://127.0.0.1:8188',
  'node scripts/windows/host-proof.mjs check URL NONCE JOB_ID PROMPT_ID',
].join('\n');
function endpoint(raw) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::[1-9][0-9]{0,4})?(?:\/api)?\/?$/.test(raw))
    throw Error('需要本机回环 HTTP 地址，可带 /api；不接受远程地址或凭据。');
  const url=new URL(raw);
  if(url.hostname==='localhost') url.hostname='127.0.0.1';
  return url.href.replace(/\/$/,'');
}
const nonceOK = value => typeof value==='string' && /^[a-f\d]{32}$/.test(value);
function graph(nonce) {
  return {
    '1':{class_type:'EmptyImage', inputs:{width:128,height:96,batch_size:1,color:2631980}},
    '2':{class_type:'SaveImage', inputs:{images:['1',0],filename_prefix:'agy-studio/host-'+nonce}},
  };
}
export function prepare(url,nonce=randomUUID().replaceAll('-','')) {
  assert.ok(nonceOK(nonce)); const base=endpoint(url);
  return [
    '在已登录的 Antigravity 对话中粘贴以下请求。仅在同意在本机生成一张小图时运行：',
    '',
    '只用已安装的 agy-comfyui 插件工具；不要使用终端、浏览器、HTTP 客户端、其他插件或启动新的 ComfyUI。',
    '如果对应工具不可用、授权被拒绝或端点不同，停止并报告原因，不要用替代手段。',
    '请用 comfyui_connect 明确连接 '+base+'（autoDetect:false）；用 comfyui_validate_workflow 的 workflowJson 验证这张图，includePlan:true。',
    JSON.stringify(graph(nonce)),
    '只在验证成功、计划中的设备与上述地址相同后，用同一 workflowJson、expectedComfyUrl、mode:"async" 和 idempotencyKey:"host-'+nonce+'" 调用 comfyui_run_workflow 一次。',
    '用返回的 jobId 调用 comfyui_wait_job 等待原任务，再用 comfyui_get_outputs({jobId,includeImageBlocks:false}) 及该行的 jobId/outputId 调用 comfyui_get_media({jobId,outputId,limit:24}) 核对 PNG。超时或回信不明不要重跑，也不要删除任务。',
    '返回 jobId、ComfyUI promptId、状态和文件名。保留本次宿主的工具调用记录，勿发提示词、令牌或其他任务。',
    '', '独立核对时使用：node scripts/windows/host-proof.mjs check '+base+' '+nonce+' JOB_ID PROMPT_ID',
  ].join('\n');
}
async function bounded(url,cap) {
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!res.ok || !res.body) { await res.body?.cancel(); throw Error('设备读取失败：HTTP '+res.status); }
  if(Number(res.headers.get('content-length'))>cap) { await res.body.cancel(); throw Error('设备回读超出验收上限。'); }
  const chunks=[]; let size=0;
  for await(const chunk of res.body) {
    size+=chunk.length; if(size>cap) throw Error('设备回读超出验收上限。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}
function requireProof(condition,why) { if(!condition) throw Error(why); }
// Verify the specific stock EmptyImage output without decoding arbitrary media.
// RGB8, noninterlaced, known dimensions/color; bound IDAT expansion before allocating.
function verifyCard(png) {
  const bad=()=>{ throw Error('设备文件不是此次预期的完整 128×96 RGB 色卡。'); };
  if(!png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) bad();
  let pos=8, ended=false; const data=[];
  while(pos+12<=png.length){
    const len=png.readUInt32BE(pos), end=pos+8+len, type=png.toString('ascii',pos+4,pos+8);
    if(end+4>png.length || crc32(png.subarray(pos+4,end))!==png.readUInt32BE(end)) bad();
    const chunk=png.subarray(pos+8,end);
    if(pos===8 && (type!=='IHDR' || len!==13 || chunk.readUInt32BE(0)!==128 || chunk.readUInt32BE(4)!==96 ||
        !chunk.subarray(8).equals(Buffer.from([8,2,0,0,0])))) bad();
    if(type==='IDAT') data.push(chunk);
    pos=end+4;
    if(type==='IEND'){ if(len || pos!==png.length) bad(); ended=true; break; }
  }
  if(!ended || !data.length) bad();
  const stride=1+128*3, size=96*stride;
  const rows=inflateSync(Buffer.concat(data),{maxOutputLength:size});
  if(rows.length!==size) bad();
  // For a uniform image we know each reconstructed neighbor in advance.
  const rgb=[40,41,44];
  for(let y=0;y<96;y++){
    const start=y*stride, filter=rows[start];
    if(filter>4) bad();
    for(let i=0;i<128*3;i++){
      const c=rgb[i%3],a=i>=3?c:0,b=y?c:0;
      // Paeth picks the common color when either neighbor exists; otherwise zero.
      const predictor=[0,a,b,(a+b)>>>1,a||b][filter];
      if(rows[start+1+i]!==((c-predictor)&255)) bad();
    }
  }
}
export async function check(raw,nonce,jobId,promptId) {
  const base=endpoint(raw);
  requireProof(nonceOK(nonce)&&/^job_[a-f\d]{32}$/.test(jobId)&&/^[a-zA-Z0-9_-]{1,128}$/.test(promptId),'验收标识格式不符。');
  const history=JSON.parse((await bounded(base+'/history/'+promptId,2*1024*1024)).toString());
  const row=Object.hasOwn(history,promptId)?history[promptId]:null;
  requireProof(row?.status?.completed===true && row.status.status_str==='success','未取得该 prompt 的设备成功终态。');
  requireProof(Array.isArray(row.prompt) && row.prompt[1]===promptId && row.prompt[3]?.agy_job_id===jobId,'该设备记录不属于所给的插件任务。');
  const g=row.prompt[2], expected=graph(nonce);
  requireProof(g && Object.keys(g).length===2 &&
    Object.entries(expected).every(([id,n])=>g[id]?.class_type===n.class_type && exactInputs(g[id].inputs,n.inputs)),
    '设备执行图与此次指定的色卡/随机标记不一致。');
  const files=row.outputs?.['2']?.images;
  requireProof(Array.isArray(files)&&files.length===1,'没有取得本次唯一的色卡输出。');
  const f=files[0];
  requireProof(f?.subfolder==='agy-studio' && f.type==='output' && typeof f.filename==='string' &&
    new RegExp('^host-'+nonce+'_[0-9]+_?\\.png$').test(f.filename),'设备输出不属于本次验收。');
  const png=await bounded(base+'/view?'+new URLSearchParams({filename:f.filename,subfolder:f.subfolder,type:f.type}),1024*1024);
  verifyCard(png);
  return {jobId,promptId,filename:f.filename,width:128,height:96,deviceBytes:png.length,sha256:createHash('sha256').update(png).digest('hex')};
}
function exactInputs(actual, expected) {
  return actual && Object.keys(actual).length===Object.keys(expected).length &&
    Object.entries(expected).every(([key,value])=>Object.hasOwn(actual,key)&&JSON.stringify(actual[key])===JSON.stringify(value));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [command,...args]=process.argv.slice(2);
  try {
    if(command==='prepare' && args.length===1) console.log(prepare(args[0]));
    else if(command==='check' && args.length===4){
      console.log(JSON.stringify(await check(...args)));
      console.log('设备证据匹配。另须核对已登录 Antigravity 的同次工具记录；仅凭设备证据不能证明调用方是 AGY。');
    } else if(command==='--help') console.log(usage);
    else throw Error(usage);
  }catch(error){console.error(error instanceof SyntaxError?'设备历史不是有效的 JSON。':error.message);process.exitCode=1;}
}
