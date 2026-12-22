import {gameBuild,protocol} from '../src/game.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {request} from 'node:http';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {startServer} from '../src/server.mjs';

const publicOrigin='https://play.example.test';
const host=new URL(publicOrigin).host;

test('proxy mode requires one exact HTTPS origin',async()=>{
  for (const value of ['http://play.example.test',publicOrigin+'/other','https://play.example.test?room=1']) {
    await assert.rejects(startServer({port:0,publicOrigin:value}),TypeError);
  }
});

test('only the configured origin can load a private page or open a private socket behind the proxy',async t=>{
  const server=await startServer({port:0,publicOrigin});
  t.after(()=>server.close());
  assert.equal(server.origin,publicOrigin);
  async function page(path,headers={host}) {
    const req=request(server.url+path,{headers});
    req.end();
    const [res]=await once(req,'response');
    let html='';
    for await (const chunk of res) html+=chunk;
    return {status:res.statusCode,headers:res.headers,html};
  }
  assert.equal((await page('/',{'x-forwarded-host':host})).status,403);
  assert.equal((await page('/coop')).status,404);
  const launch=await page('/private/versus');
  assert.equal(launch.status,302);
  const match=await page(launch.headers.location);
  assert.equal(match.status,200);
  assert.equal(match.headers['referrer-policy'],'no-referrer');
  assert.match(match.html,/meta name="chokepoint-private"/);
  assert.match(match.html,/local\/client.js/);
  assert.doesNotMatch((await page('/chokepoint.html?map=frontenac&variant=defusal')).html,/chokepoint-private|local\/client.js/);
  const socketUrl=server.url.replace('http:', 'ws:')+'/socket';
  for (const origin of [undefined,'https://elsewhere.example.test','http://play.example.test']) {
    const denied=new WebSocket(socketUrl,{headers:{host},origin});
    const [error]=await once(denied,'error');
    assert.match(error.message,/403/);
  }
  for (const type of ['join','create']) {
    const ws=new WebSocket(socketUrl,{headers:{host},origin:publicOrigin});
    await once(ws,'open');
    const first=once(ws,'message');
    ws.send(JSON.stringify({type,mode:'versus',protocol,build:gameBuild}));
    const [raw]=await first;
    const message=JSON.parse(raw);
    assert.equal(message.type,type==='join'?'error':'welcome');
    if (type==='create') assert.equal(message.role,'host');
    ws.close();
  }
});
