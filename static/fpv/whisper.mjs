// Keep a short pre-roll so the onset of a word isn't lost. Never submit a
// partial command if the speaker exceeds the per-turn limit.
export function utteranceBuffer(onVoice){
  const chunks=[];
  let voiced=0,quiet=0,started=false;
  return samples=>{
    let power=0;
    for(const v of samples) power+=v*v;
    const loud=Math.sqrt(power/samples.length)>.009;
    chunks.push(samples);
    if(!started && chunks.length>10) chunks.shift();
    if(loud){ voiced++;quiet=0; }
    else if(++quiet>4 && !started) voiced=0;
    if(!started && voiced>=3){ started=true; onVoice?.(); }
    if(!started) return;
    if(chunks.length>=780) throw Error("Utterance too long");
    if(quiet<27) return;
    const pcm=new Int16Array(chunks.length*512);
    let i=0;
    for(const chunk of chunks) for(const value of chunk)
      pcm[i++]=Math.round(Math.max(-1,Math.min(1,value))*32767);
    return pcm;
  };
}

export class LocalWhisper {
  controller=new AbortController();
  release(){
    this.stream?.getTracks().forEach(track=>track.stop());
    this.stream=null;
    this.node?.disconnect();
    this.node=null;
    this.context?.close().catch(()=>{});
    this.context=null;
  }
  abort(){this.controller.abort();this.release();}
  fail(error){
    this.release();
    if(!this.controller.signal.aborted) this.onerror({error});
  }
  async start(){
    try{
      this.context=new AudioContext({sampleRate:16000});
      await this.context.resume();
      await this.context.audioWorklet.addModule(new URL("./mic-worklet.js",import.meta.url));
      if(this.controller.signal.aborted) return;
      this.stream=await navigator.mediaDevices.getUserMedia({audio:{
        channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true
      }});
      if(this.controller.signal.aborted) return this.release();
      const source=this.context.createMediaStreamSource(this.stream);
      const node=this.node=new AudioWorkletNode(this.context,"f450-mic");
      const push=utteranceBuffer(this.onvoice);
      node.port.onmessage=({data})=>{
        if(this.node!==node) return;
        try{
          const pcm=push(data);
          if(pcm) this.finish(pcm);
        }catch{this.fail("Command too long. Please use shorter turns");}
      };
      this.stream.getAudioTracks()[0].onended=()=>{if(this.node===node)this.fail("Microphone disconnected");};
      source.connect(node);
      node.connect(this.context.destination);
    }catch{this.fail("Microphone unavailable. Check local microphone permission");}
  }
  async finish(pcm){
    this.release();
    this.onprocessing?.();
    try{
      const response=await fetch("/_f450/transcribe",{method:"POST",
        headers:{"Content-Type":"audio/pcm","X-F450-Audio":"mono-16000"},
        body:pcm,signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(30000)])});
      if(!response.ok) throw Error();
      const {text}=await response.json();
      if(this.controller.signal.aborted) return;
      if(text) this.onresult({results:[{isFinal:true,0:{transcript:text}}]});
      this.onend();
    }catch{this.fail("Whisper unavailable. Check the Mac relay");}
  }
}
