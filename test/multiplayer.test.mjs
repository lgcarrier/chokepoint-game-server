import {gameBuild,protocol} from '../src/game.mjs';
import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { startServer } from '../src/server.mjs';

// Only interact over loopback. Neither client can inspect or advance the room.
async function fixture(t, mode) {
  const server = await startServer({port:0});
  const url = new URL('/socket',server.url);
  url.protocol = 'ws:';
  const sockets = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.close();
    await server.close();
  });

  return async function join(token, rejection) {
    const socket = new WebSocket(url);
    sockets.add(socket);
    const signal = t.signal;
    const messages = on(socket,'message',{signal,close:['close']});
    const closed = once(socket,'close');
    const send = body => socket.send(JSON.stringify(body));
    async function receive(type, accepts=()=>true) {
      for (;;) {
        const {value,done} = await messages.next();
        assert.ok(!done,'Socket closed while waiting for '+type);
        const packet = JSON.parse(value[0].data);
        if (packet.type === type && accepts(packet)) return packet;
        if (packet.type === 'error') assert.fail('Unexpected server error: '+packet.code);
      }
    }
    await once(socket,'open',{signal});
    send({type:'join',mode,token,build:gameBuild,protocol});
    if (rejection) {
      assert.equal((await receive('error')).code,rejection);
      await closed;
      return;
    }
    const welcome = await receive('welcome');
    assert.equal(welcome.hz,60);
    assert.equal(welcome.mode,mode);
    assert.ok(welcome.token);
    return {
      ...welcome,
      input:(seq,input,viewTick)=>send({type:'input',seq,input,viewTick}),
      state:accepts=>receive('state',accepts),
      error:async code=>assert.equal((await receive('error')).code,code),
      close() { socket.close(); return closed; },
    };
  };
}

const actor = (state,seat) => state.players.find(p=>p.id===seat);
const publicPose = state => state.players.map(({id,team,human,position})=>({id,team,human,position}));
const bullets = player => player.ammo[player.weapon].ammo;

for (const mode of ['coop','versus']) {
  test(mode+' places two independent clients and eight bots in one authoritative Frimas match',
    {timeout:25000}, async t => {
      const join = await fixture(t,mode);
      const a = await join();
      const waiting = await a.state(s=>s.status==='waiting');
      assert.equal(waiting.tick,0);
      const b = await join();
      assert.equal(a.seat,'OPS-0');
      assert.equal(b.seat,mode==='coop'?'OPS-1':'MRC-1');
      assert.notEqual(a.token,b.token);
      const active = await a.state(s=>s.status==='playing');
      assert.equal(active.phase,'freeze');
      assert.equal(active.players.length,10);
      assert.deepEqual(active.players.filter(p=>p.human).map(p=>p.id),[a.seat,b.seat]);
      assert.equal(active.players.filter(p=>!p.human && p.team==='OPS').length,mode==='coop'?3:4);
      for (const p of active.players) {
        if (p.id!==a.seat) {
          assert.ok(!('money' in p) && !('inventory' in p) && !('ammo' in p) && !('movement' in p));
        } else {
          assert.ok(p.movement && Number.isFinite(p.movement.vel.y));
        }
      }
      await join(undefined,'full');

      a.input(1,{buy:'defusal_kit'});
      b.input(1,{buy:'ballistic_vest'});
      const paidA = await a.state(s=>s.ack===1);
      const paidB = await b.state(s=>s.ack===1);
      assert.equal(actor(paidA,a.seat).money,600);
      assert.equal(actor(paidB,b.seat).money,150);

      // Reject state injection without advancing the acknowledgement or
      // stalling the other client. A stale input cannot override a newer one.
      a.input(2,{seat:b.seat,health:1234});
      await a.error('invalidInput');
      a.input(2,{fire:true},active.tick+10000);
      await a.error('invalidInput');
      a.input(2,{fire:true},-1);
      await a.error('invalidInput');
      b.input(2,{yaw:1});
      b.input(1,{yaw:-1});
      assert.equal(actor(await b.state(s=>s.ack===2),b.seat).yaw,1);
      const live = await a.state(s=>s.phase==='live');
      assert.equal(live.ack,1);
      assert.equal(actor(live,b.seat).yaw,1);

      a.input(3,{yaw:0,forward:1,fire:true});
      b.input(3,{yaw:0,right:1,fire:true});
      const shot = await a.state(s=>s.ack===3);
      assert.equal(bullets(actor(shot,a.seat)),bullets(actor(paidA,a.seat))-1);
      const shotB = await b.state(s=>s.ack===3);
      assert.equal(bullets(actor(shotB,b.seat)),bullets(actor(paidB,b.seat))-1);

      // No further commands. Held input must expire even with a live socket.
      const stopped = await a.state(s=>s.tick>=Math.max(shot.tick,shotB.tick)+48);
      const sameTick = await b.state(s=>s.tick>=stopped.tick);
      assert.equal(sameTick.tick,stopped.tick);
      assert.deepEqual(publicPose(sameTick),publicPose(stopped));
      assert.deepEqual(sameTick.score,stopped.score);
      const first = actor(stopped,a.seat), second = actor(stopped,b.seat);
      assert.ok(first.position.z > actor(live,a.seat).position.z+.1);
      assert.ok(second.position.x < actor(live,b.seat).position.x-.1);
      assert.equal(first.speed,0);
      assert.equal(second.speed,0);

      await a.close();
      const takeover = await b.state(s=>!actor(s,a.seat).human);
      assert.equal(takeover.players.filter(p=>!p.human).length,9);
      const replacement = await b.state(s=>s.tick>=takeover.tick+45);
      assert.notDeepEqual(actor(replacement,a.seat).position,actor(takeover,a.seat).position);

      // Let the room run completely empty, then recover both original seats.
      await b.close();
      await sleep(500);
      const back = await join(a.token);
      assert.equal(back.seat,a.seat);
      assert.notEqual(back.token,a.token);
      const resumed = await back.state(s=>s.status==='playing');
      assert.ok(resumed.tick>=replacement.tick+15,'The empty room must keep ticking');
      assert.equal(resumed.round,live.round);
      assert.equal(actor(resumed,a.seat).human,true);
      assert.equal(actor(resumed,b.seat).human,false);
      assert.equal(actor(resumed,a.seat).money,600);
      await join(a.token,'invalidToken');
      const other = await join(b.token);
      assert.equal(other.seat,b.seat);
      assert.notEqual(other.token,b.token);
      back.input(1,{yaw:.75});
      const restored = await other.state(s=>actor(s,a.seat).yaw===.75);
      assert.equal(restored.players.filter(p=>p.human).length,2);
      assert.ok(restored.tick>resumed.tick);
    });
}

test('a foreign website cannot open a socket to the local game', {timeout:5000}, async t => {
  const server = await startServer({port:0});
  t.after(()=>server.close());
  const status = await new Promise((resolve,reject)=>{
    const req = request(new URL('/socket',server.url),{
      signal:t.signal,
      headers:{
        Origin:'https://outside.example',
        Connection:'Upgrade', Upgrade:'websocket',
        'Sec-WebSocket-Key':Buffer.from('Chokepoint-test!').toString('base64'),
        'Sec-WebSocket-Version':'13',
      },
    },res=>{
      res.resume();
      resolve(res.statusCode);
    });
    req.on('upgrade',(_res,socket)=>{
      socket.destroy();
      reject(new Error('Accepted a foreign WebSocket origin'));
    }).on('error',reject).end();
  });
  assert.equal(status,403);
});
