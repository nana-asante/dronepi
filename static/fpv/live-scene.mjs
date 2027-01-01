// Inference samples the worker's decoded frame. It never owns the transport.
export function liveScene({camera,read,now=Date.now}) {
  let generation=0, last, pending, next=0, error="";
  const fresh=()=>{
    const age=now()-Number(camera.dataset.frameAt);
    return !camera.hidden && camera.naturalWidth>0 && age>=0 && age<3500;
  };
  function clear(){
    generation++;
    last=undefined;
    error="";
    next=0;
  }
  function snapshot(){
    if (!fresh() || !last || now()-last.at>=15000) return undefined;
    return last;
  }
  function sample(){
    if(pending) return pending;
    if(!fresh() || camera.complete===false) return Promise.resolve(undefined);
    next=0;
    const id=generation,at=Number(camera.dataset.frameAt);
    pending=(async()=>{
      try {
        const info=await read(camera);
        if(id!==generation || !fresh() || now()-at>=15000) return;
        last={...info,at,fresh:()=>id===generation && fresh()};
        error="";
        return last;
      } catch {
        if(id===generation) error="Vision unavailable · retrying";
      } finally {
        if(id===generation) next=now()+4000;
        pending=undefined;
      }
    })();
    return pending;
  }
  return {
    clear, snapshot, sample,
    forGoal(){return snapshot();},
    update(allowScan){
      if(!fresh()){
        if(last || error || (pending && next!==-1)) {clear();next=-1;}
        return {stale:true,text:"Vision · waiting for fresh frames"};
      }
      if(allowScan && !pending && now()>=next) sample();
      const value=snapshot();
      if(!value) return {stale:true,text:error || (pending?"Vision · analyzing…":"Vision · no recent observation")};
      return {stale:false,text:"Vision · "+Math.floor((now()-value.at)/1000)+"s ago · "+value.description};
    },
  };
}
