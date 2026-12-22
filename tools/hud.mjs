// Two private players on an ephemeral loopback server. Use real key and
// mouse events. Do not write the system clipboard or log invitation URLs.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const {values}=parseArgs({options:{mode:{type:'string'},round:{type:'boolean'}}});
if (values.mode && !['coop','versus'].includes(values.mode)) throw Error('Use --mode coop or --mode versus');
const output=new URL('../output/',import.meta.url);
await mkdir(output,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server,stage;

async function controls(page,role,seat) {
  stage=role+' focus and pointer capture';
  await page.bringToFront();
  await page.mouse.click(640,360);
  await page.waitForFunction(()=>document.hasFocus() && !document.hidden);
  // Headless and embedded browsers can leave pointer lock pending or
  // reject it. The same real mouse actions must work without capture.
  await page.waitForTimeout(900);
  const before=await page.evaluate(()=>{
    const {seat,state,ack}=window.__localMatch;
    const me=state.players.find(p=>p.id===seat);
    return {ack,position:me.position,yaw:me.yaw,ammo:me.ammo[me.weapon].ammo,
      locked:!!document.pointerLockElement};
  });
  stage=role+' movement, aim, fire and server acknowledgement';
  const key=role==='host'?'w':'d';
  await page.keyboard.down(key);
  await page.mouse.down();
  try {
    await page.mouse.move(710,368,{steps:6});
    await page.waitForFunction(({before,seat,role})=>{
      const client=window.__localMatch;
      const me=client.state.players.find(p=>p.id===seat);
      return client.seat===seat && client.role===role && window.__G.spectator.target?.id===seat &&
        client.ack>before.ack && me.ammo[me.weapon]?.ammo<before.ammo && Math.cos(me.yaw-before.yaw)<.9999 &&
        Math.hypot(me.position.x-before.position.x,me.position.z-before.position.z)>.1;
    },{before,seat,role},{timeout:4500});
  } finally {
    await page.mouse.up();
    await page.keyboard.up(key);
  }
  console.log(seat,'moved, aimed and fired with',before.locked?'pointer lock':'unlocked mouse input');
}

async function hud(page) {
  stage='native reticle and painted radar';
  await page.waitForFunction(()=>{
    const root=document.querySelector('#cp-local');
    const cross=root.querySelector('.h-cross'), radar=root.querySelector('.tactical-radar canvas');
    const centerDot=cross?.querySelector('.c-dot');
    if (!radar?.offsetWidth || !centerDot?.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
    const dot=centerDot.getBoundingClientRect();
    if (Math.abs(dot.x+dot.width/2-innerWidth/2)>1 || Math.abs(dot.y+dot.height/2-innerHeight/2)>1) return false;
    const bone=getComputedStyle(document.documentElement).getPropertyValue('--bone').trim();
    const expected='rgb('+bone.slice(1).match(/../g).map(n=>parseInt(n,16)).join(', ')+')';
    const parts=['t','b','l','r','dot'].every(id=>{
      const node=cross.querySelector('.c-'+id);
      if (!node || !node.offsetHeight || getComputedStyle(node).visibility!=='visible') return false;
      return getComputedStyle(node).backgroundColor===expected;
    });
    const top=cross.querySelector('.c-t')?.getBoundingClientRect();
    if (!top || top.bottom>dot.top-2) return false;
    const center=radar.getContext('2d').getImageData(radar.width/2,radar.height/2,1,1).data;
    return parts && center[3]===255 && center[0]>230 && center[1]>230 && center[2]>230;
  },null,{timeout:5000});
  stage='control guide and radar overview';
  await page.keyboard.down('F1');
  try { await page.locator('#cp-local .local-help').waitFor({state:'visible',timeout:2000}); }
  finally { await page.keyboard.up('F1'); }
  await page.locator('#cp-local .local-help').waitFor({state:'hidden',timeout:2000});
  const wide=page.locator('#cp-local .tactical-radar[data-zoom="overview"]');
  await page.keyboard.down('Alt');
  try { await wide.waitFor({state:'visible',timeout:2000}); }
  finally { await page.keyboard.up('Alt'); }
  await wide.waitFor({state:'hidden',timeout:2000});
  stage='hybrid and retro radar';
  for (const mode of ['retro','hybrid']) {
    await page.keyboard.press('m');
    await page.waitForFunction(mode=>document.querySelector('#cp-local .tactical-radar').dataset.mode===mode,
      mode,{timeout:2500});
  }
}

async function scoreboard(page,name) {
  stage='Tab roster and live statistics';
  const board=page.locator('#cp-local .cp-match-scoreboard');
  await page.keyboard.down('Tab');
  try {
    await board.waitFor({state:'visible',timeout:3000});
    // A later snapshot must leave the held scoreboard open after death.
    await page.waitForFunction(tick=>window.__localMatch.tick>tick+6,await page.evaluate(()=>window.__localMatch.tick),
      {timeout:3000});
    assert.ok(await board.isVisible());
    assert.ok(!await page.locator('#cp-local .local-help').isVisible());
    await page.waitForFunction(()=>{
      const {state}=window.__localMatch;
      const groups=document.querySelectorAll('#cp-local .cp-match-scoreboard .cp-score-team');
      return groups.length===2 && ['OPS','MRC'].every(team=>{
        const group=[...groups].find(g=>g.querySelector('h3').textContent.includes(team));
        if (!group || group.querySelectorAll('th').length<4) return false;
        const rows=[...group.querySelectorAll('tr')].filter(row=>row.querySelector('td'));
        const players=state.players.filter(p=>p.team===team);
        if (rows.length!==5 || players.length!==5) return false;
        return rows.every((row,i)=>{
          const cells=row.querySelectorAll('td'),p=players[i];
          return cells[0].textContent.trim() && row.classList.contains('eliminated')===!p.alive &&
            [p.kills,p.deaths,p.points].every((n,j)=>cells[j+1].textContent.trim()===String(n));
        });
      });
    },null,{timeout:3000});
    if (name) await page.screenshot({path:output.pathname+'hud-'+name+'-scoreboard.png'});
  } finally { await page.keyboard.up('Tab'); }
  await board.waitFor({state:'hidden',timeout:2000});
}

async function play(mode) {
  const options={waitUntil:'domcontentloaded'};
  const host=await browser.newPage({viewport:{width:1280,height:720},locale:'en-US'});
  const guest=await browser.newPage({viewport:{width:1280,height:720},locale:'fr-CA'});
  const pages=[host,guest];
  let errors=0;
  for (const page of pages) {
    page.on('pageerror',()=>errors++);
    page.on('console',m=>{ if (m.type()==='error') errors++; });
    page.setDefaultTimeout(75000);
  }
  try {
    stage='host copies the invitation';
    await host.addInitScript(deny=>{
      Object.defineProperty(navigator,'clipboard',{value:{async writeText(value) {
        window.copyMatched=value===document.querySelector('#invite-link').value;
      }}});
      if (deny) Element.prototype.requestPointerLock=async()=>{throw new DOMException('Denied','NotAllowedError');};
    },mode==='versus');
    await host.goto(server.url+'/private/'+mode,options);
    await host.locator('#copy-invite').click();
    assert.ok(await host.evaluate(()=>window.copyMatched));
    const link=await host.locator('#invite-link').inputValue();
    assert.ok(link.startsWith(server.url+'/invite/'+mode+'/'));
    stage='guest admission';
    if (mode==='versus') await guest.addInitScript(()=>{Element.prototype.requestPointerLock=undefined;});
    await guest.goto(link,options);
    await Promise.all(pages.map(page=>page.waitForFunction(()=>window.__localMatch?.connection==='playing' &&
      window.__localMatch.state.phase==='live' && window.__localMatch.state.players.filter(p=>!p.human).length===8)));
    await controls(host,'host','OPS-0');
    await controls(guest,'guest',mode==='coop'?'OPS-1':'MRC-1');
    for (const page of pages) {
      await page.bringToFront();
      await hud(page);
      const name=mode+'-'+(page===host?'host':'guest');
      await page.screenshot({path:output.pathname+'hud-'+name+'-playing.png'});
      await scoreboard(page,name);
    }
    if (values.round) {
      stage='eliminated roster and non-zero stats';
      await host.bringToFront();
      // Move out of spawn to increase the chance of testing a local death.
      await host.keyboard.down('w');
      try { await host.waitForFunction(()=>window.__localMatch.state.players.some(p=>!p.alive && p.deaths>0)); }
      finally { await host.keyboard.up('w'); }
      await scoreboard(host);
      await host.waitForFunction(()=>{
        const {state}=window.__localMatch;
        return state.round===2 || state.players.some(p=>p.human && !p.alive);
      },null,{timeout:160000});
      for (const page of pages) {
        if (!await page.evaluate(()=>{
          const {seat,state}=window.__localMatch;
          return !state.players.find(p=>p.id===seat).alive;
        })) continue;
        await page.bringToFront();
        await scoreboard(page,mode+'-eliminated');
        console.log(mode,page===host?'host':'guest','held Tab while eliminated');
      }
      stage='next round';
      await host.bringToFront();
      await host.waitForFunction(()=>window.__localMatch.state.round===2,null,{timeout:160000});
      await scoreboard(host);
      await hud(host);
    }
    assert.equal(errors,0);
    console.log(mode,'both players passed controls, crosshair, radar modes and scoreboard');
  } catch (error) {
    // Even navigation failures can contain a complete invitation.
    const line=error.stack?.match(/hud\.mjs:\d+:\d+/)?.[0] || 'browser';
    throw Error(mode+' failed at '+stage+' ('+error.name+', '+line+')');
  } finally {
    await Promise.all(pages.map(page=>page.close()));
  }
}

try {
  server=await startServer({port:0});
  for (const mode of values.mode?[values.mode]:['coop','versus']) await play(mode);
} finally {
  await browser.close();
  await server?.close();
}
