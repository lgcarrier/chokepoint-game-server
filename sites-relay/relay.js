// Private Sites boundary first. Secrets authorize just one side of one
// channel. Never trust a room UUID, user name or transport to assign a seat.
// The host's isolated game worker still validates the opening packet,
// one-use invitation and subsequent game inputs.
// A connected guest can return for 90 s. Include the direct link's
// heartbeat interval and a margin for network jitter. Unused mailboxes
// still expire after 60 s with no host. Only a host can renew a lease.
const hostLifetime=60_000, activeLifetime=110_000, invitationLifetime=300_000;
const keyPattern=/^[A-Za-z0-9_-]{43}$/;
const roomPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const utf8=new TextEncoder();
const isKey=value=>typeof value==='string' && keyPattern.test(value);
const reply=(status,value={})=>Response.json(value,{status,headers:{
  'Cache-Control':'private, no-store',
  'Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff',
}});

async function digest(secret) {
  const hash=await crypto.subtle.digest('SHA-256',utf8.encode('frimas.wire.v1\0'+secret));
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
}

async function readBody(request) {
  // Cap bytes even for chunked requests. Serialized encrypted batches are
  // at most 64,000 bytes before JSON string escaping.
  const cap=200*1024;
  if (!request.body || Number(request.headers.get('content-length'))>cap) return;
  const reader=request.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  let raw='',size=0;
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>cap) { await reader.cancel(); return; }
      raw+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(raw+decoder.decode());
  } catch { return; }
  finally { reader.releaseLock(); }
}

// A retry of a successful offer must preserve its claimant, expiry of the
// invitation, and both inboxes. A different invite replaces all three.
// Use one statement for sibling ownership and the upsert to avoid races.
const offerSQL=`
  INSERT INTO wire(room,role,host_hash,invite_hash,expires,offered)
  SELECT ?,?,?,?,?,?
    WHERE NOT EXISTS (SELECT 1 FROM wire WHERE room=? AND host_hash<>?)
      AND (EXISTS (SELECT 1 FROM wire WHERE room=? AND role=?)
        OR NOT EXISTS (SELECT 1 FROM wire LIMIT 1 OFFSET 127))
  ON CONFLICT(room,role) DO UPDATE SET
    expires=iif(wire.invite_hash=excluded.invite_hash,max(wire.expires,excluded.expires),excluded.expires),
    offered=iif(wire.invite_hash=excluded.invite_hash,wire.offered,excluded.offered),
    peer_hash=iif(wire.invite_hash=excluded.invite_hash,wire.peer_hash,NULL),
    host_seq=iif(wire.invite_hash=excluded.invite_hash,wire.host_seq,0),
    host_ack=iif(wire.invite_hash=excluded.invite_hash,wire.host_ack,0),
    host_data=iif(wire.invite_hash=excluded.invite_hash,wire.host_data,''),
    peer_seq=iif(wire.invite_hash=excluded.invite_hash,wire.peer_seq,0),
    peer_ack=iif(wire.invite_hash=excluded.invite_hash,wire.peer_ack,0),
    peer_data=iif(wire.invite_hash=excluded.invite_hash,wire.peer_data,''),
    invite_hash=excluded.invite_hash
  WHERE wire.host_hash=excluded.host_hash AND wire.expires>?
  RETURNING 1 AS ok`;

const claimSQL=`
  UPDATE wire SET peer_hash=?
  WHERE room=? AND role=? AND expires>? AND invite_hash=? AND host_hash<>?
    AND (peer_hash=? OR (peer_hash IS NULL AND offered>?))
  RETURNING 1 AS ok`;

// An idle host can check for its first join or a reconnect without writing
// a heartbeat or overwriting a final message. Only a matching host AND
// current invitation can peek. Renewals still require an ordinary exchange.
const peekSQL=`
  SELECT peer_seq AS seq,peer_ack AS ack,
    CASE WHEN peer_seq>? THEN peer_data ELSE '' END AS data,
    peer_hash IS NOT NULL AS connected
  FROM wire WHERE room=? AND role=? AND expires>? AND host_hash=? AND invite_hash=?`;

// A single round trip to D1 for every active exchange. Each sender retains
// unacknowledged packets in its latest batch. Delayed HTTP requests cannot
// roll back data, acknowledgements or the host heartbeat. Only the host can
// keep a channel alive. All interpolated SQL identifiers are constants.
function exchangeSQL(ours,theirs) {
  return `UPDATE wire SET
      ${ours}_data=iif(${ours}_seq<?,?,${ours}_data),
      ${ours}_seq=max(${ours}_seq,?),
      ${ours}_ack=max(${ours}_ack,min(?,${theirs}_seq))
      ${ours==='host' ? ',expires=max(expires,iif(peer_hash IS NULL,?,?))' : ''}
    WHERE room=? AND role=? AND expires>? AND ${ours}_hash=?
    RETURNING ${theirs}_seq AS seq,${theirs}_ack AS ack,
      CASE WHEN ${theirs}_seq>? THEN ${theirs}_data ELSE '' END AS data,
      peer_hash IS NOT NULL AS connected`;
}
const hostSQL=exchangeSQL('host','peer'),peerSQL=exchangeSQL('peer','host');

async function exchange(db,p) {
  const {room,role,key,op,invite,side,seq,ack,data}=p;
  if (typeof room!=='string' || !roomPattern.test(room) ||
      (typeof role!=='string' || (role!=='spectator' && !/^guest[1-9]?$/.test(role))) || !isKey(key)) return reply(400);
  if (op!=='x' && op!=='peek' && op!=='end' && op!=='offer' && op!=='claim') return reply(400);
  if (op==='peek' && (!Number.isSafeInteger(ack) || ack<0 || side!=='host')) return reply(400);
  if ((op==='peek' || op==='claim' || op==='offer' || invite!==undefined) &&
      (!isKey(invite) || key===invite)) return reply(400);
  if (op==='x' && ((side!=='host' && side!=='peer') ||
      !Number.isSafeInteger(seq) || seq<1 || !Number.isSafeInteger(ack) || ack<0 ||
      typeof data!=='string' || utf8.encode(data).length>64_000)) return reply(400);
  const [hash,ticket]=await Promise.all([digest(key),invite && digest(invite)]);
  const now=Date.now();
  let result;
  if (op==='offer') {
    // Expired rows are immediately inaccessible, then reclaimed in bounded
    // groups on subsequent offers. No scheduled task or request-time DDL.
    await db.prepare(`DELETE FROM wire WHERE (room,role) IN
      (SELECT room,role FROM wire WHERE expires<=? ORDER BY expires LIMIT 32)`).bind(now).run();
    result=await db.prepare(offerSQL).bind(room,role,hash,ticket,now+hostLifetime,now,
      room,hash,room,role,now).first();
  } else if (op==='claim') {
    result=await db.prepare(claimSQL).bind(hash,room,role,now,ticket,hash,hash,
      now-invitationLifetime).first();
  } else if (op==='peek') {
    result=await db.prepare(peekSQL).bind(ack,room,role,now,hash,ticket).first();
  } else if (op==='end') {
    result=await db.prepare(`DELETE FROM wire WHERE room=? AND role=? AND host_hash=?
      AND (? IS NULL OR invite_hash=?) RETURNING 1 AS ok`)
      .bind(room,role,hash,ticket ?? null,ticket ?? null).first();
  } else {
    const host=side==='host';
    const params=[seq,data,seq,ack];
    if (host) params.push(now+hostLifetime,now+activeLifetime);
    params.push(room,role,now,hash);
    let sql=host?hostSQL:peerSQL;
    if (ticket) {
      sql=sql.replace('RETURNING','AND invite_hash=? RETURNING');
      params.push(ticket);
    }
    // Older clients expect the latest payload even when already received.
    params.push(p.freshOnly===true ? ack : -1);
    result=await db.prepare(sql).bind(...params).first();
  }
  if (result && (op==='x' || op==='peek')) return reply(200,{...result,connected:!!result.connected});
  return reply(result ? 200 : 403);
}

export async function relay(request,env) {
  const url=new URL(request.url);
  if (url.pathname!=='/wire' || url.search) return reply(404);
  if (request.method!=='POST') return reply(405);
  if (request.headers.get('origin')!==url.origin) return reply(403);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')
    return reply(415);
  const p=await readBody(request);
  if (!p || typeof p!=='object' || Array.isArray(p)) return reply(400);
  try { return await exchange(env.DB,p); }
  catch { return reply(503); } // Never expose database errors or request bodies.
}
