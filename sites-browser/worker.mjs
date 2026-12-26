import {createPrivateRooms} from '../src/private.mjs';

import {inputGate,lobbyLinks} from './match-health.js';
import {hostChecks} from './host-check.js';

// One Worker per match. Channel IDs and roles belong to the trusted bridge.
// Only the packet field of a message may originate from a remote peer.
const rooms=createPrivateRooms({maxRooms:1,reserveMs:90_000,allowLobby:true});
const peers=new Map();
const lobbyPeers=new Set();
let setup=false,lastLinks=-Infinity;
const opening=new Map([['host','create'],['guest','join'],['spectator','watch']]);
const reservations=new Map();
const encoder=new TextEncoder();
const emit=(id,packet)=>postMessage({type:'message',id,packet});
const notifyClosed=id=>postMessage({type:'close',id});
const now=()=>performance.now();
let healthHost,playingMatch;
let checkHost,checking=false;
const checks=hostChecks(rows=>{
  if(checkHost)emit(checkHost,{type:'hostChecks',rows});
});

function open(id,role,slot) {
  if (peers.has(id)) return; // A duplicate must not replace a live channel.
  if (peers.size>=12 || !opening.has(role) ||
      (slot!==undefined && (role!=='guest' || !Number.isInteger(slot) || slot<1 || slot>9))) {
    emit(id,{type:'error',code:peers.size>=12?'capacity':'forbidden'});
    return notifyClosed(id);
  }
  const binding=slot===undefined ? role : role+slot;
  let session,checkSlot,started=now(),count=0,errors=0;
  const timeout=setTimeout(()=>close(),5000);
  let health;
  function close(notify=true) {
    if (!peers.delete(id)) return;
    clearTimeout(timeout);
    lobbyPeers.delete(id);
    health?.withdraw();
    if(id===healthHost)healthHost=playingMatch=undefined;
    if(id===checkHost){
      checkHost=undefined;
      checking=false;
      checks.clear();
    } else if(checkSlot!==undefined)checks.forget(checkSlot);
    session?.leave();
    if (notify) notifyClosed(id);
  }
  function reject(code,fatal=true) {
    emit(id,{type:'error',code});
    if (fatal || ++errors>=8) close();
  }
  const client={
    close,
    send(packet) {
      if (packet.type==='closed') reservations.delete(binding);
      if (packet.type==='welcome') {
        if (packet.role!==role) throw Error('Unexpected admission role');
        reservations.set(binding,{room:packet.room,token:packet.token});
        if(role==='host')healthHost=id;
        if(role==='guest'){
          // Unsupported hosts omit this capability. Legacy guests ignore it.
          packet={...packet,inputReports:true};
          health=inputGate(slot??1,report=>{
            if(healthHost && report.match===playingMatch)emit(healthHost,report);
          });
        }
        // Only a successful custom player admission can post a check.
        // Actor swaps change the team assignment, never the channel slot.
        if(packet.format && role!=='spectator'){
          checkSlot=role==='host'?0:slot;
          if(role==='host')checkHost=id;
        }
      }
      if(packet.type==='lobby' && role==='host')
        playingMatch=packet.stage==='playing'?packet.match:undefined;
      if(packet.type==='lobby' && packet.format){
        if(role==='host'){
          checking=packet.stage==='setup';
          setup=checking || packet.stage==='countdown';
          if(!setup)checks.clear();
        } else lobbyPeers.add(id);
      }
      // postMessage synchronously clones the entire presentation snapshot.
      // Leave wire normalization to the transport, avoiding a second JSON
      // encode/decode per player on the simulation clock.
      try{emit(id,packet)}
      catch(error){
        if(error.name!=='DataCloneError')throw error;
        emit(id,JSON.parse(JSON.stringify(packet)));
      }
    },
  };
  function message(raw) {
    if (now()-started>=1000) { started=now(); count=0; }
    if (++count>150) return reject('rateLimit');
    if (!raw || typeof raw!=='object' || Array.isArray(raw)) return reject('invalidInput',false);
    let packet;
    try {
      const wire=JSON.stringify(raw);
      if (wire.length>2048 || encoder.encode(wire).length>2048) return reject('invalidInput');
      packet=JSON.parse(wire);
    } catch { return reject('invalidInput'); }
    if (session) {
      if(packet.type==='inputHealth'){
        health?.submit(packet,playingMatch,now());
        return;
      }
      if(packet.type==='hostCheck'){
        if(checking && checkSlot!==undefined)checks.submit(checkSlot,packet,now());
        return;
      }
      // A custom host can advertise anonymous pre-match link measurements.
      // Never accept guest measurements for other players or relay raw data.
      if(role==='host' && packet.type==='links'){
        if(setup && now()-lastLinks>=1200){
          lastLinks=now();
          const links=lobbyLinks(packet.links);
          for(const target of lobbyPeers)emit(target,{type:'links',links});
        }
        return;
      }
      if (!session.input(packet)) reject('invalidInput',false);
      return;
    }
    if (packet.protocol!==__FRIMAS_PROTOCOL__ || packet.build!==__FRIMAS_BUILD__)
      return reject('versionMismatch');
    delete packet.protocol;
    delete packet.build;
    // Slot identity comes from the host's mailbox. A guest cannot
    // present a different invitation or seat token over this channel.
    if (packet.slot!==slot) return reject('invalidJoin');
    if (packet.type==='resume') {
      // A valid seat token still cannot turn a viewer channel into a player.
      const prior=reservations.get(binding);
      if (!prior || packet.token!==prior.token || packet.room!==prior.room) return reject('invalidToken');
    } else if (packet.type!==opening.get(role)) return reject('forbidden');
    const result=rooms.connect(client,packet);
    if (result.error) return reject(result.error);
    session=result;
    clearTimeout(timeout);
  }
  peers.set(id,{message,close});
}

self.onmessage=({data})=>{
  if (!data || typeof data.id!=='string' || !data.id || data.id.length>256) return;
  const {type,id}=data;
  if (type==='open') open(id,data.role,data.slot);
  else if (type==='message') peers.get(id)?.message(data.packet);
  else if (type==='close') peers.get(id)?.close(false);
};
// A dropped channel hands the seat to a bot. Only disposing the worker ends
// its clock. Browser suspension and page termination still affect this host.
setInterval(()=>{
  if (rooms.size) rooms.advance(now());
  if (!rooms.size) reservations.clear();
},4);
setInterval(()=>{if(setup)checks.expire(now())},1000);
postMessage({type:'ready'});
