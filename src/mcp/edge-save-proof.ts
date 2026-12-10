import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';

const ttlMs=5*60_000;
const proofPattern=/^(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/;
export const isEdgeSaveProof=(value:unknown):value is string=>
  typeof value==='string'&&value.length===143&&proofPattern.test(value);

type ProofIntent={
  contextId:string; endpoint:string; epoch:number; lifetime:AbortSignal;
  sourceWorkflowId:string; expectedSourceUpdatedAt:string;
  targetNodeId:string; inputName:string; sourceNodeId:string; sourceSlot:number;
  expectedConnectionRevision:string;
};
type AuthenticatedProof={expires:number;evidence:string};
type Graph=Record<string,{class_type?:unknown}>;

const sameDigest=(a:string,b:string)=>timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));

export function edgeSaveProofs() {
  const key=randomBytes(32);
  const selections=new WeakMap<AbortSignal,Buffer>();
  function selectionKey(lifetime:AbortSignal) {
    let secret=selections.get(lifetime);
    if(!secret){secret=randomBytes(32);selections.set(lifetime,secret);}
    return secret;
  }
  const signature=(intent:ProofIntent,expires:number,evidence:string)=>createHmac('sha256',selectionKey(intent.lifetime))
    .update(JSON.stringify(['reviewed-edge-save/v2',intent.contextId,intent.endpoint,intent.epoch,
      intent.sourceWorkflowId,intent.expectedSourceUpdatedAt,intent.targetNodeId,intent.inputName,
      intent.sourceNodeId,intent.sourceSlot,intent.expectedConnectionRevision,expires,evidence]))
    .digest('hex');

  function evidence(graph:Graph,catalog:Record<string,unknown>,assessment:unknown) {
    const h=createHmac('sha256',key).update('reviewed-edge-evidence/v1\0').update(JSON.stringify([graph,assessment]));
    // The device response and graph are already bounded. Bind only declarations
    // for exactly the classes the proposed graph uses (including other branches).
    // A changed declaration must be reviewed; unrelated installed nodes do not
    // stale this evidence unless it changes the preceding connection revision.
    const classes=[...new Set(Object.values(graph).flatMap(n=>typeof n.class_type==='string'?[n.class_type]:[]))].sort();
    for(const cls of classes)h.update('\0').update(JSON.stringify([cls,Object.hasOwn(catalog,cls)?catalog[cls]:null]));
    return h.digest('hex');
  }
  function issue(intent:ProofIntent,evidence:string,now=Date.now()) {
    const expires=now+ttlMs;
    return {proof:`${expires}.${evidence}.${signature(intent,expires,evidence)}`,expiresAt:new Date(expires).toISOString()};
  }
  function authenticate(token:string,intent:ProofIntent,now=Date.now()):AuthenticatedProof|undefined {
    if(intent.lifetime.aborted||!isEdgeSaveProof(token))return;
    const [,stamp,evidence,mac]=proofPattern.exec(token)!;
    const expires=Number(stamp);
    if(expires<=now||expires>now+ttlMs||!sameDigest(mac,signature(intent,expires,evidence)))return;
    return {expires,evidence};
  }
  return {issue,authenticate,evidence,matches:(proof:AuthenticatedProof,digest:string)=>sameDigest(proof.evidence,digest)};
}
