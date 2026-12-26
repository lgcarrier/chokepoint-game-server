import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateRooms} from '../src/private.mjs';

// Exercise deadlines exactly, including the period before the scheduler
// notices an expiry. The fake transport delays leave() until explicitly called.
function client() {
  const frames=[];
  return {send(packet){ frames.push(packet); },close(){this.closed=true;},
    get hello(){return frames[0];}, get last(){return frames.at(-1);},
    get spectator(){return frames.findLast(packet=>packet.type==='spectator');}};
}
function fixture(t) {
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  const rooms=createPrivateRooms({inviteMs:1000,reserveMs:2000,waitingMs:20000});
  const owner=client();
  const host=rooms.connect(owner,{type:'create',mode:'coop'});
  const {room,mode,invite}=owner.hello;
  function link() {
    host.input({type:'inviteSpectator'});
    assert.equal(owner.spectator.status,'invited');
    return {room,mode,invite:owner.spectator.invite,spectator:true};
  }
  return {rooms,owner,host,link,ticket:{mode,room,invite},advance:()=>rooms.advance(now),delay:ms=>now+=ms};
}

test('independent viewer invitation, loading grant and reconnect deadlines cannot revive a slot',t=>{
  const {rooms,owner,host,link,delay,advance,ticket}=fixture(t);
  const first=link();
  delay(1000);
  assert.ok(!rooms.redeem(first));
  assert.equal(rooms.connect(client(),{type:'watch',room:first.room,invite:first.invite}).error,'invalidInvite');
  advance();
  assert.equal(owner.spectator.status,'off');

  const loading=rooms.redeem(link());
  assert.equal(owner.spectator.status,'loading');
  delay(1000);
  assert.ok(!rooms.authorized(loading.key));
  assert.equal(rooms.connectGuest(client(),loading).error,'invalidToken');
  advance();
  assert.equal(owner.spectator.status,'off');

  const old=rooms.redeem(link());
  const grant=rooms.redeem(link());
  assert.ok(!rooms.authorized(old.key));
  assert.equal(rooms.connectGuest(client(),old).error,'invalidToken');
  assert.ok(grant.spectator && rooms.authorized(grant.key)===grant);
  assert.equal(rooms.connectGuest(client(),{...grant,spectator:false}).error,'invalidToken');
  host.input({type:'invite'});
  const player=rooms.redeem({...ticket,invite:owner.last.invite});
  assert.ok(rooms.authorized(player.key)===player && rooms.authorized(grant.key)===grant);
  const viewer=client();
  const session=rooms.connectGuest(viewer,grant);
  assert.equal(viewer.hello.role,'spectator');
  assert.ok(!viewer.hello.token && !viewer.hello.invite);
  assert.equal(rooms.connectGuest(client(),grant).error,'seatBusy');
  assert.equal(rooms.connect(client(),{type:'resume',room:grant.room,token:grant.key}).error,'invalidToken');
  session.leave();
  assert.equal(owner.spectator.status,'reserved');
  delay(1999);
  const back=rooms.connectGuest(client(),grant);
  assert.equal(owner.spectator.status,'connected');
  back.leave();
  delay(2000);
  assert.ok(!rooms.authorized(grant.key));
  assert.equal(rooms.connectGuest(client(),grant).error,'invalidToken');
  // The player download window expires on this same scheduler pass.
  advance();
  assert.equal(owner.spectator.status,'off');
  assert.ok(!rooms.authorized(player.key));
});

test('revocation detaches immediately and a viewer never extends the player-only room lifetime',t=>{
  const {rooms,owner,host,link,delay,advance,ticket}=fixture(t);
  const viewer=client(), grant=rooms.redeem(link());
  const old=rooms.connectGuest(viewer,grant);
  const guest=rooms.connect(client(),{type:'join',room:ticket.room,invite:ticket.invite});
  const replacement=client();
  const fresh=rooms.redeem(link());
  rooms.connectGuest(replacement,fresh);
  assert.ok(viewer.closed && !rooms.authorized(grant.key));
  old.leave();
  assert.equal(owner.spectator.status,'connected');
  delay(100);
  advance();
  assert.equal(viewer.last.reason,'revoked');
  assert.ok(replacement.last.tick>0);
  host.leave();
  guest.leave();
  delay(1999);
  advance();
  assert.equal(rooms.size,1);
  delay(1);
  assert.ok(!rooms.authorized(fresh.key));
  advance();
  assert.equal(rooms.size,0);
  assert.ok(replacement.closed && replacement.last.reason==='expired');
});

test('watching a waiting room neither starts its clock nor extends its waiting deadline',t=>{
  const {rooms,link,delay,advance}=fixture(t);
  const viewer=client(), grant=rooms.redeem(link());
  rooms.connectGuest(viewer,grant);
  delay(19999);
  advance();
  assert.equal(viewer.last.status,'waiting');
  assert.equal(viewer.last.tick,0);
  delay(1);
  advance();
  assert.ok(viewer.closed && viewer.last.reason==='expired');
  assert.equal(rooms.size,0);
});

test('voluntary guest and viewer exits revoke HTTPS grants without reserving a replacement',t=>{
  const {rooms,owner,host,link,ticket}=fixture(t);
  const guest=client(),viewer=client();
  const playerGrant=rooms.redeem(ticket),viewerGrant=rooms.redeem(link());
  const player=rooms.connectGuest(guest,playerGrant);
  const watcher=rooms.connectGuest(viewer,viewerGrant);
  for(const [session,peer,grant] of [[watcher,viewer,viewerGrant],[player,guest,playerGrant]]) {
    assert.ok(session.input({type:'leave'}));
    assert.ok(peer.closed);
    assert.deepEqual(peer.last,{type:'closed',reason:'left'});
    assert.ok(!rooms.authorized(grant.key));
    assert.equal(rooms.connectGuest(client(),grant).error,'invalidToken');
  }
  assert.equal(owner.spectator.status,'off');
  host.input({type:'invite'});
  const replacement=rooms.redeem({...ticket,invite:owner.last.invite});
  const next=rooms.redeem(link());
  rooms.connectGuest(client(),replacement);
  rooms.connectGuest(client(),next);
  for(const previous of [player,watcher]) {
    previous.leave();
    assert.equal(previous.input({type:'leave'}),false);
  }
  assert.equal(owner.spectator.status,'connected');
  assert.equal(rooms.connectGuest(client(),replacement).error,'seatBusy');
});
