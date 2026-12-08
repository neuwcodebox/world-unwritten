import {el,text,clear} from './dom.js';
import {t,localDate} from './i18n.js';
import {partitionHistory,references} from './history.js';

export function icon(name){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const use=document.createElementNS(svg.namespaceURI,'use');
  svg.setAttribute('aria-hidden','true');svg.classList.add('icon');
  use.setAttribute('href','#i-'+name);svg.append(use);return svg;
}
export function mountViews({button,invoke,prime}){
  const feed=el('feed'), dialog=el('record-dialog');
  const read=doc=>{
    if(!doc.body)return invoke('open',{id:doc.id});
    el('record-title').textContent=doc.title||t('Record');
    const body=el('record-content');clear(body);
    if(doc.source||doc.date)body.append(text('p',[doc.source,doc.date].filter(Boolean).join(' · '),'record-meta'));
    body.append(prose(doc.body));
    if(!dialog.open)dialog.showModal();
    el('record-title').tabIndex=-1;el('record-title').focus();
  };
  function inline(node,value){
    for(const part of String(value).split(/(\[[^\]\n]{1,180}\]\([a-z0-9][a-z0-9_-]{0,71}\)|\*\*[^*\n]+\*\*|`[^`\n]+`)/g)){
      const link=part.match(/^\[([^\]]+)\]\(([a-z0-9][a-z0-9_-]{0,71})\)$/);
      if(link)node.append(button(link[1],()=>invoke('open',{id:link[2]}),'record-link'));
      else if(part.startsWith('**')&&part.endsWith('**')&&part.length>4)node.append(text('strong',part.slice(2,-2)));
      else if(part.startsWith('`')&&part.endsWith('`')&&part.length>2)node.append(text('code',part.slice(1,-1)));
      else node.append(document.createTextNode(part));
    }
  }
  function prose(value){
    const body=text('div','','prose');
    for(const block of String(value).trim().split(/\n\s*\n/)){
      const lines=block.split('\n');
      let list;
      for(const line of lines){
        const head=line.match(/^#{1,6}\s+(.*)/);
        const item=line.match(/^([-*]|\d+\.)\s+(.*)/);
        if(item){
          const tag=/^\d/.test(item[1])?'OL':'UL';
          if(list?.tagName!==tag){list=document.createElement(tag.toLowerCase());body.append(list);}
          const li=text('li','');inline(li,item[2]);list.append(li);continue;
        }
        list=null;
        if(head){const h=text('h3','');inline(h,head[1]);body.append(h);continue;}
        const prior=body.lastElementChild;
        if(prior?.tagName==='P'&&line!==lines[0]){prior.append(document.createElement('br'));inline(prior,line);}
        else if(line.trim()){const p=text('p','');inline(p,line);body.append(p);}
      }
    }
    return body;
  }
  function recordRow(doc,{preview=false}={}){
    const row=button('',()=>read(doc),'record-row');
    const copy=text('span','','record-copy');copy.append(text('strong',doc.title||t('Record')));
    const meta=[doc.source,doc.date].filter(Boolean);
    if(meta.length)copy.append(text('small',meta.join(' · ')));
    if(preview&&doc.snippet)copy.append(text('span',doc.snippet,'record-snippet'));
    row.append(icon('paper'),copy,icon('arrow'));return row;
  }
  function related(docs){
    if(!docs.length)return null;
    const group=document.createElement('details');group.className='sources';
    const summary=text('summary','');
    summary.append(icon('paper'),text('span',t('Sources ({n})',{n:docs.length})),icon('chevron'));
    group.append(summary);
    for(const doc of docs)group.append(recordRow(doc));
    return group;
  }
  function conversation({user,reply,events}){
    const turn=text('article','','turn');
    if(user)turn.append(text('p',user,'user-text'));
    const sources=related(references(events));
    if(reply||sources){
      const entry=text('div','','assistant-reply'), mark=text('span','','assistant-mark');
      mark.append(icon('brand'));entry.append(mark);
      const content=text('div','','reply-content');
      if(reply)content.append(prose(reply));
      if(sources)content.append(sources);
      entry.append(content);turn.append(entry);
    }
    return turn;
  }
  function search(row){
    const area=text('section','','result-group');
    const {query,results,nextOffset,revision,mode}=row.result;
    area.append(text('h3',query),text('p',results.length?t('Records found ({n})',{n:results.length}):t('No records found.'),'result-count'));
    for(const doc of results)area.append(recordRow(doc,{preview:true}));
    if(nextOffset!==undefined)area.append(button(t('More records'),()=>invoke('search',{query,offset:nextOffset,revision,mode}),'quiet more'));
    return area;
  }
  function action(row){
    const area=text('article','','result-group');
    area.append(text('p',row.input?.action??'','user-text'));
    if(row.result.status==='blocked'||row.result.status==='clarify')
      area.append(text('p',t(row.result.status==='blocked'?'Action blocked':'More details needed'),'result-count'));
    if(row.result.text)area.append(prose(row.result.text));
    const sources=related(row.result.documents??[]);
    if(sources)area.append(sources);
    return area;
  }
  function empty(mode){
    const block=text('div','','empty'), mark=text('span','','empty-mark');
    mark.append(icon({chat:'brand',search:'search',interact:'action'}[mode]));
    const copy={
      chat:['What would you like to find out?','Ask about a person, place, or event.'],
      search:['Search the archive','Look up a name, phrase, or topic.'],
      interact:['Make a move','Describe what you do. Sending it carries out the action.'],
    }[mode];
    block.append(mark,text('h2',t(copy[0])),text('p',t(copy[1])));
    if(mode==='chat')block.append(button(t('Find a starting point'),()=>prime('chat',t('What should I look into first?')),'quiet'));
    return block;
  }
  function render(page,mode){
    const {turns,records,actions}=partitionHistory(page);
    const rows=mode==='chat'?turns.map(conversation):mode==='search'?[...records].reverse().map(search):actions.map(action);
    feed.replaceChildren(...(rows.length?rows:[empty(mode)]));
  }
  function pending(tool,input){
    feed.querySelector('.empty')?.remove();
    const user=text('div','','turn pending-turn');
    if(tool==='chat'||tool==='interact')user.append(text('p',tool==='chat'?input:input.action,'user-text'));
    else if(tool==='search')user.append(text('h3',input.query));
    if(user.childNodes.length)feed.append(user);
  }
  function log(events){
    const body=el('events');clear(body);
    if(!events.length){body.append(text('p',t('No activity yet.'),'helper'));return;}
    for(const row of [...events].reverse()){
      const item=text('article','','log-entry');
      const title=t({search:'Search',open:'Open record',interact:'Action'}[row.tool]??row.tool);
      item.append(text('strong',title),text('time',localDate(row.at,{hour:'numeric',minute:'2-digit'})));
      item.append(text('p',row.input?.query??row.result?.title??row.input?.id??row.input?.action??''));
      if(row.error)item.append(text('small',t('Not completed')));
      body.append(item);
    }
  }
  return {render,pending,log,read};
}
