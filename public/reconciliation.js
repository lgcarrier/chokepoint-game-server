// The owner predicts only movement. Damage, equipment and the actual input
// acknowledgement always belong to the host.
const baseLimit=32, relayLimit=48;
const repeatedMotion=(a,b)=>a.forward===b.forward && a.right===b.right &&
  a.yaw===b.yaw && a.walk===b.walk && a.crouch===b.crouch && a.jump===b.jump;
// A 100 ms late stop at pistol speed adds about 0.64 m of travel. Smooth
// that residual, while keeping teleports and larger corrections immediate.
const snapDistance=.75;
const zero=()=>({x:0,y:0,z:0});
const length=v=>Math.hypot(v.x,v.y,v.z);
const delta=(a,b)=>({x:a.x-b.x,y:a.y-b.y,z:a.z-b.z});
const sum=(a,b)=>({x:a.x+b.x,y:a.y+b.y,z:a.z+b.z});

export function createReconciliation(movement) {
  let pending=[], offset=zero(), rendered=null, round, tick, waitingFor;
  let sampled, relay=false, gapSteps=0, credited=0;
  let held, pendingLimit=baseLimit, stalls=0, heldReplaysSkipped=0;
  let reconciliations=0, replayed=0, correction=0, maxCorrection=0, snaps=0;

  function reset() {
    movement.reset(null);
    pending=[];
    offset=zero();
    rendered=null;
    round=tick=waitingFor=held=sampled=undefined;
    relay=false;
    gapSteps=credited=0;
    pendingLimit=baseLimit;
    correction=0;
  }

  // The input pump deliberately skips a gap over five ticks. The host
  // still moved on the last hold. Model those missing movement steps
  // locally, without inventing inputs, acknowledgements or trigger pulls.
  // A checkpoint covering the next actual command retires the whole gap.
  function bridgeGap(now) {
    if(!relay || !sampled || !movement.actor)return;
    const elapsed=(now-sampled.at)*.06;
    if(elapsed<=6 || elapsed>32)return;
    const limit=Math.min(15,Math.round(elapsed)-1);
    while(sampled.steps<limit && gapSteps<15 && pending.length<relayLimit-5) {
      sampled.steps++;
      gapSteps++;
      pending.push({seq:sampled.seq+1,input:sampled.input,gap:true});
      movement.step(sampled.input);
    }
  }

  function predict(seq,input) {
    if (!movement.actor) return;
    if(relay){
      const now=performance.now();
      bridgeGap(now);
      sampled={seq,input,at:now,steps:0};
    }
    if (pending.length>=Math.min(relayLimit,pendingLimit+gapSteps)) {
      // A stalled connection must not let the camera run arbitrarily far
      // ahead. Wait until an authoritative update covers the discarded tail.
      stalls++;
      reset();
      waitingFor=seq;
      return;
    }
    pending.push({seq,input});
    movement.step(input);
  }

  function reconcile(state,me,sites=false) {
    if (state.status!=='playing' || !me?.alive || !me.human ||
        (state.phase!=='live' && state.phase!=='planted')) return reset();
    if (waitingFor!==undefined && state.ack<waitingFor) return;
    if (round!==state.round || tick===undefined || state.tick-tick>baseLimit) reset();
    if (state.tick<=tick) return;
    round=state.round;
    tick=state.tick;
    // A healthy high-latency path may already have 27 commands in flight
    // at 450 ms. Allow up to 12 ticks of jitter beyond measured RTT while
    // retaining the normal 32-step budget on fast paths. Shrink gradually.
    const target=sites && Number.isFinite(state.latencyMs)
      ? Math.min(relayLimit,Math.ceil(state.latencyMs*60/1000)+12) : baseLimit;
    pendingLimit=Math.max(baseLimit,target,pendingLimit-1);

    relay=sites;
    if(relay)bridgeGap(performance.now());
    const before=movement.actor?.position;
    let count=0;
    while (count<pending.length && pending[count].seq<=state.ack) {
      if(pending[count].gap)gapSteps--;
      count++;
    }
    if (count) {
      held=pending[count-1];
      pending.splice(0,count);
    }
    const actor=movement.reset(me,state.players);
    if (!actor) return reset();
    // Between input batches the host repeats the last command. Those ticks
    // are already in its movement checkpoint. Skip only the identical prefix
    // of that hold, retaining every command until its real acknowledgement.
    // Never skip a change of direction, stance, jump or release.
    let covered=0;
    if (sites && held && held.seq===state.ack && Number.isInteger(state.heldTicks)) {
      const limit=Math.min(15,state.heldTicks,pending.length);
      let expected=state.ack+1;
      while (covered<limit && pending[covered].seq===expected &&
          repeatedMotion(held.input,pending[covered].input)) {
        if (!pending[covered].gap) expected++;
        covered++;
      }
    }
    // A partial ACK may retire just the first few commands of a covered
    // hold. The other steps are still in the authoritative checkpoint.
    credited=covered=Math.max(covered,credited-count);
    heldReplaysSkipped+=covered;
    for (let i=covered;i<pending.length;i++) movement.step(pending[i].input);
    replayed+=pending.length-covered;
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
      rendered:rendered && {...rendered},pending:pending.length-gapSteps,gapSteps,
      pendingLimit,stalls,heldReplaysSkipped,reconciliations,replayed,correction,maxCorrection,snaps};
  }
  return {predict,reconcile,reset,sample,diagnostics};
}
