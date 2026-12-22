import {createServer} from 'node:http';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {WebSocket,WebSocketServer} from 'ws';
import {modes} from './game.mjs';
import {serve} from './http.mjs';
import {createRoom} from './room.mjs';

function connect(socket,rooms) {
  let session, count=0, errors=0, start=performance.now();
  const timeout = setTimeout(()=>socket.terminate(),5000);
  const client = {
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
    const {mode,token} = packet;
    if (packet.type!=='join' || !modes.has(mode) ||
        Object.keys(packet).some(k=>!['type','mode','token'].includes(k))) return reject('invalidJoin',true);
    if (token!==undefined && (typeof token!=='string'||!rooms.has(mode))) return reject('invalidToken',true);
    let room = rooms.get(mode);
    if (!room) {
      room=createRoom(mode);
      rooms.set(mode,room);
    }
    const result=room.join(client,token);
    if (result.error) return reject(result.error,true);
    session=result;
    clearTimeout(timeout);
  });
}

export async function startServer({port=8769}={}) {
  const rooms = new Map();
  const ws = new WebSocketServer({noServer:true,maxPayload:2048,perMessageDeflate:false});
  const http = createServer((req,res)=>{
    if (req.headers.host!==host) return res.writeHead(403).end();
    return serve(req,res);
  });
  http.listen(port,'127.0.0.1');
  await once(http,'listening');
  const host = '127.0.0.1:'+http.address().port;
  const url = 'http://'+host;
  http.on('upgrade',(req,socket,head)=>{
    const {origin} = req.headers;
    if (req.url!=='/socket' || req.headers.host!==host || (origin!==undefined && origin!==url) ||
        ws.clients.size>=12) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    ws.handleUpgrade(req,socket,head,connection=>connect(connection,rooms));
  });
  const clock = setInterval(()=>{
    const now=performance.now();
    for (const [mode,room] of rooms) {
      if (room.expired(now)) rooms.delete(mode);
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
    await Promise.all([new Promise(done=>ws.close(done)),new Promise(done=>http.close(done))]);
    rooms.clear();
  }
  return {url,close};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const server=await startServer({port:Number(process.env.PORT || 8769)});
  console.log('Frimas • Open the same address in two windows');
  console.log('Co-op    '+server.url+'/coop\nVersus   '+server.url+'/versus');
  process.once('SIGINT',server.close);
  process.once('SIGTERM',server.close);
}
