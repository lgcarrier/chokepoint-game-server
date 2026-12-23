// Only the browser window opens peer connections. The network Worker owns
// fallback, retransmission and admission. A fresh MessagePort per attempt
// keeps a late event from one connection away from its replacement.
import {Pulse} from './quality.js';

export function openDirect({offer,pulse},report) {
  const pc=new RTCPeerConnection({iceServers:[]});
  let closed=false,dc,probe,timer;
  const fail=()=>{if(!closed)report('failed')};
  pc.onconnectionstatechange=()=>{
    if(['failed','closed','disconnected'].includes(pc.connectionState))fail();
  };
  function accept(channel) {
    if(closed){channel.close();return}
    if(channel.label==='frimas-pulse' && !probe && pulse){
      probe=new Pulse(channel);
      timer=setInterval(()=>{
        if(dc?.readyState!=='open')return;
        const now=performance.now();
        probe.tick(now);
        report('probes',probe.report(now));
      },250);
      return;
    }
    if(channel.label!=='frimas'||dc){channel.close();return}
    dc=channel;
    dc.onopen=()=>{if(!closed)report('open')};
    dc.onerror=dc.onclose=fail;
    dc.onmessage=({data})=>{
      if(!closed && typeof data==='string' && data.length<=65000)report('data',data);
    };
  }
  async function negotiate(){
    if(!offer){
      if(pulse){
        try{accept(pc.createDataChannel('frimas-pulse',{ordered:false,maxRetransmits:0}))}catch{}
      }
      accept(pc.createDataChannel('frimas',{ordered:true}));
    }else{
      pc.ondatachannel=e=>accept(e.channel);
      await pc.setRemoteDescription({type:'offer',sdp:offer});
      if(closed)return;
    }
    const gathered=new Promise(resolve=>{pc.onicecandidate=e=>{if(!e.candidate)resolve()}});
    await pc.setLocalDescription();
    await Promise.race([gathered,new Promise(resolve=>setTimeout(resolve,1500))]);
    if(!closed)report('signal',pc.localDescription.sdp);
  }
  void negotiate().catch(fail);
  return {
    answer(sdp){
      if(!closed && pc.signalingState==='have-local-offer')
        void pc.setRemoteDescription({type:'answer',sdp}).catch(fail);
    },
    send(data){
      if(closed)return;
      if(dc?.readyState!=='open' || dc.bufferedAmount>131072)return fail();
      try{dc.send(data)}catch{fail()}
    },
    close(){
      closed=true;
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
    send:value=>port1.postMessage({type:'send',value}),
    close(){port1.postMessage({type:'close'});port1.close()},
  };
}

export function serveDirect(port,options,links){
  const report=(type,value)=>port.postMessage({type,value});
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
    if(data.type==='send')rtc.send(data.value);
    if(data.type==='close')close();
  };
}
