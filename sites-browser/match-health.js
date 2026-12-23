// Network UI data never includes user names, room IDs, addresses or keys.
const states=new Set(['checking','good','weak','stalled']);
const bounded=(n,limit)=>Number.isFinite(n)&&n>=0 ? Math.min(limit,Math.round(n)) : null;

// Only this allowlist crosses to other lobby clients. Never forward a raw
// diagnostics object or a peer-provided role. Slots are transport addresses.
export function lobbyLinks(peers) {
  if(!Array.isArray(peers))return [];
  const seen=new Set(), list=[];
  for(const p of peers){
    if(!Number.isInteger(p?.slot) || p.slot<1 || p.slot>9 || seen.has(p.slot) ||
      !['Direct','Sites'].includes(p.peerRoute))continue;
    seen.add(p.slot);
    list.push({slot:p.slot,peerRoute:p.peerRoute,rttMs:bounded(p.rttMs,9999),
      health:states.has(p.health)?p.health:'checking'});
  }
  return list;
}

export function connectionCheck(links,expected) {
  if(!expected)return 'waiting';
  if(links.some(p=>p.health==='stalled'))return 'stalled';
  if(links.some(p=>p.health==='weak'))return 'weak';
  if(links.length<expected || links.some(p=>p.health!=='good' || !Number.isFinite(p.rttMs)))return 'checking';
  return 'good';
}

// Guest input counters cover this connection and match. p95Ms uses only
// the most recent ten seconds of acknowledged input. An empty window is
// distinct from a zero-delay sample, particularly during a stalled route.
const validCount=n=>Number.isSafeInteger(n) && n>=0 && n<=10_000_000;
function reading(data) {
  if(!data)return;
  const {p95Ms,stalls,late,overflow,routeChanges}=data;
  if((p95Ms!==null && (!validCount(p95Ms) || p95Ms>3000)) ||
     ![stalls,late,overflow,routeChanges].every(validCount))return;
  return {p95Ms,stalls,late,overflow,routeChanges};
}

export function inputSummary(info,report) {
  if(!report?.routes?.length)return;
  let stalls=0,late=0,overflow=0;
  for(const r of report.routes){
    stalls+=r.stalls;
    late+=r.late;
    overflow+=r.overflow;
  }
  return reading({p95Ms:info?.inputP95Ms??null,stalls,late,overflow,routeChanges:report.routeChanges});
}

// One gate per admitted guest in the simulation Worker. A guest cannot
// choose its own slot or the recipient. Withdrawal must pass immediately,
// even when measurements are throttled. Never forward arbitrary objects.
export function inputGate(slot,forward) {
  let next=0,lastMatch;
  function withdraw(){
    if(lastMatch!==undefined)forward({type:'inputHealth',slot,match:lastMatch,clear:true});
    lastMatch=undefined;
  }
  function submit(packet,match,now){
    if(!Number.isSafeInteger(match) || match<=0 || match!==packet.match)return;
    if(packet.clear===true)return withdraw();
    if(now<next)return;
    const sample=reading(packet);
    if(!sample)return;
    next=now+1200;
    lastMatch=match;
    forward({type:'inputHealth',slot,match,...sample});
  }
  return {submit,withdraw};
}

// Keep fixed-size millisecond histograms. These describe the sampled
// round trip to the host, not the input ACK measured on the guest.
const directMetrics=['directAttempts','directDrops','directReconnects','directValidationFailures',
  'directSetupMs','directVerifyMs'];
function newLink(){
  return {bins:new Uint32Array(1001),samples:0,direct:0,relay:0,weak:0,stalls:0,changes:0,
    peakUpload:0,previous:null,absent:false,returns:0};
}
function percentile(p){
  if(!p.samples)return null;
  let left=Math.ceil(p.samples*.95);
  for(let i=0;i<p.bins.length;i++)if((left-=p.bins[i])<=0)return i;
  return null;
}

export function hostMonitor() {
  const history=new Map();
  const guestInputs=new Map();
  const stale=(sample,now)=>now-sample.at>=6500;
  function prune(now,active){
    for(const [slot,sample] of guestInputs)
      if((active && !active.has(slot)) || stale(sample,now))guestInputs.delete(slot);
  }
  function guestInput(slot,now){
    const sample=guestInputs.get(slot);
    if(!sample)return;
    const ageMs=Math.max(0,Math.round(now-sample.at));
    if(stale(sample,now)){guestInputs.delete(slot);return}
    return {...sample.reading,ageMs};
  }
  function receive(packet,now){
    const slot=packet.slot;
    if(!Number.isInteger(slot) || slot<1 || slot>9)return;
    if(packet.clear===true){guestInputs.delete(slot);return}
    const values=reading(packet);
    if(values)guestInputs.set(slot,{at:now,reading:values});
  }

  let samples=0,first,last,minHz=null,peakStep=0,totalUpload=0,peakUpload=0,warning='',busy=0,slow=0;
  function sample(info,state,gap,now) {
    if(!state || state.status!=='playing' || !info)return '';
    if(last!==undefined && now-last<750)return warning;
    if(last!==undefined && now-last>2500)busy=slow=0;
    first??=now;
    last=now;
    const upload=bounded(info.uploadBps,1e9)??0;
    samples++;
    totalUpload+=upload;
    peakUpload=Math.max(peakUpload,upload);
    const {serverHz:hz,stepP99Ms:cost}=state;
    if(hz>0 && Number.isFinite(hz))minHz=Math.min(minHz??hz,hz);
    if(Number.isFinite(cost))peakStep=Math.max(peakStep,cost);
    busy=(hz>0 && hz<55) || cost>1000/60 || gap>400 ? busy+1 : 0;
    const links=info.peers??(info.peerRoute?[{...info,slot:1}]:[]);
    const active=new Set();
    for(const peer of links){
      const id=peer.slot;
      if(!Number.isInteger(id)||id<1||id>9)continue;
      active.add(id);
      if(!history.has(id))history.set(id,newLink());
      const p=history.get(id);
      if(p.absent){p.returns++;p.absent=false}
      const jitter=bounded(peer.jitterMs,9999);
      if(jitter!==null)p.peakJitterMs=Math.max(p.peakJitterMs??0,jitter);
      // These are host-observed counts, available without guest sharing.
      // Export neither selected candidate details nor identifying fields.
      for(const field of directMetrics)
        if(validCount(peer[field]))p[field]=peer[field];
      const rtt=bounded(peer.rttMs,1000);
      if(rtt!==null){p.bins[rtt]++;p.samples++}
      if(peer.peerRoute==='Direct')p.direct++;
      if(peer.peerRoute==='Sites')p.relay++;
      if(p.previous && p.previous!==peer.peerRoute)p.changes++;
      p.previous=peer.peerRoute;
      if(peer.health==='weak')p.weak++;
      if(peer.health==='stalled')p.stalls++;
      p.peakUpload=Math.max(p.peakUpload,bounded(peer.uploadBps,1e9)??0);
    }
    for(const [id,p] of history)if(!active.has(id))p.absent=true;
    prune(now,active);
    slow=links.some(p=>p.health==='stalled'||p.health==='weak')?slow+1:0;
    warning=busy>=3?'host':slow>=3?'link':'';
    return warning;
  }
  function report(now=performance.now()) {
    prune(now);
    return {version:1,samples,elapsedSeconds:samples?Math.round((last-first)/1000):0,
      minServerHz:minHz,worstStepP99Ms:peakStep,
      meanUploadBytesPerSec:samples?Math.round(totalUpload/samples):0,peakUploadBytesPerSec:peakUpload,
      peers:[...history].sort(([a],[b])=>a-b).map(([slot,p])=>({
        slot,directSamples:p.direct,relaySamples:p.relay,routeChanges:p.changes,
        observedReturns:p.returns,weakSamples:p.weak,stalledSamples:p.stalls,
        rttP95MsCappedAt1000:percentile(p),peakUploadBytesPerSec:p.peakUpload,
        ...(p.peakJitterMs!==undefined && {peakJitterMs:p.peakJitterMs}),
        ...Object.fromEntries(directMetrics.filter(key=>p[key]!==undefined).map(key=>[key,p[key]])),
        ...(guestInputs.has(slot) && {guestInput:guestInput(slot,now)}),
      }))};
  }
  return {sample,report,receive,guestInput,get warning(){return warning},get sampled(){return samples>0}};
}
