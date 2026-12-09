import type { UiLanguage } from "../shared/types.js";

const object = (value: unknown): value is Record<string,unknown> =>
  !!value && typeof value==="object" && !Array.isArray(value);
const safeClass = (value: unknown): value is string => typeof value==="string" && value.length<=160 &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_ .:()+-]*$/u.test(value);

function identifier(value:unknown,en:boolean) {
  if(!object(value))return undefined;
  if(value.kind==="registry_id" && typeof value.id==="string" && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(value.id))
    return {label:en?"Registry ID":"注册表 ID", value:value.id};
  if(value.kind==="repository_hint" && typeof value.owner==="string" && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(value.owner) &&
    typeof value.name==="string" && /^[a-z0-9_.-]{1,100}$/i.test(value.name) && value.name!=="." && value.name!=="..")
    return {label:en?"Repository hint":"仓库线索",value:value.owner+"/"+value.name};
}

export function NodeCandidateReview({evidence,lang}:{evidence:unknown;lang:UiLanguage}) {
  const en=lang==="en";
  const review=object(evidence)?evidence:undefined;
  const available=review?.state==="available" && review.source==="operator_local_manager_map" && Array.isArray(review.rows);
  const unavailable=en?"No usable node candidate evidence was returned.":"服务未返回可用的节点候选证据。";
  const reason=review?.state==="not_needed"
    ? (en?"No missing node classes were identified in the checked graph.":"已检查的图中未发现缺失的节点类型。")
    : review?.state==="not_configured"
      ? (en?"No local node-map snapshot is configured for this device. Nothing was downloaded.":"此设备没有配置本机节点映射快照。没有下载任何内容。")
      : review?.state==="unavailable"
        ? (en?"The local node-map snapshot could not be read or verified.":"无法读取或核实本机节点映射快照。")
        : review?.state==="not_checked" && review.reason==="loopback_device_required"
          ? (en?"Candidate lookup is available only for a local loopback device.":"此候选查询仅适用于本机回环设备。")
          : review?.state==="not_checked" && review.reason==="live_catalog_required"
            ? (en?"The live device node catalogue was unavailable. Missing nodes could not be confirmed.":"未取得当前设备的实时节点目录，无法确认缺失节点。")
            : review?.state==="not_checked"
              ? (en?"This graph did not have sufficient live validation evidence for a candidate lookup.":"当前图没有足够的实时校验证据，未查询候选。")
              : unavailable;
  const captured=available && typeof review.snapshotCapturedAt==="string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(review.snapshotCapturedAt)
    ? review.snapshotCapturedAt : undefined;
  const rows=available?(review.rows as unknown[]).slice(0,32).flatMap(row=>{
    if(!object(row) || !safeClass(row.classType))return [];
    const hints=Array.isArray(row.candidates)?row.candidates.slice(0,4).flatMap(candidate=>{
      const item=identifier(candidate,en);return item?[item]:[];
    }):[];
    return [{classType:row.classType, status:row.candidateStatus,hints, truncated:row.candidatesTruncated===true}];
  }):[];
  return (
    <section class="panel-section" aria-label={en?"Missing-node hints":"缺失节点线索"}>
      <strong>{en?"Missing-node hints":"缺失节点线索"}</strong>
      {!available?<p role="status">{reason}</p>:(
        <>
          <p class="muted">{en
            ?"Read-only hints from the operator's local map. They do not show that a package is installed, trusted, or compatible. Nothing was installed."
            :"这些仅是本机映射快照中的只读线索，不代表插件已安装、可信或兼容。没有执行任何安装。"}</p>
          {captured && <p class="muted">{en?"Snapshot captured (UTC):":"快照采集时间（UTC）："}{" "}<time dateTime={captured}>{captured}</time></p>}
          {(review.classListTruncated===true || review.mappingScanLimited===true || review.mappingPartial===true ||
            rows.length!==(review.rows as unknown[]).length) && (
            <p role="status">{en
              ?"The lookup was limited or the snapshot was incomplete. A missing match does not rule out other candidates."
              :"查询范围有限或快照不完整。未找到匹配不代表没有其他候选。"}</p>
          )}
          {!rows.length && <p class="muted">{en?"No usable candidate rows were returned.":"没有可显示的候选条目。"}</p>}
          <ul>
            {rows.map((row,index)=>{
              const note=row.status==="core_listed"
                ? (en?"The map lists this as a core node; the current device did not confirm it.":"快照列为核心节点；当前设备未确认可用。")
                : row.status==="no_usable_hint"
                  ? (en?"Listed in the map, but no usable hint was provided.":"快照有记录，但没有可用线索。")
                  : row.status==="unknown_scan_limited" || row.status==="unknown_snapshot_partial"
                    ? (en?"Lookup incomplete; availability is unknown.":"查询不完整，无法确认是否有候选。")
                    : row.status==="not_in_snapshot"
                      ? (en?"No match in this snapshot; this is not proof of absence.":"在这份快照中未匹配，不代表不存在。")
                      : (en?"No usable hint was returned.":"未返回可用线索。");
              return <li key={row.classType+":"+index}>
                <code>{row.classType}</code>{" "}
                {row.hints.length ? row.hints.map((hint,i)=><span key={i}>{i>0?" · ":""}{hint.label} <code>{hint.value}</code></span>) : <span>{note}</span>}
                {row.truncated && <span class="muted"> · {en?"more hints not shown":"仍有候选未显示"}</span>}
              </li>;
            })}
          </ul>
        </>
      )}
    </section>
  );
}
