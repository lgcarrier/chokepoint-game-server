import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {dist} from '../src/game.mjs';
import {operatorRoster} from '../src/operators.mjs';
import {createPrivateRooms} from '../src/private.mjs';

const profile=fields=>({type:'lobby',...fields});
const ready=profile({ready:true});
const roles=lobby=>lobby.players.map(p=>p.role);
const ids=lobby=>lobby.players.map(p=>p.seat);
const votes=lobby=>lobby.players.map(p=>p.ready);
const operators=lobby=>lobby.players.map(p=>p.operator);

function fixture(t,mode='coop',options={}) {
  let clock=0;
  t.mock.method(performance,'now',()=>clock);
  const rooms=createPrivateRooms({allowLobby:true,reserveMs:90_000,maxRooms:1});
  function advance(ms) { rooms.advance(clock+=ms); }
  function open(packet) {
    const peer={};
    const session=rooms.connect({
      send(p) {
        peer[p.type]=p;
        if (p.type==='restart') peer.order=[];
        if (peer.order && peer.order.length<3) peer.order.push(p.type);
      },
      close() { peer.closedTransport=true; },
    },packet);
    assert.equal(session.error,undefined);
    return Object.assign(peer,session);
  }
  const host=open({type:'create',mode,lobby:true,...options});
  const {room,invite}=host.welcome;
  function guest() { return open({type:'join',room,invite}); }
  function resume({welcome}) { return open({type:'resume',room,token:welcome.token}); }
  function spectator() {
    host.input({type:'inviteSpectator'});
    return open({type:'watch',room,invite:host.spectator.invite});
  }
  return {rooms,advance,open,room,host,guest,resume,spectator};
}

test('only opted-in private rooms accept the lobby schema',()=>{
  const create={type:'create',mode:'coop',lobby:true};
  assert.equal(createPrivateRooms().connect({},create).error,'invalidJoin');
  const rooms=createPrivateRooms({allowLobby:true});
  for (const fields of [{team:'Blue'},{name:4},{seat:1},{lobby:1},{lobby:false},{ready:true}])
    assert.equal(rooms.connect({},{...create,...fields}).error,'invalidJoin');
  let welcome;
  const host=rooms.connect({send(p){if (p.type==='welcome') welcome=p;}},{type:'create',mode:'coop'});
  assert.equal(host.input(ready),false);
  assert.equal(host.input(profile({operator:'navtac'})),false);
  let last;
  rooms.connect({send(p){last=p;}},{type:'join',room:welcome.room,invite:welcome.invite});
  assert.equal(last.status,'playing');
});

test('operator choices match the built team rosters',async()=>{
  const {OPS,MRC}=JSON.parse(await readFile(join(dist,'assets/vintage/roster.json'),'utf8'));
  assert.deepEqual(operatorRoster,{OPS,MRC});
});

test('only the owner can pick a team operator and only during setup',t=>{
  const f=fixture(t,'versus');
  const {host,advance}=f;
  const guest=f.guest(),watch=f.spectator();
  const pick=operator=>profile({operator});
  assert.deepEqual(operators(host.lobby),['gi_7','red_cell']);
  for (const invalid of [null,'vip','NAVTAC','__proto__',['navtac'],42,{}])
    assert.equal(host.input(pick(invalid)),false);
  for (const extra of [{name:'Alias'},{seat:'MRC-1'},{team:'OPS'},{ready:true}])
    assert.equal(guest.input({...pick('cold_front'),...extra}),false);
  assert.ok(watch.input(pick('navtac')));
  assert.equal(watch.error.code,'forbidden');
  assert.deepEqual(operators(host.lobby),['gi_7','red_cell']);
  host.input(ready);
  assert.ok(host.input(pick('c_squadron')));
  assert.ok(guest.input(pick('free_rifles')));
  for (const peer of [host,guest,watch]) {
    assert.deepEqual(operators(peer.lobby),['c_squadron','free_rifles']);
    assert.deepEqual(votes(peer.lobby),[true,false]);
    assert.ok(peer.state.players.every(p=>!('operator' in p) && !('skin' in p)));
  }
  guest.input(profile({team:'OPS'}));
  assert.ok(guest.input(pick('cold_front'))); // Stale Mercs click.
  assert.deepEqual(operators(host.lobby),['jackal_crew','sonder_9']);
  guest.input(pick('navtac'));
  host.input(profile({team:'OPS'}));
  assert.deepEqual(operators(host.lobby),['c_squadron','free_rifles']);
  guest.leave();
  const back=f.resume(guest);
  assert.deepEqual(operators(back.lobby),['c_squadron','free_rifles']);
  host.input(ready);
  back.input(ready);
  assert.ok(back.input(pick('cold_front')));
  assert.equal(host.lobby.stage,'countdown');
  assert.deepEqual(operators(host.lobby),['c_squadron','free_rifles']);
  advance(3000);
  assert.ok(host.input(pick('navtac')));
  assert.deepEqual(operators(watch.lobby),['c_squadron','free_rifles']);
  assert.equal(host.state.players.find(p=>p.id==='OPS-0').money,800);
});

test('trusted names, team changes, countdown cancellation and spectator restrictions',t=>{
  const f=fixture(t,'coop',{name:'   Rene\u0301  <L>\u202e! ',team:'MRC'});
  const {host,advance}=f;
  assert.equal(host.welcome.role,'host');
  assert.equal(host.welcome.seat,'MRC-0');
  assert.equal(host.lobby.players[0].name,'René L');
  const observer=f.spectator();
  assert.equal(observer.input(ready),true);
  assert.equal(observer.error.code,'forbidden');
  assert.equal(host.input(ready),true);
  advance(5000);
  assert.equal(host.state.tick,0);
  assert.equal(host.lobby.stage,'setup');
  const guest=f.guest();
  assert.equal(guest.welcome.seat,'MRC-1');
  for (const fields of [{},{team:'ops'},{seat:'OPS-0'},{role:'host'},{name:null},{ready:'yes'}])
    assert.equal(guest.input(profile(fields)),false);
  guest.input(profile({team:'OPS',name:'A'.repeat(40),ready:true}));
  assert.deepEqual(votes(host.lobby),[false,false]);
  assert.deepEqual(roles(host.lobby),['host','guest']);
  assert.deepEqual(ids(observer.lobby),['OPS-0','OPS-1']);
  assert.equal(observer.lobby.players[1].name,'A'.repeat(18));
  assert.deepEqual(guest.state.players.filter(p=>p.human).map(p=>p.id),ids(host.lobby));
  assert.equal(guest.state.players.find(p=>p.id==='OPS-1').money,800);
  assert.equal(JSON.stringify(observer.lobby).includes(host.welcome.token),false);
  host.input(ready);
  guest.input(ready);
  assert.equal(observer.lobby.seconds,3);
  advance(1000);
  assert.equal(guest.lobby.seconds,2);
  guest.input(profile({ready:false}));
  advance(3000);
  assert.equal(host.lobby.stage,'setup');
  assert.deepEqual(votes(host.lobby),[false,false]);
  host.input(ready);
  guest.input(ready);
  advance(2999);
  assert.equal(observer.lobby.seconds,1);
  guest.leave();
  advance(5);
  assert.equal(host.lobby.stage,'setup');
  assert.deepEqual(votes(host.lobby),[false,false]);
  assert.equal(host.lobby.players[1].reserveMs,90_000);
  const back=f.resume(guest);
  assert.equal(guest.input(ready),false);
  assert.equal(back.welcome.seat,'OPS-1');
  assert.equal(back.lobby.players[1].name,'A'.repeat(18));
  back.input(ready);
  host.input(ready);
  advance(2999);
  assert.equal(back.state.status,'waiting');
  advance(1);
  assert.equal(back.state.status,'playing');
  assert.equal(back.state.tick,0);
  assert.equal(observer.lobby.stage,'playing');
  assert.deepEqual(votes(observer.lobby),[false,false]);
  back.input(profile({team:'MRC',ready:true}));
  assert.deepEqual(ids(host.lobby),['OPS-0','OPS-1']);
  assert.equal(host.lobby.stage,'playing');
});

test('versus keeps roles, filtered views, and 90 second reservations across side changes',t=>{
  const f=fixture(t,'versus',{fairPlay:true});
  const {host,advance}=f;
  const guest=f.guest();
  for (const team of ['OPS','MRC','OPS']) guest.input(profile({team,name:'Guest'}));
  assert.deepEqual(ids(host.lobby),['MRC-0','OPS-1']);
  assert.equal(host.state.players.find(p=>p.id==='MRC-0').money,800);
  assert.equal(host.state.players.find(p=>p.id==='OPS-1').hidden,true);
  host.leave();
  const back=f.resume(host);
  assert.equal(back.welcome.role,'host');
  assert.equal(back.welcome.seat,'MRC-0');
  guest.input({type:'cancel'});
  assert.equal(guest.error.code,'forbidden');
  back.input(ready);
  guest.input(ready);
  advance(3000);
  guest.leave();
  advance(89_999);
  assert.equal(back.state.players.find(p=>p.id==='OPS-1').human,false);
  back.input({type:'invite'});
  assert.equal(back.error.code,'seatReserved');
  advance(1);
  assert.equal(back.lobby.players[1].reserveMs,0);
  assert.equal(back.lobby.players[1].name,'');
  back.input({type:'invite'});
  const next=f.open({type:'join',room:f.room,invite:back.invite.invite});
  assert.equal(next.welcome.seat,'OPS-1');
  assert.equal(next.state.players.find(p=>p.id==='OPS-1').human,true);
  assert.equal(f.rooms.connect({},{type:'resume',room:f.room,token:guest.welcome.token}).error,'invalidToken');
  back.input({type:'cancel'});
  assert.equal(next.closed.reason,'cancelled');
});

test('a relay burst preserves a purchase, a single fire tap and the final release under changing aim',t=>{
  const {host,guest,advance}=fixture(t);
  const friend=guest();
  host.input(ready);
  friend.input(ready);
  advance(3000);
  const me=()=>host.state.players.find(p=>p.id==='OPS-0');
  let seq=0;
  function burst(first) {
    for (let i=0;i<22;i++) {
      const input={yaw:i/100,...(i===0 && first)};
      assert.ok(host.input({type:'input',seq:++seq,input}));
    }
    advance(84);
    advance(36);
    assert.equal(host.state.ack,seq);
  }
  burst({buy:'ballistic_vest'});
  assert.equal(me().money,150);
  for (let i=0;i<100 && host.state.phase!=='live';i++) advance(84);
  assert.equal(host.state.phase,'live');
  const ammo=()=>me().ammo[me().weapon].ammo;
  const before=ammo();
  burst({fire:true});
  assert.equal(ammo(),before-1);
  assert.equal(me().yaw,.21);
  for (let i=0;i<5;i++) advance(84);
  assert.equal(ammo(),before-1);
});

test('a complete scripted Frimas match can replay in the same room with the same viewer',t=>{
  const f=fixture(t);
  const {host,advance}=f;
  const guest=f.guest(), observer=f.spectator();
  guest.input(profile({operator:'navtac'}));
  host.input(ready);
  guest.input(ready);
  advance(3000);
  assert.ok(guest.input({type:'input',seq:45,input:{buy:'ballistic_vest'}}));
  // Advance real rounds including halftime. The room caps work at five
  // authoritative ticks per turn, independent of the virtual clock.
  let switched=false;
  for (let i=0;i<90_000 && host.lobby.stage==='playing';i++) {
    advance(84);
    if (!switched && host.state.players.find(p=>p.id==='OPS-0').team==='MRC') {
      assert.deepEqual(operators(observer.lobby),['jackal_crew','red_cell']);
      switched=true;
    }
  }
  assert.ok(switched);
  assert.equal(host.lobby.stage,'ended');
  assert.equal(host.state.phase,'matchEnd');
  assert.deepEqual(host.lobby.score,host.state.score);
  assert.equal(host.lobby.match,1);
  assert.equal(guest.state.ack,45);
  host.input(ready);
  guest.input(ready);
  assert.equal(observer.lobby.stage,'countdown');
  guest.leave();
  advance(4000);
  assert.equal(observer.lobby.stage,'ended');
  assert.deepEqual(votes(observer.lobby),[false,false]);
  const back=f.resume(guest);
  back.input(ready);
  host.input(ready);
  advance(3000);
  for (const peer of [host,back,observer]) {
    assert.equal(peer.restart.match,2);
    assert.deepEqual(peer.order,['restart','lobby','state']);
    assert.equal(peer.lobby.match,2);
    assert.equal(peer.lobby.stage,'playing');
    assert.deepEqual(operators(peer.lobby),['gi_7','navtac']);
    assert.equal(peer.state.tick,0);
    assert.equal(peer.state.round,1);
    assert.deepEqual(peer.state.score,{OPS:0,MRC:0});
    assert.equal(peer.state.players.filter(p=>p.human).length,2);
  }
  assert.equal(back.state.ack,0);
  assert.equal(back.state.players.find(p=>p.id==='OPS-1').money,800);
  assert.ok(back.input({type:'input',seq:1,input:{buy:'ballistic_vest'}}));
  advance(84);
  assert.equal(back.state.ack,1);
  assert.equal(observer.state.tick,3);
  host.input({type:'revokeSpectator'});
  assert.equal(observer.closed.reason,'revoked');
});
