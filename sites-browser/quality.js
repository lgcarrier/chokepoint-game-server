// These are two distinct measurements. Reliable gameplay packets can be
// coalesced, so a gap in their sequence numbers is never evidence of loss.
const windowMs=30_000;
export class ExchangeWindow {
  entries=[];
  record(now,failed) {
    this.entries.push([now,Number(failed)]);
    this.prune(now);
  }
  prune(now) {
    while (this.entries.length && (this.entries[0][0]<=now-windowMs || this.entries.length>2048))
      this.entries.shift();
  }
  read(now) {
    this.prune(now);
    return {recentRequests:this.entries.length,
      recentFailures:this.entries.reduce((sum,entry)=>sum+entry[1],0)};
  }
}

// Keep relay cost separate from the end-to-end command ACK. A queued
// input may be replaced by a newer pose before it leaves the browser.
// Record the first waiting sample per dispatch, not retransmissions.
export class RelayTiming {
  constructor(){this.reset()}
  reset(){
    this.values=[];
    this.http=this.last=this.spread=undefined;
  }
  record(now,queued,meter){
    const {httpMs,serviceMs}=meter;
    if(!Number.isFinite(httpMs) || httpMs<0 || httpMs>10000)return;
    if(this.last===undefined || now-this.last>2500){
      this.http=httpMs;
      this.spread=0;
    }else{
      this.spread+=(Math.abs(this.http-httpMs)-this.spread)/6;
      this.http+=(httpMs-this.http)/5;
    }
    this.last=now;
    const valid=n=>Number.isFinite(n)&&n>=0&&n<=10000?Math.round(n):undefined;
    this.values.push([now,valid(queued),valid(httpMs),valid(serviceMs)]);
    if(this.values.length>512)this.values.shift();
  }
  read(now){
    while(this.values.length && this.values[0][0]<=now-10000)this.values.shift();
    if(!this.values.length)return;
    const p95=i=>{
      const a=this.values.map(v=>v[i]).filter(Number.isFinite).sort((a,b)=>a-b);
      return a[Math.ceil(a.length*.95)-1];
    };
    return {samples:this.values.length,queueP95Ms:p95(1),httpP95Ms:p95(2),serviceP95Ms:p95(3)};
  }
  // Measure completed HTTP exchanges instead of inferring capacity from
  // round-trip gameplay ACKs (these also include the host's simulation tick).
  // Four simultaneous requests remain a hard limit in Channel.poll. At
  // steady state keep one action slot on fast links and some jitter margin
  // on slow links. Spectators and absent players never accelerate.
  cadence(precise,moving,now){
    if(this.last===undefined || now-this.last>2500)return precise?30:moving?35:72;
    const budget=Math.ceil((this.http+Math.min(40,this.spread*1.5))/3.8);
    return Math.min(72,Math.max(precise?30:moving?37:50,budget));
  }
}

// A separate unordered, unreliable channel carries only numbered echo
// challenges. It has no admission, gameplay, or simulation timing authority.
export class Pulse {
  constructor(channel) {
    this.channel=channel;
    this.pending=new Map();
    this.window=new ExchangeWindow();
    this.id=0;
    this.next=0;
    this.echoAt=-Infinity;
    channel.onmessage=({data})=>this.receive(data,performance.now());
  }
  receive(data,now) {
    if (typeof data!=='string' || !/^[?!][1-9]\d{0,8}$/.test(data)) return;
    const n=Number(data.slice(1));
    if (data[0]==='?') {
      if (now-this.echoAt<200) return;
      this.echoAt=now;
      this.send('!'+n);
    } else if (this.pending.has(n)) {
      const sent=this.pending.get(n);
      this.pending.delete(n);
      if (now-sent<4000) this.window.record(now,now-sent>=2000);
    }
  }
  send(data) {
    if (this.channel.readyState!=='open' || this.channel.bufferedAmount>128) return false;
    try {this.channel.send(data);return true} catch {return false}
  }
  tick(now) {
    if (globalThis.document?.hidden) {this.pending.clear();return}
    for(const [id,sent] of this.pending) if (now-sent>=2000) {
      this.pending.delete(id);
      // Discard a local suspension rather than blame the peer.
      if (now-sent<4000) this.window.record(now,true);
    }
    if (now<this.next) return;
    this.next=now+1000;
    if(this.send('?'+(++this.id))) this.pending.set(this.id,now);
  }
  report(now) {
    const {recentRequests, recentFailures}=this.window.read(now);
    return {probes:recentRequests,missedProbes:recentFailures};
  }
}

// A cumulative input ACK measures from sampling through simulation and
// snapshot delivery. This includes the wait for the next simulation tick.
const stallMs=1000,expiryMs=3000;
function newRoute(route) {
  return {route,sent:0,acked:0,late:0,overflow:0,stalls:0,bins:new Uint32Array(expiryMs+1)};
}
function latency(link,fraction) {
  if(!link.acked)return null;
  let need=Math.ceil(link.acked*fraction);
  for(let ms=0;ms<link.bins.length;ms++)if((need-=link.bins[ms])<=0)return ms;
}
export class InputClock {
  constructor(){this.reset()}
  reset(){
    this.samples=[];
    this.pending=[];
    this.routes=new Map();
    this.changes=0;
    this.previous=this.first=this.waitingSince=undefined;
    this.stalled=false;
  }
  // Count one stall per continuous gap in ACK progress with outstanding
  // commands. Delayed ACKs do not disappear silently from the report.
  expire(now) {
    const oldest=this.pending[0];
    if(!oldest)return;
    if(!this.stalled && now-this.waitingSince>=stallMs){
      if(oldest.link)oldest.link.stalls++;
      this.stalled=true;
    }
    while(this.pending.length && now-this.pending[0].now>expiryMs){
      const item=this.pending.shift();
      if(item.link)item.link.late++;
    }
  }
  record(seq,now,route) {
    this.expire(now);
    // Attribute the entire delay (including fallback) to the route at
    // sampling time. Never infer packet loss from a cumulative ACK.
    let link;
    if(route==='Direct' || route==='Sites'){
      if(!this.routes.has(route))this.routes.set(route,newRoute(route));
      link=this.routes.get(route);
      link.sent++;
      this.first??=now;
      if(this.previous && this.previous!==route)this.changes++;
      this.previous=route;
    }
    if(!this.pending.length){
      this.waitingSince=now;
      this.stalled=false;
    }
    this.pending.push({seq,now,link});
    // Three seconds at 60 Hz plus room for bursts from the frame pump.
    if(this.pending.length>240){
      const item=this.pending.shift();
      if(item.link)item.link.overflow++;
    }
  }
  acknowledge(seq,now) {
    this.expire(now);
    if(!this.pending.length || !(this.pending[0].seq<=seq))return;
    this.waitingSince=now;
    this.stalled=false;
    while(this.pending.length && this.pending[0].seq<=seq) {
      const item=this.pending.shift(),ms=now-item.now;
      this.samples.push({time:now,ms});
      if(item.link){
        item.link.acked++;
        item.link.bins[Math.round(ms)]++;
      }
    }
    if(this.samples.length>600) this.samples.splice(0,this.samples.length-600);
  }
  read(now) {
    this.expire(now);
    const values=this.samples.filter(x=>now-x.time<10000).map(x=>x.ms).sort((a,b)=>a-b);
    const percentile=p=>values.length?Math.round(values[Math.ceil(p*values.length)-1]):undefined;
    return {inputMedianMs:percentile(.5),inputP95Ms:percentile(.95)};
  }
  report(now) {
    this.expire(now);
    const routes=[];
    for(const link of this.routes.values()){
      const {route,sent,acked,late,overflow,stalls}=link;
      routes.push({route,sent,acked,late,pending:sent-acked-late-overflow,overflow,stalls,
        ackP50Ms:latency(link,.5),ackP95Ms:latency(link,.95)});
    }
    return {version:1,elapsedSeconds:Math.round((now-(this.first??now))/1000),
      routeChanges:this.changes,stallMs,expiryMs,routes};
  }
}

// Count outbound application bytes only. The fixed window measures demand
// on the host even if no measurements were requested for several seconds.
export class UploadWindow {
  entries=[];
  total=0;
  record(now,bytes) {
    if (!Number.isFinite(bytes) || bytes<=0) return;
    this.prune(now);
    this.entries.push([now,bytes]);
    this.total+=bytes;
  }
  prune(now) {
    while(this.entries.length && this.entries[0][0]<=now-2000)
      this.total-=this.entries.shift()[1];
  }
  read(now) {
    this.prune(now);
    return Math.round(this.total/2);
  }
}

export function linkHealth(link) {
  if (link.lastSeenMs>1500) return 'stalled';
  if (!Number.isFinite(link.rttMs)) return 'checking';
  const direct=link.peerRoute==='Direct';
  const trials=direct ? link.probes : link.recentRequests;
  const failed=direct ? link.missedProbes : link.recentFailures;
  if(link.rttMs>180 || link.jitterMs>70 || (trials>=5 && failed/trials>.05)) return 'weak';
  return 'good';
}
