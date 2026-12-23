// Only the browser window opens peer connections. The network Worker owns
// fallback, retransmission and admission. A fresh MessagePort per attempt
// keeps a late event from one connection away from its replacement.
import {Pulse} from './quality.js';

// The match has a single data m-line. Keep ICE signalling bounded, local
// to the active generation, and independent of audio/video negotiation.
// A VPN or a machine with many interfaces can gather a long list of local
// candidates before the STUN reply. Reserve a small, separate overflow
// budget for the late public mappings on both signalling endpoints.
const candidateLimit=16,mappedExtra=4;
export function retainCandidate(set,value){
  if(typeof value!=='string' || value.length>512 || !value.startsWith('candidate:') ||
      /[^ -~]/.test(value) || set.has(value))return false;
  const limit=candidateLimit+(/ typ (?:srflx|prflx)(?: |$)/.test(value)?mappedExtra:0);
  if(set.size>=limit)return false;
  set.add(value);
  return true;
}

// Inspect the selected route locally. A gathered public candidate by
// itself says nothing about the path actually used. Never publish the
// candidate, its address, identifiers or the browser's raw stats report.
async function selectedPath(pc){
  const pair=pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
  let local=pair?.local?.type,remote=pair?.remote?.type;
  if(!local || !remote){
    const stats=await pc.getStats?.();
    if(!stats)return;
    const rows=[...stats.values()];
    const id=rows.find(s=>s.type==='transport' && s.selectedCandidatePairId)?.selectedCandidatePairId;
    const nominated=rows.filter(s=>s.type==='candidate-pair' && s.nominated && s.state==='succeeded');
    const selected=id?stats.get(id):nominated.length===1?nominated[0]:null;
    if(!selected)return;
    local=stats.get(selected.localCandidateId)?.candidateType;
    remote=stats.get(selected.remoteCandidateId)?.candidateType;
  }
  if(local==='host' && remote==='host')return 'host';
  if([local,remote].every(type=>['host','srflx','prflx'].includes(type)))return 'mapped';
}

export function openDirect({offer,pulse,trickle,discovery,verify},report) {
  // The local player opts into address discovery per device. An SDP,
  // invitation, or peer cannot select an endpoint or turn this on.
  const iceServers=discovery===true ? [{urls:'stun:stun.cloudflare.com:3478'}] : [];
  const pc=new RTCPeerConnection({iceServers});
  let closed=false,dc,probe,timer,pressureAt=0;
  let remoteReady=false,answerPending=false,localSent=false,finishGathering;
  const local=new Set(),remote=new Set();
  let validating=false,validated=false,verifyTimer,verifyStart;
  const fail=()=>{if(!closed)report('failed',validating?'verification':undefined)};
  // A transient "disconnected" can occur while switching networks even
  // when data is still flowing. Leave silence and one-way stalls to the
  // existing gameplay watchdog. Terminal ICE or SCTP errors fail at once.
  const stateChanged=()=>{
    if([pc.connectionState,pc.iceConnectionState].some(s=>s==='failed'||s==='closed'))fail();
  };
  pc.onconnectionstatechange=pc.oniceconnectionstatechange=stateChanged;
  let inspection=0;
  function inspectPath(){
    const current=++inspection;
    void selectedPath(pc).then(path=>{
      if(!closed && current===inspection)report('path',path);
    }).catch(()=>{}); // Optional metrics cannot take down the game channel.
  }
  function probeNow(){
    if(closed || !validated || !probe || dc?.readyState!=='open')return;
    const now=performance.now();
    probe.tick(now);
    report('probes',probe.report(now));
  }
  function accept(channel) {
    if(closed){channel.close();return}
    if(channel.label==='frimas-pulse' && !probe && pulse){
      probe=new Pulse(channel);
      channel.onopen=probeNow;
      timer=setInterval(probeNow,250);
      return;
    }
    if(channel.label!=='frimas'||dc){channel.close();return}
    dc=channel;
    dc.binaryType='arraybuffer';
    // Keep signalling and gameplay on Sites until both sides demonstrate
    // bidirectional progress on this exact reliable channel. A separate
    // pulse can succeed even when the gameplay stream is blackholed.
    // The fixed markers carry no application data. Each side sends each
    // marker once, in order, on a newly created data channel.
    const markers=['?cp15','!cp15','+cp15'];
    let stage=0;
    function promote(){
      clearTimeout(verifyTimer);
      validating=false;
      validated=true;
      report('open',verify?Math.round(performance.now()-verifyStart):undefined);
      probeNow();
      pc.sctp?.transport?.iceTransport?.addEventListener?.('selectedcandidatepairchange',inspectPath);
      inspectPath();
    }
    function sendMarker(){
      try{dc.send(markers[stage])}catch{fail()}
    }
    dc.onopen=()=>{
      if(closed || validating || validated)return;
      if(!verify)return promote();
      validating=true;
      verifyStart=performance.now();
      verifyTimer=setTimeout(fail,2400);
      sendMarker();
    };
    dc.onerror=dc.onclose=fail;
    dc.onmessage=({data})=>{
      if(closed)return;
      if(!validated){
        if(!validating || data!==markers[stage])return;
        if(++stage===markers.length)promote();
        else sendMarker();
        return;
      }
      if((typeof data==='string' && data.length<=65000) ||
          (data instanceof ArrayBuffer && data.byteLength<=65000))report('data',data);
    };
    // A remotely created channel may already be open on delivery.
    if(dc.readyState==='open')dc.onopen();
  }
  async function addCandidate(value){
    // A browser may reject a candidate from a different address family.
    // Other candidates can still form a usable path.
    try{await pc.addIceCandidate({candidate:value,sdpMLineIndex:0})}catch{}
  }
  async function describe(type,sdp){
    await pc.setRemoteDescription({type,sdp});
    if(closed)return;
    remoteReady=true;
    for(const value of remote)void addCandidate(value);
  }
  async function negotiate(){
    if(!offer){
      if(pulse){
        try{accept(pc.createDataChannel('frimas-pulse',{ordered:false,maxRetransmits:0}))}catch{}
      }
      accept(pc.createDataChannel('frimas',{ordered:true}));
    }else{
      pc.ondatachannel=e=>accept(e.channel);
      await describe('offer',offer);
      if(closed)return;
    }
    // Give the first candidate a brief chance to travel with the SDP.
    // Older peers require a complete offer/answer as a single message.
    const gathered=new Promise(resolve=>{finishGathering=resolve});
    pc.onicecandidate=({candidate})=>{
      if(closed)return;
      const value=candidate?.candidate;
      if(!value){finishGathering();return}
      if(!trickle || !retainCandidate(local,value))return;
      finishGathering();
      if(localSent)report('candidate',value);
    };
    await pc.setLocalDescription();
    if(closed)return;
    const timeout=setTimeout(finishGathering,trickle?20:1500);
    await gathered;
    clearTimeout(timeout);
    if(closed)return;
    const sdp=pc.localDescription.sdp;
    report('signal',sdp);
    localSent=true;
    if(trickle){
      const lines=new Set(sdp.split(/\r?\n/));
      for(const value of local)if(!lines.has('a='+value))report('candidate',value);
    }
  }
  void negotiate().catch(fail);
  return {
    answer(sdp){
      if(closed || answerPending || pc.signalingState!=='have-local-offer')return;
      answerPending=true;
      void describe('answer',sdp).catch(fail);
    },
    candidate(value){
      if(closed || !trickle || !retainCandidate(remote,value))return;
      // The answer and its candidates can be delivered in one relay batch
      // before the browser has finished applying the remote description.
      if(remoteReady)void addCandidate(value);
    },
    send(data){
      if(closed)return;
      if(!validated || dc?.readyState!=='open' || dc.bufferedAmount>131072)return fail();
      // Report congestion to the host before the hard disconnect limit.
      // Keep the data channel reliable and ordered for commands and events.
      if(dc.bufferedAmount>=8192 && performance.now()>=pressureAt){
        pressureAt=performance.now()+250;
        report('pressure');
      }
      try{dc.send(data)}catch{fail()}
    },
    close(){
      closed=true;
      finishGathering?.();
      clearTimeout(verifyTimer);
      clearInterval(timer);
      pc.close();
    },
  };
}

// Endpoint in the host's network Worker. Only outbound channel data and
// signalling use this port. The game clock does not wait on the renderer.
export function requestDirect(options,report){
  const {port1,port2}=new MessageChannel();
  port1.onmessage=({data})=>report(data.type,data.value);
  postMessage({type:'direct',options,port:port2},[port2]);
  return {
    answer:value=>port1.postMessage({type:'answer',value}),
    candidate:value=>port1.postMessage({type:'candidate',value}),
    send:value=>port1.postMessage({type:'send',value},value instanceof ArrayBuffer?[value]:[]),
    close(){port1.postMessage({type:'close'});port1.close()},
  };
}

export function serveDirect(port,options,links){
  const report=(type,value)=>port.postMessage({type,value},value instanceof ArrayBuffer?[value]:[]);
  let rtc;
  try{rtc=openDirect(options,report)}
  catch{report('failed');port.close();return}
  function close(){
    links.delete(close);
    rtc.close();
    port.close();
  }
  links.add(close);
  port.onmessage=({data})=>{
    if(data.type==='answer')rtc.answer(data.value);
    if(data.type==='candidate')rtc.candidate(data.value);
    if(data.type==='send')rtc.send(data.value);
    if(data.type==='close')close();
  };
}
