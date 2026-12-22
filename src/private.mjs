import {randomBytes,randomUUID} from 'node:crypto';
import {modes} from './game.mjs';
import {createRoom} from './room.mjs';

const error=code=>({error:code});
const only=(packet,...keys)=>Object.keys(packet).every(k=>k==='type'||keys.includes(k));

// Public room identity, one-use guest invitation and per-seat reconnect
// tokens are separate. This registry never exposes a list of running rooms.
export function createPrivateRooms({inviteMs=300_000,reserveMs=30_000,waitingMs=600_000,maxRooms=4}={}) {
  const rooms=new Map();
  for (const value of [inviteMs,reserveMs,waitingMs,maxRooms]) {
    if (!Number.isSafeInteger(value) || value<=0) throw RangeError('Invalid private room limit');
  }

  function create(mode,client) {
    const room=randomUUID();
    const game=createRoom(mode,{reserveMs});
    const waitingUntil=performance.now()+waitingMs;
    const peers=new Set();
    let secret,expires,closed=false;

    function renew() {
      secret=randomBytes(32).toString('base64url');
      expires=performance.now()+inviteMs;
    }
    function invite() {
      const deadline=game.status==='waiting' ? Math.min(expires,waitingUntil) : expires;
      const left=Math.ceil(deadline-performance.now());
      if (secret && left>0) return {invite:secret,expiresInMs:left};
    }
    function close(reason) {
      closed=true;
      secret=undefined;
      rooms.delete(room);
      for (const client of peers) {
        client.send({type:'closed',reason});
        client.close();
      }
      peers.clear();
    }
    function attach(client,token,slot) {
      let host;
      const session=game.join({
        send(packet) {
          if (packet.type==='welcome') {
            host=packet.seat===modes.get(mode)[0];
            Object.assign(packet,{room,role:host?'host':'guest',reserveMs});
            if (host) Object.assign(packet,invite());
          } else if (packet.type==='state') {
            // null for a connected peer, zero for a free slot, otherwise
            // the remaining exclusive return window in milliseconds.
            packet.peerReserveMs=game.reservation(host?1:0);
          }
          client.send(packet);
        },
      },token,slot);
      if (session.error) return session;
      peers.add(client);
      return {
        input(packet) {
          if (closed) return true;
          if (packet.type!=='invite' && packet.type!=='cancel') return session.input(packet);
          if (!only(packet)) return false;
          if (!host) client.send({type:'error',code:'forbidden'});
          else if (packet.type==='cancel') close('cancelled');
          else if (game.reservation(1)!==0 || game.status==='ended') client.send({type:'error',code:'seatReserved'});
          else {
            renew();
            client.send({type:'invite',...invite()});
          }
          return true;
        },
        leave() {
          peers.delete(client);
          session.leave();
        },
      };
    }
    function isExpired(now) {
      return game.expired(now) ||
        (game.status==='waiting' && (now>=waitingUntil || game.reservation(0,now)===0));
    }
    function admit(client,packet) {
      // The timer can run late. Never allow an expired room to be revived
      // between its deadline and the next scheduler pass.
      if (closed || isExpired(performance.now()) || game.status==='ended')
        return error(packet.type==='resume' ? 'invalidToken' : 'invalidInvite');
      if (packet.type==='resume') {
        // A browser can reconnect before the old socket fails its heartbeat.
        // Don't evict a live player or invalidate a legitimate retry.
        if (game.hasActiveToken(packet.token)) return error('seatBusy');
        return attach(client,packet.token);
      }
      if (!secret || packet.invite!==secret || !invite() || game.reservation(1)!==0) return error('invalidInvite');
      // Consume synchronously before any welcome frame. A second request
      // using the same invitation can never claim this or another slot.
      secret=undefined;
      return attach(client,undefined,1);
    }
    function advance(now) {
      if (isExpired(now)) close('expired');
      else if (game.status==='ended') close('ended');
      else game.advance(now);
    }
    renew();
    rooms.set(room,{admit,advance});
    return attach(client,undefined,0);
  }

  function connect(client,packet) {
    if (packet.type==='create') {
      if (!only(packet,'mode') || !modes.has(packet.mode)) return error('invalidJoin');
      if (rooms.size>=maxRooms) return error('capacity');
      return create(packet.mode,client);
    }
    const resume=packet.type==='resume', field=resume?'token':'invite';
    if ((!resume && packet.type!=='join') || !only(packet,'room',field)) return error('invalidJoin');
    const record=rooms.get(packet.room);
    if (!record || typeof packet[field]!=='string' || !packet[field]) return error(resume?'invalidToken':'invalidInvite');
    return record.admit(client,packet);
  }
  return {connect,advance(now) { for (const record of rooms.values()) record.advance(now); }};
}
