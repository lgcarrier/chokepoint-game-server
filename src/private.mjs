import {supportsMission} from './missions.mjs';
import {randomBytes,randomUUID} from 'node:crypto';
import {modes} from './game.mjs';
import {createRoom,validFormat} from './room.mjs';

const error=code=>({error:code});
const newSecret=()=>randomBytes(32).toString('base64url');
const hostCommands=new Set(['invite','cancel','inviteSpectator','revokeSpectator']);
const only=(packet,...keys)=>Object.keys(packet).every(k=>k==='type'||keys.includes(k));

// Public room identity, one-use guest invitation and per-seat reconnect
// tokens are separate. This registry never exposes a list of running rooms.
export function createPrivateRooms({inviteMs=300_000,reserveMs:reserve,waitingMs=600_000,maxRooms=4,fairPlay=false,allowLobby=false}={}) {
  const rooms=new Map();
  for (const value of [inviteMs,reserve===undefined ? 30_000 : reserve,waitingMs,maxRooms]) {
    if (!Number.isSafeInteger(value) || value<=0) throw RangeError('Invalid private room limit');
  }

  function create(mode,mapId,variant,client,requested,lobby) {
    const filtered=mode==='versus' && (fairPlay || requested===true);
    const format=lobby?.format;
    const reserveMs=reserve ?? (format ? 90_000 : 30_000);
    const capacity=format ? format.ops+format.mrc : 2;
    const guestSlot=slot=>Number.isInteger(slot) && slot>0 && slot<capacity;
    const room=randomUUID();
    const game=createRoom(mode,{mapId,variant,reserveMs,fairPlay:filtered,lobby,onOpenSlot});
    const waitingUntil=performance.now()+waitingMs;
    const peers=new Set();
    const invitations=new Map();
    let closed=false,grant,owner,viewer,rematchUntil;
    const finished=()=>!lobby && game.status==='ended';
    function inviteDeadline(until) {
      return Math.min(until,game.status==='waiting' ? waitingUntil : rematchUntil ?? Infinity);
    }

    function renew(slot=1) {
      // A guest who opened the link but hasn't loaded the game can be
      // replaced by the host. A connected or reserved seat cannot.
      grant=undefined;
      invitations.set(slot,{secret:newSecret(),expires:performance.now()+inviteMs});
    }
    function invite(slot=1) {
      const entry=invitations.get(slot);
      if (!entry) return;
      const deadline=inviteDeadline(entry.expires);
      const left=Math.ceil(deadline-performance.now());
      if (left>0) return {invite:entry.secret,expiresInMs:left,...(format && {slot})};
    }
    function onOpenSlot(slot) {
      // A seat move changes which actor this channel grants. Invalidate
      // the old link even if the person holding it is still loading.
      renew(slot);
      const link=invite(slot);
      if (link) owner?.send({type:'invite',...link});
    }
    function freeInvites() {
      const result=[];
      for (let slot=1;slot<capacity;slot++) {
        if (game.reservation(slot)!==0) continue;
        if (!invite(slot)) renew(slot);
        const link=invite(slot);
        if (link) result.push(link);
      }
      return result;
    }
    // A viewer has its own one-use invitation and return window. Never
    // reuse a player grant, seat token or controller for this subscription.
    function spectatorInfo(now=performance.now()) {
      if (!viewer || now>=viewer.until) return {status:'off'};
      const {status,until}=viewer;
      const info={status};
      if (status==='invited') info.invite=viewer.invite;
      if (status!=='connected') {
        const deadline=inviteDeadline(until);
        info.expiresInMs=Math.max(0,Math.ceil(deadline-now));
      }
      return info;
    }
    function setViewer(next) {
      viewer=next;
      owner?.send({type:'spectator',...spectatorInfo()});
    }
    function resetViewer(inviting,reason='revoked') {
      const old=viewer;
      // Invalidate credentials and remove the subscriber immediately. A
      // pending socket close must never reserve the replacement's slot.
      viewer=undefined;
      if (old?.client) {
        peers.delete(old.client);
        old.session.leave();
        old.client.send({type:'closed',reason});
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
          if (packet.type==='leave') {
            if (viewer!==current || !only(packet)) return false;
            resetViewer(false,'left');
            return true;
          }
          const lobbyCommand=lobby && packet.type==='lobby';
          const slotInvite=format && packet.type==='invite' && only(packet,'slot') && guestSlot(packet.slot);
          if (!lobbyCommand && !slotInvite && (!hostCommands.has(packet.type) || !only(packet))) return false;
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
      invitations.clear();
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
        close() {
          peers.delete(client);
          if (remote && grant===remote) grant=undefined;
          client.close();
        },
        send(packet) {
          if (packet.type==='welcome') {
            host=lobby ? packet.role==='host' : packet.seat===modes.get(mode)[0];
            Object.assign(packet,{room,role:host?'host':'guest',reserveMs});
            if (host) {
              owner=client;
              if (!filtered) packet.spectator=spectatorInfo();
              if (format) packet.invites=freeInvites();
              else Object.assign(packet,invite());
              if (grant && !grant.token) packet.loading=true;
            }
            if (remote) {
              // The guest's reconnect credential stays on this server.
              remote.token=packet.token;
              delete packet.token;
            }
          } else if (!format && packet.type==='state') {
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
          if (!peers.has(client)) return false;
          // Hosts end the room explicitly via cancel. Never let a host
          // abandon its own seat through the guest-only departure path.
          if (host && packet.type==='leave') {
            if (!only(packet)) return false;
            client.send({type:'error',code:'forbidden'});
            return true;
          }
          if (!hostCommands.has(packet.type)) return session.input(packet);
          const seatInvite=format && packet.type==='invite';
          if (seatInvite && (!only(packet,'slot') || !guestSlot(packet.slot))) return false;
          if (!seatInvite && !only(packet)) return false;
          const target=seatInvite ? packet.slot : 1;
          if (!host || filtered && (packet.type==='inviteSpectator' || packet.type==='revokeSpectator')) client.send({type:'error',code:'forbidden'});
          else if (packet.type==='cancel') close('cancelled');
          else if (packet.type==='revokeSpectator') resetViewer(false);
          else if (packet.type==='inviteSpectator' && !finished()) resetViewer(true);
          else if (game.reservation(target)!==0 || finished()) client.send({type:'error',code:'seatReserved',...(format && {slot:target})});
          else onOpenSlot(target);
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
      return game.expired(now) || (rematchUntil!==undefined && now>=rematchUntil) ||
        (game.status==='waiting' && (now>=waitingUntil || game.reservation(0,now)===0));
    }
    function admit(client,packet) {
      // The timer can run late. Never allow an expired room to be revived
      // between its deadline and the next scheduler pass.
      const now=performance.now();
      if (closed || isExpired(now) || finished())
        return error(packet.type==='resume' ? 'invalidToken' : 'invalidInvite');
      if (packet.type==='watch') return canWatch(packet.invite,now) ? watch(client) : error('invalidInvite');
      const slot=format ? packet.slot : undefined;
      if (packet.type==='resume') {
        if (viewer?.token===packet.token && now<viewer.until && slot==null) return watch(client);
        if (format && slot!==0 && !guestSlot(slot)) return error('invalidToken');
        if (grant?.token===packet.token) return error('invalidToken');
        // A browser can reconnect before the old socket fails its heartbeat.
        // Don't evict a live player or invalidate a legitimate retry.
        if (game.hasActiveToken(packet.token,slot)) return error('seatBusy');
        return attach(client,packet.token,slot);
      }
      const target=format ? slot : 1;
      if (!guestSlot(target) || packet.invite!==invite(target)?.invite || game.reservation(target)!==0) return error('invalidInvite');
      // Consume synchronously before any welcome frame. A second request
      // using the same invitation can never claim this or another slot.
      invitations.delete(target);
      return attach(client,undefined,target);
    }
    // The invitation is redeemed once on explicit HTTPS admission.
    // Only this browser may then load the game and open its guest socket.
    function redeem(packet) {
      const now=performance.now();
      const {mapId:requestedMap='frontenac',variant:requestedVariant='defusal'}=packet;
      if (packet.mode!==mode || requestedMap!==mapId || requestedVariant!==variant || closed || isExpired(now) || finished()) return;
      if (packet.spectator===true) {
        if (!canWatch(packet.invite,now)) return;
        const current={key:newSecret(),mode,mapId,variant,room,spectator:true};
        setViewer({status:'loading',grant:current,until:now+inviteMs});
        return current;
      }
      // The Node HTTPS guest grant represents the legacy single guest.
      // Custom Sites players must present their slot on the room channel.
      if (format || packet.spectator!==undefined || !packet.invite || packet.invite!==invite()?.invite || game.reservation(1)!==0) return;
      invitations.delete(1);
      const current=grant={key:newSecret(),mode,mapId,variant,room,until:now+inviteMs};
      owner?.send({type:'invite',loading:true});
      return current;
    }
    function authorized(key) {
      const now=performance.now();
      if (closed || isExpired(now) || finished()) return;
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
      else if (finished()) close('ended');
      else {
        game.advance(now);
        if (lobby && game.status==='ended') rematchUntil ??= now+waitingMs;
        else rematchUntil=undefined;
      }
    }
    if (!format) renew();
    rooms.set(room,{mapId,variant,admit,advance,redeem,authorized,connectGuest,format});
    return attach(client,undefined,0);
  }

  function connect(client,packet) {
    // Older links and clients omit the default. Check before consuming
    // an invitation or rotating a seat credential on a different map.
    const {mapId='frontenac',variant='defusal'}=packet;
    if (!supportsMission(mapId,variant)) return error('invalidJoin');
    if (packet.type==='create') {
      const lobby=allowLobby && packet.lobby===true;
      if (!only(packet,'mode','mapId','variant','fairPlay',...(lobby ? ['lobby','name','team','format'] : [])) ||
          ('format' in packet && (packet.mode!=='versus' || !validFormat(packet.format))) ||
          ('name' in packet && typeof packet.name!=='string') ||
          ('team' in packet && !['OPS','MRC'].includes(packet.team)) || !modes.has(packet.mode) ||
          ('fairPlay' in packet && (typeof packet.fairPlay!=='boolean' || packet.mode!=='versus'))) return error('invalidJoin');
      if (rooms.size>=maxRooms) return error('capacity');
      const format=packet.format && Object.freeze({...packet.format});
      return create(packet.mode,mapId,variant,client,packet.fairPlay,lobby && {name:packet.name,team:packet.team,format});
    }
    const resume=packet.type==='resume', field=resume?'token':'invite';
    const record=rooms.get(packet.room);
    const slotted=record?.format && packet.type!=='watch';
    if ((!resume && packet.type!=='join' && packet.type!=='watch') ||
        !only(packet,'room','mapId','variant',field,...(slotted ? ['slot'] : []))) return error('invalidJoin');
    if (!record || record.mapId!==mapId || record.variant!==variant || typeof packet[field]!=='string' || !packet[field]) return error(resume?'invalidToken':'invalidInvite');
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
