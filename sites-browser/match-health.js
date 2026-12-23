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

// Keep fixed-size millisecond histograms. These describe the sampled
// round trip to the host, not the input ACK measured on the guest.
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
    slow=links.some(p=>p.health==='stalled'||p.health==='weak')?slow+1:0;
    warning=busy>=3?'host':slow>=3?'link':'';
    return warning;
  }
  function report() {
    return {version:1,samples,elapsedSeconds:samples?Math.round((last-first)/1000):0,
      minServerHz:minHz,worstStepP99Ms:peakStep,
      meanUploadBytesPerSec:samples?Math.round(totalUpload/samples):0,peakUploadBytesPerSec:peakUpload,
      peers:[...history].sort(([a],[b])=>a-b).map(([slot,p])=>({
        slot,directSamples:p.direct,relaySamples:p.relay,routeChanges:p.changes,
        observedReturns:p.returns,weakSamples:p.weak,stalledSamples:p.stalls,
        rttP95MsCappedAt1000:percentile(p),peakUploadBytesPerSec:p.peakUpload,
      }))};
  }
  return {sample,report,get warning(){return warning},get sampled(){return samples>0}};
}
