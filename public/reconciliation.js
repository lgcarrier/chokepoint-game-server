// Exactly one 60 Hz movement step per transmitted command. All purchases,
// damage, shots and objectives stay on the server, including during replay.
const maxPending=32;
// A 100 ms late stop at pistol speed adds about 0.64 m of travel. Smooth
// that residual, while keeping teleports and larger corrections immediate.
const snapDistance=.75;
const zero=()=>({x:0,y:0,z:0});
const length=v=>Math.hypot(v.x,v.y,v.z);
const delta=(a,b)=>({x:a.x-b.x,y:a.y-b.y,z:a.z-b.z});
const sum=(a,b)=>({x:a.x+b.x,y:a.y+b.y,z:a.z+b.z});

export function createReconciliation(movement) {
  let pending=[], offset=zero(), rendered=null, round, tick, waitingFor;
  let reconciliations=0, replayed=0, correction=0, maxCorrection=0, snaps=0;

  function reset() {
    movement.reset(null);
    pending=[];
    offset=zero();
    rendered=null;
    round=tick=waitingFor=undefined;
    correction=0;
  }

  function predict(seq,input) {
    if (!movement.actor) return;
    if (pending.length>=maxPending) {
      // A stalled connection must not let the camera run arbitrarily far
      // ahead. Wait until an authoritative update covers the discarded tail.
      reset();
      waitingFor=seq;
      return;
    }
    pending.push({seq,input});
    movement.step(input);
  }

  function reconcile(state,me) {
    if (state.status!=='playing' || !me?.alive || !me.human ||
        (state.phase!=='live' && state.phase!=='planted')) return reset();
    if (waitingFor!==undefined && state.ack<waitingFor) return;
    if (round!==state.round || tick===undefined || state.tick-tick>maxPending) reset();
    if (state.tick<=tick) return;
    round=state.round;
    tick=state.tick;
    const before=movement.actor?.position;
    pending=pending.filter(command=>command.seq>state.ack);
    const actor=movement.reset(me,state.players);
    if (!actor) return reset();
    for (const command of pending) movement.step(command.input);
    replayed+=pending.length;
    reconciliations++;
    if (!before) return;
    // The physics pose is corrected immediately. Smooth only small residual
    // errors on screen. A teleport or a large correction snaps in one frame.
    const difference=delta(before,actor.position);
    correction=length(difference);
    maxCorrection=Math.max(maxCorrection,correction);
    offset=sum(offset,difference);
    if (length(offset)>snapDistance) {
      offset=zero();
      snaps++;
    }
  }

  function sample(dt) {
    const actor=movement.actor;
    if (!actor) return;
    const decay=Math.exp(-dt/.045);
    offset.x*=decay;
    offset.y*=decay;
    offset.z*=decay;
    if (length(offset)<.0001) offset=zero();
    rendered=sum(actor.position,offset);
    const {speed,onGround,walking,crouching,crouchBlend,presentationEyeHeight}=actor;
    return {position:rendered,speed,onGround,walking,crouching,crouchBlend,presentationEyeHeight};
  }

  function diagnostics() {
    return {position:movement.actor ? {...movement.actor.position} : null,
      rendered:rendered && {...rendered},pending:pending.length,
      reconciliations,replayed,correction,maxCorrection,snaps};
  }
  return {predict,reconcile,reset,sample,diagnostics};
}
