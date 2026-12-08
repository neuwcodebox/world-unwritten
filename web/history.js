// Current entries have a turn ID; older saved sessions retain their time order.
export function partitionHistory({chat,events}) {
  const rows=[...chat.map(row=>({...row,kind:'chat'})),...events.map(row=>({...row,kind:'event'}))]
    .sort((a,b)=>a.at.localeCompare(b.at));
  const turns=[], records=[], actions=[], byId=new Map();
  let last;
  for(const row of rows){
    if(row.kind==='chat'){
      if(row.role==='user'){
        last={user:row.text,reply:null,events:[]};
        turns.push(last);
        if(row.turn)byId.set(row.turn,last);
      }else{
        const turn=(row.turn&&byId.get(row.turn))||(!row.turn&&last);
        if(turn)turn.reply=row.text;
        else turns.push({user:null,reply:row.text,events:[]});
        if(last===turn)last=null;
      }
      continue;
    }
    if(!row.result)continue;
    const turn=row.turn?byId.get(row.turn):row.turn===undefined?last:null;
    if(turn){turn.events.push(row);continue;}
    if(row.turn)continue; // The paired chat entry may be on an older page.
    if(row.tool==='interact')actions.push(row);
    else if(row.tool==='search'){
      const lastPage=records.at(-1);
      if(row.input?.offset&&lastPage?.result.query===row.result.query){
        lastPage.result={...lastPage.result,...row.result,results:[...lastPage.result.results,...row.result.results]};
        if(row.result.nextOffset===undefined)delete lastPage.result.nextOffset;
      }else records.push({...row});
    }
  }
  return {turns,records,actions};
}
export function references(events){
  const docs=new Map();
  for(const {tool,result} of events){
    for(const doc of tool==='open'?[result]:(result.results??result.documents??[])){
      if(!doc.id)continue;
      docs.set(doc.id,{...docs.get(doc.id),...doc});
    }
  }
  return [...docs.values()];
}
