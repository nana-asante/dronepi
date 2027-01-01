// Independent of the renderer and telemetry polling loop.
const bar = document.querySelector("#health");
function event(name) {
  try { navigator.sendBeacon("/view/" + name); } catch { /* diagnostics are optional */ }
}
const flight = () => !["#simulation","#logs"].includes(location.hash);
let lastReply=0, lastFrame=0, count=-1, retryAfter=0;
function reset() {
  bar.hidden=!flight();
  retryAfter=performance.now()+4000;
  lastFrame=performance.now();
  event(document.hidden?"hidden":flight()?"flight":location.hash.slice(1));
}
document.addEventListener("visibilitychange",reset);
window.addEventListener("hashchange",reset);
window.addEventListener("pagehide",()=>event("closed"));
reset();
function render(rows) {
  bar.replaceChildren(...rows.map(([text,ok])=>{
    const item=document.createElement("span");
    item.textContent=text;
    item.dataset.ok=ok==null?"waiting":ok?"yes":"no";
    return item;
  }));
}
const age = seconds => seconds==null?"no data":seconds.toFixed(1)+"s ago";
let failures = 0;
function requestJSON(path) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", path);
    xhr.timeout = 2500;
    xhr.responseType = "json";
    xhr.onload = () => {
      if (xhr.status !== 200) reject(Error("http"));
      else if (!xhr.response) reject(Error("invalid"));
      else resolve(xhr.response);
    };
    xhr.onerror = () => reject(Error("network"));
    xhr.ontimeout = () => reject(Error("timeout"));
    xhr.send();
  });
}

async function readHealth() {
  try {
    return await requestJSON("/health");
  } catch (error) {
    event(error.message === "timeout" ? "timeout" : "fallback");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch("/health", {signal:controller.signal, cache:"no-store"});
      if (!response.ok) throw Error("http");
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }
}

function publish(detail) {
  window.dispatchEvent(new CustomEvent("checker-status", {detail}));
}
const offline = {check_only:true, direct_pi:true, link:"Waiting for checker", telemetry:{}};
async function check(){
  try{
    if(document.hidden || !flight())return;
    const s=await readHealth();
    if (!s || typeof s.frames !== "number") throw Error("invalid");
    // Older checker processes expose telemetry separately.
    const status=s.status || await requestJSON("/api/status");
    if(document.hidden || !flight())return;
    if(failures) event("recovered");
    failures=0;
    const now=lastReply=performance.now();
    if(count!==s.frames){count=s.frames;lastFrame=now;}
    const online=s.online && s.pi!=null && s.pi<3;
    publish(online ? status : {...offline,link:"Pi offline"});
    const live=online && s.camera && s.streaming && s.video!=null && s.video<3 && now-lastFrame<3000;
    const retry=online && s.camera && !live && now>retryAfter;
    if(retry){
      retryAfter=now+4500;
      event("retry");
      window.dispatchEvent(new Event("retry-video"));
    }
    const video=!online?"Waiting for Pi":!s.camera?"Camera unavailable":live?"Live":s.frames?"Stalled · retrying":"Connecting…";
    render([
      ["Mac checker online",true],
      [s.network?"FarmDrone network":"Join FarmDrone",s.network],
      [(online?"Pi online":s.network?"Pi link stalled":"Pi offline")+" · "+age(s.pi),online],
      ["Video · "+video+" · "+age(s.video)+" · "+s.frames+" frames",live?true:online&&s.frames?false:null],
      ["APM heartbeat · "+age(s.apm),online && s.apm!=null && s.apm<3]
    ]);
  } catch(error) {
    const reason = error.name === "AbortError" ? "timeout" :
      ["invalid","http","timeout"].includes(error.message) ? error.message : "network";
    if (!failures++) event(reason);
    if (failures >= 2 || performance.now()-lastReply > 3000) {
      publish(offline);
      render([["Mac checker · "+reason+" error · retrying ("+failures+")", false]]);
    }
  } finally {
    setTimeout(check,500);
  }
}
check();
