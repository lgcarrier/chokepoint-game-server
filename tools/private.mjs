// Exercise the actual invitation in separate browser contexts. Never capture
// a waiting-screen screenshot, modify the system clipboard or print a link.
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';
import {supportsMission} from '../src/missions.mjs';

const {values:{mode,map:mapId,variant}}=parseArgs({options:{
  mode:{type:'string'},map:{type:'string',default:'frontenac'},variant:{type:'string',default:'defusal'},
}});
if (!supportsMission(mapId,variant)) throw Error('Unsupported --map and --variant combination');
if (mode && !['coop','versus'].includes(mode)) throw Error('Expected --mode coop or --mode versus');
const navigation={waitUntil:'domcontentloaded'};

async function play(browser,url,mode) {
  const pages=[], secrets=new Set(), publicData=new Set();
  let stage='launcher', errors=0;
  const guestSeat=mode==='coop'?'OPS-1':'MRC-1';

  async function open() {
    const page=await browser.newPage({viewport:{width:960,height:540}});
    pages.push(page);
    page.setDefaultTimeout(75000);
    const welcomes=[], sent=[], denied=[];
    page.on('pageerror',()=>errors++);
    page.on('console',m=>{ if (m.type()==='error') errors++; });
    page.on('request',request=>{
      const address=new URL(request.url());
      publicData.add(address.pathname+address.search);
      publicData.add(request.headers().referer ?? '');
    });
    page.on('websocket',ws=>{
      publicData.add(ws.url());
      ws.on('framesent',({payload})=>{
        const packet=JSON.parse(payload);
        if (packet.type==='input') sent.push(packet.input);
      });
      ws.on('framereceived',({payload})=>{
        const packet=JSON.parse(payload);
        if (packet.type==='error') denied.push(packet.code);
        if (packet.type==='welcome') {
          welcomes.push(packet);
          secrets.add(packet.token);
        }
      });
    });
    return {page,welcomes,sent,denied};
  }

  async function ready({page,welcomes},role,status) {
    await page.waitForFunction(status=>{
      const connection=window.__localMatch?.connection;
      return connection===status || connection==='error';
    },status);
    const client=await page.evaluate(()=>{
      const {room,seat,role,connection,tick,state}=window.__localMatch;
      return {room,seat,role,connection,tick,bots:state?.players.filter(p=>!p.human).length};
    });
    assert.equal(client.connection,status);
    assert.equal(new URL(page.url()).hash.length,0,'Invite fragment must be scrubbed');
    publicData.add(page.url());
    publicData.add(await page.evaluate(()=>JSON.stringify([window.__localMatch,localStorage])));
    if (status==='error') {
      assert.ok(!client.seat && !welcomes.length,'A consumed invite cannot claim any seat');
      return;
    }
    const welcome=welcomes.at(-1);
    assert.ok(welcome?.token && welcome.room && welcome.room===client.room);
    assert.equal(welcome.role,role);
    assert.equal(client.role,role);
    assert.equal(client.seat,role==='host'?'OPS-0':guestSeat);
    assert.equal(welcome.seat,client.seat);
    assert.equal(welcome.mode,mode);
    assert.equal(welcome.mapId,mapId);
    assert.equal(welcome.variant ?? 'defusal',variant);
    assert.equal(await page.evaluate(()=>window.__CHOKEPOINT_MAP.id),mapId);
    if (role==='guest') assert.ok(!welcome.invite,'Guest received a private invitation');
    const clean=new URL(page.url());
    assert.equal(clean.searchParams.get('private'),'play');
    assert.ok(clean.searchParams.get('room')===client.room);
    return client;
  }

  async function exercise({page},key) {
    await page.waitForFunction(()=>window.__localMatch.state.phase==='live');
    const before=await page.evaluate(()=>{
      const {seat,state,ack}=window.__localMatch;
      const actor=state.players.find(p=>p.id===seat);
      return {ack,position:actor.position,ammo:actor.ammo[actor.weapon].ammo};
    });
    await page.keyboard.down(key);
    await page.keyboard.press('Enter');
    await page.waitForFunction(({ack,position,ammo})=>{
      const c=window.__localMatch, state=c.state;
      const actor=state.players.find(p=>p.id===c.seat);
      return c.ack>ack && actor.ammo[actor.weapon]?.ammo<ammo &&
        Math.hypot(actor.position.x-position.x,actor.position.z-position.z)>.1 &&
        window.__G.spectator.target?.id===c.seat && state.players.filter(p=>!p.human).length===8;
    },before,{timeout:5000});
    await page.keyboard.up(key);
  }

  try {
    const host=await open();
    await host.page.goto(url+'/',navigation);
    await host.page.locator('#variant').selectOption(variant);
    await host.page.locator('#map').selectOption(mapId);
    await host.page.locator('label[for='+mode+']').click();
    await host.page.locator('#create-match').click();
    stage='creating the private match';
    const initial=await ready(host,'host','waiting');
    const field=host.page.locator('#invite-link');
    await field.waitFor({state:'visible'});
    assert.ok(await field.evaluate(input=>input.readOnly));
    const copy=host.page.locator('#copy-invite');
    assert.ok(await copy.isVisible() && await copy.isEnabled());
    const link=await field.inputValue(), invite=new URL(link);
    assert.ok(invite.origin===url && invite.pathname==='/invite/'+mode+'/'+initial.room);
    const expected=new URLSearchParams();
    if (mapId!=='frontenac') expected.set('map',mapId);
    if (variant!=='defusal') expected.set('variant',variant);
    assert.equal(invite.searchParams.toString(),expected.toString());
    assert.ok(/^#[\w-]{43}$/.test(invite.hash),'Invalid invite fragment');
    secrets.add(invite.hash.slice(1));

    stage='host refresh while waiting';
    await host.page.reload(navigation);
    const resumed=await ready(host,'host','waiting');
    assert.ok(resumed.room===initial.room && resumed.tick===0);
    assert.ok(host.welcomes[0].token!==host.welcomes.at(-1).token,'Host credential did not rotate');
    await field.waitFor({state:'visible'});
    assert.ok(await field.inputValue()===link,'Refreshing the host invalidated its unexpired invite');

    stage='host opening own link in the same tab';
    await host.page.goto(link,navigation);
    const own=await ready(host,'host','waiting');
    assert.ok(own.room===initial.room && await field.inputValue()===link);

    stage='guest admission';
    const guest=await open();
    await guest.page.addInitScript(()=>{
      // Simulate the client noticing an outage before the server. Keep
      // the original transport open until the first retry is rejected.
      let live,previous;
      window.WebSocket=class extends WebSocket {
        constructor(...args) {
          super(...args);
          live=this;
          this.addEventListener('message',()=>{
            if (previous && previous!==this) {
              previous.close();
              previous=null;
            }
          },{once:true});
        }
      };
      window.simulateOutage=()=>{
        previous=live;
        previous.onmessage=null;
        previous.dispatchEvent(new CloseEvent('close'));
      };
    });
    await guest.page.goto(link,navigation);
    const joined=await ready(guest,'guest','playing');
    const active=await ready(host,'host','playing');
    assert.ok(joined.room===initial.room && joined.room===active.room);
    assert.equal(joined.bots,8);
    assert.equal(active.bots,8);
    assert.ok(await field.isHidden());
    assert.ok(guest.welcomes[0].token!==host.welcomes.at(-1).token);

    stage='independent movement and firing';
    await Promise.all([exercise(host,'w'),exercise(guest,'d')]);
    stage='opening the match menu releases held controls';
    await host.page.keyboard.down('w');
    await host.page.locator('#private-menu').click();
    await host.page.keyboard.up('w');
    await host.page.locator('#dismiss-private').click();
    const count=host.sent.length;
    await host.page.waitForFunction(tick=>window.__localMatch.tick>tick+15,await host.page.evaluate(()=>window.__localMatch.tick));
    assert.ok(host.sent.length>count+2 && host.sent.slice(-3).every(input=>!input.forward));

    const previous=await guest.page.evaluate(()=>window.__localMatch.tick);
    stage='bot takeover during guest refresh';
    await Promise.all([
      host.page.waitForFunction(seat=>{
        const players=window.__localMatch.state.players;
        return players.filter(p=>!p.human).length===9 && !players.find(p=>p.id===seat).human;
      },guestSeat,{timeout:10000}),
      guest.page.reload(navigation),
    ]);
    stage='guest seat recovery';
    const restored=await ready(guest,'guest','playing');
    assert.ok(restored.room===initial.room && restored.tick>previous);
    assert.equal(restored.bots,8);
    assert.ok(guest.welcomes[0].token!==guest.welcomes.at(-1).token,'Guest credential did not rotate');
    await host.page.waitForFunction(seat=>window.__localMatch.state.players.some(p=>p.id===seat && p.human),guestSeat);

    stage='reconnect retries while the previous socket is still alive';
    const admissions=guest.welcomes.length, attempts=guest.denied.length;
    await guest.page.evaluate(()=>window.simulateOutage());
    const recovered=await ready(guest,'guest','playing');
    assert.ok(guest.denied.slice(attempts).includes('seatBusy'));
    assert.equal(guest.welcomes.length,admissions+1);
    assert.ok(recovered.room===initial.room && recovered.tick>restored.tick);

    stage='restoring a cached page through the game renderer restart';
    await Promise.all([
      guest.page.waitForEvent('domcontentloaded'),
      guest.page.evaluate(()=>{
        window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
        window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
      }),
    ]);
    const returned=await ready(guest,'guest','playing');
    assert.ok(returned.room===initial.room && returned.tick>recovered.tick);
    assert.equal(guest.welcomes.length,admissions+2);

    stage='consumed link rejection';
    const replay=await open();
    await replay.page.goto(link,navigation);
    await ready(replay,null,'error');
    stage='credential isolation';
    for (const secret of secrets) {
      assert.ok(secret && !Array.from(publicData).some(s=>s.includes(secret)),
        'A secret appeared in a request path, referrer, persistent storage, URL or diagnostic');
    }
    assert.equal(errors,0,'Unexpected browser errors');
    console.log(mapId,mode,'passed host refresh, private join, two shooters, bot takeover, seat recovery, delayed close, page restoration and replay rejection');
  } catch (error) {
    // Browser navigation exceptions can carry the entire invite, including its fragment.
    const line=error.stack?.match(/private\.mjs:\d+:\d+/)?.[0] || 'browser';
    throw Error(mode+' failed at '+stage+' ('+error.name+', '+line+')');
  } finally {
    await Promise.all(pages.map(page=>page.close()));
  }
}

const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server;
try {
  server=await startServer({port:0});
  for (const selected of mode?[mode]:['coop','versus']) await play(browser,server.url,selected);
} finally {
  await browser.close();
  await server?.close();
}
