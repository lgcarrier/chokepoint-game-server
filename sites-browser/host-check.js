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

// Advisory only. Require two different volunteers and enough upload for
// the requested room. Penalize variation and the estimated time to send
// one 20 Hz snapshot batch. Keep the current host in a close comparison.
export function recommendHost(rows,requiredKbps) {
  if(!Array.isArray(rows) || !Number.isFinite(requiredKbps) || requiredKbps<=0)return null;
  const slots=new Set();
  let best,host;
  for(const row of rows) {
    const p=reading(row?.slot,row);
    if(!p || slots.has(p.slot))continue;
    slots.add(p.slot);
    if(p.kbps<requiredKbps)continue;
    const score=p.rtt+2*p.jitter+50*requiredKbps/p.kbps;
    if(p.slot===0)host=score;
    if(!best || score<best.score || score===best.score && p.slot<best.slot)best={slot:p.slot,score};
  }
  if(slots.size<2 || !best)return null;
  return host!==undefined && host<=best.score+15 ? 0 : best.slot;
}
