"""Local advisory perception. The worker has no link to the flight controller."""
import base64
import json
import sys
from pathlib import Path
import cv2
import numpy as np
import onnxruntime as ort

LABELS = {0:"wall",1:"building",4:"tree",6:"road",11:"sidewalk",12:"person",
          13:"ground",16:"mountain",17:"plant",20:"car",25:"house",32:"fence",
          34:"rock",38:"railing",43:"sign",52:"path",53:"stairs",61:"bridge",
          66:"flower",68:"hill",76:"boat",80:"bus",83:"truck",87:"streetlight",
          93:"pole",102:"van",116:"motorcycle",127:"bicycle"}
# Only bounded vertical surfaces are candidates for an obstacle estimate.
TARGETS = {0,1,4,12,17,20,25,32,34,38,43,61,76,80,83,87,93,102,116,127}
cv2.setNumThreads(1)

def model(name):
    options=ort.SessionOptions()
    options.intra_op_num_threads=4
    options.add_session_config_entry("session.intra_op.allow_spinning","0")
    return ort.InferenceSession(str(Path(__file__).with_name(name+".onnx")),options,
                                providers=["CPUExecutionProvider"])

def run(session,frame,n):
    x=cv2.resize(frame,(n,n),interpolation=cv2.INTER_AREA)[:,:,::-1].astype("f")/255
    x-=np.array([.485,.456,.406],"f")
    x/=np.array([.229,.224,.225],"f")
    return session.run(None,{session.get_inputs()[0].name:x.transpose(2,0,1)[None]})[0][0]

def objects(logits,depth):
    labels=logits.argmax(0)
    confidence=1/np.exp(logits-logits.max(0)).sum(0)
    # ADE splits a single facade between house and building.
    labels[labels==25]=1
    h,w=labels.shape
    depth=cv2.resize(depth,(w,h),interpolation=cv2.INTER_AREA)
    results=[]
    for code in TARGETS:
        mask=((labels==code)&(confidence>.48)).astype('uint8')
        count,ids,stats,_=cv2.connectedComponentsWithStats(mask)
        for i in range(1,count):
            x,y,bw,bh,area=map(int,stats[i])
            if area<max(18,w*h*.004) or min(bw,bh)<4 or area>w*h*.65: continue
            inside=cv2.erode((ids==i).astype('uint8'),np.ones((3,3),'uint8'))>0
            values=depth[inside]
            meters=None
            if len(values)>=12 and np.isfinite(values).all() and bw<w*.9 and bh<h*.95 and area>bw*bh*.23:
                lo,mid,hi=np.percentile(values,[20,50,80])
                if .5<lo<=mid<=hi<78 and hi-lo<mid*.55:
                    meters=round(float(mid),1)
            results.append(dict(label=LABELS[code],meters=meters,x=(x+bw/2)/w,y=(y+bh/2)/h,w=bw/w,h=bh/h))
    return sorted(results,key=lambda b:b["meters"] or 999)[:8]

def detect(data,semantic,outdoor):
    frame=cv2.imdecode(np.frombuffer(data,np.uint8),cv2.IMREAD_COLOR)
    if frame is None or max(frame.shape)>1280: raise ValueError()
    gray=cv2.cvtColor(frame,cv2.COLOR_BGR2GRAY)
    if gray.mean()<14 or gray.std()<6: return []
    logits=run(semantic,frame,384)
    if not np.isin(logits.argmax(0),list(TARGETS)).any(): return []
    return objects(logits,run(outdoor,frame,518))

if __name__=="__main__":
    semantic,outdoor=model("semantic"),model("outdoor")
    for line in sys.stdin.buffer:
        try:
            result={"objects":detect(base64.b64decode(line),semantic,outdoor)}
        except Exception:
            result={"error":"Frame rejected"}
        print(json.dumps(result,allow_nan=False),flush=True)
