import {supportsMission} from './missions.mjs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {WebSocket,WebSocketServer} from 'ws';
import {gameBuild,protocol,modes} from './game.mjs';
import {guestServer,httpsOrigin} from './guest.mjs';
import {serve} from './http.mjs';
import {createRoom} from './room.mjs';
import {createPrivateRooms} from './private.mjs';

function connect(socket,rooms,privateRooms,privateOnly,guest) {
  let session, count=0, errors=0, start=performance.now();
  const timeout = setTimeout(()=>socket.terminate(),5000);
  const client = {
    close() { socket.close(1000); },
    send(packet) {
      if (socket.readyState!==WebSocket.OPEN) return;
      if (socket.bufferedAmount>256*1024) return socket.terminate();
      socket.send(JSON.stringify(packet));
    },
  };
  function reject(code,fatal=false) {
    client.send({type:'error',code});
    if (fatal || ++errors>=8) socket.close(1008,code);
  }
  socket.on('error',()=>socket.terminate());
  socket.on('close',()=>{
    clearTimeout(timeout);
    session?.leave();
  });
  socket.on('message',(data,binary)=>{
    if (socket.readyState!==WebSocket.OPEN) return;
    if (performance.now()-start>=1000) { count=0; start=performance.now(); }
    if (++count>150) return reject('rateLimit',true);
    if (binary) return reject('invalidInput');
    let packet;
    try { packet=JSON.parse(data.toString()); }
    catch { return reject('invalidInput'); }
    if (!packet || typeof packet!=='object' || Array.isArray(packet)) return reject('invalidInput');
    if (session) {
      if (!session.input(packet)) reject('invalidInput');
      return;
    }
    // Validate before joining, rotating a token or redeeming a local invite.
    if (packet.protocol!==protocol || packet.build!==gameBuild) return reject('versionMismatch',true);
    delete packet.protocol;
    delete packet.build;
    if (guest) {
      if (packet.type!=='guest' || packet.room!==guest.room ||
          (packet.mapId===undefined ? 'frontenac' : packet.mapId)!==guest.mapId || (packet.variant ?? 'defusal')!==guest.variant ||
          Object.keys(packet).some(k=>!['type','room','mapId','variant'].includes(k)))
        return reject('invalidJoin',true);
      const result=privateRooms.connectGuest(client,guest);
      if (result.error) return reject(result.error,true);
      session=result;
      clearTimeout(timeout);
      return;
    }
    // Legacy test rooms are strictly separate, even with identical modes.
    if (privateOnly || packet.type!=='join' || 'room' in packet || 'invite' in packet) {
      const result=privateRooms.connect(client,packet);
      if (result.error) return reject(result.error,true);
      session=result;
      clearTimeout(timeout);
      return;
    }
    const {mode,token,mapId='frontenac',variant='defusal'} = packet;
    if (packet.type!=='join' || !modes.has(mode) || !supportsMission(mapId,variant) ||
        Object.keys(packet).some(k=>!['type','mode','mapId','variant','token'].includes(k))) return reject('invalidJoin',true);
    const key=mode+'/'+mapId+'/'+variant;
    if (token!==undefined && (typeof token!=='string'||!rooms.has(key))) return reject('invalidToken',true);
    let room = rooms.get(key);
    if (!room) {
      room=createRoom(mode,{mapId,variant});
      rooms.set(key,room);
    }
    const result=room.join(client,token);
    if (result.error) return reject(result.error,true);
    session=result;
    clearTimeout(timeout);
  });
}

export async function startServer({port=8769,privateOptions,publicOrigin,guestOrigin,guestPort=0,stopInternet}={}) {
  // TLS terminates at an optional same-origin reverse proxy. Do not infer
  // a trusted host or protocol from a forwarded header.
  if (publicOrigin && guestOrigin) throw TypeError('Select one proxy mode');
  const external=publicOrigin ? httpsOrigin(publicOrigin) : null;
  const privateRooms=createPrivateRooms(privateOptions);
  const rooms = new Map();
  const ws = new WebSocketServer({noServer:true,maxPayload:2048,perMessageDeflate:false});
  const upgrade=(req,socket,head,guest)=>{
    if (ws.clients.size>=12) return socket.end('HTTP/1.1 503 Busy\r\nConnection: close\r\n\r\n');
    ws.handleUpgrade(req,socket,head,connection=>connect(connection,rooms,privateRooms,!!external,guest));
  };
  let gateway;
  const http = createServer((req,res)=>{
    if (req.headers.host!==host) return res.writeHead(403).end();
    if (guestOrigin && !gateway) return res.writeHead(503).end();
    if (stopInternet && req.url==='/stop-internet' && req.method==='POST' &&
        !req.headers.origin && req.headers['x-chokepoint-host']==='stop') {
      // Local CLI only. The invitation listener has no host routes.
      res.writeHead(204).end(stopInternet);
      return;
    }
    return serve(req,res,{privateOnly:!!external,guestOrigin:gateway?.origin});
  });
  http.listen(port,'127.0.0.1');
  await once(http,'listening');
  const url = 'http://127.0.0.1:'+http.address().port;
  const host = external?.host ?? new URL(url).host;
  const expectedOrigin=external?.origin ?? url;
  if (guestOrigin) {
    try {
      gateway=await guestServer({origin:guestOrigin,rooms:privateRooms,upgrade,port:guestPort});
    } catch (error) {
      http.close();
      throw error;
    }
  }
  http.on('upgrade',(req,socket,head)=>{
    const {origin} = req.headers;
    if (req.url!=='/socket' || req.headers.host!==host || ((external || origin!==undefined) && origin!==expectedOrigin) ||
        ws.clients.size>=12) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    upgrade(req,socket,head);
  });
  const clock = setInterval(()=>{
    const now=performance.now();
    privateRooms.advance(now);
    for (const [key,room] of rooms) {
      if (room.expired(now)) rooms.delete(key);
      else room.advance(now);
    }
  },4);
  // Detect peers that disappeared without a WebSocket close frame.
  const heartbeat = setInterval(()=>{
    for (const client of ws.clients) {
      if (client.awaitingPong) { client.terminate(); continue; }
      client.awaitingPong=true;
      client.once('pong',()=>{ client.awaitingPong=false; });
      client.ping();
    }
  },5000);

  async function close() {
    clearInterval(clock);
    clearInterval(heartbeat);
    for (const client of ws.clients) client.terminate();
    const listeners=gateway ? [http,gateway.http] : [http];
    await Promise.all([new Promise(done=>ws.close(done)),...listeners.map(listener=>new Promise(done=>{
      listener.close(done);
      listener.closeAllConnections();
    }))]);
    rooms.clear();
  }
  return {url,origin:expectedOrigin,get active(){return privateRooms.size>0;},guestUrl:gateway?.url,guestOrigin:gateway?.origin,close};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const server=await startServer({port:Number(process.env.PORT || 8769),publicOrigin:process.env.CHOKEPOINT_PUBLIC_ORIGIN,
    privateOptions:{fairPlay:process.env.CHOKEPOINT_FAIR_PLAY==='1'},
    guestOrigin:process.env.CHOKEPOINT_GUEST_ORIGIN,guestPort:Number(process.env.CHOKEPOINT_GUEST_PORT || 8770)});
  console.log('Chokepoint • Private matches    '+server.origin+'/');
  if (server.guestUrl) console.log('Forward the invite-only origin to '+server.guestUrl);
  if (server.origin===server.url) console.log('Local test rooms    '+server.url+'/coop    '+server.url+'/versus');
  process.once('SIGINT',server.close);
  process.once('SIGTERM',server.close);
}
