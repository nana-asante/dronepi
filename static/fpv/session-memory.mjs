// Only text is durable. Pending goals, approvals, sensor frames and aircraft
// state must never cross a session boundary.
export function sessionMemory(scope,storage){
  const key="f450.conversation.v1."+scope;
  let turns=[], serial=0, saved=!!scope;
  function load(){
    if(!saved) return;
    try{
      storage ??= globalThis.localStorage;
      const data=JSON.parse(storage.getItem(key)||"[]");
      if(!Array.isArray(data) || data.length>32 || !data.every((t,i)=>
        t && Number.isSafeInteger(t.id) && t.id>0 && (!i || t.id>data[i-1].id) &&
        ["user","assistant","kind"].every(k=>typeof t[k]==="string" && t[k].length<=400))) return;
      turns=data;
      serial=data.at(-1)?.id||0;
    }catch{saved=false;}
  }
  load();
  return {
    add(user,assistant,kind="goal"){
      if(!user || !assistant) return;
      load();
      turns.push({id:++serial,user:user.slice(0,400),assistant:assistant.slice(0,400),kind});
      if(turns.length>32) turns.splice(1,1);
      try{if(saved) storage.setItem(key,JSON.stringify(turns));}catch{saved=false;}
    },
    index(){
      load();
      return turns.map(({id,user,kind})=>[id,kind,user.slice(0,90)]);
    },
    recall(id){
      const turn=turns.find(t=>t.id===id);
      return turn ? 'You said “'+turn.user+'” '+turn.assistant : "I can't identify that turn. Which request do you mean?";
    },
    get persistent(){return saved;},
    clear(){
      turns=[];serial=0;
      try{storage?.removeItem(key);}catch{saved=false;return false;}
      return true;
    }
  };
}

export function memoryControl(journal,clearContext,onForget,skills){
  const button=document.createElement("button");
  button.type="button";
  button.textContent="Memory";
  button.title="View or forget this mode’s local conversation history";
  button.onclick=()=>{
    const panel=document.createElement("dialog");
    const heading=document.createElement("h3");
    heading.textContent=journal.persistent?"Conversation on this browser":"Conversation · session only";
    panel.append(heading);
    const close=document.createElement("button"),forget=document.createElement("button");
    close.textContent="Close";
    forget.textContent="Forget history";
    close.onclick=()=>panel.close();
    forget.onclick=()=>{
      if(!confirm("Erase this mode’s saved conversation on this browser?")) return;
      if(!journal.clear()) alert("Storage unavailable. Clear this site’s data in Chrome to remove saved history.");
      onForget?.();
      clearContext();
      panel.close();
    };
    panel.append(close,forget);
    const renderBody=()=>{
      while(panel.children.length>3) panel.lastChild.remove();
      if(skills?.list){
        const saved=skills.list();
        const sub=document.createElement("h4");
        sub.textContent="Learned skills ("+saved.length+") ";
        if(skills.exportJson){
          const exp=document.createElement("button");
          exp.type="button";
          exp.textContent="Export";
          exp.onclick=()=>{
            const a=document.createElement("a");
            a.href=URL.createObjectURL(new Blob([skills.exportJson()],{type:"application/json"}));
            a.download="f450-skills.json";
            a.click();
          };
          sub.append(exp);
        }
        if(skills.importJson){
          const imp=document.createElement("button");
          imp.type="button";
          imp.textContent="Import";
          imp.onclick=()=>{
            const raw=prompt("Paste learned skills JSON");
            if(!raw) return;
            try{skills.importJson(raw);renderBody();}catch(e){alert(e.message);}
          };
          sub.append(imp);
        }
        if(saved.length || skills.importJson) panel.append(sub);
        if(saved.length){
          for(const item of saved){
            const row=document.createElement("p");
            row.textContent=`“${item.trigger}” (${item.steps} steps) · ${item.reasoning} `;
            const ren=document.createElement("button");
            ren.type="button";
            ren.textContent="Rename";
            ren.onclick=()=>{
              const next=prompt("Trigger phrase for this skill",item.trigger);
              if(next && skills.rename(item.trigger,next)) renderBody();
            };
            const del=document.createElement("button");
            del.type="button";
            del.textContent="Delete";
            del.onclick=()=>{
              if(skills.remove(item.trigger)) renderBody();
            };
            row.append(ren,del);
            panel.append(row);
          }
        }
      }
      for(const [id] of journal.index().reverse()){
        const row=document.createElement("p");
        row.textContent=journal.recall(id);
        panel.append(row);
      }
    };
    renderBody();
    panel.onclose=()=>panel.remove();
    document.body.append(panel);
    panel.showModal();
  };
  return button;
}
