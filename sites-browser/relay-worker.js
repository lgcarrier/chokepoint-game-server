// Module worker for one player or spectator channel. Payloads crossing
// /wire are identical to the in-page fallback. Counters never include IDs.
import {BrowserRoom,Channel,api} from './bridge.js';
import {requestDirect} from './direct.js';

// The simulation and the relay use a dedicated Worker each. No peer
// packet can call this control interface or choose its own channel ID.
function host(allowDirect){
  let owner;
  try{
    owner=new BrowserRoom({
      opened:()=>postMessage({type:'ready'}),
      deliver:packet=>postMessage({type:'packet',packet}),
      reject:code=>postMessage({type:'error',code}),
      closed:()=>postMessage({type:'closed'}),
    },allowDirect,requestDirect);
  }catch{
    postMessage({type:'fallback'});
    return;
  }
  const timer=setInterval(()=>{
    const stats=owner.diagnostics();
    if(stats)postMessage({type:'stats',stats});
  },150);
  self.onmessage=({data})=>{
    if(data.type==='packet')owner.send(data.packet);
    if(data.type==='wake')owner.wake(data.changed);
    if(data.type==='retryDirect')owner.retryDirect();
    if(data.type==='discovery')owner.setDiscovery(data.enabled);
    if(data.type==='shutdown'){
      clearInterval(timer);
      owner.shutdown();
    }
  };
}

let link;
self.onmessage=async({data:{type,allowDirect,id,info,side,features,body,list}})=>{
  if(type==='host')return host(allowDirect);
  if(info){
    link=new Channel(info,side);
    return;
  }
  const stats={relayBytes:0,relayRequests:0};
  try{
    link.features=features;
    if(list?.length)body.data=await link.seal(body.seq,list,true);
    const result=await api(body,false,stats);
    const decoded=result.data ? await link.open(result.data,result.seq) : [];
    delete result.data;
    postMessage({id,result,decoded,httpMs:stats.httpMs,serviceMs:stats.serviceMs,bytes:stats.relayBytes,uploaded:stats.relayUploaded});
  }catch(error){
    postMessage({id,failed:true,status:error.status,bytes:stats.relayBytes,uploaded:stats.relayUploaded});
  }
};
