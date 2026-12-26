// Three separate browser profiles use real one-use invitations and the same
// loopback room. Don't print invitation URLs, storage values or socket frames.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const out=new URL('../output/',import.meta.url);
await mkdir(out,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
const navigation={waitUntil:'domcontentloaded',timeout:90000};
const errors=[];
let stage='start',server;

async function open(locale='en-US') {
  const p=await browser.newPage({locale,viewport:{width:1280,height:720}});
  p.setDefaultTimeout(12000);
  p.on('pageerror',e=>errors.push(e.name));
  p.on('console',m=>{if(m.type()==='error')errors.push('console error')});
  return p;
}
const menu=p=>p.locator('#match-menu[open]');
const action=(p,name)=>menu(p).locator('[data-action="'+name+'"]');
const esc=p=>p.keyboard.press('Escape');
const ready=(p,role)=>p.waitForFunction(role=>window.__localMatch?.connection==='playing' &&
  __localMatch.role===role && !location.hash,role,{timeout:90000});
const advance=async p=>p.waitForFunction(t=>__localMatch.connection==='playing' && __localMatch.tick>=t+12,
  await p.evaluate(()=>__localMatch.tick));
const aiming=p=>p.waitForFunction(()=>document.pointerLockElement?.id==='cp-local' || document.querySelector('#cp-local.free-aim'));

async function capture(p,label) {
  assert.ok(await p.locator('#private-panel').isHidden());
  await p.screenshot({path:out.pathname+'match-menu-'+label+'.png'});
}

async function openMenu(p) {
  await p.bringToFront();
  await esc(p);
  await action(p,'resume').waitFor();
  await p.waitForFunction(()=>!document.pointerLockElement && !document.querySelector('#cp-local.free-aim'));
}

async function spectatorInvite(host) {
  await host.locator('#invite-spectator').click();
  const link=host.locator('#spectator-link');
  await link.waitFor();
  return link.inputValue();
}

async function quit(p,role) {
  stage=role+' confirmation';
  assert.equal(await action(p,'manage').isVisible(),role==='host');
  const submit=async()=>{
    await action(p,'leave').click();
    await action(p,'confirm').waitFor();
  };
  await submit();
  await advance(p);
  await esc(p);
  await action(p,'resume').waitFor();
  await submit();
  await action(p,'stay').click();
  await action(p,'resume').waitFor();
  await submit();
  if (role==='host') {
    assert.match(await menu(p).innerText(),/everyone|all players/i);
    await capture(p,'end');
  }
  stage=role+' return to lobby';
  await action(p,'confirm').click();
  await p.locator('#create-match').waitFor();
  assert.equal(new URL(p.url()).pathname,'/');
  assert.ok(await p.evaluate(()=>!Object.keys(sessionStorage).some(k=>/^chokepoint\.(seat|watch)\./.test(k))));
}

async function exerciseGuest(p) {
  stage='capture mouse';
  await p.bringToFront();
  await p.mouse.click(640,360);
  await aiming(p);
  for (const [key,selector] of [['b','.cp-match-shop'],['z','.cp-radio-menu'],['F3','.local-settings']]) {
    stage='Escape priority '+key;
    const panel=key==='F3'?menu(p).locator(selector):p.locator('#cp-local '+selector);
    await p.keyboard.press(key);
    await panel.waitFor();
    await esc(p);
    await panel.waitFor({state:'hidden'});
    assert.ok(await menu(p).isHidden());
    await aiming(p);
  }

  stage='menu while aiming with held movement';
  await p.keyboard.down('w');
  await openMenu(p);
  await p.keyboard.up('w');
  assert.match(await action(p,'leave').innerText(),/quitter/i);
  const seq=await p.evaluate(()=>__localMatch.seq);
  await p.keyboard.press('r');
  await p.keyboard.press('b');
  await p.keyboard.press('z');
  await p.keyboard.press('w');
  await p.mouse.wheel(0,100);
  await advance(p);
  assert.equal(await p.evaluate(()=>__localMatch.seq),seq);
  await capture(p,'guest-fr');

  stage='options';
  await action(p,'options').click();
  const settings=menu(p).locator('.local-settings');
  await settings.waitFor();
  await capture(p,'options-fr');
  await settings.locator('#local-sens').press('End');
  await settings.locator('#local-vol').press('Home');
  await settings.locator('#local-fov').press('End');
  await settings.locator('[data-act=invert]').click();
  await settings.locator('[data-q=low]').click();
  const display=settings.locator('#local-fullscreen');
  if (await display.isVisible()) {
    await display.click();
    await p.waitForFunction(()=>document.fullscreenElement===document.documentElement);
    await display.click();
    await p.waitForFunction(()=>!document.fullscreenElement);
  }
  await settings.locator('[name=fastSwitch]').uncheck();
  await p.waitForFunction(()=>{
    const g=window.__G,s=g.game.menus.settings;
    return s.volume===0 && (!g.audio.buses.masterGain || g.audio.buses.masterGain.gain.value===0) &&
      s.sens===3 && s.invertY && s.fov===95 && Math.abs(g.camera.fov-95)<.1 &&
      g.input.sensitivity===3 && g.input.invertY && g.quality.name==='low';
  });
  await esc(p);
  await action(p,'controls').click();
  await menu(p).locator('.match-controls').waitFor();
  await capture(p,'controls-fr');
  await esc(p);
  await action(p,'resume').waitFor();
  await advance(p);
  assert.equal(await p.evaluate(()=>__localMatch.seq),seq);

  stage='resume and browser pointer unlock';
  await esc(p);
  await menu(p).waitFor({state:'hidden'});
  await aiming(p);
  await p.waitForFunction(seq=>__localMatch.ack>seq,seq);
  // Chromium automation dispatches Esc key events without necessarily
  // unlocking. Exercise the separate browser unlock path as well.
  await p.waitForFunction(()=>document.pointerLockElement?.id==='cp-local');
  const readAim=()=>p.evaluate(()=>{
    const {state,seat}=__localMatch;
    const actor=state.players.find(player=>player.id===seat);
    return {pitch:actor.pitch,ammo:actor.ammo[actor.weapon].ammo};
  });
  await p.mouse.move(640,360);
  await advance(p);
  const before=await readAim();
  await p.mouse.move(640,382,{steps:3});
  await advance(p);
  const after=await readAim();
  assert.ok(after.pitch-before.pitch>.09,'Inverted Y and 3× sensitivity must affect network aim');
  await p.evaluate(()=>document.exitPointerLock());
  await action(p,'resume').waitFor();
  await action(p,'resume').click();
  await aiming(p);
  await advance(p);
  assert.equal((await readAim()).ammo,before.ammo,'Resuming must not fire a shot');
  await openMenu(p);
  await quit(p,'guest');
}

try {
  server=await startServer({port:0});
  const host=await open(),guest=await open('fr-CA'),viewer=await open();
  stage='admit spectator and guest';
  await host.goto(server.url+'/private/coop',navigation);
  const field=host.locator('#invite-link');
  await field.waitFor({timeout:90000});
  const invite=await field.inputValue(),watch=await spectatorInvite(host);
  await viewer.goto(watch,navigation);
  await viewer.waitForFunction(()=>window.__localMatch?.connection==='waiting',null,{timeout:90000});
  await guest.goto(invite,navigation);
  const playing=()=>Promise.all([ready(host,'host'),ready(guest,'guest'),ready(viewer,'spectator')]);
  await playing();

  const seat=await guest.evaluate(()=>__localMatch.seat);
  await exerciseGuest(guest);
  stage='guest bot handoff and immediate replacement offer';
  await host.waitForFunction(seat=>__localMatch.state.peerReserveMs===0 &&
    __localMatch.state.players.some(p=>p.id===seat && !p.human),seat,{timeout:5000});
  await Promise.all([advance(host),advance(viewer)]);
  await host.keyboard.press('i');
  await field.waitFor();
  const replacement=await field.inputValue();
  assert.ok(replacement && replacement!==invite);
  await esc(host);
  await host.locator('#private-panel').waitFor({state:'hidden'});
  assert.ok(await menu(host).isHidden());

  stage='spectator with hidden HUD';
  await viewer.bringToFront();
  await viewer.locator('#open-match-menu').click();
  await action(viewer,'controls').click();
  await menu(viewer).locator('.match-controls').getByText('Change camera').waitFor();
  await esc(viewer);
  await esc(viewer);
  assert.ok(await menu(viewer).isHidden());
  await viewer.keyboard.press('h');
  await viewer.locator('.local-spectator').waitFor({state:'hidden'});
  await openMenu(viewer);
  await capture(viewer,'spectator');
  await quit(viewer,'spectator');
  await advance(host);
  stage='host controls and new viewer invitation';
  await openMenu(host);
  await capture(host,'host');
  const network=action(host,'network');
  await network.click();
  assert.equal(await network.getAttribute('aria-pressed'),'true');
  await network.click();
  assert.equal(await network.getAttribute('aria-pressed'),'false');
  await action(host,'manage').click();
  await host.locator('#private-panel').waitFor();
  const nextWatch=await spectatorInvite(host);
  assert.ok(nextWatch && nextWatch!==watch);
  await esc(host);
  await action(host,'resume').waitFor();
  await advance(host);
  console.log('Guest and hidden-HUD spectator left for the lobby. Both slots reopened during play.');

  stage='admit replacements';
  await Promise.all([guest.goto(replacement,navigation),viewer.goto(nextWatch,navigation)]);
  await playing();
  assert.equal(await guest.evaluate(()=>__localMatch.seat),seat);
  await host.waitForFunction(seat=>__localMatch.state.peerReserveMs===null &&
    __localMatch.state.players.some(p=>p.id===seat && p.human),seat);
  await openMenu(guest);
  await action(guest,'options').click();
  const settings=menu(guest).locator('.local-settings');
  assert.equal(await settings.locator('#local-vol').inputValue(),'0');
  assert.equal(await settings.locator('#local-sens').inputValue(),'3');
  assert.equal(await settings.locator('#local-fov').inputValue(),'95');
  assert.equal(await settings.locator('[name=fastSwitch]').isChecked(),false);
  stage='host ends live match';
  await host.bringToFront();
  await quit(host,'host');
  for (const p of [guest,viewer]) {
    await p.waitForFunction(()=>__localMatch.connection==='closed');
    assert.ok(await menu(p).isHidden());
    await p.locator('.local-notice').waitFor();
  }
  assert.equal(server.active,false);
  assert.deepEqual(errors,[]);
  console.log('Settings persisted. Confirmed host exit closed both replacements and retired the room.');
} catch (error) {
  const line=error.stack?.match(/match-menu\.mjs:\d+/g)?.join(', ') || 'browser';
  throw Error(stage+' failed at '+line+' ('+error.name+'). '+errors.slice(0,3).join(', '));
} finally {
  await browser.close();
  await server?.close();
}
