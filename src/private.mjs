import {randomBytes,randomUUID} from 'node:crypto';
import {modes} from './game.mjs';
import {createRoom} from './room.mjs';

const error=code=>({error:code});
const newSecret=()=>randomBytes(32).toString('base64url');
const hostCommands=new Set(['invite','cancel','inviteSpectator','revokeSpectator']);
const only=(packet,...keys)=>Object.keys(packet).every(k=>k==='type'||keys.includes(k));

// Public room identity, one-use guest invitation and per-seat reconnect
// tokens are separate. This registry never exposes a list of running rooms.
export function createPrivateRooms({inviteMs=300_000,reserveMs=30_000,waitingMs=600_000,maxRooms=4,fairPlay=false}={}) {
  const rooms=new Map();
  for (const value of [inviteMs,reserveMs,waitingMs,maxRooms]) {
    if (!Number.isSafeInteger(value) || value<=0) throw RangeError('Invalid private room limit');
  }

  function create(mode,client,requested) {
    const filtered=mode==='versus' && (fairPlay || requested===true);
    const room=randomUUID();
    const game=createRoom(mode,{reserveMs,fairPlay:filtered});
    const waitingUntil=performance.now()+waitingMs;
    const peers=new Set();
    let secret,expires,closed=false,grant,owner,viewer;

    function renew() {
      // A guest who opened the link but hasn't loaded the game can be
      // replaced by the host. A connected or reserved seat cannot.
      grant=undefined;
      secret=newSecret();
      expires=performance.now()+inviteMs;
    }
    function invite() {
      const deadline=game.status==='waiting' ? Math.min(expires,waitingUntil) : expires;
      const left=Math.ceil(deadline-performance.now());
      if (secret && left>0) return {invite:secret,expiresInMs:left};
    }
    // A viewer has its own one-use invitation and return window. Never
    // reuse a player grant, seat token or controller for this subscription.
    function spectatorInfo(now=performance.now()) {
      if (!viewer || now>=viewer.until) return {status:'off'};
      const {status,until}=viewer;
      const info={status};
      if (status==='invited') info.invite=viewer.invite;
      if (status!=='connected') {
        const deadline=game.status==='waiting' ? Math.min(until,waitingUntil) : until;
        info.expiresInMs=Math.max(0,Math.ceil(deadline-now));
      }
      return info;
    }
    function setViewer(next) {
      viewer=next;
      owner?.send({type:'spectator',...spectatorInfo()});
    }
    function resetViewer(inviting) {
      const old=viewer;
      // Invalidate credentials and remove the subscriber immediately. A
      // pending socket close must never reserve the replacement's slot.
      viewer=undefined;
      if (old?.client) {
        peers.delete(old.client);
        old.session.leave();
        old.client.send({type:'closed',reason:'revoked'});
        old.client.close();
      }
      setViewer(inviting ? {status:'invited',invite:newSecret(),until:performance.now()+inviteMs} : undefined);
    }
    function canWatch(invite,now) {
      return viewer?.status==='invited' && invite===viewer.invite && now<viewer.until;
    }
    function watch(client,remote) {
      if (viewer.status==='connected') return error('seatBusy');
      const current={status:'connected',client,grant:remote,until:Infinity};
      if (!remote) current.token=randomUUID();
      viewer=current;
      current.session=game.watch({
        send(packet) {
          if (packet.type==='welcome') {
            Object.assign(packet,{room,reserveMs});
            if (!remote) packet.token=current.token;
          }
          client.send(packet);
        },
      });
      if (current.session.error) {
        setViewer();
        return current.session;
      }
      peers.add(client);
      setViewer(current);
      return {
        input(packet) {
          if (!hostCommands.has(packet.type) || !only(packet)) return false;
          client.send({type:'error',code:'forbidden'});
          return true;
        },
        leave() {
          if (viewer!==current) return;
          peers.delete(client);
          current.session.leave();
          setViewer({status:'reserved',token:current.token,grant:remote,until:performance.now()+reserveMs});
        },
      };
    }
    function close(reason) {
      closed=true;
      secret=undefined;
      viewer?.session?.leave();
      viewer=undefined;
      rooms.delete(room);
      for (const client of peers) {
        client.send({type:'closed',reason});
        client.close();
      }
      peers.clear();
    }
    function attach(client,token,slot,remote) {
      let host;
      const session=game.join({
        send(packet) {
          if (packet.type==='welcome') {
            host=packet.seat===modes.get(mode)[0];
            Object.assign(packet,{room,role:host?'host':'guest',reserveMs});
            if (host) {
              owner=client;
              if (!filtered) packet.spectator=spectatorInfo();
              Object.assign(packet,invite());
              if (grant && !grant.token) packet.loading=true;
            }
            if (remote) {
              // The guest's reconnect credential stays on this server.
              remote.token=packet.token;
              delete packet.token;
            }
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
          if (!hostCommands.has(packet.type)) return session.input(packet);
          if (!only(packet)) return false;
          if (!host || filtered && (packet.type==='inviteSpectator' || packet.type==='revokeSpectator')) client.send({type:'error',code:'forbidden'});
          else if (packet.type==='cancel') close('cancelled');
          else if (packet.type==='revokeSpectator') resetViewer(false);
          else if (packet.type==='inviteSpectator' && game.status!=='ended') resetViewer(true);
          else if (game.reservation(1)!==0 || game.status==='ended') client.send({type:'error',code:'seatReserved'});
          else {
            renew();
            client.send({type:'invite',...invite()});
          }
          return true;
        },
        leave() {
          if (client===owner) owner=undefined;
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
      const now=performance.now();
      if (closed || isExpired(now) || game.status==='ended')
        return error(packet.type==='resume' ? 'invalidToken' : 'invalidInvite');
      if (packet.type==='watch') return canWatch(packet.invite,now) ? watch(client) : error('invalidInvite');
      if (packet.type==='resume') {
        if (viewer?.token===packet.token && now<viewer.until) return watch(client);
        if (grant?.token===packet.token) return error('invalidToken');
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
    // The invitation is redeemed once on explicit HTTPS admission.
    // Only this browser may then load the game and open its guest socket.
    function redeem(packet) {
      const now=performance.now();
      if (packet.mode!==mode || closed || isExpired(now) || game.status==='ended') return;
      if (packet.spectator===true) {
        if (!canWatch(packet.invite,now)) return;
        const current={key:newSecret(),mode,room,spectator:true};
        setViewer({status:'loading',grant:current,until:now+inviteMs});
        return current;
      }
      if (packet.spectator!==undefined || !secret || packet.invite!==secret || !invite() || game.reservation(1)!==0) return;
      secret=undefined;
      const current=grant={key:newSecret(),mode,room,until:now+inviteMs};
      owner?.send({type:'invite',loading:true});
      return current;
    }
    function authorized(key) {
      const now=performance.now();
      if (closed || isExpired(now) || game.status==='ended') return;
      if (viewer?.grant && key===viewer.grant.key && now<viewer.until) return viewer.grant;
      if (!grant || key!==grant.key) return;
      if (grant.token ? game.reservation(1,now)===0 : now>=grant.until) return;
      return grant;
    }
    function connectGuest(client,current) {
      if (authorized(current.key)!==current) return error('invalidToken');
      if (current===viewer?.grant) return watch(client,current);
      if (current.token && game.hasActiveToken(current.token)) return error('seatBusy');
      return attach(client,current.token,1,current);
    }
    function advance(now) {
      if (viewer && now>=viewer.until) setViewer();
      if (grant && !grant.token && now>=grant.until) {
        grant=undefined;
        owner?.send({type:'invite'});
      }
      if (isExpired(now)) close('expired');
      else if (game.status==='ended') close('ended');
      else game.advance(now);
    }
    renew();
    rooms.set(room,{admit,advance,redeem,authorized,connectGuest});
    return attach(client,undefined,0);
  }

  function connect(client,packet) {
    if (packet.type==='create') {
      if (!only(packet,'mode','fairPlay') || !modes.has(packet.mode) ||
          ('fairPlay' in packet && (typeof packet.fairPlay!=='boolean' || packet.mode!=='versus'))) return error('invalidJoin');
      if (rooms.size>=maxRooms) return error('capacity');
      return create(packet.mode,client,packet.fairPlay);
    }
    const resume=packet.type==='resume', field=resume?'token':'invite';
    if ((!resume && packet.type!=='join' && packet.type!=='watch') || !only(packet,'room',field)) return error('invalidJoin');
    const record=rooms.get(packet.room);
    if (!record || typeof packet[field]!=='string' || !packet[field]) return error(resume?'invalidToken':'invalidInvite');
    return record.admit(client,packet);
  }
  return {
    connect,
    get size(){ return rooms.size; },
    redeem(packet) { return rooms.get(packet.room)?.redeem(packet); },
    authorized(key) {
      if (!key) return;
      for (const room of rooms.values()) {
        const grant=room.authorized(key);
        if (grant) return grant;
      }
    },
    connectGuest(client,grant) {
      return rooms.get(grant.room)?.connectGuest(client,grant) ?? error('invalidToken');
    },
    advance(now) { for (const record of rooms.values()) record.advance(now); },
  };
}
