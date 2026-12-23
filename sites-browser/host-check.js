// One explicit, synthetic, same-origin check. Measured upload includes the
// whole POST round trip; it is a conservative indication, not an ISP speed.
export async function measureHost({request=fetch,now=()=>performance.now(),timeout=8000}={}) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeout);
  async function probe(body) {
    const start=now();
    const response=await request('/host-check',{
      method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',
      referrerPolicy:'no-referrer',cache:'no-store',signal:controller.signal,
      headers:{'Content-Type':'application/octet-stream'},body,
    });
    if(response.status!==204)throw Error('Host check unavailable');
    return Math.max(1,now()-start);
  }
  try {
    const empty=new Uint8Array(0);
    await probe(empty); // Exclude opening a new connection from RTT.
    const times=[await probe(empty),await probe(empty),await probe(empty)].sort((a,b)=>a-b);
    const bytes=new Uint8Array(128*1024);
    // Web Crypto accepts up to 64 KiB per call.
    crypto.getRandomValues(bytes.subarray(0,65536));
    crypto.getRandomValues(bytes.subarray(65536));
    const elapsed=await probe(bytes);
    return {rtt:Math.round(times[1]),jitter:Math.round(times[2]-times[0]),
      kbps:Math.round(bytes.byteLength*8/elapsed)};
  } finally { clearTimeout(timer); }
}

// Admission chooses the slot. Whitelist only the three bounded, rounded
// measurements, even if a peer included a name, slot or other metadata.
function reading(slot,data) {
  if(!Number.isInteger(slot) || slot<0 || slot>9 || !data)return;
  const {rtt,jitter,kbps}=data;
  if(![rtt,jitter,kbps].every(Number.isFinite) || rtt<0 || rtt>10000 ||
     jitter<0 || jitter>10000 || kbps<1 || kbps>1048576)return;
  return {slot,rtt:Math.round(rtt),jitter:Math.round(jitter),kbps:Math.round(kbps)};
}

export function hostChecks(report) {
  const results=new Map();
  function publish() {
    report([...results.values()].map(p=>p.row).sort((a,b)=>a.slot-b.slot));
  }
  return {
    submit(slot,data,now) {
      const row=reading(slot,data);
      const previous=results.get(slot);
      if(!row || previous && now-previous.at<10000)return;
      results.set(slot,{row,at:now});
      publish();
    },
    forget(slot) { if(results.delete(slot))publish(); },
    clear() { if(results.size){results.clear();publish()} },
    expire(now) {
      const prior=results.size;
      for(const [slot,p] of results)if(now-p.at>=120000)results.delete(slot);
      if(prior!==results.size)publish();
    },
  };
}

// Host-local observations only. The current host knows its own paths to
// guests, never the links between two guests. Count one vote per connected
// slot, excluding the spectator, stale measurements and forced relay paths.
export function hostRoutes(){
  const history=new Map();
  return {
    clear(){history.clear()},
    sample(players,peers,enabled,now){
      const active=new Set(players.filter(p=>p.connected && p.slot>0 && p.slot<=9).map(p=>p.slot));
      const total=active.size,direct=[];
      let relay=0,locked=0,measured=0;
      for(const slot of history.keys())if(!active.has(slot))history.delete(slot);
      for(const slot of active){
        const link=peers?.find(p=>p.slot===slot);
        if(!enabled || link?.directStatus==='off'){
          history.delete(slot);
          locked++;
          continue;
        }
        if(!link || !Number.isFinite(link.rttMs) || link.lastSeenMs>1500 ||
          !['Direct','Sites'].includes(link.peerRoute)){
          history.delete(slot);
          continue;
        }
        // Lobby polls over Sites are intentionally slower. Only a healthy
        // Direct path can earn the stability credit. An initial negotiation
        // should not immediately count as a relay-dependent guest.
        const signal=link.peerRoute==='Sites'?'relay':
          link.health==='good' && link.rttMs<=150 && link.jitterMs<=40?'direct':'weak';
        let h=history.get(slot);
        if(!h || now-h.time>2500){
          h={time:-Infinity,signals:[]};
          history.set(slot,h);
        }
        if(now-h.time>=900){
          h.time=now;
          h.signals.push(signal);
          if(h.signals.length>12)h.signals.shift();
        }
        if(h.signals.length<(signal==='relay'?6:4))continue;
        measured++;
        const matches=h.signals.filter(value=>value===signal).length;
        if(matches<h.signals.length*.8)continue;
        if(signal==='direct')direct.push(slot);
        if(signal==='relay')relay++;
      }
      const state=!enabled || (total && locked===total)?'sites-only':
        !measured?'checking':direct.length>total/2?'direct':relay>total/2?'relay':'mixed';
      return {state,direct,relay,total};
    },
  };
}

// All recommendations require sufficient tested upload. Delay, variation
// and the estimated cost of one 20 Hz upload determine the baseline.
export function recommendHost(rows,requiredKbps,routes) {
  if(!Array.isArray(rows) || !Number.isFinite(requiredKbps) || requiredKbps<=0)return null;
  const slots=new Set(),qualified=[];
  for(const row of rows) {
    const p=reading(row?.slot,row);
    if(!p || slots.has(p.slot))continue;
    slots.add(p.slot);
    if(p.kbps<requiredKbps)continue;
    qualified.push({slot:p.slot,score:p.rtt+2*p.jitter+50*requiredKbps/p.kbps});
  }
  if(slots.size<2 || !qualified.length || (routes && !slots.has(0)))return null;
  qualified.sort((a,b)=>a.score-b.score || a.slot-b.slot);
  const best=qualified[0],host=qualified.find(p=>p.slot===0);
  // Keep a fully working room. With a Direct majority, allow one update
  // period of margin before asking everyone to join a different host.
  if(host && routes?.state==='direct' && (routes.direct.length===routes.total ||
     host.score<=best.score+50))return 0;
  // When most players rely on relay, prefer testing a competitive volunteer
  // with a proven path to this host. Other paths still need a new lobby.
  if(routes?.state==='relay'){
    const alt=qualified.find(p=>routes.direct.includes(p.slot));
    if(alt && alt.score<=best.score+15)return alt.slot;
  }
  return host && host.score<=best.score+15 ? 0 : best.slot;
}
