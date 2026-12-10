import {mediaMime} from '../scoped/engine/transport.js';

type LegacyMedia = {offset:0;total:number;filename:string;mime:string;data:string};

/** A legacy coordinator supplies no validator for archived media ranges. Only
 * a single complete response may become a canonical asset, regardless of any
 * short-lived cache an individual coordinator implementation happens to use. */
export function wholeLegacyMedia(response:Record<string,unknown>, limit:number):
  {kind:'complete';media:LegacyMedia}|{kind:'too_large';total:number;mime:string}|{kind:'invalid'} {
  const {offset,total,mime,filename,data,nextOffset}=response;
  if(offset!==0||typeof total!=='number'||!Number.isSafeInteger(total)||total<=0||
    typeof filename!=='string'||typeof mime!=='string'||mime==='application/octet-stream'||mediaMime(filename)!==mime)
    return {kind:'invalid'};
  if(total>limit)return {kind:'too_large',total,mime};
  if(nextOffset!==undefined||typeof data!=='string'||data.length!==Math.ceil(total/3)*4)
    return {kind:'invalid'};
  // Only bounded complete data reaches the decoder. Reject lossy Node base64
  // coercion, including ignored characters and malformed padding.
  const decoded=Buffer.from(data,'base64');
  if(decoded.length!==total||decoded.toString('base64')!==data)return {kind:'invalid'};
  return {kind:'complete',media:{offset,total,filename,mime,data}};
}
