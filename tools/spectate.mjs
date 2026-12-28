// Exercise the actual camera and UI with deterministic elimination timing.
// Only the browser's incoming copy of a snapshot is changed.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const {values:{mode='versus'}}=parseArgs({options:{mode:{type:'string'}}});
if (!['coop','versus'].includes(mode)) throw Error('Use --mode coop or --mode versus');
const output=new URL('../output/',import.meta.url);
await mkdir(output,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server,errors=0;

async function open(locale) {
  const page=await browser.newPage({viewport:{width:1280,height:720},locale});
  page.setDefaultTimeout(5000);
  page.on('pageerror',()=>errors++);
  page.on('console',m=>{if (m.type()==='error') errors++;});
  return page;
}

async function player(locale) {
  const page=await open(locale);
  const dead=new Set(),scope={},gear={};
  await page.routeWebSocket('**/socket',route=>{
    route.connectToServer().onMessage(data=>{
      if (!dead.size && !gear.id) return route.send(data);
      const packet=JSON.parse(data);
      if (packet.type!=='state') return route.send(data);
      for (const p of packet.players) if (dead.has(p.id)) {
        p.alive=false;
        if ('health' in p) p.health=0;
      }
      const scoped=packet.players.find(p=>p.id===scope.id);
      if (scoped) {
        const weapon=scope.level ? 'apex_338' : 'bauer_a77';
        Object.assign(scoped,{weapon,scoped:!!scope.level,scopeLevel:scope.level,reload:null,drawUntil:0});
        const kit=scoped.observation ?? scoped;
        kit.aiming=!scope.level;
        kit.ammo={[weapon]:{ammo:10,reserve:20}};
      }
      const equipped=packet.players.find(p=>p.id===gear.id);
      if (equipped) {
        Object.assign(equipped,{weapon:gear.weapon,scoped:false,scopeLevel:0,reload:null,drawUntil:0});
        // The server still considers this client alive. Supply the same
        // restricted loadout a real eliminated teammate would receive.
        const kit=equipped.movement ? equipped : (equipped.observation ??= {health:100,armor:0,money:0});
        kit.aiming=false;
        kit.ammo={volk_9x19:{ammo:20,reserve:40}};
        if (gear.held) kit.heldGrenade=gear.held;
        if (gear.action) Object.assign(packet.objective,{actor:gear.id,action:gear.action,progress:1,required:5});
      }
      route.send(JSON.stringify(packet));
    });
  });
  return {page,dead,scope,gear};
}

async function capture(page,label) {
  // Never capture a waiting screen or a host menu with invitation links.
  assert.ok(!await page.locator('#private-panel').isVisible());
  await page.screenshot({path:output.pathname+'spectate-'+mode+'-'+label+'.png',timeout:12000});
}

async function checkFirstPerson(page) {
  await page.waitForFunction(()=>{
    const gun=document.querySelector('.spectator-weapon');
    const {target}=window.__G.spectator;
    return target && gun.checkVisibility({visibilityProperty:true}) && gun.dataset.weapon===target.weapon &&
      Math.hypot(window.__G.camera.position.x-target.position.x,window.__G.camera.position.z-target.position.z)<.01;
  });
}

async function checkCard(page,full) {
  await page.waitForFunction(full=>{
    const card=document.querySelector('#cp-local .local-spectator .sp-card');
    const watched=window.__G.spectator.target;
    const p=window.__localMatch.state.players.find(p=>p.id===watched?.id);
    if (!p || card.hidden || card.dataset.player!==p.id || !!p.observation!==full) return false;
    const rounds=p.observation?.ammo[p.weapon];
    const ammo=rounds ? rounds.ammo+' / '+rounds.reserve : String(p.magazine ?? '');
    return card.querySelector('.sp-gun strong').textContent===window.CPCombatUI.itemName(p.weapon,true) &&
      !!card.querySelector('.local-teammate-vitals').textContent===full &&
      !p.reload && card.querySelector('.sp-ammo').textContent===ammo;
  },full);
}

// Stage only the incoming held item. Check actual painted markers in the
// owner's view and the teammate camera, including a bot priming from a gun.
async function checkReticles(page,gear,id,observing) {
  for (const [weapon,kind,action,held] of [
    ['combat_knife','dot'],['frag_grenade','grenade'],['stun_grenade','grenade'],
    ['smoke_grenade','grenade'],['c4','none'],['c4','none','plant'],
    ['volk_9x19','none','defuse'],['volk_9x19','grenade',null,'smoke_grenade'],
    ['volk_9x19','dynamic'],
  ]) {
    if (held && !observing) continue;
    Object.assign(gear,{id,weapon,kind,action,held});
    await page.waitForFunction(({id,weapon,kind,action,held})=>{
      const {state,seat}=window.__localMatch;
      const actor=window.__G.spectator.target, root=document.querySelector('#cp-local');
      const cross=root.querySelector('.h-cross');
      const visible=el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true});
      if (actor?.id!==id || actor.weapon!==weapon || actor.primedGrenade?.type!==held ||
          (action && (state.objective.actor!==id || state.objective.action!==action)) ||
          cross.dataset.reticle!==kind || visible(root.querySelector('.cp-aim-dot'))) return false;
      if (id===seat && action && !visible(root.querySelector('.cp-match-prompt progress'))) return false;
      if (id===seat && weapon==='c4' && !root.querySelector('.match-ammo-cue').textContent) return false;
      const dot=cross.querySelector('.c-dot');
      const bars=['t','b','l','r'].map(side=>cross.querySelector('.c-'+side));
      if (kind==='none') return !visible(dot) && !bars.some(visible);
      if (kind==='dynamic') return visible(dot) && bars.every(visible);
      const x=innerWidth/2,y=innerHeight/2;
      if (kind==='dot') {
        const rect=dot.getBoundingClientRect();
        return visible(dot) && !bars.some(visible) && rect.width===2 && rect.height===2 &&
          Math.abs(rect.left+1-x)<1 && Math.abs(rect.top+1-y)<1;
      }
      if (visible(dot) || !bars.every(visible)) return false;
      const [t,b,l,r]=bars.map(part=>part.getBoundingClientRect());
      return [t,b].every(rect=>rect.width===2 && rect.height===5) &&
        [l,r].every(rect=>rect.width===5 && rect.height===2) &&
        [y-t.bottom,b.top-y,x-l.right,r.left-x].every(gap=>Math.abs(gap-6)<.5);
    },{...gear});
  }
  gear.id=null;
}

async function exercise({page,dead,scope,gear}) {
  const dock=page.locator('#cp-local .local-spectator');
  const camera=dock.locator('[data-spec=mode]'), target=dock.locator('[data-spec=target]');
  const board=page.locator('#cp-local .cp-match-scoreboard'), clock=page.locator('#cp-local .cp-match-score');
  const {role,seat,team,allies}=await page.evaluate(()=>{
    const {role,seat,state:{players}}=window.__localMatch;
    const {team}=players.find(p=>p.id===seat);
    return {role,seat,team,allies:players.filter(p=>p.id!==seat && p.team===team && p.alive).map(p=>p.id)};
  });
  function follow(id,mode) {
    return page.waitForFunction(({id,mode,team})=>{
      const s=window.__spectator.state(), actor=window.__G.spectator.target;
      return s.active && s.side===team && s.mode===mode && s.target===id &&
        (id===null ? !actor : actor?.id===id && actor.alive && actor.team===team);
    },{id,mode,team});
  }
  assert.equal(allies.length,4);
  await follow(seat,'fpv');
  await checkReticles(page,gear,seat,false);
  // A death and an actor reset must not dismiss an active confirmation.
  const menu=page.locator('#match-menu[open]');
  const confirm=menu.locator('[data-action=confirm]');
  await page.keyboard.press('Escape');
  await menu.locator('[data-action=leave]').click();
  dead.add(seat);
  await dock.waitFor();
  assert.ok(await confirm.isVisible());
  await page.keyboard.press('Escape');
  await menu.locator('[data-action=resume]').click();
  await menu.waitFor({state:'hidden'});
  assert.equal(await camera.inputValue(),'fpv');
  assert.deepEqual(await camera.locator('option').allTextContents(),role==='host' ?
    ['First person','Third person'] : ['Première personne','Troisième personne']);
  assert.deepEqual(await target.evaluate(el=>Array.from(el.options,opt=>opt.value)),allies);
  assert.ok(await target.evaluate(el=>Array.from(el.options).every(o=>o.text.includes(o.value))));
  assert.deepEqual(await page.evaluate(()=>window.__spectator.targets().map(p=>p.id)),allies);
  const first=await target.inputValue(), next=allies[(allies.indexOf(first)+1)%allies.length];
  await follow(first,'fpv');
  await checkCard(page,false);
  if (role==='host') await capture(page,'host');
  await page.keyboard.press('Space');
  await follow(next,'fpv');
  await page.keyboard.press('Shift+Space');
  await follow(first,'fpv');
  await checkFirstPerson(page);
  if (role==='guest') await capture(page,'guest-fpv');
  await checkReticles(page,gear,first,true);
  // Start with the dot in the open rifle optic, then switch to a sniper.
  scope.id=first;
  scope.level=0;
  await page.waitForFunction(()=>{
    const dot=document.querySelector('#cp-local .cp-aim-dot');
    const rect=dot.getBoundingClientRect();
    return dot.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      Math.abs(rect.left+rect.width/2-innerWidth/2)<1 && Math.abs(rect.top+rect.height/2-innerHeight/2)<1 &&
      !document.querySelector('#cp-local .h-cross .c-dot').checkVisibility({visibilityProperty:true});
  });
  // The two observers see different optical steps on the same 74° base FOV.
  scope.level=role==='host' ? 1 : 2;
  await page.waitForFunction(zoom=>{
    const label=document.querySelector('.cp-scope:not([hidden]) > span');
    return label?.textContent===zoom && label.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      document.querySelector('#cp-local .cp-aim-dot').hidden &&
      !document.querySelector('.spectator-weapon').checkVisibility() &&
      !document.querySelector('#cp-local .h-cross .c-dot').checkVisibility({visibilityProperty:true});
  },scope.level===1 ? '2.76×' : '11.48×');
  await page.keyboard.press('v');
  await follow(first,'third');
  assert.equal(await camera.inputValue(),'third');
  await page.waitForFunction(()=>!document.querySelector('.cp-scope:not([hidden])'));
  scope.id=null;

  const pose=await page.evaluate(()=>window.__spectator.state().pose);
  await page.mouse.move(640,360);
  await page.mouse.down();
  await page.mouse.move(717,398,{steps:4});
  await page.mouse.up();
  await page.mouse.wheel(0,100);
  await page.waitForFunction(before=>{
    const {orbitYaw,orbitPitch,distance}=window.__spectator.state().pose;
    return orbitYaw!==before.orbitYaw && orbitPitch!==before.orbitPitch && distance>before.distance;
  },pose);

  await page.keyboard.press('h');
  await dock.waitFor({state:'hidden'});
  assert.ok(!await clock.isVisible());
  await page.keyboard.press('h');
  await dock.waitFor();
  await clock.waitFor();
  await page.keyboard.down('Tab');
  await board.waitFor();
  await page.waitForFunction(t=>window.__localMatch.tick>t+9,await page.evaluate(()=>window.__localMatch.tick));
  assert.ok(await board.isVisible());
  if (role==='guest') await capture(page,'guest-stats');
  await page.keyboard.up('Tab');
  await board.waitFor({state:'hidden'});
  if (role==='host') {
    await page.keyboard.press('i');
    await page.locator('#cancel-private').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#cancel-private').waitFor({state:'hidden'});
  }
  const stats=dock.locator('[data-spec=stats]');
  await stats.click();
  await board.waitFor();
  await stats.click();
  await board.waitFor({state:'hidden'});

  await target.selectOption(next);
  await follow(next,'third');
  dead.add(next);
  const successor=allies[(allies.indexOf(next)+1)%allies.length];
  await follow(successor,'third');
  await page.waitForFunction(id=>document.querySelector('.local-spectator [data-spec=target]').value===id,successor);
  for (const id of allies) dead.add(id);
  await follow(null,'third');
  await page.keyboard.press('Space');
  await page.keyboard.press('v');
  assert.deepEqual(await page.evaluate(()=>window.__spectator.targets()),[]);
  assert.equal(await page.evaluate(()=>window.__G.spectator.target),null);
  await page.keyboard.press('Escape');
  await menu.locator('[data-action=leave]').click();
  dead.clear();
  await follow(seat,'fpv');
  assert.ok(await confirm.isVisible());
  assert.equal(await page.evaluate(()=>document.pointerLockElement===null),true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  await dock.waitFor({state:'hidden'});
  await page.locator('#cp-local .h-cross .c-dot').waitFor();
  console.log(mode,role,seat,'spectator controls, team restrictions and return to player passed');
}

async function observe(host,guest,options) {
  const observer=await open('en-US');
  let inputs=0;
  observer.on('websocket',socket=>socket.on('framesent',({payload})=>{
    if (JSON.parse(payload).type==='input') inputs++;
  }));
  await host.keyboard.press('i');
  await host.locator('#invite-spectator').click();
  const field=host.locator('#spectator-link');
  await field.waitFor();
  const link=await field.inputValue();
  assert.ok(link.startsWith(server.url+'/watch/'+mode+'/') && link.includes('#'));
  await host.keyboard.press('Escape');

  const dock=observer.locator('#cp-local .local-spectator');
  const side=dock.locator('[data-spec=side]'), camera=dock.locator('[data-spec=mode]');
  const target=dock.locator('[data-spec=target]');
  const admitted=()=>observer.waitForFunction(()=>window.__localMatch?.connection==='playing' &&
    window.__localMatch.role==='spectator' && window.__localMatch.seat===null &&
    window.__spectator.state().active && !location.hash,null,{timeout:75000});
  await observer.goto(link,options);
  await admitted();
  await dock.waitFor();
  assert.equal(await side.inputValue(),'both');
  assert.equal(await camera.inputValue(),'fpv');
  assert.equal(await observer.evaluate(()=>window.__spectator.state().mode),'fpv');
  await checkCard(observer,true);
  await checkFirstPerson(observer);
  await capture(observer,'neutral');
  for (const team of ['OPS','MRC']) assert.ok(await target.locator('option[value^="'+team+'-"]').count());

  await host.waitForFunction(()=>window.__localMatch.state.phase==='live',null,{timeout:15000});
  const start=await host.evaluate(()=>window.__localMatch.state.players.find(p=>p.id===window.__localMatch.seat).position);
  await host.keyboard.down('w');
  await host.waitForFunction(({x,z})=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.alive && p.human && Math.hypot(p.position.x-x,p.position.z-z)>.1;
  },start);
  await host.keyboard.up('w');

  await camera.selectOption('ghost');
  await observer.waitForFunction(()=>window.__spectator.state().mode==='ghost');
  await observer.mouse.click(640,360);
  for (const key of 'wasdeq') {
    const before=await observer.evaluate(()=>window.__spectator.state().pose);
    await observer.keyboard.down(key);
    await observer.waitForFunction(({before,key})=>{
      const {mode,pose}=window.__spectator.state();
      const d=key==='e' ? pose.y-before.y : key==='q' ? before.y-pose.y :
        Math.hypot(pose.x-before.x,pose.z-before.z);
      return mode==='ghost' && d>.05;
    },{before,key});
    await observer.keyboard.up(key);
  }
  await capture(observer,'flight');
  const other=await target.evaluate(el=>Array.from(el.options).find(o=>o.value!==el.value).value);
  await target.selectOption(other);
  await observer.waitForFunction(id=>window.__G.spectator.target?.id===id &&
    window.__spectator.state().mode==='fpv',other);
  await camera.selectOption('ghost');
  await side.selectOption('MRC');
  await observer.waitForFunction(()=>window.__spectator.state().side==='MRC' &&
    window.__spectator.state().mode==='fpv' && window.__G.spectator.target?.team==='MRC');
  assert.equal(await camera.locator('option[value=ghost]').count(),0);

  await camera.selectOption('third');
  await observer.reload(options);
  await admitted();
  await dock.waitFor();
  assert.equal(await camera.inputValue(),'fpv');
  await host.keyboard.press('i');
  await host.locator('#revoke-spectator').click();
  await observer.waitForFunction(()=>window.__localMatch.connection==='closed');
  assert.equal(inputs,0);
  for (const page of [host,guest]) {
    await page.waitForFunction(tick=>window.__localMatch.connection==='playing' &&
      window.__localMatch.tick>tick+9,await page.evaluate(()=>window.__localMatch.tick));
  }
  console.log(mode,'neutral spectator, flight, reload and revocation passed');
}

try {
  server=await startServer({port:0});
  const host=await player('en-US'),guest=await player('fr-CA');
  const options={waitUntil:'domcontentloaded',timeout:75000};
  await host.page.goto(server.url+'/private/'+mode,options);
  const field=host.page.locator('#invite-link');
  await field.waitFor({timeout:75000});
  const link=await field.inputValue();
  assert.ok(link.startsWith(server.url+'/invite/'+mode+'/'));
  await guest.page.goto(link,options);
  const clients=[host,guest];
  await Promise.all(clients.map(({page})=>page.waitForFunction(()=>window.__localMatch?.connection==='playing' &&
    window.__G.spectator.target?.id===window.__localMatch.seat,null,{timeout:75000})));
  await Promise.all(clients.map(exercise));
  await observe(host.page,guest.page,options);
  assert.equal(errors,0);
} catch (error) {
  // Navigation failures may include the entire invitation.
  const line=error.stack?.match(/spectate\.mjs:\d+:\d+/g)?.join(', ') || 'browser';
  throw Error(mode+' spectator test failed ('+error.name+', '+line+')');
} finally {
  await browser.close();
  await server?.close();
}
