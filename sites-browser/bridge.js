// One match per host tab. Only this adapter knows how the private Sites
// mailbox works. The game and renderer continue to speak the Phase 7 protocol.
const encode=new TextEncoder(),decode=new TextDecoder();
function b64(bytes) {
  let s='';
  for (let i=0;i<bytes.length;i+=4096) s+=String.fromCharCode(...bytes.subarray(i,i+4096));
  return btoa(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
const un64=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const secret=()=>b64(crypto.getRandomValues(new Uint8Array(32)));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function api(body,keepalive=false,meter){
  const payload=JSON.stringify(body);
  if(meter){meter.relayRequests++;meter.relayBytes+=payload.length}
  const response=await fetch('/wire',{method:'POST',headers:{'Content-Type':'application/json'},
    body:payload,cache:'no-store',credentials:'same-origin',redirect:'error',
    signal:AbortSignal.timeout(6000),keepalive});
  const raw=await response.text();
  if(meter)meter.relayBytes+=raw.length;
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
const COMPACT=1, DEFLATE=2, RTC=4;
const capabilities=allowDirect=>COMPACT |
  (globalThis.CompressionStream && globalThis.DecompressionStream ? DEFLATE : 0) |
  (allowDirect && globalThis.RTCPeerConnection ? RTC : 0);
const admission=new Set(['join','watch','resume','welcome']);
const compressible=new Set(['state','cues','input','pong']);
const batchLimit=45_000;
async function transform(bytes,stream){
  const reader=new Blob([bytes]).stream().pipeThrough(stream).getReader();
  let size=0;
  const chunks=[];
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.length;
    if(size>batchLimit){await reader.cancel();throw Error('Batch too large')}
    chunks.push(value);
  }
  const output=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks){output.set(chunk,offset);offset+=chunk.length}
  return output;
}

function packetSize(packet){return encode.encode(JSON.stringify(packet)).length+92}
function sameHold(a,b){
  if(!a||!b||a.buy||a.weapon||a.drop||Object.keys(a).length!==Object.keys(b).length)return false;
  // A single later aim sample can supersede an earlier one while tracking.
  // Keep fire, press/release transitions and inventory actions in order.
  return Object.keys(a).every(key=>a[key]===b[key] ||
    (!a.fire && (key==='yaw'||key==='pitch')));
}

// Each direction overwrites only its own latest batch. Acknowledgements
// travel with the next batch. Nonce and channel metadata bind ciphertext to
// one direction. The temporary D1 rows hold no plaintext gameplay packets.
export class Channel {
  constructor({role,room,key,invite,allowDirect=true},side,onpacket,onlost){
    this.meta={role,room,key}; this.invite=invite;
    this.side=side; this.host=side==='host'; this.onpacket=onpacket; this.onlost=onlost;
    this.lastSeen=this.lastSuccess=this.lastLease=performance.now();
    this.seq=Date.now()*1000;this.read=0;this.pending=[];this.count=0;this.next=0;
    this.allowDirect=allowDirect;this.features=0;this.generation=0;this.attempts=0;
    this.leaseRetryAt=0;
    this.stats={relayUnavailable:false,relayRequests:0,relayBytes:0,relayFailures:0,relayProbes:0,
      directDrops:0,directReconnects:0,coalescedStates:0,coalescedInputs:0};
    this.crypt=crypto.subtle.importKey('raw',un64(invite),'AES-GCM',false,['encrypt','decrypt']);
  }
  start(){this.timer=setInterval(()=>this.poll(),12);void this.poll()}
  diagnostics(){
    const recent=this.peerId && performance.now()-this.measuredAt<3000;
    return {...this.stats,peerRoute:this.peerId?(this.direct?'Direct':'Sites'):undefined,
      rttMs:recent?Math.round(this.rtt):undefined,
      jitterMs:recent && this.jitter!==undefined?Math.round(this.jitter):undefined};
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
  async seal(seq,packets,relay=false) {
    const iv=crypto.getRandomValues(new Uint8Array(12));
    let data=encode.encode(JSON.stringify(packets));
    if(relay && data.length>=1024 && (this.features & DEFLATE) &&
       packets.every(([, ,p])=>compressible.has(p?.type))){
      try {
        const compressed=await transform(data,new CompressionStream('deflate'));
        if(compressed.length<data.length)data=compressed;
      }catch{/* Send the original bounded batch if compression is unavailable. */}
    }
    const raw=await crypto.subtle.encrypt(this.params(iv,this.side,seq),await this.crypt,data);
    const bytes=new Uint8Array(raw.byteLength+12);
    bytes.set(iv);bytes.set(new Uint8Array(raw),12);
    return b64(bytes);
  }
  async open(raw,seq){
    const data=un64(raw);
    const plain=await crypto.subtle.decrypt(this.params(data.slice(0,12),this.host?'peer':'host',seq),
      await this.crypt,data.slice(12));
    let bytes=new Uint8Array(plain);
    // Ordinary batches always begin with '['. Deflate has a zlib header.
    if(bytes[0]!==91)bytes=await transform(bytes,new DecompressionStream('deflate'));
    return JSON.parse(decode.decode(bytes));
  }
  send(id,packet){
    if(this.dead)return;
    const size=packetSize(packet);
    if(size>batchLimit)return;
    const prev=this.pending.at(-1), prior=prev?.packet;
    if(prev?.id===id && packet?.type==='state' && prior?.type==='state' &&
        (this.features & COMPACT) && prior.round===packet.round && prior.phase===packet.phase &&
        prior.status===packet.status){
      // Keep the original sequence for every journal entry. Late receipts
      // can retire just those cues without acknowledging a newer pose.
      const {events,equipment,probe}=prior;
      this.pending.pop();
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
    if(sum>batchLimit || this.pending.length>128)return this.stop(true);
    // Skip the polling interval on a direct link, at admission and for
    // control changes. Batch synchronous bursts in a single microtask.
    if(this.timer && (this.direct || !compressible.has(packet?.type))){
      this.next=0;
      queueMicrotask(()=>this.poll());
    }
  }
  batch(seq){
    return this.pending.map(item=>{
      item.seq??=seq;
      const tuple=[item.seq,item.id,item.packet];
      if(admission.has(item.packet?.type))tuple.push(capabilities(this.allowDirect));
      return tuple;
    });
  }
  // Only an admitted host initiates. No external ICE servers. A generation
  // fences late offers, answers, timers and async callbacks after reconnect.
  admit(id){
    if(this.peerId===id)return;
    this.peerId=id;
    this.attempts=0;
    this.hadDirect=false;
    void this.negotiate(id);
  }
  leave(){
    this.disconnectRTC();
    this.features=0;
    this.peerId=null;
  }
  disconnectRTC(retry=false){
    const old=this.pc;
    if(this.direct && retry)this.stats.directDrops++;
    this.pc=null;this.direct=null;this.retryAt=0;this.next=0;
    this.clearSamples();
    clearTimeout(this.rtcTimer);
    this.pending=this.pending.filter(item=>item.packet?.type!=='rtc');
    old?.close();
    if(retry && !this.dead && this.host && this.peerId){
      this.retryAt=performance.now()+Math.min(30_000,2500*2**Math.min(4,this.attempts++));
    }
  }
  async negotiate(id,offer,generation){
    if(this.dead || !this.allowDirect || id!==this.peerId || !globalThis.RTCPeerConnection ||
        (this.features && !(this.features & RTC)) || !!offer===this.host)return;
    if(this.host && this.pc)return;
    if(this.pc)this.disconnectRTC();
    this.retryAt=0;
    this.generation=this.host?this.generation+1:generation;
    let pc;
    const fail=()=>{if(this.pc===pc)this.disconnectRTC(true)};
    try{
      pc=this.pc=new RTCPeerConnection({iceServers:[]});
      this.rtcTimer=setTimeout(fail,9000);
      pc.onconnectionstatechange=()=>{
        if(['failed','closed','disconnected'].includes(pc.connectionState))fail();
      };
      const accept=dc=>{
        if(dc.label!=='frimas'||this.pc!==pc || this.direct){dc.close();return}
        dc.onopen=()=>{
          if(this.pc!==pc || this.direct){dc.close();return}
          clearTimeout(this.rtcTimer);
          this.direct=dc;this.lastDirect=performance.now();this.next=0;
          if(this.hadDirect)this.stats.directReconnects++;
          this.hadDirect=true;this.attempts=0;
          this.clearSamples();
          void this.poll();
        };
        dc.onerror=dc.onclose=fail;
        dc.onmessage=e=>{
          if(this.direct!==dc || typeof e.data!=='string'||e.data.length>65000)return;
          try {
            const msg=JSON.parse(e.data);
            if(!Number.isSafeInteger(msg.seq)||!Number.isSafeInteger(msg.ack) ||
               msg.seq<1||msg.ack<0||typeof msg.data!=='string')return;
            this.lastDirect=performance.now();
            void this.apply(msg).then(()=>{
              if(this.direct===dc && msg.ping){this.next=0;void this.poll()}
            }).catch(fail);
          } catch {fail()}
        };
      };
      if(this.host)accept(pc.createDataChannel('frimas',{ordered:true}));
      else {
        pc.ondatachannel=e=>accept(e.channel);
        await pc.setRemoteDescription({type:'offer',sdp:offer});
        if(pc!==this.pc)return;
      }
      const gathered=new Promise(resolve=>{pc.onicecandidate=e=>{if(!e.candidate)resolve()}});
      await pc.setLocalDescription();
      await Promise.race([gathered,sleep(1500)]);
      if(this.dead||pc!==this.pc)return;
      this.send(id,{type:'rtc',sdp:pc.localDescription.sdp,generation:this.generation});
    }catch{
      if(!pc || pc===this.pc)this.disconnectRTC(true);
    }
  }
  signal(id,{sdp,generation=1}){
    if(id!==this.peerId || !Number.isSafeInteger(generation)||generation<1 ||
       typeof sdp!=='string'||sdp.length>12000||!sdp.startsWith('v=0')||/\nm=(?:video|audio) /.test(sdp))return;
    if(!this.host){
      if(generation>this.generation)void this.negotiate(id,sdp,generation);
    }else if(this.pc && this.generation===generation && this.pc.signalingState==='have-local-offer'){
      const pc=this.pc;
      void pc.setRemoteDescription({type:'answer',sdp}).catch(()=>{
        if(pc===this.pc)this.disconnectRTC(true);
      });
    }
  }
  async apply(result){
    if(this.dead)return;
    if(result.ack<=this.seq){
      this.sampleAck(result.ack);
      this.pending=this.pending.filter(item=>item.seq===undefined || item.seq>result.ack);
    }
    if(result.seq<=this.read)return;
    const packets=result.data?await this.open(result.data,result.seq):[];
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
        this.lastGame=performance.now();
        if(events.length)packet.events=events.splice(0).concat(packet.events);
        if(equipment.length)packet.equipment=equipment.splice(0).concat(packet.equipment);
      }
      this.onpacket(id,packet);
      if(this.dead)return;
      if(admission.has(packet?.type) && id===(this.host?this.id:this.peerId)){
        this.features=Number.isInteger(features)?features&capabilities(this.allowDirect):0;
      }
    }
  }
  async poll(){
    const now=performance.now();
    if(this.dead)return;
    if(this.direct && (this.direct.readyState!=='open' || now-this.lastDirect>1200 ||
        this.direct.bufferedAmount>131072))this.disconnectRTC(true);
    // A guest returning after sleep may still have a 90-second reservation.
    // Only the host owns the 60-second mailbox lease. An offline guest
    // follows normal reconnect logic until Sites actually denies access.
    if(this.host && !this.direct && now-this.lastSuccess>60_000)return this.stop(true);
    if(this.connected && now-this.lastSeen>4200 && !this.silent){
      this.silent=true; this.onlost(false);
      if(this.dead)return;
    }
    if(this.retryAt && now>=this.retryAt && !this.silent)void this.negotiate(this.peerId);
    if(this.count>=4 || now<this.next)return;
    const idle=this.host && (!this.connected || this.silent || !this.id);
    const fresh=this.pending.at(-1)?.seq===undefined && this.pending.length>0;
    // Read-only discovery while waiting. A normal exchange renews the
    // 60-second host lease every 15 seconds even with no active guest.
    const peek=idle && !fresh && now-this.lastLease<15_000;
    const fast=this.direct;
    const active=now-this.lastGame<400;
    if(fresh && compressible.has(this.pending.at(-1).packet?.type))this.lastGame=now;
    // A host with a stream of full snapshots can use the next one as
    // the outgoing exchange instead of resending the previous frame.
    if(!fast && !idle && this.host && !fresh && active && now-this.lastGame<75)return;
    this.next=now+(fast?200:idle?(this.connected?220:450):fresh||active?36:140);
    this.count++;
    try{
      const ack=this.read;
      const auth=this.host?{invite:this.invite}:{};
      let body;
      if(peek){
        body={...this.meta,...auth,op:'peek',side:this.side,ack};
        this.stats.relayProbes++;
      }else{
        const seq=++this.seq;
        const list=this.batch(seq);
        const data=list.length?await this.seal(seq,list,!fast):'';
        if(this.dead)return;
        const time=performance.now();
        const ping=!!this.peerId && (!this.sample || time-this.sample.time>2500) &&
          (this.measuredAt===undefined || time-this.measuredAt>=350);
        if(ping)this.sample={seq,time};
        if(fast && fast===this.direct){
          try{
            fast.send(JSON.stringify({seq,ack,data,ping}));
            // Keep D1 fresh enough for reloads even on a direct link.
            if(now-this.lastLease<10_000 || now<this.leaseRetryAt || this.count>1)return;
          }catch{this.disconnectRTC(true)}
        }
        body={...this.meta,...auth,op:'x',side:this.side,seq,ack,data,freshOnly:true};
      }
      const result=await api(body,false,this.stats);
      if(this.dead)return;
      this.lastSuccess=performance.now();
      this.leaseRetryAt=0;this.stats.relayUnavailable=false;
      if(!peek)this.lastLease=this.lastSuccess;
      this.connected ||= result.connected;
      await this.apply(result);
    }catch(e){
      this.stats.relayFailures++;
      // An expired D1 lease must not kick a healthy direct pair. Never
      // re-offer that spent invitation. Retry the mailbox at low frequency
      // in case the failure was temporary and keep serving direct packets.
      if(this.direct){
        this.stats.relayUnavailable=true;
        this.leaseRetryAt=performance.now()+(e.status===403?15_000:3000);
      }else if(e.status===403 || e.status===400)this.stop(true);
      else this.next=performance.now()+350;
    }finally{this.count--}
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
    this.dead=true;clearInterval(this.timer);this.disconnectRTC();
    if(failed) this.onlost(true);
  }
  end(){
    this.stop();
    if(this.host)void api({...this.meta,invite:this.invite,op:'end'},true).catch(()=>{});
  }
}

class BrowserRoom {
  constructor(socket){
    this.key=secret();this.socket=socket;this.channels=new Map();
    this.allowDirect=new URL(location.href).searchParams.get('relay')!=='1';
    this.worker=new Worker('/local/frimas-worker.js');
    this.worker.onerror=()=>socket.reject('workerFailed');
    let chain=Promise.resolve();
    this.worker.onmessage=({data})=>{
      if(data.type==='ready')return socket.opened();
      if(data.id==='host'){
        chain=chain.then(()=>this.local(data)).catch(()=>socket.reject('relayUnavailable'));
        return;
      }
      for (const ch of this.channels.values()) if(ch.workerId===data.id){
        if(data.packet?.type==='welcome'){
          ch.token=data.packet.token;
          ch.admit(ch.id);
        }
        ch.send(ch.id,data.type==='close'?null:data.packet);
        if(data.type==='close'){ch.leave();ch.workerId=ch.id=null}
      }
    };
  }
  workerSend(type,id,role,packet){this.worker.postMessage({type,id,role,packet})}
  async offer(role,invite){
    const prev=this.channels.get(role);
    if (!invite || prev?.invite===invite)return;
    prev?.stop();
    const info={role,room:this.room,key:this.key,invite};
    await register({...info,op:'offer'});
    const leave=()=>{
      if(ch.workerId)this.workerSend('close',ch.workerId);
      ch.leave();
      ch.workerId=ch.id=null;
    };
    const ch=new Channel({...info,allowDirect:this.allowDirect},'host',(id,packet)=>{
      if(!packet){if(id===ch.id)leave();return}
      if(ch.id!==id) {
        if(!['join','resume','watch'].includes(packet.type))return;
        if(ch.id && (packet.type!=='resume' || packet.token!==ch.token))return;
        leave();ch.id=id;
        ch.pending=[]; // No stale credentials or frames after a tab reconnect.
        // Only an opaque local identifier crosses into the worker.
        ch.workerId=crypto.randomUUID();
        this.workerSend('open',ch.workerId,role);
      }
      this.workerSend('message',ch.workerId,role,packet);
    },()=>{
      if(ch.id)ch.send(ch.id,null);
      leave();
    });
    this.channels.set(role,ch);ch.start();
  }
  async local({type,packet}){
    if(type==='close'){this.socket.closed();return}
    if(packet.type==='welcome')this.room=packet.room;
    if(packet.invite && (packet.type==='welcome'||packet.type==='invite'))await this.offer('guest',packet.invite);
    const viewer=packet.type==='spectator'?packet:packet.spectator;
    if(viewer?.invite) await this.offer('spectator',viewer.invite);
    if(viewer?.status==='off')this.retire('spectator');
    this.socket.deliver(packet);
    if(packet.type==='closed')this.shutdown(packet.reason);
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
  shutdown(reason='cancelled'){
    this.worker.terminate();
    for(const role of this.channels.keys())this.retire(role,reason);
  }
}

export class MatchTransport {
  constructor(){
    this.readyState=0;this.bufferedAmount=0;
    this.id=crypto.randomUUID();
    if(new URL(location.href).searchParams.get('private')==='host')this.owner=new BrowserRoom(this);
    else queueMicrotask(()=>this.opened());
  }
  get route(){return this.owner?'Host':this.channel?.direct?'Direct':'Sites'}
  diagnostics(){
    const ch=this.owner?.channels.get('guest') ?? this.channel;
    return {route:this.route,...ch?.diagnostics()};
  }
  opened(){if(!this.readyState){this.readyState=1;this.onopen?.()}}
  deliver(packet){if(this.readyState===1)this.onmessage?.({data:JSON.stringify(packet)})}
  reject(code){this.deliver({type:'error',code});this.closed()}
  closed(){
    if(this.readyState===3)return;
    clearTimeout(this.handshake);this.readyState=3;this.channel?.stop();this.owner?.shutdown();this.onclose?.();
  }
  close(){
    if(this.readyState===3)return;
    if(this.channel)void this.channel.goodbye(this.id).catch(()=>{});
    this.closed();
  }
  send(text){
    const packet=JSON.parse(text);
    if(this.owner)return this.owner.send(packet);
    if(this.channel)return this.channel.send(this.id,packet);
    if(!this.joining){this.joining=true;void this.join(packet)}
  }
  async join(packet){
    const {room}=packet;
    const role=new URL(location.href).searchParams.get('private')==='watch'?'spectator':'guest';
    const name='frimas.channel.'+role+'.'+room;
    try {
      const saved=packet.type==='resume'?JSON.parse(sessionStorage.getItem(name)):null;
      const info=saved||{key:secret(),room,role,invite:packet.invite};
      if(!info.invite)return this.reject('hostGone');
      if(!saved)await register({...info,op:'claim'});
      if(this.readyState!==1)return;
      sessionStorage.setItem(name,JSON.stringify(info));
      this.channel=new Channel(info,'peer',(id,p)=>{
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
