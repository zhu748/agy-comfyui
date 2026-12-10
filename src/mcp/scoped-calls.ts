// One validated scoped MCP call path. Foreground waits report SDK progress without re-submitting.
import type { CallToolResult, ServerRequest, ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Broker } from '../scoped/service/broker.js';
import { terminal, type ToolName, type Obj } from '../scoped/service/common.js';
import { definitions } from '../scoped/contracts.js';
import { wholeLegacyMedia } from '../merged/legacy-media.js';
function result(o: Obj): CallToolResult {
  let text = JSON.stringify(o, (k, v) =>
    k === 'data' && typeof v === 'string' ? '[分片见 structuredContent.data]' : v,
  );
  if (text.length > 21000) {
    text = JSON.stringify({
      message: '结果较长，完整数据在 structuredContent；使用分页、指定工作流或任务以缩小结果。',
      sessionKey: o.sessionKey,
      job: o.job ? { id: o.job.id, status: o.job.status } : undefined,
      total: o.total,
      keys: Object.keys(o),
    });
  }
  return { structuredContent: o, content: [{ type: 'text', text }] };
}
export type ScopedCallContext = Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, 'signal' | '_meta' | 'sendNotification'>;
export async function callScoped(broker: Broker, k: ToolName, raw: Obj, extra: ScopedCallContext, integrated = false): Promise<CallToolResult> {
  try {
    if (JSON.stringify(raw).length > 13 * 1024 * 1024) throw Error('输入超过上限');
    const checked = definitions[k][0].safeParse(raw);
    if (!checked.success)
      throw Error(
        '参数无效：' +
          checked.error.issues
            .slice(0, 4)
            .map((i) => i.path.join('.') + ' ' + i.code)
            .join('；'),
      );
    const a = checked.data as Obj,
      token = extra._meta?.progressToken;
    let out: Obj;
    if (k === 'wait_job' && token === undefined) {
      // Let the coordinator apply the default timeout atomically with starting
      // the wait. No preliminary get_job/get_settings round trips are needed.
      out = await broker.call('wait_job', a, extra.signal);
    } else if (k === 'wait_job' || (k === 'run_workflow' && a.mode === 'sync')) {
      const run =
        k === 'run_workflow'
          ? await broker.call('run_workflow', a, extra.signal)
          : await broker.call('get_job', a, extra.signal);
      const jobId = run.job.id;
      if (terminal(run.job.status) || run.job.status === 'unknown')
        out = {job:run.job,timedOut:false};
      else if (token === undefined)
        out = await broker.call('wait_job', { sessionKey: a.sessionKey, jobId, timeoutMs:a.timeoutMs }, extra.signal);
      else {
        const timeoutMs = a.timeoutMs ??
          (await broker.call('get_settings', { sessionKey: a.sessionKey }, extra.signal)).settings.waitTimeoutMs;
        const until = Date.now() + timeoutMs;
        let j = run.job,
          rev: number | undefined,
          instance: string | undefined,
          seq = 0,
          prev = '';
        while (
          !terminal(j.status) &&
          j.status !== 'unknown' &&
          Date.now() < until &&
          !extra.signal.aborted
        ) {
          const change = await broker.call(
            'watch_job',
            {
              sessionKey: a.sessionKey,
              jobId,
              after: rev,
              serverInstanceId: instance,
              timeoutMs: Math.max(1, Math.min(24000, until - Date.now())),
            },
            extra.signal,
          );
          rev = change.revision;
          instance = change.serverInstanceId;
          j =
            change.job ||
            change.jobs.find((v: Obj) => v.id === jobId) ||
            (await broker.call('get_job', { sessionKey: a.sessionKey, jobId }, extra.signal)).job;
          const msg = [
            j.status,
            j.nodeType || j.nodeId,
            j.step !== undefined ? j.step + '/' + j.totalSteps : '',
          ]
            .filter(Boolean)
            .join(' · ');
          const changeKey = JSON.stringify([j.status, j.nodeId, j.nodeType, j.step, j.totalSteps]);
          if (changeKey !== prev) {
            try {
              await extra.sendNotification({
                method: 'notifications/progress',
                params: { progressToken: token, progress: ++seq, message: msg },
              });
            } catch {
              // Progress is advisory. A failed notification is not failed
              // execution; preserve the original wait and final job receipt.
              extra.signal.throwIfAborted();
            }
            prev = changeKey;
          }
        }
        const full = (await broker.call('get_job', { sessionKey: a.sessionKey, jobId }, extra.signal)).job;
        out = { job: full, timedOut: !terminal(full.status) && Date.now() >= until };
      }
    } else out = await broker.call(k, a, extra.signal);
    if(k==='get_job' && a.textView!==undefined) {
      // An older coordinator can ignore a newly introduced argument and return
      // a whole job (including params). Never forward that as a text-only reply.
      if(out.isError===true && !out.job && typeof out.code==='string' && out.code.startsWith('JOB_TEXT_')){
        const {isError:_,...detail}=out;
        return {...result(detail),isError:true};
      }
      if(out.job || out.jobId!==a.jobId || !out.textView || !['catalog','chunk'].includes(out.textView.kind))
        return {...result({code:'JOB_TEXT_UNSUPPORTED',error:'旧工作室协调器不支持文字分页；未返回整条任务。'}),isError:true};
      return result({jobId:out.jobId,status:out.status,textView:out.textView});
    }
    if (k === 'run_workflow' || k === 'wait_job') out = { ...out, sessionKey: a.sessionKey };
    const imageData = out._image;
    delete out._image;
    if (integrated && ['open_session','studio','side_panel','open_panel'].includes(k)) out.toolNamespace = 'integrated';
    const images: Array<{type:'image'; data:string; mimeType:string}> = [];
    if (imageData) images.push({ type: 'image', data: imageData.data, mimeType: imageData.mimeType });
    if (k === 'get_outputs' && a.includeImage) {
      const im = out.outputs?.find((i: Obj) => i.kind === 'image');
      if (im) {
        let inline: {type:'image'; data:string; mimeType:string} | undefined;
        try {
          const media = await broker.call(
            'get_media',
            { sessionKey: a.sessionKey, jobId: a.jobId, outputId: im.id, limit: 320 * 1024 },
            extra.signal,
          );
          const checked = wholeLegacyMedia(media, 320 * 1024);
          if (checked.kind === 'complete' && checked.media.mime.startsWith('image/'))
            inline = { type: 'image', data: checked.media.data, mimeType: checked.media.mime };
        } catch {
          // Archived metadata stays useful even when an optional inline image
          // is gone or the original ComfyUI media endpoint is unavailable.
          extra.signal.throwIfAborted();
        }
        // The optional device read may have overlapped a confirmed hide.
        // Resolve final visibility for both descriptors and image bytes. A
        // failed readback must not fall back to the stale prior inventory.
        const current = await broker.call('get_outputs',
          { sessionKey: a.sessionKey, jobId: a.jobId, internalVisibleOnly: true }, extra.signal);
        extra.signal.throwIfAborted();
        out = { ...out, outputs: current.outputs };
        if (inline && current.outputs.some((o: Obj) => o.id === im.id)) images.push(inline);
        else if (current.outputs.some((o: Obj) => o.kind === 'image')) out.inlineImageUnavailable = true;
      }
    }
    const answer = result(out);
    answer.content.push(...images);
    return answer;
  } catch (e) {
    return {
      isError: true,
      content: [{ type: 'text', text: (e instanceof Error ? e.message : String(e)).slice(0, 1500) }],
    };
  }
}
