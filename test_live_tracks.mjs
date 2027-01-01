import test from 'node:test';
import assert from 'node:assert/strict';
import {regions,tracker,markerMeter} from './static/fpv/live-tracks.mjs';
test('two moving regions retain IDs across a depth order change and expire on loss',()=>{
 const step=tracker();
 function image(offset,d){
  const pixels=new Float32Array(10000);
  for(let i=10;i<30;i++){
    pixels.fill(d,i*100+10+offset,i*100+30+offset);
    pixels.fill(.8,i*100+65,i*100+85);
  }
  return regions(pixels,100,100);
 }
 assert.deepEqual(step(image(0,.94),100),[]);
 const a=step(image(3,.94),600);
 assert.deepEqual(a.map(r=>r.side),['left','right']);
 const b=step(image(6,.71),1100);
 assert.deepEqual(b.map(r=>r.id),[a[1].id,a[0].id]);
 assert.deepEqual(step(image(7,.71),4000),[]);
 assert.deepEqual(step([],4100),[]);
 assert.deepEqual(regions(new Float32Array(10000).fill(.9),100,100),[]);
});
test('marker checks scale and rejects stale, lost and resized footage',()=>{
 const m=markerMeter();let t=1000;
 const feed=(px,format="a")=>{for(let i=0;i<5;i++)m.update(px,t+=150,format);};
 feed(160);m.capture(1,t);feed(64);m.capture(2.5,t);feed(100);
 assert.throws(()=>m.capture(2,t));m.capture(1.6,t);
 feed(80);assert.equal(m.status(t).meters,2);
 assert.equal(m.status(t+900).meters,null);
 feed(50);assert.equal(m.status(t).meters,null);
 feed(80,"b");assert.equal(m.status(t).meters,null);
 assert.throws(()=>m.capture(1,t+1000));
});
test('an approaching ground surface does not join two raised regions',()=>{
 const d=new Float32Array(10000);
 for(let y=0;y<100;y++){
   d.fill(.64+.002*y,y*100,(y+1)*100);
   if(y>=20 && y<=70){
     d.fill(.99,y*100+10,y*100+30);
     d.fill(.91,y*100+65,y*100+85);
   }
 }
 assert.equal(regions(d,100,100).length,2);
});
import {patch,locate,projectLiveObstacles,createLiveMap,resolveVisualTarget} from './static/fpv/live-tracks.mjs';
test('new RGB frames shift the box and drop a vanished foreground',()=>{
 const image=dx=>{
   const data=new Uint8Array(4*100*100);
   for(let y=30;y<70;y++)data.fill(254,(y*100+40+dx)*4,(y*100+60+dx)*4);
   return data;
 };
 const box={x:.5,y:.5,w:.2,h:.4};
 box.points=patch(box,image(0),100,100);
 assert.ok(locate(box,image(6),100,100).x>.53);
 assert.equal(locate(box,new Uint8Array(40000),100,100),undefined);
});
test('projectLiveObstacles, rangefinder calibration, and visual target resolution',()=>{
 const pose={x:0,z:4,yaw:0,alt:3};
 const proj=projectLiveObstacles([{label:'tree',meters:10,x:0.5,y:0.5,w:0.2,h:0.3,side:'center'}],pose);
 assert.equal(proj.length,1);
 assert.deepEqual([proj[0].block[0],proj[0].block[1]],[0,-6]);
 const map=createLiveMap();
 map.update([{label:'tree',meters:10,x:0.5,y:0.5,w:0.2,h:0.3,side:'center'}],pose,1000,12);
 assert.equal(map.calibrated,true);
 assert.ok(map.scale>1);
 map.update([{label:'building',meters:20,x:0.2,y:0.5,w:0.2,h:0.3,side:'left'}],pose,1500);
 const picked=resolveVisualTarget(map.entries(1600),'track the building on the left');
 assert.equal(picked.label,'building');
 assert.equal(map.blocks(25000).length,0);
});
