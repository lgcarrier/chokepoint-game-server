// Local by default. --live accepts the host's loopback launcher only. The
// guest always follows the invite issued by that host, never a URL argument.
// Keep secrets out of logs, screenshots, Playwright traces and diagnostics.
import {ok as check} from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {connect} from 'node:net';
import {createServer} from 'node:tls';
import {parseArgs} from 'node:util';
import {chromium, devices} from 'playwright';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';

// Decode rendered pixels independently. No credential or QR image is saved.
async function scanSpectatorCode(page) {
  const qr=page.locator('#spectator-qr canvas');
  await qr.waitFor({state:'visible',timeout:5000});
  const {data,width,height}=PNG.sync.read(await qr.screenshot());
  const decoded=jsQR(new Uint8ClampedArray(data),width,height);
  check(decoded?.data && decoded.data===await page.locator('#spectator-link').inputValue());
  return new URL(decoded.data);
}

let browser,server,proxy,stage='arguments';
const connections=new Set();
const loopback='127.0.0.1';

// Use an ephemeral certificate with a browser-local pin. The live check
// leaves normal DNS and certificate verification in place.
async function localProxy() {
  const name='frimas.test';
  const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-nodes','-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:'+name,'-keyout','-','-out','-'],
    {encoding:'utf8',stdio:['ignore','pipe','ignore']});
  const cert=new X509Certificate(pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----')));
  const pin=createHash('sha256').update(cert.publicKey.export({type:'spki',format:'der'})).digest('base64');
  proxy=createServer({cert:cert.toString(),key:pem},front=>{
    if (!server) return front.destroy();
    const back=connect(Number(new URL(server.guestUrl).port),loopback);
    connections.add(front);
    front.on('error',()=>front.destroy());
    back.on('error',()=>back.destroy());
    front.on('close',()=>{connections.delete(front); back.destroy();});
    back.on('close',()=>front.destroy());
    front.pipe(back).pipe(front);
  });
  proxy.listen(0,loopback);
  await once(proxy,'listening');
  const guestOrigin='https://'+name+':'+proxy.address().port;
  const {startServer}=await import('../src/server.mjs');
  server=await startServer({port:0,guestOrigin});
  check(new URL(server.guestUrl).hostname===loopback && server.guestUrl!==server.url);
  return {host:server.url,guestOrigin,args:['--no-proxy-server','--ignore-certificate-errors-spki-list='+pin,
    '--host-resolver-rules=MAP '+name+' 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND']};
}

async function play({host,guestOrigin},mode,mapId,variant) {
  const pages=[],addresses=new Set(),secrets=new Set();
  const params=new URLSearchParams();
  if (mapId!=='frontenac') params.set('map',mapId);
  if (variant!=='defusal') params.set('variant',variant);
  const search=params.size ? '?'+params : '';
  const options={waitUntil:'domcontentloaded'};
  const seat=mode==='coop' ? 'OPS-1' : 'MRC-1';
  let cancelled=false,owner;
  const phase=label=>{stage=mapId+' / '+mode+' / '+label;};

  async function open(origin,mobile=false) {
    // browser.newPage gives each participant a fresh, isolated context.
    const page=await browser.newPage(mobile ? {...devices['Pixel 5'],deviceScaleFactor:1} : {viewport:{width:960,height:540}});
    pages.push(page);
    page.setDefaultTimeout(30000);
    const stats={page,errors:0,admissions:0,sockets:0,welcomes:0,inputs:0};
    page.on('pageerror',()=>stats.errors++);
    page.on('request',request=>{
      const url=new URL(request.url());
      if (!['https:','http:'].includes(url.protocol)) return;
      if (url.origin!==origin) stats.errors++;
      addresses.add(url.pathname+url.search);
      addresses.add(request.headers().referer || '');
      if (url.pathname==='/admit' && request.method()==='POST') stats.admissions++;
    });
    page.on('websocket',ws=>{
      if (ws.url()!==origin.replace(/^http/,'ws')+'/socket') stats.errors++;
      addresses.add(ws.url());
      stats.sockets++;
      ws.on('framesent',({payload})=>{
        if (JSON.parse(payload).type==='input') stats.inputs++;
      });
      ws.on('framereceived',({payload})=>{
        try {
          const packet=JSON.parse(payload);
          if (packet.type==='welcome') {
            stats.welcomes++;
            if (origin!==host && (packet.token || packet.invite)) stats.errors++;
            if (packet.token) secrets.add(packet.token);
          }
        } catch { stats.errors++; }
      });
    });
    return stats;
  }

  async function ready({page},role,status='playing') {
    await page.waitForFunction(expected=>[expected,'error','closed'].includes(window.__localMatch?.connection),
      status,{timeout:210000});
    const result=await page.evaluate(()=>{
      const {connection,room,seat,tick,state,role}=window.__localMatch;
      return {connection,room,seat,tick,role,bots:state?.players.filter(p=>!p.human).length,
        publicData:JSON.stringify([window.__localMatch,location.href,localStorage])};
    });
    addresses.add(result.publicData);
    check(result.connection===status && result.role===role && result.seat===(role==='host'?'OPS-0':role==='spectator'?null:seat));
    check(result.room && !new URL(page.url()).hash);
    check(await page.evaluate(()=>window.__CHOKEPOINT_MAP.id)===mapId);
    if (status==='playing') check(result.bots===8);
    return result;
  }

  async function shoot({page},key) {
    await page.waitForFunction(()=>window.__localMatch.state.phase==='live');
    const before=await page.evaluate(()=>{
      const {seat,ack,state}=window.__localMatch;
      const me=state.players.find(p=>p.id===seat);
      return {ack,position:me.position,ammo:me.ammo[me.weapon].ammo};
    });
    await page.keyboard.down(key);
    try {
      await page.keyboard.press('Enter');
      await page.waitForFunction(({position,ammo,ack})=>{
        const c=window.__localMatch,me=c.state.players.find(p=>p.id===c.seat);
        return c.ack>ack && me.ammo[me.weapon]?.ammo<ammo && window.__G.spectator.target?.id===c.seat &&
          Math.hypot(me.position.x-position.x,me.position.z-position.z)>.1;
      },before,{timeout:12000});
    } finally { await page.keyboard.up(key); }
  }

  async function redeem(client,link) {
    const {page}=client;
    check(link.search===search);
    const response=await page.goto(link.href,options);
    check(response.status()===200 && response.headers()['referrer-policy']==='no-referrer');
    const join=page.locator('#join-match');
    await join.waitFor({state:'visible'});
    check(!new URL(page.url()).hash && await page.evaluate(()=>window.isSecureContext));
    check(!client.admissions && !client.sockets);
    const [reply]=await Promise.all([
      page.waitForResponse(r=>r.request().method()==='POST' && r.url()===link.origin+'/admit'),
      link.pathname.startsWith('/watch/') ? join.tap() : join.click(),
    ]);
    const body=reply.request().postDataJSON();
    check(body.room===link.pathname.split('/').at(-1) && body.mode===mode && body.invite===link.hash.slice(1));
    check(body.mapId===mapId && body.variant===variant);
    return reply.status();
  }

  const assetStatus=page=>page.evaluate(async()=>
    (await fetch('/engine/start.js',{cache:'no-store',redirect:'manual'})).status);
  async function cancel() {
    const page=owner.page;
    if (await page.evaluate(()=>window.__localMatch?.connection==='playing')) {
      await page.keyboard.press('i');
      await page.locator('#cancel-private').click({timeout:4000});
    }
    await page.locator('#cancel-private').click({timeout:4000});
    await page.waitForFunction(()=>window.__localMatch.connection==='closed',null,{timeout:6000});
    cancelled=true;
  }

  try {
    phase('create on loopback');
    owner=await open(host);
    await owner.page.goto(host+'/',options);
    await owner.page.locator('#variant').selectOption(variant);
    await owner.page.locator('#map').selectOption(mapId);
    await owner.page.locator('label[for='+mode+']').click();
    await owner.page.locator('#create-match').click();
    const {room}=await ready(owner,'host','waiting');
    const field=owner.page.locator('#invite-link');
    await field.waitFor({state:'visible'});
    phase('HTTPS invitation');
    const link=new URL(await field.inputValue());
    check(link.protocol==='https:' && !link.username && !link.password && link.search===search);
    check(link.pathname==='/invite/'+mode+'/'+room && /^#[\w-]{43}$/.test(link.hash));
    if (guestOrigin) check(link.origin===guestOrigin);
    secrets.add(link.hash.slice(1));

    phase('scan and revoke a pending viewer invitation');
    check(await owner.page.locator('#spectator-qr').isHidden());
    await owner.page.locator('#invite-spectator').click();
    const pending=await scanSpectatorCode(owner.page);
    check(pending.origin===link.origin && pending.pathname==='/watch/'+mode+'/'+room && pending.hash!==link.hash);
    secrets.add(pending.hash.slice(1));
    await owner.page.locator('#revoke-spectator').click();
    await owner.page.locator('#spectator-qr').waitFor({state:'hidden'});
    check((await field.inputValue())===link.href);

    phase('explicit guest admission');
    const guest=await open(link.origin);
    let failedAssets=0,loading=true;
    guest.page.on('response',response=>{
      const path=new URL(response.url()).pathname;
      if (!loading || response.status()<400 || path==='/favicon.ico') return;
      failedAssets++;
      // Only print local static filenames, never a URL, query or admission data.
      if (guestOrigin && /^\/(?:assets|engine|maps|local|rendering|vendor)\/[\w/.-]+$/.test(path) &&
          !/[\w-]{36}/.test(path)) console.warn('Guest asset',response.status(),path);
    });
    guest.page.on('console',message=>{
      if (!loading || message.type()!=='error') return;
      if (/Content Security Policy/i.test(message.text())) {
        failedAssets++;
        console.warn('Guest resource blocked by content security policy');
      }
    });
    await guest.page.addInitScript(()=>{
      // Drop only this player's transport, leaving the page and tab intact.
      window.WebSocket=class extends WebSocket {
        constructor(...args) {
          super(...args);
          window.addEventListener('drop-test-socket',()=>this.close(),{once:true});
        }
      };
    });
    check(await redeem(guest,link)===200 && guest.admissions===1);
    phase('first WSS session');
    const initial=await ready(guest,'guest');
    check(initial.room===room && (await ready(owner,'host')).room===room);
    check(guest.welcomes===1 && guest.sockets>=1 && await field.isHidden());
    const cookie=(await guest.page.context().cookies(link.origin)).find(c=>c.name==='__Host-frimas');
    check(cookie && cookie.domain===link.hostname && cookie.httpOnly && cookie.secure && cookie.sameSite==='Strict');
    secrets.add(cookie.value);

    phase('two shooters and eight bots');
    await Promise.all([shoot(owner,'w'),shoot(guest,'d')]);
    check(await assetStatus(guest.page)===200);

    phase('guest disconnect and bot takeover');
    const previous=await guest.page.evaluate(()=>window.__localMatch.tick);
    await Promise.all([
      owner.page.waitForFunction(seat=>{
        const players=window.__localMatch.state.players;
        return players.filter(p=>!p.human).length===9 && !players.find(p=>p.id===seat).human;
      },seat,{timeout:15000}),
      guest.page.evaluate(()=>window.dispatchEvent(new Event('drop-test-socket'))),
    ]);
    phase('same-tab WSS recovery');
    const resumed=await ready(guest,'guest');
    check(resumed.room===room && resumed.tick>previous && guest.welcomes===2);
    if (guestOrigin) {
      // Exercise a complete renderer restart locally without re-downloading
      // all assets through a live tunnel a second time.
      phase('guest reload');
      await guest.page.reload(options);
      const restored=await ready(guest,'guest');
      check(restored.room===room && restored.tick>resumed.tick && guest.welcomes===3);
    }
    check(guest.admissions===1 && guest.sockets>=guest.welcomes);

    phase('reject a third browser and withhold assets');
    const third=await open(link.origin);
    const denied=await redeem(third,link);
    check([400,401,403,404,409,410].includes(denied) && !third.sockets);
    check(await assetStatus(third.page)===403);

    phase('guest assets');
    loading=false;
    check(failedAssets===0);

    phase('spectator invitation');
    await owner.page.keyboard.press('i');
    await owner.page.locator('#invite-spectator').click();
    const watchField=owner.page.locator('#spectator-link');
    await watchField.waitFor({state:'visible'});
    const watch=await scanSpectatorCode(owner.page);
    check(watch.hash!==pending.hash);
    check(watch.origin===link.origin && watch.pathname==='/watch/'+mode+'/'+room && watch.hash!==link.hash);
    secrets.add(watch.hash.slice(1));
    const viewer=await open(link.origin,true);
    phase('HTTPS spectator admission');
    check(await redeem(viewer,watch)===200);
    const observed=await ready(viewer,'spectator');
    check(observed.room===room && viewer.welcomes===1 && await watchField.isHidden());
    check(await owner.page.locator('#spectator-qr').isHidden());
    const watchCookie=(await viewer.page.context().cookies(link.origin)).find(c=>c.name==='__Host-frimas');
    check(watchCookie?.httpOnly && watchCookie.secure && watchCookie.sameSite==='Strict' && watchCookie.value!==cookie.value);
    secrets.add(watchCookie.value);
    phase('spectator controls');
    const camera=viewer.page.locator('.local-spectator [data-spec=mode]');
    const dock=viewer.page.locator('.local-spectator');
    await dock.locator('[data-spec=stats]').tap();
    await viewer.page.locator('#cp-local .cp-match-scoreboard').waitFor();
    await dock.locator('[data-spec=stats]').tap();
    await dock.locator('[data-spec=hud]').tap();
    await dock.waitFor({state:'hidden'});
    await viewer.page.touchscreen.tap(180,200);
    await dock.waitFor();
    await camera.selectOption('ghost');
    const button=dock.locator('[data-spec=forward]');
    await button.waitFor({state:'visible'});
    const {x,y,width,height}=await button.boundingBox();
    const touch=await viewer.page.context().newCDPSession(viewer.page);
    const pose=await viewer.page.evaluate(()=>window.__spectator.state().pose);
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:x+width/2,y:y+height/2}]});
    try {
      await viewer.page.waitForFunction(before=>{
        const {pose}=window.__spectator.state();
        return Math.hypot(pose.x-before.x,pose.y-before.y,pose.z-before.z)>.1;
      },pose,{timeout:5000});
    } finally {
      await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await touch.detach();
    }
    check(!viewer.inputs && await assetStatus(viewer.page)===200);
    phase('revoke spectator only');
    await owner.page.locator('#revoke-spectator').click();
    await viewer.page.waitForFunction(()=>window.__localMatch?.connection==='closed');
    check(await assetStatus(viewer.page)===403 && await assetStatus(guest.page)===200);
    check(!viewer.errors && !viewer.inputs && (await ready(guest,'guest')).tick>observed.tick);
    await owner.page.keyboard.press('Escape');
    phase('cancel and revoke');
    await cancel();
    await guest.page.waitForFunction(()=>window.__localMatch.connection==='closed');
    check(await assetStatus(guest.page)===403);
    phase('credential isolation and browser errors');
    for (const value of secrets) check(value && !Array.from(addresses).some(s=>s.includes(value)));
    check(!owner.errors && !guest.errors && !third.errors);
    console.log(mapId,mode,guestOrigin?'local TLS':'live TLS','passed guest WSS, two shooters, eight bots, bot handoff, reconnect, replay denial, QR scan, mobile spectator flight and revocation');
  } finally {
    if (owner && !cancelled) await cancel().catch(()=>{});
    await Promise.all(pages.map(page=>page.close()));
  }
}

try {
  const {values:{mode,live,map,variant}}=parseArgs({options:{
    variant:{type:'string',default:'defusal'},
    live:{type:'string'},mode:{type:'string'},map:{type:'string',default:'frontenac'},
  }});
  check(/^[a-z0-9-]+$/.test(map) && ['defusal','hostage'].includes(variant));
  check(mode===undefined || mode==='coop' || mode==='versus');
  if (live!==undefined) check(/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(live));
  stage='local guest proxy';
  const config=live ? {host:new URL(live).origin,args:[]} : await localProxy();
  stage='browser launch';
  browser=await chromium.launch({
    ...(process.env.CHROME_EXECUTABLE ? {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'}),
    args:config.args,
  });
  for (const selected of mode?[mode]:live?['coop']:['coop','versus']) await play(config,selected,map,variant);
} catch (error) {
  // Browser errors, including navigation timeouts, can contain a full URL.
  const line=error.stack?.match(/internet\.mjs:\d+:\d+/)?.[0] || 'browser';
  throw Error('Internet match check failed at '+stage+' ('+line+')');
} finally {
  await browser?.close();
  for (const conn of connections) conn.destroy();
  proxy?.close();
  await server?.close();
}
