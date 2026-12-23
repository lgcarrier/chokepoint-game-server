// Each host has one queue. Only combine already sealed gameplay exchanges.
// A seat's credentials, sequence, delivery and failures stay independent.
// A six-millisecond deadline prevents a missing guest delaying its siblings.
export class HostRelay {
  constructor(request,active){
    this.request=request;
    this.active=active;
    this.jobs=new Map();
    this.size=0;
    this.disabled=false;
    this.failures=0;
    this.resumeAt=0;
    this.batches=0;
    this.items=0;
    this.singles=0;
    this.inFlight=0;
    this.dispatchedAt=-Infinity;
  }
  enabled(){return !this.disabled && performance.now()>=this.resumeAt && this.active()>1}
  // When HTTP is slow, enforcing four outstanding exchanges independently
  // on ten channels can still enqueue forty requests. Wait *before* sealing
  // replaceable poses so late links rejoin the next wave. Leave space for
  // controls, lease renewals and an occasional retry on a stuck network.
  busy(now){
    if(!this.enabled() || this.jobs.size)return false;
    const age=now-this.dispatchedAt;
    return (this.inFlight>=4 && age<350) || (this.inFlight>=2 && age<32);
  }
  async single(job){
    this.singles++;
    this.inFlight++;
    this.dispatchedAt=performance.now();
    try{return await this.request(job.body,false,job.stats,job.upload)}
    finally{this.inFlight--}
  }
  exchange(body,stats,upload) {
    const {room,key,role,invite,seq,ack,data}=body;
    const job={body,stats,upload};
    if(!this.enabled())return this.single(job);
    // The room and host key occur once. Item data and credentials are
    // base64url, so their byte lengths equal their string lengths.
    const item={role,invite,seq,ack,data};
    const bytes=JSON.stringify(item).length+1;
    if(this.jobs.has(role) || this.size+bytes>198*1024 ||
       (this.jobs.size && (room!==this.room || key!==this.key)))this.flush();
    if(!this.jobs.size){
      this.room=room;
      this.key=key;
      this.timer=setTimeout(()=>this.flush(),6);
    }
    return new Promise((resolve,reject)=>{
      this.jobs.set(role,{...job,item,bytes,resolve,reject});
      this.size+=bytes;
      if(this.jobs.size>=Math.min(10,this.active()))this.flush();
    });
  }
  flush(){
    clearTimeout(this.timer);
    const jobs=[...this.jobs.values()];
    this.jobs.clear();
    this.size=0;
    const {room,key}=this;
    this.room=this.key=undefined;
    if(!jobs.length)return;
    if(jobs.length===1 || this.disabled){
      for(const job of jobs)job.resolve(this.single(job));
      return;
    }
    void this.dispatch({op:'batch',room,key,items:jobs.map(job=>job.item)},jobs);
  }
  async dispatch(body,jobs){
    const meter={relayRequests:0,relayBytes:0,relayUploaded:0};
    const sentAt=performance.now();
    this.inFlight++;
    this.dispatchedAt=sentAt;
    this.batches++;
    this.items+=jobs.length;
    try{
      const pending=this.request(body,false,meter);
      // Split the envelope evenly. The sum of per-link upload samples
      // must still equal the actual number of bytes sent by the host.
      let extra=meter.relayUploaded-jobs.reduce((n,j)=>n+j.bytes,0);
      jobs.forEach((job,i)=>{
        const share=Math.floor(extra/(jobs.length-i));
        extra-=share;
        const bytes=job.bytes+share;
        job.stats.relayRequests++;
        job.stats.relayUploaded+=bytes;
        job.stats.relayBytes+=bytes;
        job.upload.record(sentAt,bytes);
      });
      const result=await pending;
      if(!Array.isArray(result?.items) || result.items.length!==jobs.length)
        throw Error('Incomplete host exchange');
      this.failures=0;
      let overhead=meter.relayBytes-meter.relayUploaded;
      const sizes=result.items.map(value=>JSON.stringify(value).length);
      for(const n of sizes)overhead-=n;
      jobs.forEach((job,i)=>{
        const share=Math.floor(overhead/(jobs.length-i));
        overhead-=share;
        job.stats.relayBytes+=sizes[i]+share;
        job.stats.httpMs=meter.httpMs;
        job.stats.serviceMs=meter.serviceMs;
        const value=result.items[i];
        if(value===null)job.reject(Object.assign(Error('Seat unavailable'),{status:403}));
        else job.resolve(value);
      });
    }catch(error){
      // A previously deployed Worker does not recognize the operation.
      // Do not multiply requests on transient network failures.
      if(error.status===400){
        this.disabled=true;
        for(const job of jobs)job.resolve(this.single(job));
      }else{
        // A persistently unavailable batch operation must not strand the
        // entire roster. Keep the channel backoff, then test ordinary
        // exchanges for ten seconds before trying a new group.
        if(++this.failures>=3){
          this.resumeAt=performance.now()+10_000;
          this.failures=0;
        }
        for(const job of jobs)job.reject(error);
      }
    }finally{this.inFlight--}
  }
}
