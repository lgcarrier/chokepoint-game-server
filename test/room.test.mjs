import test from 'node:test';
import assert from 'node:assert/strict';
import {createRoom} from '../src/room.mjs';
import {startServer} from '../src/server.mjs';

test('waiting clocks, catch-up caps and disposal honor connected and reserved seats',()=>{
  const room=createRoom('coop');
  const frames=[];
  const first=room.join({send:packet=>frames.push(packet)});
  room.advance(performance.now()+1000);
  assert.equal(frames.at(-1).tick,0);
  assert.equal(frames.at(-1).status,'waiting');
  const second=room.join({send(){}});
  assert.equal(frames.at(-1).status,'playing');
  const future=performance.now()+1000;
  room.advance(future);
  assert.equal(frames.at(-1).tick,3);
  room.advance(future);
  assert.equal(frames.at(-1).tick,9);
  first.leave();
  assert.equal(room.expired(future+31000),false);
  second.leave();
  const now=performance.now();
  assert.equal(room.expired(now+29000),false);
  assert.equal(room.expired(now+31000),true);
});

test('only local play pages load the browser controller',async t=>{
  const server=await startServer({port:0});
  t.after(()=>server.close());
  const plain=await fetch(server.url+'/chokepoint.html?map=frontenac&variant=defusal');
  assert.equal(plain.status,200);
  assert.doesNotMatch(await plain.text(),/local\/client/);
  for (const mode of ['coop','versus']) {
    const match=await fetch(server.url+'/'+mode);
    assert.equal(new URL(match.url).searchParams.get('localMatch'),mode);
    const html=await match.text();
    assert.match(html,/local\/client.js[\s\S]+engine\/start.js/);
  }
  assert.equal((await fetch(server.url+'/src/room.mjs')).status,404);
});
