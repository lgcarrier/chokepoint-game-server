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
export class InputClock {
  samples=[];
  pending=[];
  reset(){this.samples=[];this.pending=[]}
  record(seq,now) {
    this.pending.push({seq,now});
    if (this.pending.length>180) this.pending.shift();
  }
  acknowledge(seq,now) {
    while(this.pending.length && this.pending[0].seq<=seq) {
      const item=this.pending.shift();
      if (now-item.now<=3000) this.samples.push({time:now,ms:now-item.now});
    }
    if (this.samples.length>600) this.samples.splice(0,this.samples.length-600);
  }
  read(now) {
    const values=this.samples.filter(x=>now-x.time<10000).map(x=>x.ms).sort((a,b)=>a-b);
    const percentile=p=>values.length?Math.round(values[Math.ceil(p*values.length)-1]):undefined;
    return {inputMedianMs:percentile(.5),inputP95Ms:percentile(.95)};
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
