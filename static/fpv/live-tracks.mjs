import {reportState} from "./diagnostics.mjs";
import {squareWidth, stableWidth, calibrate, rangeMeters} from "./range.mjs";

// Connected foreground in normalized inverse depth. Scores only compare within a frame.
export function regions(depth,w,h) {
  const used=new Uint8Array(w*h), out=[];
  // Ground often fills the near half of the depth map. Compare each pixel
  // with its own row to separate raised features from the ground plane.
  const threshold=Array.from({length:h},(_,y)=>{
    const row=depth.slice(y*w,(y+1)*w).sort((a,b)=>a-b);
    return Math.max(.42,row[Math.floor(w/2)]+.045);
  });
  function add(i,q) {
    if(!used[i] && depth[i]>=threshold[Math.floor(i/w)] && depth[i]<=1){used[i]=1;q.push(i);}
  }
  for(let i=0;i<used.length;i++){
    if(used[i] || !(depth[i]>=threshold[Math.floor(i/w)])) continue;
    const q=[];
    add(i,q);
    let l=w,r=0,t=h,b=0,sum=0;
    for(let k=0;k<q.length;k++){
      const j=q[k],x=j%w,y=Math.floor(j/w);
      l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
      sum+=depth[j];
      if(x) add(j-1,q);
      if(x<w-1) add(j+1,q);
      if(y) add(j-w,q);
      if(y<h-1) add(j+w,q);
    }
    if(q.length<w*h*.004 || r-l<4 || b-t<4 || r-l>w*.85 || b-t>h*.95) continue;
    out.push({x:(l+r+1)/(2*w),y:(t+b+1)/(2*h),w:(r-l+1)/w,h:(b-t+1)/h,score:sum/q.length});
  }
  return out.sort((a,b)=>b.score-a.score).slice(0,8);
}

export function tracker(){
  let prior=[],serial=0,time=0;
  return (boxes,at)=>{
    const pool=new Set(at>time && at-time<(boxes[0]?.label?8000:2400)?prior:[]);
    time=at;
    const pairs=[];
    for(const box of boxes) for(const old of pool){
      const shift=Math.hypot(box.x-old.x,box.y-old.y);
      const scale=Math.abs(Math.log(box.w*box.h/(old.w*old.h)));
      if(box.label===old.label && shift<.16 && scale<.8) pairs.push({old,box,cost:shift+.07*scale});
    }
    const matched=new Map();
    for(const {old,box} of pairs.sort((a,b)=>a.cost-b.cost)){
      if(!matched.has(box) && pool.delete(old)) matched.set(box,old);
    }
    prior=boxes.map(box=>{
      const old=matched.get(box);
      return {...box,id:old?.id??++serial,hits:(old?.hits||0)+1,
        side:box.x<.33?"left":box.x>.67?"right":"center"};
    });
    return prior.filter(b=>b.hits>=2);
  };
}

export function markerMeter(){
  let samples=[],points=[],fit,size,last=0,px;
  function reset(){samples=[];points=[];fit=px=undefined;}
  return {
    reset,
    update(width,at,format){
      if(size!==format) reset();
      size=format;
      if(at<=last || at-last>1000) samples=[];
      last=at;
      samples=[...samples.slice(-4),width];
      px=stableWidth(samples);
    },
    capture(meters,now){
      if(!px || now-last>700 || now<last || !Number.isFinite(meters) || meters<=0)
        throw Error("Hold a centered square steady and enter measured meters.");
      const point={px,meters};
      if(points.length===2) fit=calibrate(...points,point);
      else points.push(point);
      samples=[];px=undefined;
    },
    status(now){
      const stable=now>=last && now-last<700 && px;
      return {next:fit?"Checked":["Near","Far","Intermediate"][points.length],
        px:stable||null,meters:stable?rangeMeters(fit,px):null};
    }
  };
}

// Reconfirm a depth proposal against the latest RGB sample, including its edges.
export function patch(box,pixels,w,h){
  const points=[];
  for(let j=-4;j<=4;j++) for(let i=-4;i<=4;i++){
    const x=box.x+i*box.w/7,y=box.y+j*box.h/7;
    if(x<0 || x>=1 || y<0 || y>=1) continue;
    const k=(Math.floor(y*h)*w+Math.floor(x*w))*4;
    points.push([x,y,pixels[k],pixels[k+1],pixels[k+2]]);
  }
  return points;
}

export function locate(box,pixels,w,h){
  let best=33,match;
  for(let i=-6;i<=6;i++) for(let j=-4;j<=4;j++){
    const dx=i*.015,dy=j*.02;
    let cost=0,n=0;
    for(const [x,y,r,g,b] of box.points){
      if(x+dx<0 || x+dx>=1 || y+dy<0 || y+dy>=1) continue;
      const k=(Math.floor((y+dy)*h)*w+Math.floor((x+dx)*w))*4;
      cost+=Math.abs(pixels[k]-r)+Math.abs(pixels[k+1]-g)+Math.abs(pixels[k+2]-b);
      n++;
    }
    if(n<box.points.length*.85 || !n) continue;
    cost=cost/(3*n)+Math.hypot(i,j)*.8;
    if(cost<best){
      best=cost;
      const x=box.x+dx;
      match={...box,x,y:box.y+dy,side:x<.33?"left":x>.67?"right":"center"};
    }
  }
  return match;
}

const track=tracker();
let boxes=[],stamp=0,confirmed=[];
export function updateTracks(depth,w,h,at,pixels){
  if(at<=stamp || Date.now()-at>1800) return;
  boxes=track(regions(depth,w,h),at).map(b=>({...b,points:patch(b,pixels,w,h)}));
  stamp=at;
}
export function clearTracks(){boxes=track([],0);confirmed=[];stamp=0;}

export function spatialWatch(img){
  const canvas=document.createElement("canvas");
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  const layer=document.createElement("div"),panel=document.createElement("div");
  layer.className="liveBoxes";
  panel.className="rangePanel";
  img.parentElement.append(layer,panel);
  const identify=tracker();
  let last=0,active=false,busy=false,next=0,epoch=0,at=0,objects=[],visible=[],error="";
  const fresh=()=>active && !img.hidden && Date.now()-Number(img.dataset.frameAt)<1000;
  async function scan(pixels,width,height,sourceTime){
    const session=epoch;
    busy=true;
    try{
      const body=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",.91));
      const response=await fetch("/api/vision",{method:"POST",body,
        headers:{"X-F450-Vision":"spatial"},signal:AbortSignal.timeout(23000)});
      if(!response.ok) throw Error();
      const result=await response.json();
      if(session!==epoch || !fresh()) return;
      error="";
      if(Date.now()-sourceTime>=7000){error="Slow analysis";return;}
      at=sourceTime;
      objects=identify(result.objects,at).map(b=>({...b,points:patch(b,pixels,width,height)}));
      visible=[];
    }catch{
      if(session===epoch) error="Outdoor model unavailable";
    }finally{busy=false;next=Date.now()+(error?2500:350);}
  }
  function current(){
    if(!fresh() || Date.now()-last>=700) return [];
    if(Date.now()-at<7000 && visible.length) return visible;
    return Date.now()-stamp<3000?confirmed:[];
  }
  function label(b){
    const range=b.meters!=null && Date.now()-at<5000?" ≈ "+Math.round(b.meters)+" m":"";
    return b.label?"T"+b.id+" "+b.label+range:"R"+b.id+" region";
  }
  function describe(){
    const list=current();
    if(!list.length) return "";
    return (list[0].label?"Outdoor estimates, not verified. ":"Relative foreground only. ")+
      list.map(b=>label(b)+" "+b.side).join(", ")+".";
  }
  let tracking = false;
  function reportTracking(next) {
    if (next !== tracking) reportState(next ? "tracking" : "lost");
    tracking = next;
  }
  function tick(enabled){
    active=enabled;
    panel.hidden=!enabled;
    layer.replaceChildren();
    if(!fresh()){
      reportTracking(false);
      epoch++;at=last=0;objects=visible=[];identify([],0);
      clearTracks();panel.textContent="Waiting for frames";return;
    }
    const frame=Number(img.dataset.frameAt),w=img.naturalWidth,h=img.naturalHeight;
    if(frame!==last && img.complete && w && h){
      last=frame;
      const width=Math.min(w,640),height=Math.round(h*width/w);
      if(canvas.width!==width || canvas.height!==height){canvas.width=width;canvas.height=height;}
      ctx.drawImage(img,0,0,width,height);
      const pixels=ctx.getImageData(0,0,width,height).data;
      confirmed=Date.now()-stamp<3000?boxes.map(b=>locate(b,pixels,width,height)).filter(Boolean):[];
      visible=Date.now()-at<7000?objects.map(b=>locate(b,pixels,width,height)).filter(Boolean):[];
      if(!busy && Date.now()>=next) scan(pixels,width,height,frame);
    }
    reportTracking(current().length > 0);
    panel.textContent=error || (Date.now()-at<7000?"Outdoor estimate · "+Math.floor((Date.now()-at)/1000)+"s ago":"Analyzing outdoors…");
    const scale=Math.min(layer.clientWidth/w,layer.clientHeight/h);
    for(const [i,b] of current().entries()){
      const el=document.createElement("span");
      el.textContent=label(b);
      Object.assign(el.style,{left:layer.clientWidth/2+(b.x-.5-b.w/2)*w*scale+"px",
        top:layer.clientHeight/2+(b.y-.5-b.h/2)*h*scale+"px",width:b.w*w*scale+"px",height:b.h*h*scale+"px"});
      layer.append(el);
    }
  }
  panel.hidden=true;
  return {tick,describe,objects:current};
}

const DEG_TO_RAD = Math.PI / 180;
const LIVE_MAP_TTL_MS = 20000;
const MAX_LIVE_BLOCKS = 16;

/** Project metric camera detections (label, meters, x, w, h) into 3D world-frame bounding boxes. */
export function projectLiveObstacles(detections, pose, fovDeg = 78) {
  if (!Array.isArray(detections) || !Number.isFinite(pose?.x) || !Number.isFinite(pose?.z)) return [];
  const halfFovRad = (fovDeg * DEG_TO_RAD) / 2;
  const yawRad = (Number.isFinite(pose.yaw) ? pose.yaw : 0) * DEG_TO_RAD;
  const alt = Number.isFinite(pose.alt) ? pose.alt : 0;
  const tanHalf = Math.tan(halfFovRad);
  const boxes = [];

  for (const det of detections) {
    if (!det || !Number.isFinite(det.meters) || det.meters < 0.5 || det.meters > 60) continue;
    const xNorm = Number.isFinite(det.x) ? det.x : 0.5;
    const wNorm = Number.isFinite(det.w) ? det.w : 0.15;
    const hNorm = Number.isFinite(det.h) ? det.h : 0.2;
    const offsetAngle = Math.atan((xNorm - 0.5) * 2 * tanHalf);
    const bearing = yawRad + offsetAngle;
    const cx = pose.x + det.meters * Math.sin(bearing);
    const cz = pose.z - det.meters * Math.cos(bearing);
    const halfSpan = Math.max(0.8, Math.min(10, det.meters * wNorm * tanHalf));
    const height = Math.max(2, Math.min(18, alt + det.meters * hNorm * 0.6));
    boxes.push({
      label: det.label || "obstacle",
      side: det.side || "center",
      meters: det.meters,
      block: [
        Number(cx.toFixed(2)),
        Number(cz.toFixed(2)),
        Number(halfSpan.toFixed(2)),
        Number(halfSpan.toFixed(2)),
        Number(height.toFixed(2)),
      ],
    });
  }
  return boxes;
}

/** Compute smoothed scale multiplier tying monocular depth to onboard rangefinder readings. */
export function calibrateDepthScale(detections, rangefinderM, currentScale = 1) {
  if (!Number.isFinite(rangefinderM) || rangefinderM < 0.2 || rangefinderM > 40 || !Array.isArray(detections)) {
    return { scale: currentScale, updated: false };
  }
  const centered = detections.find(
    (d) => d && Number.isFinite(d.meters) && d.meters > 0.3 && (d.x ?? 0.5) >= 0.33 && (d.x ?? 0.5) <= 0.67,
  );
  if (!centered) return { scale: currentScale, updated: false };
  const ratio = Math.max(0.4, Math.min(2.5, rangefinderM / centered.meters));
  return { scale: Number((currentScale * 0.65 + ratio * 0.35).toFixed(3)), updated: true };
}

/** Resolve a spoken/text target specifier ("tree on left", "building in distance") from live entries. */
export function resolveVisualTarget(entries, specifier) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const text = String(specifier || "").toLowerCase();
  let pool = entries;
  const byLabel = pool.filter((e) => e.label && text.includes(e.label.toLowerCase()));
  if (byLabel.length) pool = byLabel;
  const sideMatch = text.match(/\b(left|right|center)\b/);
  if (sideMatch) {
    const bySide = pool.filter((e) => e.side === sideMatch[1]);
    if (bySide.length) pool = bySide;
  }
  const sorted = [...pool].sort((a, b) => (a.meters ?? 999) - (b.meters ?? 999));
  return /\b(far|farthest|furthest|distance|distant)\b/.test(text) ? sorted.at(-1) : sorted[0];
}

/** Rolling 3D occupancy map built from metric live-camera detections for Shadow rehearsal. */
export function createLiveMap() {
  const entries = [];
  let depthScale = 1;
  let calibrated = false;

  function prune(now) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (now - entries[i].at > LIVE_MAP_TTL_MS) entries.splice(i, 1);
    }
  }

  return {
    update(detections, pose, now = Date.now(), rangefinderM = null) {
      prune(now);
      const cal = calibrateDepthScale(detections, rangefinderM, depthScale);
      if (cal.updated) {
        depthScale = cal.scale;
        calibrated = true;
      }
      const scaled = Array.isArray(detections)
        ? detections.map((d) => (Number.isFinite(d?.meters) ? { ...d, meters: d.meters * depthScale } : d))
        : [];
      for (const item of projectLiveObstacles(scaled, pose)) {
        const [cx, cz, hw, hd, h] = item.block;
        const match = entries.find(
          (e) => e.label === item.label && Math.hypot(e.block[0] - cx, e.block[1] - cz) < 2.5,
        );
        if (match) {
          match.block = [
            Number(((match.block[0] + cx) / 2).toFixed(2)),
            Number(((match.block[1] + cz) / 2).toFixed(2)),
            Math.max(match.block[2], hw),
            Math.max(match.block[3], hd),
            Math.max(match.block[4], h),
          ];
          match.side = item.side;
          match.meters = item.meters;
          match.at = now;
        } else {
          entries.push({ ...item, at: now });
          if (entries.length > MAX_LIVE_BLOCKS) entries.shift();
        }
      }
    },
    blocks(now = Date.now()) {
      prune(now);
      return entries.map((e) => e.block);
    },
    entries(now = Date.now()) {
      prune(now);
      return entries.slice();
    },
    get scale() {
      return depthScale;
    },
    get calibrated() {
      return calibrated;
    },
    clear() {
      entries.length = 0;
      depthScale = 1;
      calibrated = false;
    },
  };
}
