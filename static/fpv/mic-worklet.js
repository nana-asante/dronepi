// 32 ms chunks. AudioContext resamples the physical microphone to mono 16 kHz.
class MicInput extends AudioWorkletProcessor {
  constructor(){
    super();
    this.chunk=new Float32Array(512);
    this.offset=0;
  }
  process(inputs){
    const samples=inputs[0]?.[0];
    if(samples) for(const value of samples){
      this.chunk[this.offset++]=value;
      if(this.offset===this.chunk.length){
        this.port.postMessage(this.chunk);
        this.offset=0;
      }
    }
    return true;
  }
}
registerProcessor("f450-mic",MicInput);
