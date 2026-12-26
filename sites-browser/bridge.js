// One match per host tab. Only this adapter knows how the private Sites
// mailbox works. The game and renderer continue to speak the Phase 7 protocol.
import {ExchangeWindow, InputClock, RelayTiming, UploadWindow, linkHealth} from './quality.js';
import {openDirect,serveDirect,retainCandidate} from './direct.js';
import {HostRelay} from './relay-batch.js';
import {packStates,unpackStates} from './codec.js';

const encode=new TextEncoder(),decode=new TextDecoder();
function b64(bytes) {
  let s='';
  for (let i=0;i<bytes.length;i+=4096) s+=String.fromCharCode(...bytes.subarray(i,i+4096));
  return btoa(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
const un64=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const secret=()=>b64(crypto.getRandomValues(new Uint8Array(32)));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function api(body,keepalive=false,meter,upload){
  const payload=JSON.stringify(body);
  if(meter){
    meter.relayRequests++;
    meter.relayBytes+=payload.length;
    meter.relayUploaded=(meter.relayUploaded??0)+payload.length;
    upload?.record(performance.now(),payload.length);
  }
  const start=performance.now();
  const response=await fetch('/wire',{method:'POST',headers:{'Content-Type':'application/json'},
    body:payload,cache:'no-store',priority:'high',credentials:'same-origin',redirect:'error',
    signal:AbortSignal.timeout(6000),keepalive});
  const raw=await response.text();
  if(meter){
    meter.relayBytes+=raw.length;
    meter.httpMs=performance.now()-start;
    const duration=response.headers?.get?.('server-timing')?.match(/(?:^|,\s*)relay;dur=(\d{1,5})(?:,|$)/);
    meter.serviceMs=duration?Number(duration[1]):undefined;
  }
  if(!response.ok)throw Object.assign(Error('Room transport'),{status:response.status});
  return JSON.parse(raw);
}
async function register(info){
  for (let n=0;;n++){
    try{return await api(info)} catch(e){
      if(n>=3 || e.status===403 || e.status===400) throw e;
      await sleep(400*(n+1));
    }
  }
}

// A fourth field on admission tuples lets older clients retain the original
// JSON format. Only gameplay batches can be compressed, never credentials,
// SDP, lobby or other control packets. Bound expansion even after decryption.
const COMPACT=1, DEFLATE=2, RTC=4, PULSE=8, BINARY=16, TRICKLE=32, ROWS=64, VERIFY=128;
const capabilities=allowDirect=>COMPACT | ROWS |
  (globalThis.CompressionStream && globalThis.DecompressionStream ? DEFLATE : 0) |
  (allowDirect ? RTC|PULSE|BINARY|TRICKLE|VERIFY : 0);

// A negotiated Direct frame carries precisely the same encrypted payload
// as the relay, without a base64 conversion at either end. Preserve the
// full safe-integer range of the two sequence numbers. Sites and older
// Direct peers continue to use the JSON envelope.
const headerSize=17;
function directFrame(seq,ack,data,ping) {
  const bytes=new Uint8Array(headerSize+data.length);
  const header=new DataView(bytes.buffer);
  header.setFloat64(0,seq);
  header.setFloat64(8,ack);
  bytes[16]=Number(ping);
  if(data.length)bytes.set(data,headerSize);
  return bytes.buffer;
}
function readDirect(value,binary) {
  if(typeof value==='string'){
    if(value.length>65000)return;
    const msg=JSON.parse(value);
    if(typeof msg?.data==='string')return msg;
  }else if(binary && value instanceof ArrayBuffer &&
      value.byteLength>=headerSize && value.byteLength<=65000){
    const header=new DataView(value);
    if(header.getUint8(16)>1)return;
    return {seq:header.getFloat64(0),ack:header.getFloat64(8),ping:!!header.getUint8(16),
      data:value.byteLength===headerSize?'':new Uint8Array(value,headerSize)};
  }
}
// The numbered mailbox is explicit even for slot 1. Legacy two-person
// games keep their unnumbered guest channel. The application role is
// always guest, distinct from the per-seat wire key.
const validSlot=value=>Number.isInteger(value) && value>=1 && value<=9;
function playerKey(slot){
  if(slot===undefined)return 'guest';
  if(!validSlot(slot))throw RangeError('Invalid player slot');
  return 'guest'+slot;
}
const admission=new Set(['join','watch','resume','welcome']);
const compressible=new Set(['state','cues','input','pong']);
const batchLimit=45_000;
async function transform(bytes,stream){
  // Feed the typed array directly. Drain concurrently for backpressure,
  // without constructing and copying a Blob on each recipient's frame.
  const writer=stream.writable.getWriter();
  const [,output]=await Promise.all([
    writer.write(bytes).then(()=>writer.close()),drain(stream.readable.getReader()),
  ]);
  return output;
}
async function drain(reader){
  let size=0;
  const chunks=[];
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.length;
    if(size>batchLimit){await reader.cancel();throw Error('Batch too large')}
    chunks.push(value);
  }
  if(chunks.length===1)return chunks[0];
  const output=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks){output.set(chunk,offset);offset+=chunk.length}
  return output;
}

function packetSize(packet){return encode.encode(JSON.stringify(packet)).length+92}
const transaction=input=>input.buy || input.refund || input.radio || input.weapon || input.drop;
function sameHold(a,b){
  if(!a||!b||transaction(a)||Object.keys(a).length!==Object.keys(b).length)return false;
  // A single later aim sample can supersede an earlier one while tracking.
  // Keep fire, press/release transitions and inventory actions in order.
  return Object.keys(a).every(key=>a[key]===b[key] ||
    (!a.fire && (key==='yaw'||key==='pitch')));
}

// Expedite edges even when the next regular poll is still in the future.
// A held trigger with changing aim is still a continuous input.
const buttons=['fire','jump','crouch','reload','secondary','ads','grenade','interact','walk','forward','right'];
function changed(previous,current) {
  return !!transaction(current) ||
    buttons.some(key=>(current[key]||false)!==(previous?.[key]||false));
}

// A separate Worker handles HTTP, compression and packet protection while
// the main thread is drawing the game. It owns no seats or input authority.
// One per link, and at most four outstanding exchanges on each link.
class RelayIO {
  constructor(info,side,disabled) {
    const worker=this.worker=new Worker('/local/relay-worker.js',{type:'module',name:'Frimas network'});
    this.jobs=new Map();
    this.serial=0;
    worker.onerror=event=>{
      event.preventDefault();
      disabled();
      this.close();
    };
    worker.onmessage=({data})=>{
      const job=this.jobs.get(data.id);
      if(!job)return;
      this.jobs.delete(data.id);
      clearTimeout(job.timer);
      job.stats.relayBytes+=data.bytes;
      job.stats.relayUploaded+=data.uploaded??0;
      job.upload.record(performance.now(),data.uploaded);
      if(data.failed)job.reject(Object.assign(Error('Relay exchange'),{status:data.status}));
      else job.resolve(data);
    };
    worker.postMessage({info,side});
  }
  run(body,list,features,stats,upload) {
    const id=++this.serial;
    stats.relayRequests++;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.jobs.delete(id);
        reject(Error('Relay timeout'));
      },7000);
      this.jobs.set(id,{timer,stats,upload,resolve,reject});
      this.worker.postMessage({id,body,list,features});
    });
  }
  close(){
    this.worker.terminate();
    for(const job of this.jobs.values()){
      clearTimeout(job.timer);
      job.reject(Error('Relay closed'));
    }
    this.jobs.clear();
  }
}

// Each direction overwrites only its own latest batch. Acknowledgements
// travel with the next batch. Nonce and channel metadata bind ciphertext to
// one direction. The temporary D1 rows hold no plaintext gameplay packets.
export class Channel {
  constructor({role,room,key,invite,allowDirect=true,rtc},side,onpacket,onlost){
    this.meta={role,room,key}; this.invite=invite;
    this.numbered=/^guest[1-9]$/.test(role);
    this.side=side; this.host=side==='host'; this.onpacket=onpacket; this.onlost=onlost;
    this.lastSeen=this.lastSuccess=this.lastLease=performance.now();
    this.seq=Date.now()*1000;this.read=0;this.pending=[];this.count=0;this.next=0;
    this.rtc=allowDirect && (rtc ?? (globalThis.RTCPeerConnection && openDirect));
    this.features=0;this.generation=0;this.attempts=0;this.directAttempts=0;
    this.nextRefresh=this.nextFastRefresh=0;
    this.leaseRetryAt=0;
    this.exchanges=new ExchangeWindow();
    this.timing=new RelayTiming();
    this.upload=new UploadWindow();
    this.lastDispatch=-Infinity;
    this.failures=0;this.retryRelayAt=0;
    this.stats={relayUnavailable:false,relayRequests:0,relayBytes:0,relayUploaded:0,relayFailures:0,relayProbes:0,
      directBytes:0,directDrops:0,directReconnects:0,directValidationFailures:0,pacedStates:0,coalescedStates:0,coalescedInputs:0};
    this.crypt=crypto.subtle.importKey('raw',un64(invite),'AES-GCM',false,['encrypt','decrypt']);
  }
  start(){
    if(globalThis.document && globalThis.Worker){
      try{this.io=new RelayIO({...this.meta,invite:this.invite},this.side,()=>{this.io=null})}
      catch{/* Keep the in-page relay if module workers are unavailable. */}
    }
    this.timer=setInterval(()=>this.poll(),12);
    void this.poll();
  }
  diagnostics(){
    const now=performance.now();
    const recent=this.peerId && now-this.measuredAt<3000;
    const link={...this.stats,...this.exchanges.read(now),...this.probes,
      peerRoute:this.peerId?(this.direct?'Direct':'Sites'):undefined,
      directStatus:this.direct?'connected':this.pc?'checking':this.rtc && (this.features & RTC)?'waiting':'off',
      directAttempts:this.directAttempts,directSetupMs:this.directSetupMs,directPath:this.directPath,
      directRetryable:this.canRetryDirect(now),directVerifyMs:this.directVerifyMs,
      relayTiming:this.host?undefined:this.timing.read(now),
      uploadBps:this.upload.read(now),lastSeenMs:this.peerId?Math.max(0,Math.round(now-this.lastSeen)):undefined,
      rttMs:recent?Math.round(this.rtt):undefined,
      jitterMs:recent && this.jitter!==undefined?Math.round(this.jitter):undefined};
    return {...link,health:linkHealth(link)};
  }
  // Measure one cumulative acknowledgement at a time on our own clock.
  // Never mix paths or use a remote timestamp for the connection meter.
  clearSamples(){
    this.sample=this.measuredAt=this.rtt=this.previous=this.jitter=undefined;
  }
  sampleAck(ack){
    if(!this.sample || ack<this.sample.seq || ack>this.seq)return;
    const now=performance.now(), elapsed=now-this.sample.time;
    this.sample=undefined;
    if(elapsed>2500)return;
    if(now-this.measuredAt>3000)this.clearSamples();
    if(this.previous!==undefined){
      const delta=Math.abs(elapsed-this.previous);
      this.jitter=this.jitter===undefined?delta:this.jitter+(delta-this.jitter)/4;
    }
    this.previous=elapsed;
    this.rtt=this.rtt===undefined?elapsed:this.rtt+(elapsed-this.rtt)/4;
    this.measuredAt=now;
  }
  params(iv,side,n) {
    return {name:'AES-GCM',iv,additionalData:encode.encode([this.meta.room,this.meta.role,side,n].join('/'))};
  }
  async seal(seq,packets,compress=false,binary=false) {
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const gameplay=compress && packets.every(([, ,p])=>compressible.has(p?.type));
    const rows=gameplay && this.host && (this.features & ROWS) && packets.some(([, ,p])=>p.type==='state');
    let data=encode.encode(JSON.stringify(rows?packStates(packets):packets));
    if(rows && data.length>batchLimit)data=encode.encode(JSON.stringify(packets));
    if(gameplay && data.length>=(rows || (!this.host && !binary && this.numbered)?384:1024) && (this.features & DEFLATE)){
      try {
        const compressed=await transform(data,new CompressionStream('deflate'));
        if(compressed.length<data.length)data=compressed;
      }catch{/* Send the original bounded batch if compression is unavailable. */}
    }
    const raw=await crypto.subtle.encrypt(this.params(iv,this.side,seq),await this.crypt,data);
    const bytes=new Uint8Array(raw.byteLength+12);
    bytes.set(iv);bytes.set(new Uint8Array(raw),12);
    return binary?bytes:b64(bytes);
  }
  async open(raw,seq){
    const data=typeof raw==='string'?un64(raw):raw;
    const plain=await crypto.subtle.decrypt(this.params(data.slice(0,12),this.host?'peer':'host',seq),
      await this.crypt,data.slice(12));
    let bytes=new Uint8Array(plain);
    // Ordinary batches always begin with '['. Deflate has a zlib header.
    if(bytes[0]!==91)bytes=await transform(bytes,new DecompressionStream('deflate'));
    const packets=JSON.parse(decode.decode(bytes));
    if(!packets.some(tuple=>Array.isArray(tuple[2])))return packets;
    if(this.host || !(this.features & ROWS) || bytes.length>batchLimit)throw Error('Unexpected snapshot rows');
    const expanded=unpackStates(packets);
    if(encode.encode(JSON.stringify(expanded)).length>batchLimit)throw Error('Batch too large');
    return expanded;
  }
  send(id,packet){
    if(this.dead)return;
    const size=packetSize(packet);
    if(size>batchLimit)return;
    const prev=this.pending.at(-1), prior=prev?.packet;
    const snapshot=this.host && packet?.type==='state';
    if(prev?.id===id && packet?.type==='state' && prior?.type==='state' &&
        (this.features & COMPACT) && prior.round===packet.round && prior.phase===packet.phase &&
        prior.status===packet.status){
      // Keep the original sequence for every journal entry. Late receipts
      // can retire just those cues without acknowledging a newer pose.
      const {events,equipment,probe}=prior;
      this.pending.pop();
      if(prev.paced && prev.seq===undefined)this.stats.pacedStates++;
      if(events?.length||equipment?.length||probe){
        const cues={type:'cues',events,equipment,probe};
        this.pending.push({...prev,packet:cues,size:packetSize(cues)});
      }
      this.stats.coalescedStates++;
    }else if(prev?.id===id && packet?.type==='input' && prior?.type==='input' &&
        sameHold(prior.input,packet.input)){
      this.pending.pop();
      this.stats.coalescedInputs++;
    }
    this.pending.push({id,packet,size});
    let sum=this.pending.reduce((n,item)=>n+item.size,0);
    // Legacy peers need full snapshots. Shed obsolete poses first under
    // pressure. Never shed an individual journal entry or a control.
    for(let i=0;i<this.pending.length-1 && (sum>batchLimit || this.pending.length>128);){
      const item=this.pending[i], p=item.packet;
      if(p?.type==='state' && this.pending[i-1]?.packet?.type!=='cues' && !p.events?.length && !p.equipment?.length && !p.probe){
        this.pending.splice(i,1);sum-=item.size;
      }else i++;
    }
    if(sum>batchLimit || this.pending.length>128){
      if(!this.host)return this.stop(true);
      // During a firefight the unacknowledged journal can fill before the
      // silence timeout. Close this session, preserving its resume mailbox.
      this.pending=[];
      this.silent=true;
      this.onlost(false);
      return;
    }
    if(packet?.type==='state')this.playing=packet.status==='playing';
    const input=packet?.type==='input';
    const edge=input && changed(this.previousInput,packet.input);
    if(input){
      if(!this.direct && this.playing){
        this.waitingAt??=performance.now();
        this.commandsUntil=performance.now()+180;
      }
      const cmd=packet.input;
      if(edge || cmd.fire || cmd.interact || cmd.grenade ||
         cmd.yaw!==this.previousInput?.yaw || cmd.pitch!==this.previousInput?.pitch)
        this.preciseUntil=performance.now()+120;
      if(cmd.fire || cmd.ads || cmd.interact || cmd.grenade ||
         (this.numbered && (cmd.forward || cmd.right || cmd.jump || cmd.crouch)) ||
         cmd.yaw!==this.previousInput?.yaw || cmd.pitch!==this.previousInput?.pitch){
        this.trackingUntil=performance.now()+150;
      }
      this.previousInput=cmd;
    }
    // Worker snapshots drive the host exchange even when a background
    // tab's timers are throttled. Keep only one flush queued per turn.
    const control=!compressible.has(packet?.type);
    // Reduce only supersedable pose traffic on the affected link. A
    // congested guest must not reduce the simulation or other guests'
    // cadence. Never hold a phase change, objective cue or input edge.
    const now=performance.now();
    // RTT includes waiting for both ends to poll. A slow ACK alone is
    // not proof the request pipeline is full. With four requests and 50 ms
    // snapshots leave 25 ms of headroom for jitter on measured paths.
    const busy=this.httpAverage===undefined || this.httpAverage>=175 || this.count>=4;
    const pace=snapshot && (this.features & COMPACT) && packet.status==='playing' &&
      packet.phase===this.lastPhase && packet.round===this.lastRound &&
      !packet.events?.length && !packet.equipment?.length && !packet.probe &&
      (now<this.pressuredUntil || (!this.direct && busy && this.count>=3 && this.rtt>450 && !this.hostRelay?.enabled()) ||
       (this.direct && now-this.measuredAt<3000 && this.rtt>200 && this.jitter>40)) &&
      this.pending.every(item=>item.seq!==undefined || item.packet?.type==='state');
    if(snapshot){this.lastPhase=packet.phase;this.lastRound=packet.round}
    if(pace && now<this.lastDispatch+78){
      this.pending.at(-1).paced=true;
      this.next=this.lastDispatch+78;
    }else if(this.direct || control)this.next=0;
    else if(packet?.type==='state' || edge || packet?.type==='pong')
      this.next=Math.min(this.next,this.lastDispatch+(edge ? 10:18));
    this.flush();
  }
  flush() {
    if(!this.timer || this.flushing || this.dead || performance.now()<this.next)return;
    this.flushing=true;
    queueMicrotask(()=>{this.flushing=false;void this.poll()});
  }
  batch(seq){
    return this.pending.map(item=>{
      item.seq??=seq;
      const tuple=[item.seq,item.id,item.packet];
      if(admission.has(item.packet?.type))tuple.push(capabilities(this.rtc));
      return tuple;
    });
  }
  // Only an admitted host initiates. A generation fences late offers,
  // answers, timers and asynchronous callbacks after reconnect.
  admit(id){
    if(this.peerId===id)return;
    this.peerId=id;
    this.attempts=this.directAttempts=0;
    this.hadDirect=false;
    this.nextRefresh=this.nextFastRefresh=0;
    void this.negotiate(id);
  }
  leave(){
    this.disconnectRTC();
    this.features=0;
    this.previousInput=this.httpAverage=undefined;
    this.lastPhase=this.lastRound=undefined;
    this.playing=false;
    this.peerId=null;
  }
  disconnectRTC(retry=false){
    const old=this.pc,proven=this.directProven;
    this.directProven=false;
    this.directSetupMs=this.directPath=this.directVerifyMs=undefined;
    if(this.direct && retry){
      this.stats.directDrops++;
      // A recent Direct frame cannot substitute for the first relay poll.
      this.lastDispatch=-Infinity;
    }
    this.probes=undefined;
    this.pc=null;this.direct=null;this.retryAt=0;this.next=0;
    this.pressuredUntil=0;
    this.httpAverage=undefined;
    this.lastDirectAck=undefined;
    if(retry)this.retryRelayAt=0;
    this.clearSamples();
    clearTimeout(this.rtcTimer);
    this.pending=this.pending.filter(item=>item.packet?.type!=='rtc');
    old?.close();
    if(retry && !this.dead && this.host && this.peerId){
      // A shared outage should not cause nine ICE restarts on one frame.
      // Each slot has its own bounded retry clock, including at the cap.
      const stagger=(this.slot??0)*95;
      const attempt=this.attempts++;
      // A previously working path deserves one early retry. Keep slow
      // discovery for network pairs that have never connected directly.
      // Expedite recovery only after a bidirectional gameplay ACK.
      // A data channel that merely opened can still be blackholed.
      const wait=this.slot && this.hadDirect && !attempt ? (proven?375:900)+this.slot*35 :
        Math.min(30_000-stagger,2500*2**Math.min(4,attempt)+stagger);
      this.retryAt=performance.now()+wait;
    }
  }
  setDiscovery(enabled){
    const next=enabled===true && !!this.rtc;
    if(next===!!this.discovery)return;
    this.discovery=next;
    if(this.direct)return;
    // Do not keep gathering on a disabled link. A live, established
    // connection stays up. Its next attempt uses the new setting.
    if(!next && this.pc && this.attemptDiscovery)this.disconnectRTC(this.host);
    this.refreshDirect(true);
  }
  refreshable(){
    return !!(!this.dead && this.rtc && this.peerId && this.generation && !this.direct &&
      (this.features & RTC) && (this.host || (this.features & TRICKLE)));
  }
  canRetryDirect(now){
    return this.refreshable() && now>=this.nextFastRefresh && (!this.pc || now-this.negotiatingSince>=2500);
  }
  retryDirect(){
    if(!this.canRetryDirect(performance.now()))return false;
    this.refreshDirect(true);
    return true;
  }
  refreshDirect(fast=false){
    // A changed network may be reachable while a previous route is in
    // backoff. Only the host can start ICE. Never interrupt a healthy path
    // or let repeated wake events churn a new connection attempt.
    const now=performance.now();
    if(!this.refreshable())return;
    if(fast){
      if(now<this.nextFastRefresh)return;
      this.nextFastRefresh=now+5000;
    }else if(now<this.nextRefresh || (this.pc && now-this.negotiatingSince<2500))return;
    this.nextRefresh=now+15_000;
    if(this.host){
      if(this.pc)this.disconnectRTC();
      const due=now+100+45*(this.slot??0);
      this.retryAt=this.retryAt?Math.min(this.retryAt,due):due;
    }else{
      this.send(this.peerId,{type:'rtc',retry:true,fast,generation:this.generation});
    }
  }
  // A relay-only lobby normally rests for 420 ms between reads. Check
  // for the remote description and trickled candidates sooner for the
  // first 800 ms of an admitted attempt. Never accelerate an already
  // outstanding poll, an invitation, or a connection in retry backoff.
  lobbyInterval(now,fresh){
    if(this.pc && this.peerId && !this.count && now-this.negotiatingSince<800)return 100;
    return fresh ? 110 : 420;
  }
  negotiate(id,offer,generation){
    if(this.dead || !this.rtc || id!==this.peerId || (this.features && !(this.features & RTC)) ||
        !!offer===this.host || (this.host && this.pc))return;
    if(this.pc)this.disconnectRTC();
    this.retryAt=0;
    this.generation=this.host?this.generation+1:generation;
    this.negotiatingSince=performance.now();
    this.directAttempts++;
    this.remoteCandidates=new Set();
    const trickle=!!(this.features & TRICKLE);
    let pc;
    const fail=()=>{if(this.pc===pc)this.disconnectRTC(true)};
    const event=(type,value)=>{
      if(this.dead || this.pc!==pc)return;
      if(type==='failed'){
        if(value==='verification')this.stats.directValidationFailures++;
        return fail();
      }
      if(type==='signal')return this.send(id,{type:'rtc',sdp:value,generation:this.generation});
      if(type==='candidate'){
        if(trickle && !this.direct)this.send(id,{type:'rtc',candidate:value,generation:this.generation});
        return;
      }
      if(type==='path'){this.directPath=value;return}
      if(type==='probes'){this.probes=value;return}
      if(type==='pressure'){this.pressuredUntil=performance.now()+750;return}
      if(type==='open'){
        clearTimeout(this.rtcTimer);
        this.direct=pc;this.lastDirect=this.lastDirectAck=performance.now();this.next=0;
        this.directAckSeq=this.seq;
        this.directSetupMs=Math.max(0,Math.round(this.lastDirect-this.negotiatingSince));
        this.directVerifyMs=Number.isFinite(value)?value:undefined;
        if(this.hadDirect)this.stats.directReconnects++;
        this.hadDirect=true;
        this.clearSamples();
        void this.poll();
        return;
      }
      if(type!=='data' || this.direct!==pc)return;
      try{
        const msg=readDirect(value,this.features & BINARY);
        if(!msg || !Number.isSafeInteger(msg.seq) || !Number.isSafeInteger(msg.ack) ||
           msg.seq<1 || msg.ack<0)return;
        const fresh=msg.seq>this.read;
        void this.apply(msg).then(()=>{
          if(this.direct!==pc || !fresh)return;
          this.lastDirect=performance.now();
          if(msg.ack>this.directAckSeq && msg.ack<=this.seq){
            this.directProven=true;
            this.attempts=0;
            this.directAckSeq=msg.ack;
            this.lastDirectAck=this.lastDirect;
          }
          if(msg.ping){this.next=0;void this.poll()}
        }).catch(fail);
      }catch{fail()}
    };
    try{
      this.attemptDiscovery=this.discovery===true && !!(this.features & RTC);
      pc=this.pc=this.rtc({offer,pulse:!!(this.features & PULSE),trickle,
        verify:!!(this.features & VERIFY),discovery:this.attemptDiscovery},event);
      this.rtcTimer=setTimeout(fail,9000);
    }catch{this.disconnectRTC(true)}
  }
  signal(id,{sdp,candidate,retry,fast,generation}){
    if(this.dead || !this.rtc || id!==this.peerId)return;
    if(candidate!==undefined || retry!==undefined){
      if(!(this.features & TRICKLE) || !this.generation || generation!==this.generation ||
          this.direct || sdp!==undefined)return;
      if(retry!==undefined){
        // A peer may ask for a retry but never chooses the local ICE config.
        if(this.host && retry===true && candidate===undefined)this.refreshDirect(fast===true);
      }else if(this.pc && retainCandidate(this.remoteCandidates,candidate)){
        this.pc.candidate(candidate);
      }
      return;
    }
    // Original peers without generation tags always used the first offer.
    if(generation===undefined)generation=1;
    if(!Number.isSafeInteger(generation)||generation<1 ||
       typeof sdp!=='string'||sdp.length>12000||!sdp.startsWith('v=0')||/\nm=(?:video|audio) /.test(sdp))return;
    if(!this.host){
      if(generation>this.generation)void this.negotiate(id,sdp,generation);
    }else if(this.pc && this.generation===generation)this.pc.answer(sdp);
  }
  async apply(result,decoded){
    if(this.dead)return;
    if(result.ack<=this.seq){
      this.sampleAck(result.ack);
      this.pending=this.pending.filter(item=>item.seq===undefined || item.seq>result.ack);
    }
    if(result.seq<=this.read)return;
    const packets=decoded ?? (result.data?await this.open(result.data,result.seq):[]);
    if(this.dead || result.seq<=this.read)return;
    const last=this.read;
    this.lastSeen=performance.now();this.silent=false;
    this.read=result.seq;
    const events=[],equipment=[];
    for(const [number,id,packet,features] of packets) {
      if(number<=last || !Number.isSafeInteger(number) || number>result.seq ||
          typeof id!=='string'||id.length!==36 || (!this.host && id!==this.peerId))continue;
      if(packet?.type==='rtc'){this.signal(id,packet);continue}
      if(!this.host && packet?.type==='cues'){
        if(packet.probe)this.send(id,{type:'pong',id:packet.probe});
        if(packet.events?.length)events.push(...packet.events);
        if(packet.equipment?.length)equipment.push(...packet.equipment);
        continue;
      }
      if(!this.host && packet?.type==='state'){
        this.playing=packet.status==='playing';
        if(events.length)packet.events=events.splice(0).concat(packet.events);
        if(equipment.length)packet.equipment=equipment.splice(0).concat(packet.equipment);
      }
      // Expose the host's Direct policy inside the guest welcome callback.
      // On the host the callback first releases the previous occupant.
      if(!this.host && packet?.type==='welcome')
        this.features=Number.isInteger(features)?features&capabilities(this.rtc):0;
      this.onpacket(id,packet);
      if(this.dead)return;
      if(this.host && id===this.id && admission.has(packet?.type))
        this.features=Number.isInteger(features)?features&capabilities(this.rtc):0;
    }
  }
  async poll(){
    const now=performance.now();
    if(this.dead)return;
    // A one-way stall can leave incoming data flowing but the remote
    // inputs or snapshots unacknowledged. Fall back before room timeout.
    if(this.direct){
      // A proven, low-jitter gameplay path normally carries a frame every
      // 50 ms, or an idle heartbeat every 200 ms. Allow at least three
      // missed heartbeats and expand the grace period on slower routes.
      const live=this.numbered && this.playing;
      const adaptive=live && this.directProven && now-this.measuredAt<3000;
      const silence=adaptive ? Math.min(1100,Math.max(625,240+3*this.rtt+4*(this.jitter??0))) : live?1100:1200;
      const stalledAck=adaptive ? silence+400 : 1500;
      if(now-this.lastDirect>silence || now-this.lastDirectAck>stalledAck)this.disconnectRTC(true);
    }
    // A guest returning after sleep may still have a 90-second reservation.
    // Only host exchanges renew the mailbox lease. An offline guest
    // follows normal reconnect logic until Sites actually denies access.
    if(this.host && !this.direct && now-this.lastSuccess>(this.connected?110_000:60_000))return this.stop(true);
    if(this.connected && now-this.lastSeen>4200 && !this.silent){
      this.silent=true; this.onlost(false);
      if(this.dead)return;
    }
    if(this.retryAt && now>=this.retryAt && !this.silent)void this.negotiate(this.peerId);
    // In-flight Sites requests may be waiting on a failed network. They
    // must not prevent a newly established Direct link from taking over.
    if((this.direct?this.encoding:this.count>=4) || now<this.next ||
        (!this.direct && now<this.retryRelayAt))return;
    // Under contention leave the latest pose in the coalescing queue,
    // rather than putting stale requests in the browser's socket queue.
    // A stuck exchange cannot block a second attempt indefinitely.
    if(!this.direct && this.playing && this.count && this.relayLimit &&
        now-this.lastDispatch<350 && this.count>=this.relayLimit(now))return;
    const idle=this.host && (!this.connected || this.silent || !this.id);
    const fresh=this.pending.at(-1)?.seq===undefined && this.pending.length>0;
    // Read-only discovery while waiting. A normal exchange renews the
    // 60-second host lease every 15 seconds even with no active guest.
    const peek=idle && !fresh && now-this.lastLease<15_000;
    const fast=this.direct;
    const binary=fast && (this.features & BINARY);
    // An idle lobby needs only periodic liveness messages. During play a
    // snapshot normally arrives every 50 ms. Avoid retransmitting the same
    // state immediately before the next one, including under timer jitter.
    if(!fast && !idle && this.host && this.playing && !fresh && now-this.lastDispatch<82)return;
    if(!fast && !idle && this.playing && !this.io && this.hostRelay?.busy(now) &&
        this.pending.every(item=>compressible.has(item.packet?.type)))return;
    // An active player holding position needs fresh positions and ACKs.
    // Keep absent players and read-only viewers on the quiet cadence.
    const active=now<this.trackingUntil;
    const playingGuest=!fast && !this.host && this.numbered && this.playing && now<this.commandsUntil;
    const cadence=this.host?50:playingGuest?
      this.timing.cadence(now<this.preciseUntil,active,now):active?48:72;
    const interval=fast ? 200 : idle ? (this.connected?260:this.slot?1200:480) :
      this.playing ? cadence : this.lobbyInterval(now,fresh);
    const queued=this.waitingAt===undefined?undefined:now-this.waitingAt;
    this.waitingAt=undefined;
    this.next=now+interval;
    this.lastDispatch=now;
    // The background sweep runs every 12 ms. Schedule one exact deadline
    // for an active relay guest rather than rounding up to that sweep on
    // both directions of every exchange. The sweep covers clamped timers.
    clearTimeout(this.commandTimer);
    if(playingGuest && this.timer){
      this.commandTimer=setTimeout(()=>{
        if(!this.dead && !this.direct && this.playing && this.pending.length)
          void this.poll();
      },interval);
    }
    this.count++;
    try{
      const ack=this.read;
      const auth=this.host?{invite:this.invite}:{};
      let body,batch;
      const io=!fast && this.io;
      if(peek){
        body={...this.meta,...auth,op:'peek',side:this.side,ack};
        this.stats.relayProbes++;
      }else{
        const seq=++this.seq;
        const list=this.batch(seq);
        if(io)batch=list;
        // Nine individualized views share the host's upstream. Use the
        // negotiated gameplay codec on Direct for custom rosters too.
        let data='';
        if(!io && list.length){
          if(fast)this.encoding=true;
          try{
            data=await this.seal(seq,list,!fast || !!this.slot || this.meta.role==='spectator',binary);
          }finally{if(fast)this.encoding=false}
        }
        if(this.dead)return;
        const time=performance.now();
        const ping=!!this.peerId && (!this.sample || time-this.sample.time>2500) &&
          (this.measuredAt===undefined || time-this.measuredAt>=350);
        if(ping)this.sample={seq,time};
        if(fast && fast===this.direct){
          try{
            const wire=binary?directFrame(seq,ack,data,ping):JSON.stringify({seq,ack,data,ping});
            const bytes=binary?wire.byteLength:wire.length;
            fast.send(wire);
            this.stats.directBytes+=bytes;
            this.upload.record(time,bytes);
            // Keep D1 fresh enough for reloads even on a direct link.
            if(now-this.lastLease<10_000 || now<this.leaseRetryAt || this.count>1)return;
          }catch{this.disconnectRTC(true)}
        }
        // A drop can race an asynchronous seal just as four older HTTP
        // requests are still outstanding. Leave the batch queued then.
        if(this.count>4)return;
        if(binary && data.length)data=b64(data);
        body={...this.meta,...auth,op:'x',side:this.side,seq,ack,data,freshOnly:true};
      }
      let result,decoded;
      try{
        let timing=this.stats;
        if(io){
          timing=await io.run(body,batch,this.features,this.stats,this.upload);
          ({result,decoded}=timing);
        }
        else if(this.hostRelay && !fast && !idle && this.playing)
          result=await this.hostRelay.exchange(body,this.stats,this.upload);
        else result=await api(body,false,this.stats,this.upload);
        if(!fast && this.playing && !this.direct){
          if(!this.host)this.timing.record(performance.now(),queued,timing);
          else if(Number.isFinite(timing.httpMs))
            this.httpAverage=this.httpAverage===undefined?timing.httpMs:this.httpAverage+(timing.httpMs-this.httpAverage)/5;
        }
        this.exchanges.record(performance.now(),false);
      }catch(error){
        this.exchanges.record(performance.now(),true);
        throw error;
      }
      if(this.dead)return;
      this.lastSuccess=performance.now();
      this.failures=0;this.retryRelayAt=0;
      this.leaseRetryAt=0;this.stats.relayUnavailable=false;
      if(!peek)this.lastLease=this.lastSuccess;
      this.connected ||= result.connected;
      await this.apply(result,decoded);
    }catch(e){
      this.stats.relayFailures++;
      // An expired D1 lease must not kick a healthy direct pair. Never
      // re-offer that spent invitation. Retry the mailbox at low frequency
      // in case the failure was temporary and keep serving direct packets.
      if(this.direct){
        this.stats.relayUnavailable=true;
        this.leaseRetryAt=performance.now()+(e.status===403?15_000:3000);
      }else if(e.status===403 || e.status===400)this.stop(true);
      // One failed request should not stall other successful exchanges.
      // Back off only for sustained outages, bounded for fast recovery.
      else if(now>=this.lastSuccess || performance.now()-this.lastSuccess>250){
        const delay=Math.min(900,30*2**Math.min(5,this.failures++));
        this.retryRelayAt=performance.now()+delay;
        this.next=Math.min(this.next,this.retryRelayAt);
      }
    }finally{
      this.count--;
      if(this.pending.at(-1)?.seq===undefined && this.pending.length)this.flush();
    }
  }
  async goodbye(id) {
    // Initiate a best-effort departure even if pagehide fires before the
    // next poll. Silence detection covers a browser that exits immediately.
    const seq=++this.seq,ack=this.read;
    const data=await this.seal(seq,[[seq,id,null]]);
    await api({...this.meta,op:'x',side:this.side,seq,ack,data},true);
  }
  stop(failed=false){
    if(this.dead)return;
    this.dead=true;clearInterval(this.timer);clearTimeout(this.commandTimer);this.disconnectRTC();this.io?.close();
    if(failed) this.onlost(true);
  }
  end(){
    this.stop();
    if(this.host)void api({...this.meta,invite:this.invite,op:'end'},true).catch(()=>{});
  }
}

export class BrowserRoom {
  constructor(socket,allowDirect=new URL(location.href).searchParams.get('relay')!=='1',rtc){
    this.key=secret();this.socket=socket;this.channels=new Map();
    this.allowDirect=allowDirect;this.rtc=rtc;
    this.relay=new HostRelay(api,()=>this.relayPeers());
    this.worker=new Worker('/local/frimas-worker.js');
    this.worker.onerror=()=>socket.reject('workerFailed');
    // Observe only local queue timing. No resource names leave the host.
    if(globalThis.PerformanceObserver){
      try{
        this.timing=new PerformanceObserver(list=>{
          for(const entry of list.getEntries())this.observeRelay(entry);
        });
        this.timing.observe({type:'resource'});
      }catch{this.timing?.disconnect()}
    }
    // Only initial admission blocks the ordered stream of host packets.
    // Subsequent mailbox writes must never stall local state or input ACKs.
    let admission=Promise.resolve();
    const offers=new Map();
    this.worker.onmessage=({data})=>{
      if(data.type==='ready')return socket.opened();
      if(data.id==='host'){
        const packet=data.packet,issuedAt=performance.now();
        if(packet?.type==='invite' || packet?.type==='spectator'){
          const key=packet.type==='spectator'?'spectator':playerKey(packet.slot);
          // Moving twice can rotate this slot again before its first
          // registration returns. Only the latest link may reach the UI.
          const current=()=>offers.get(key)===task;
          const task=(offers.get(key)??admission).then(()=>{
            if(!this.ended && (current() || !packet.invite))return this.local(data,issuedAt,current);
          }).catch(()=>{
            if(this.ended || !current())return;
            // Don't publish an unregistered secret. The host can retry
            // just this seat without kicking anyone else out of the room.
            this.unavailable(key,packet.slot);
          }).finally(()=>{if(offers.get(key)===task)offers.delete(key)});
          offers.set(key,task);
        }else{
          admission=admission.then(()=>this.local(data,issuedAt)).catch(()=>socket.reject('relayUnavailable'));
        }
        return;
      }
      for (const [role,ch] of this.channels) if(ch.workerId===data.id){
        // Keep the outgoing path alive for the final acknowledgement.
        // The next Worker event closes the session and would drop Direct.
        if(data.packet?.type==='closed')return this.retire(role,data.packet.reason);
        if(data.packet?.type==='welcome'){
          ch.token=data.packet.token;
          ch.admit(ch.id);
        }
        ch.send(ch.id,data.type==='close'?null:data.packet);
        if(data.type==='close'){ch.leave();ch.workerId=ch.id=null}
      }
    };
  }
  observeRelay(entry){
    if(!entry.name.endsWith('/wire'))return;
    // HTTP/1 shares a small connection pool. Multiplexed transports
    // keep the normal pipeline unless requests queue before dispatch.
    const queue=entry.requestStart-entry.fetchStart;
    if(entry.nextHopProtocol?.startsWith('http/1') || queue>45)
      this.limitedUntil=performance.now()+2000;
  }
  relayPeers(){
    let peers=0;
    for(const ch of this.channels.values()){
      if(!ch.direct && ch.peerId && !ch.silent && !ch.dead)peers++;
    }
    return peers;
  }
  relayLimit(now){
    if(!(now<this.limitedUntil))return 4;
    const peers=this.relayPeers();
    return peers>=4?1:peers>=2?2:4;
  }
  workerSend(type,id,role,packet,slot){this.worker.postMessage({type,id,role,packet,slot})}
  async offer(role,invite,slot){
    const key=role==='guest'?playerKey(slot):role;
    const prev=this.channels.get(key);
    if (!invite || prev?.invite===invite)return;
    if(prev){prev.stop();this.channels.delete(key)}
    const info={role:key,room:this.room,key:this.key,invite};
    await register({...info,op:'offer'});
    if(this.ended){
      void api({...info,op:'end'},true).catch(()=>{});
      return;
    }
    const leave=()=>{
      if(ch.workerId)this.workerSend('close',ch.workerId);
      ch.leave();
      ch.workerId=ch.id=null;
    };
    const ch=new Channel({...info,allowDirect:this.allowDirect,rtc:this.rtc},'host',(id,packet)=>{
      if(this.channels.get(key)!==ch)return;
      if(!packet){if(id===ch.id)leave();return}
      if(ch.id!==id) {
        if(!['join','resume','watch'].includes(packet.type))return;
        if(ch.id && (packet.type!=='resume' || packet.token!==ch.token))return;
        leave();ch.id=id;
        ch.pending=[]; // No stale credentials or frames after a tab reconnect.
        // Only an opaque local identifier crosses into the worker.
        ch.workerId=crypto.randomUUID();
        this.workerSend('open',ch.workerId,role,undefined,slot);
      }
      this.workerSend('message',ch.workerId,role,packet);
    },fatal=>{
      // A long host outage can expire an unused mailbox before its UI
      // countdown ends. Withdraw the stale link without reissuing it.
      if(fatal && !ch.token && !this.ended && this.channels.get(key)===ch)
        this.unavailable(key,slot);
      if(ch.id)ch.send(ch.id,null);
      leave();
    });
    ch.slot=slot;
    ch.setDiscovery(this.discovery);
    if(this.format)ch.hostRelay=this.relay;
    // A combined request occupies one socket for the entire group.
    ch.relayLimit=now=>!ch.io && ch.hostRelay?.enabled()?4:this.relayLimit(now);
    this.channels.set(key,ch);ch.start();
  }
  unavailable(key,slot){
    this.socket.deliver(key==='spectator'?
      {type:'spectator',status:'off',failed:true}:{type:'invite',slot,failed:true});
  }
  async local({type,packet},issuedAt=performance.now(),current=()=>true){
    if(type==='close'){this.socket.closed();return}
    if(packet.type==='welcome'){
      this.room=packet.room;
      this.format=packet.format;
      if(packet.invites)packet.invites=await Promise.all(packet.invites.map(async item=>{
        try{await this.offer('guest',item.invite,item.slot);return item}
        catch{return {slot:item.slot,failed:true}}
      }));
    }
    if(packet.invite && (packet.type==='welcome'||packet.type==='invite'))
      await this.offer('guest',packet.invite,packet.slot);
    const viewer=packet.type==='spectator'?packet:packet.spectator;
    if(viewer?.invite) await this.offer('spectator',viewer.invite);
    if(viewer?.status==='off')this.retire('spectator');
    if(!current() || this.ended)return;
    const elapsed=Math.ceil(performance.now()-issuedAt);
    for(const item of [packet,...(packet.invites??[]),packet.spectator]){
      if(!item?.invite || !Number.isFinite(item.expiresInMs))continue;
      item.expiresInMs=Math.max(0,item.expiresInMs-elapsed);
      if(!item.expiresInMs){
        delete item.invite;
        item.failed=true;
        if(item.status==='invited')item.status='off';
      }
    }
    if(packet.type==='closed'){
      // Terminating the simulation can discard its final close event.
      // Deliver the reason first, then finish both host transport variants.
      this.shutdown(packet.reason);
      this.socket.deliver(packet);
      this.socket.closed();
    }else this.socket.deliver(packet);
  }
  retire(role,reason='revoked'){
    const ch=this.channels.get(role);
    if(!ch)return;
    this.channels.delete(role);
    // The host's close packet may arrive before the observer's Worker
    // message. Flush a terminal event before dropping the mailbox.
    if(ch.id)ch.send(ch.id,{type:'closed',reason});
    ch.next=0;void ch.poll();
    setTimeout(()=>ch.end(),2400);
  }
  send(packet){
    if(!this.room && packet.type==='create')this.workerSend('open','host','host');
    this.workerSend('message','host','host',packet);
  }
  diagnostics(){
    const peers=[];
    let guest,uploadBps=0;
    for(const [role,ch] of this.channels){
      const link=ch.diagnostics();
      // Include the spectator, fallback and idle mailbox traffic in the
      // uplink reading. Player counters continue to exclude the viewer.
      uploadBps+=link.uploadBps;
      if(role==='guest')guest=link;
      if(ch.slot && ch.peerId)peers.push({slot:ch.slot,...link});
    }
    if(!this.format)return guest && {...guest,uploadBps};
    // Preserve the HUD's single-link reading using the slowest active
    // guest. The room shows each individual path and the combined totals.
    const slow=peers.reduce((a,b)=>!a || (b.rttMs??0)>(a.rttMs??0)?b:a,null);
    const info={...slow,peers,uploadBps,hostBatches:this.relay?.batches??0,
      batchedExchanges:this.relay?.items??0,singleExchanges:this.relay?.singles??0};
    for(const key of ['relayBytes','relayUploaded','relayRequests','relayFailures','directBytes',
      'directDrops','directReconnects','directValidationFailures','pacedStates','coalescedStates'])
      info[key]=peers.reduce((sum,p)=>sum+p[key],0);
    return info;
  }
  setDiscovery(enabled){
    this.discovery=this.allowDirect && enabled===true;
    for(const ch of this.channels.values())ch.setDiscovery(this.discovery);
  }
  retryDirect(){
    for(const ch of this.channels.values())ch.retryDirect();
  }
  wake(changed){for(const ch of this.channels.values())wakeLink(ch,changed)}
  shutdown(reason='cancelled'){
    if(this.ended)return;
    this.ended=true;
    this.timing?.disconnect();
    this.worker.terminate();
    for(const role of this.channels.keys())this.retire(role,reason);
  }
}

// Keep both directions of the host's relay independent of rendering.
// The host tab still owns the lifetime of the match. If nested workers
// are unavailable, use the same BrowserRoom in the page before admission.
class HostProxy {
  constructor(socket,allowDirect) {
    this.allowDirect=allowDirect;
    this.links=new Set();
    const worker=this.worker=new Worker('/local/relay-worker.js',{type:'module',name:'Frimas host'});
    const fallback=()=>{
      if(this.stopping)return;
      if(this.started)return socket.reject('workerFailed');
      this.stopping=true;
      worker.terminate();
      socket.owner=new BrowserRoom(socket,allowDirect);
      socket.owner.setDiscovery(socket.discoveryEnabled);
    };
    worker.onerror=event=>{event.preventDefault();fallback()};
    worker.onmessage=({data})=>{
      if(this.stopping)return;
      switch(data.type){
        case 'direct':
          // Recheck locally in case the user opted out while the Worker
          // was sending its next attempt to this window.
          if(allowDirect)serveDirect(data.port,{...data.options,
            discovery:socket.discoveryEnabled && data.options.discovery===true},this.links);
          else data.port.close();
          break;
        case 'ready':
          this.started=true;
          socket.opened();
          break;
        case 'fallback':fallback();break;
        case 'packet':socket.deliver(data.packet);break;
        case 'stats':this.stats=data.stats;break;
        case 'closed':socket.closed();break;
        case 'error':socket.reject(data.code);break;
      }
    };
    worker.postMessage({type:'host',allowDirect});
  }
  send(packet){this.worker.postMessage({type:'packet',packet})}
  diagnostics(){return this.stats}
  setDiscovery(enabled){this.worker.postMessage({type:'discovery',enabled})}
  retryDirect(){this.worker.postMessage({type:'retryDirect'})}
  wake(changed){this.worker.postMessage({type:'wake',changed})}
  shutdown(){
    if(this.stopping)return;
    this.stopping=true;
    this.worker.postMessage({type:'shutdown'});
    // Leave time for BrowserRoom.retire to flush the final notification.
    setTimeout(()=>{
      for(const close of this.links)close();
      this.worker.terminate();
    },3000);
  }
}

function wakeLink(ch,changed) {
  if(ch && !ch.dead){
    ch.next=ch.retryRelayAt=0;
    if(changed)ch.retryDirect();
    else ch.refreshDirect();
    ch.flush();
  }
}

export class MatchTransport {
  constructor(){
    this.readyState=0;this.bufferedAmount=0;
    this.inputs=new InputClock();
    this.id=crypto.randomUUID();
    const options=new URL(location.href).searchParams;
    if(options.get('private')==='host'){
      if(globalThis.document && globalThis.Worker){
        const direct=options.get('relay')!=='1' && !!globalThis.RTCPeerConnection;
        try{this.owner=new HostProxy(this,direct)}catch{/* Fall through before admission. */}
      }
      this.owner??=new BrowserRoom(this);
    }
    else queueMicrotask(()=>this.opened());
    // Browsers can switch interfaces without going offline. Leave the
    // existing online and visibility handlers as the portable fallback.
    this.network=globalThis.navigator?.connection;
    this.changedNetwork=()=>this.wake(true);
    this.network?.addEventListener?.('change',this.changedNetwork);
  }
  get discoveryAvailable(){
    if(this.readyState===3 || !globalThis.RTCPeerConnection)return false;
    return this.owner?!!this.owner.allowDirect:!!(this.channel?.features & RTC);
  }
  get discoveryEnabled(){return this.discoveryAvailable && this.discovery===true}
  setDiscovery(enabled){
    this.discovery=enabled===true && this.discoveryAvailable;
    if(this.readyState!==3)(this.owner??this.channel)?.setDiscovery(this.discovery);
    return this.discovery;
  }
  inputReport(){
    const now=performance.now(),report=this.inputs.report(now);
    const timing=this.channel?.timing?.read(now);
    if(timing && report.routes.some(r=>r.route==='Sites'))report.relayLast10s=timing;
    return report;
  }
  get route(){return this.owner?'Host':this.channel?.direct?'Direct':'Sites'}
  diagnostics(){
    const ch=this.owner ?? this.channel;
    return {route:this.route,...ch?.diagnostics(),...this.inputs.read(performance.now())};
  }
  opened(){if(!this.readyState){this.readyState=1;this.onopen?.()}}
  deliver(packet){
    if(this.readyState!==1)return;
    if(packet.type==='welcome'||packet.type==='restart'){
      this.inputs.reset();
      this.channel?.timing?.reset();
    }
    if(packet.type==='state')this.inputs.acknowledge(packet.ack,performance.now());
    if(packet.type==='closed')this.forget();
    this.onmessage?.({data:JSON.stringify(packet)});
  }
  retryDirect(){
    if(this.readyState!==1 || !this.discoveryAvailable)return false;
    if(!this.owner)return this.channel.retryDirect();
    const info=this.owner.diagnostics();
    if(!(info?.peers??[info]).some(link=>link?.directRetryable))return false;
    this.owner.retryDirect();
    return true;
  }
  wake(changed=false){
    if(this.owner)this.owner.wake(changed);
    else wakeLink(this.channel,changed);
  }
  // Only a terminal departure invalidates the return ticket. A socket
  // loss, reload or stale callback must preserve a newer admission.
  forget(){
    if(!this.channel)return;
    const {room,role,key}=this.channel.meta;
    const name='frimas.channel.'+role+'.'+room;
    try{
      if(JSON.parse(sessionStorage.getItem(name))?.key===key)sessionStorage.removeItem(name);
    }catch{}
  }
  reject(code){this.deliver({type:'error',code});this.closed()}
  closed(){
    if(this.readyState===3)return;
    this.network?.removeEventListener?.('change',this.changedNetwork);
    clearTimeout(this.handshake);this.readyState=3;this.channel?.stop();this.owner?.shutdown();this.onclose?.();
  }
  close(){
    if(this.readyState===3)return;
    if(this.channel)void this.channel.goodbye(this.id).catch(()=>{});
    this.closed();
  }
  send(text){
    const packet=JSON.parse(text);
    if(packet.type==='input')this.inputs.record(packet.seq,performance.now(),this.route);
    if(this.owner)return this.owner.send(packet);
    if(this.channel)return this.channel.send(this.id,packet);
    if(!this.joining){this.joining=true;void this.join(packet)}
  }
  async join(packet){
    const {room}=packet;
    const params=new URL(location.href).searchParams;
    const watching=params.get('private')==='watch' || params.get('private')==='viewer';
    if(packet.slot!==undefined && (!validSlot(packet.slot) || watching))return this.reject('invalidInvite');
    const role=watching?'spectator':playerKey(packet.slot);
    const name='frimas.channel.'+role+'.'+room;
    try {
      const saved=packet.type==='resume'?JSON.parse(sessionStorage.getItem(name)):null;
      // Stored return tickets contain credentials, never connection policy.
      const info=saved?{room:saved.room,role:saved.role,invite:saved.invite,key:saved.key}:
        {key:secret(),room,role,invite:packet.invite};
      if(!info.invite || info.role!==role || info.room!==room)return this.reject('hostGone');
      if(!saved)await register({...info,op:'claim'});
      if(this.readyState!==1)return;
      sessionStorage.setItem(name,JSON.stringify(info));
      this.channel=new Channel({...info,allowDirect:params.get('relay')!=='1'},'peer',(id,p)=>{
        if(id!==this.id || this.readyState!==1)return;
        if(p?.type==='welcome')clearTimeout(this.handshake);
        if(p)this.deliver(p);
        if(!p || p.type==='closed')this.closed();
      },fatal=>{
        if(fatal)this.reject('hostGone');else this.closed();
      });
      this.handshake=setTimeout(()=>this.closed(),24_000);
      this.channel.peerId=this.id;
      this.channel.send(this.id,packet);this.channel.start();
    }catch(e){this.reject(e.status===403?'invalidInvite':'relayUnavailable')}
  }
}
