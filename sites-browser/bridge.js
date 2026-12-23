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
async function api(body,keepalive=false){
  const response=await fetch('/wire',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body),cache:'no-store',credentials:'same-origin',redirect:'error',
    signal:AbortSignal.timeout(6000),keepalive});
  if(!response.ok)throw Object.assign(Error('Room transport'),{status:response.status});
  return response.json();
}
async function register(info){
  for (let n=0;;n++){
    try{return await api(info)} catch(e){
      if(n>=3 || e.status===403 || e.status===400) throw e;
      await sleep(400*(n+1));
    }
  }
}

// Each direction overwrites only its own latest batch. Acknowledgements
// travel with the next batch. Nonce and channel metadata bind ciphertext to
// one direction. The temporary D1 rows hold no plaintext gameplay packets.
class Channel {
  constructor({role,room,key,invite},side,onpacket,onlost){
    this.meta={role,room,key}; this.invite=invite;
    this.side=side; this.host=side==='host'; this.onpacket=onpacket; this.onlost=onlost;
    this.lastSeen=this.lastSuccess=performance.now();
    this.seq=Date.now()*1000; this.read=0; this.pending=[];this.count=0;
    this.crypt=crypto.subtle.importKey('raw',un64(invite),'AES-GCM',false,['encrypt','decrypt']);
  }
  start(){this.timer=setInterval(()=>this.poll(),16);this.poll()}
  params(iv,side,n) {
    return {name:'AES-GCM',iv,additionalData:encode.encode([this.meta.room,this.meta.role,side,n].join('/'))};
  }
  async seal(seq,packets) {
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const data=encode.encode(JSON.stringify(packets));
    const raw=await crypto.subtle.encrypt(this.params(iv,this.side,seq),await this.crypt,data);
    const bytes=new Uint8Array(raw.byteLength+12);
    bytes.set(iv);bytes.set(new Uint8Array(raw),12);
    return b64(bytes);
  }
  async open(raw,seq){
    const data=un64(raw);
    const plain=await crypto.subtle.decrypt(this.params(data.slice(0,12),this.host?'peer':'host',seq),
      await this.crypt,data.slice(12));
    return JSON.parse(decode.decode(plain));
  }
  send(id,packet){
    if (this.dead) return;
    const size=JSON.stringify(packet).length+104;
    if(size>44000)return;
    this.pending.push({id,packet,size});
    let sum=0;
    // Prefer control packets over old poses or repeated held inputs when
    // recovering from a stall. A newer state always has a full checkpoint.
    for (let i=this.pending.length-1;i>=0;i--){
      const item=this.pending[i];
      if(sum+item.size>42000 || this.pending.length>120){
        if(['state','input','pong'].includes(item.packet?.type)){this.pending.splice(i,1);continue}
      }
      sum+=item.size;
    }
    if(sum>44900 || this.pending.length>128) this.stop(true);
  }
  // After admission, try an ordered data channel with no third-party ICE
  // services. Sites carries the encrypted offer and answer, and remains
  // the fallback transport for networks that cannot connect directly.
  disconnectRTC(){
    const old=this.pc;
    this.pc=null;this.direct=null;this.next=0;
    old?.close();
  }
  async negotiate(id,offer){
    if(this.dead || !globalThis.RTCPeerConnection || !!offer===this.host)return;
    if(this.pc && id===this.rtcId)return;
    this.disconnectRTC();
    this.rtcId=id;
    let pc;
    try{
      pc=this.pc=new RTCPeerConnection({iceServers:[]});
      const fail=()=>{if(this.pc===pc)this.disconnectRTC()};
      pc.onconnectionstatechange=()=>{
        if(['failed','closed','disconnected'].includes(pc.connectionState))fail();
      };
      const accept=dc=>{
        if(dc.label!=='frimas'||this.pc!==pc){dc.close();return}
        dc.onopen=()=>{
          if(this.pc!==pc)return;
          this.direct=dc;this.lastDirect=performance.now();this.next=0;
        };
        dc.onerror=dc.onclose=fail;
        dc.onmessage=e=>{
          if(this.direct!==dc || typeof e.data!=='string'||e.data.length>65000)return;
          try {
            const msg=JSON.parse(e.data);
            if(!Number.isSafeInteger(msg.seq)||!Number.isSafeInteger(msg.ack) ||
               typeof msg.data!=='string')return;
            this.lastDirect=performance.now();
            void this.apply(msg).catch(fail);
          } catch {fail()}
        };
      };
      pc.ondatachannel=e=>accept(e.channel);
      if(this.host)accept(pc.createDataChannel('frimas',{ordered:true}));
      else await pc.setRemoteDescription({type:'offer',sdp:offer});
      const gathered=new Promise(resolve=>{pc.onicecandidate=e=>{if(!e.candidate)resolve()}});
      await pc.setLocalDescription();
      await Promise.race([gathered,sleep(1500)]);
      if(this.dead||pc!==this.pc)return;
      this.send(id,{type:'rtc',sdp:pc.localDescription.sdp});
      setTimeout(()=>{if(this.pc===pc&&!this.direct)fail()},9000);
    }catch{if(pc===this.pc)this.disconnectRTC()}
  }
  signal(id,sdp){
    if(typeof sdp!=='string'||sdp.length>12000||!sdp.startsWith('v=0')||/\nm=(?:video|audio) /.test(sdp))return;
    if(!this.host){
      if(id===this.peerId)void this.negotiate(id,sdp);
    } else if(this.pc && id===this.rtcId && this.pc.signalingState==='have-local-offer'){
      const pc=this.pc;
      void pc.setRemoteDescription({type:'answer',sdp}).catch(()=>{
        if(pc===this.pc)this.disconnectRTC();
      });
    }
  }
  async apply(result){
    if(this.dead)return;
    this.pending=this.pending.filter(item=>item.seq===undefined || item.seq>result.ack);
    if(result.seq<=this.read)return;
    const packets=result.data?await this.open(result.data,result.seq):[];
    if(this.dead || result.seq<=this.read)return;
    const last=this.read;
    this.lastSeen=performance.now();this.silent=false;
    this.read=result.seq;
    for(const [number,id,packet] of packets) {
      if(number<=last || !Number.isSafeInteger(number) || number>result.seq ||
          typeof id!=='string'||id.length!==36)continue;
      if(packet?.type==='rtc'){this.signal(id,packet.sdp);continue}
      this.onpacket(id,packet);
    }
  }
  async poll(){
    const now=performance.now();
    if(this.dead||this.count>=4||now<this.next)return;
    if(this.direct && (now-this.lastDirect>1200 || this.direct.bufferedAmount>131072))this.disconnectRTC();
    // A transient HTTPS outage is recoverable while the host retains its
    // mailbox. A peer retries with its reserved seat, never a spent invite.
    if(!this.direct && now-this.lastSuccess>60_000)return this.stop(true);
    if(this.connected && now-this.lastSeen>4200 && !this.silent){
      this.silent=true; this.onlost(false);
      if(this.dead)return;
    }
    this.next=now+(this.direct?12:!this.connected && this.host?450:this.silent?180:44);
    this.count++;
    try{
      const seq=++this.seq, ack=this.read;
      const list=this.pending.map(item=>{
        item.seq??=seq;return [item.seq,item.id,item.packet];
      });
      const data=list.length?await this.seal(seq,list):'';
      if(this.dead)return;
      const fast=this.direct?.readyState==='open';
      if(fast){
        this.direct.send(JSON.stringify({seq,ack,data}));
        // Renew the D1 lease even on a direct path. Use the matching
        // encrypted batch so a delayed HTTPS request cannot roll back state.
        if(now-this.lastSuccess<2500 || this.count>1)return;
      }
      const result=await api({...this.meta,...(this.host?{invite:this.invite}:{}),op:'x',side:this.side,seq,ack,data});
      this.lastSuccess=performance.now();
      if(this.dead)return;
      this.connected ||= result.connected;
      await this.apply(result);
    }catch(e){
      if(e.status===403 || e.status===400)return this.stop(true);
      if(!this.direct)this.next=performance.now()+350;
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
          void ch.negotiate(ch.id);
        }
        ch.send(ch.id,data.type==='close'?null:data.packet);
        if(data.type==='close')ch.workerId=ch.id=null;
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
      ch.disconnectRTC();
      ch.workerId=ch.id=null;
    };
    const ch=new Channel(info,'host',(id,packet)=>{
      if(!packet){if(id===ch.id)leave();return}
      if(ch.id!==id) {
        if(!['join','resume','watch'].includes(packet.type))return;
        if(ch.id && (packet.type!=='resume' || packet.token!==ch.token))return;
        leave();ch.id=id;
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
