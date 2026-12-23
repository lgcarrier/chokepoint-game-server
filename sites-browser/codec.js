// Snapshot rows v1. Each state stands alone, even after loss, a relay
// fallback, a side swap or a change of visibility. Field order is part of
// the negotiated protocol. Leave new fields in the extension object until
// both endpoints negotiate a new version. No rounding or implied defaults.
function check(ok){
  if(!ok)throw Error('Invalid snapshot row');
}
const record=value=>value && typeof value==='object' && !Array.isArray(value);

function columns(names,children={}){
  const keys=names.split(/\s+/);
  const known=new Set(keys);
  check(keys.length<=53 && known.size===keys.length);
  return {
    pack(object){
      // A presence bit distinguishes absent fields from explicit nulls.
      // Arithmetic rather than JS bitwise ops keeps up to 53 columns.
      const row=[0,null];
      for(let i=0;i<keys.length;i++){
        const key=keys[i], value=object[key];
        if(value===undefined)continue;
        row[0]+=2**i;
        row.push(children[key] && value!==null ? children[key].pack(value) : value);
      }
      for(const key of Object.keys(object)){
        if(!known.has(key))(row[1]??=Object.create(null))[key]=object[key];
      }
      return row;
    },
    unpack(row){
      check(Array.isArray(row));
      const [mask,extra]=row;
      check(Number.isSafeInteger(mask) && mask>=0 && mask<2**keys.length);
      check(extra===null || (record(extra) && Object.keys(extra).every(k=>!known.has(k))));
      const result={...extra};
      let next=2;
      for(let i=0;i<keys.length;i++){
        if(Math.floor(mask/2**i)%2===0)continue;
        const key=keys[i], value=row[next++];
        result[key]=children[key] && value!==null ? children[key].unpack(value) : value;
      }
      check(next===row.length);
      return result;
    },
  };
}

const grenades=columns('frag_grenade stun_grenade smoke_grenade flare');
const movement=columns('vel lastSafe jumpHeld airTime fallSpeed eye dip dipVelocity duckTime ducking');
const objective=columns('kind carrier dropped planted position placement plantTarget stance site resolution kits fuse progress actor action required');
const loadout='health armor helmet hasDefusalKit inventory ammo money grenades blindedUntil aiming silencerUntil';
const player=columns('id team human alive position yaw pitch speed crouching crouchBlend walking onGround '+
  'weapon kills deaths points drawUntil reload muzzleUntil cooldown punch scoped scopeLevel presentationEyeHeight '+
  'magazine silenced movement canBuy cpBlindRemaining observation hidden '+loadout,
  {movement,grenades,observation:columns(loadout,{grenades})});
const players={
  pack:list=>list.map(player.pack),
  unpack(list){
    check(Array.isArray(list) && list.length<=10);
    return list.map(player.unpack);
  },
};
const state=columns('type tick status ack phase round elapsed roundElapsed remaining freezeRemaining score '+
  'winner reason objective drops players events equipment fairPlay serverHz stepP99Ms probe',{objective,players});

// Keep the sequence, recipient and all non-state tuples (including the
// cue journal) unchanged. Ordinary protocol packets are always objects.
export function packStates(batch){
  return batch.map(tuple=>{
    const [seq,id,packet]=tuple;
    if(packet.type!=='state' || !Array.isArray(packet.players) || packet.players.length>10)return tuple;
    return [seq,id,state.pack(packet)];
  });
}

export function unpackStates(batch){
  check(batch.length<=128);
  return batch.map(tuple=>{
    const [seq,id,row]=tuple;
    if(!Array.isArray(row))return tuple;
    const packet=state.unpack(row);
    check(packet.type==='state' && Array.isArray(packet.players));
    return [seq,id,packet];
  });
}
