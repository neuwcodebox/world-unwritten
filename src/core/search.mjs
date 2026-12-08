import fs from 'node:fs/promises';
import path from 'node:path';
import { abortable, check, digest, id, Fault, readJson, writeJson } from './files.mjs';

export const norm = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const lexical = s => {
  const parts = norm(s).match(/[\p{L}\p{N}]+/gu) ?? [];
  const grams = parts.flatMap(w => /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w) ? [...w].slice(1).map((c,i)=>[...w][i]+c) : []);
  return [...parts,...grams];
};
const ord = (a,b) => a < b ? -1 : a > b ? 1 : 0;
export function parseDoc(raw, filename) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  check(match, 'INVALID_CONTENT', `Missing JSON front matter: ${filename}`);
  let meta;
  try { meta=JSON.parse(match[1]); } catch { throw new Fault('INVALID_CONTENT',`Invalid JSON front matter: ${filename}`); }
  check(meta&&typeof meta==='object'&&!Array.isArray(meta),'INVALID_CONTENT',`Expected a JSON metadata object: ${filename}`);
  const field=(name,valid,expected)=>check(valid,'INVALID_CONTENT',`Invalid metadata: ${filename} (${name}: expected ${expected})`);
  const string=(value,max)=>typeof value==='string'&&value.length<=max;
  const label=(value,max)=>string(value,max)&&value.trim();
  field('id',id(meta.id),'a lowercase record ID');
  field('type',id(meta.type),'a lowercase type ID');
  field('title',label(meta.title,180),'a nonempty string up to 180 characters');
  field('source',label(meta.source,240),'a nonempty string up to 240 characters');
  field('date',string(meta.date,100),'a quoted date or period, or "" if unknown');
  field('access',Array.isArray(meta.access)&&meta.access.length&&meta.access.every(s=>typeof s==='string'&&/^(public|(?:role|identity):[a-z0-9][a-z0-9_-]{0,71})$/.test(s)),'a nonempty array of public, role:<id> or identity:<id> strings');
  field('aliases',meta.aliases===undefined||Array.isArray(meta.aliases)&&meta.aliases.every(s=>string(s,120)),'an array of strings up to 120 characters each');
  field('status',meta.status===undefined||['published','stub'].includes(meta.status),'"published" or "stub"');
  for(const k of ['site','section'])field(k,meta[k]===undefined||label(meta[k],240),'a nonempty string up to 240 characters');
  field('section',meta.section===undefined||meta.section.split('/').every(part=>part.trim()),'nonempty slash-separated parts');
  const parsed={site:meta.site?.trim(),section:meta.section?.trim(),id:meta.id,type:meta.type,title:meta.title,source:meta.source,date:meta.date,access:meta.access,aliases:meta.aliases??[],status:meta.status??'published',body:match[2].trim(),filename:path.posix.basename(filename),version:digest(raw).slice(0,16)};
  if(parsed.status==='published')check(parsed.body,'INVALID_CONTENT',`Empty published document: ${filename}`);
  return parsed;
}
export async function docsAt(root, files) {
  const docs = [];
  const seen = new Set();
  for (const {path:file} of files) {
    if(!file.startsWith('content/') || !file.endsWith('.md')) continue;
    const doc=parseDoc(await fs.readFile(path.join(root,file),'utf8'),file);
    check(!seen.has(doc.id),'INVALID_CONTENT',`Duplicate document ID: ${doc.id}`);
    seen.add(doc.id); docs.push(doc);
  }
  return docs;
}
export const canRead = (doc, identity) => doc.access.some(a=>a==='public'||a===`identity:${identity.id}`||identity.roles.includes(a.slice(5))&&a.startsWith('role:'));
const linkPrefix='world://records/';
export const recordUrl = id => linkPrefix+id;
export function recordId(value){
  if(typeof value!=='string')return null;
  const key=value.startsWith(linkPrefix)?value.slice(linkPrefix.length):value;
  return id(key)?key:null;
}
const filenameKey = name => name.normalize('NFC').toLowerCase().split('/').at(-1);
const fragment = /\[([^\]\n]{1,180})\]\((world:\/\/records\/[a-z0-9][a-z0-9_-]{0,71}|[a-z0-9][a-z0-9_-]{0,71}|[\p{L}\p{N}_/.-]+\.md)\)|\[(?:`)?([\p{L}\p{N}_/.-]+\.md)(?:`)?\]/giu;
export function pageLinks(docs, identity){
  const byId=new Map(docs.map(doc=>[doc.id,doc]));
  const byFilename=new Map();
  for(const doc of docs){
    const key=filenameKey(doc.filename??doc.id+'.md');
    byFilename.set(key,byFilename.has(key)?null:doc);
  }
  return (body,{plain=false}={})=>String(body).replace(fragment,(_match,label,target,legacy)=>{
    const ref=target??legacy;
    const key=recordId(ref);
    const doc=key?byId.get(key):byFilename.get(filenameKey(ref));
    // Match legacy basenames before filtering by role so that permissions cannot
    // make an inherently ambiguous legacy citation resolve to a different page.
    if(!doc||!canRead(doc,identity))return '…';
    const title=doc.title.replace(/[\[\]\r\n]/g,' ').trim();
    return plain?title:'['+title+']('+recordUrl(doc.id)+')';
  });
}
const snippet = body => body.replace(/\s+/g,' ').slice(0,230);
export const describe = (doc, full=false, linkContent=body=>body) => ({
  id:doc.id,title:doc.title,source:doc.source,date:doc.date,type:doc.type,version:doc.version,url:recordUrl(doc.id),
  ...(documentSite(doc)?{site:documentSite(doc)}:{}),...(doc.section?{section:doc.section}:{}),
  ...(full&&documentSite(doc)?{navigation:{siteQuery:'site:'+JSON.stringify(documentSite(doc)),
    ...(doc.section?{sectionQuery:'site:'+JSON.stringify(documentSite(doc))+' section:'+JSON.stringify(doc.section)}:{}),yearFilter:'year:YYYY..YYYY'}}:{}),
  ...(full?{body:linkContent(doc.body)}:{snippet:snippet(linkContent(doc.body,{plain:true}))}),
});

const scopePattern=/(^|\s)(site|section|year):("(?:[^"\\]|\\.)*"|[^\s]+)(?=\s|$)/gi;
export function parseSearch(query){
  check(typeof query==='string'&&query.trim(),'BAD_QUERY','Enter a search query.');
  const filters={};
  const terms=query.replace(scopePattern,(_match,separator,type,token)=>{
    let value=token;
    if(token.startsWith('"')){
      try{value=JSON.parse(token);}catch{throw new Fault('BAD_QUERY','Check the search filters.');}
    }
    type=type.toLowerCase();
    check(typeof value==='string'&&value.trim()&&!Object.hasOwn(filters,type),'BAD_QUERY','Check the search filters.');
    if(type==='year'){
      const range=value.match(/^(\d{4})?(\.\.)(\d{4})?$/);
      check(/^\d{4}$/.test(value)||range&&(range[1]||range[3]),'BAD_QUERY','Use a year or a range such as 2050..2054.');
      if(!range)filters.year={from:Number(value),to:Number(value)};
      else {
        const from=range[1]===undefined?null:Number(range[1]),to=range[3]===undefined?null:Number(range[3]);
        check(from===null||to===null||from<=to,'BAD_QUERY','The start year must be before the end year.');
        filters.year={from,to};
      }
    }else if(type==='section'){
      const parts=value.split('/').map(part=>part.trim());
      check(parts.every(Boolean),'BAD_QUERY','Choose a section path.');
      filters.section=parts.join('/');
    }else filters[type]=value.trim();
    return separator;
  }).trim();
  // Keep wildcard browsing available to clients with the existing non-empty query contract.
  return {terms:terms==='*'?'':terms,filters};
}
export const documentSite=doc=>doc.site??doc.source;
function dateParts(date){
  const m=String(date).match(/^(\d{4})(?=$|[^\p{L}\p{N}]|년)(?:[-./]\s*(\d{1,2})(?:[-./]\s*(\d{1,2}))?|년(?:\s*(\d{1,2})월(?:\s*(\d{1,2})일)?)?)?/u);
  return m?[Number(m[1]),Number(m[2]??m[4]??0),Number(m[3]??m[5]??0)]:null;
}
const chronology=doc=>{
  const date=dateParts(doc.date);return date?date[0]*10000+date[1]*100+date[2]:-1;
};
export function searchableDocs(docs,identity,filters){
  const {site,section,year}=filters;
  const matches=(value,expected)=>typeof value==='string'&&norm(value)===norm(expected);
  const sectionPath=value=>norm(value).split('/').map(part=>part.trim());
  const path=section?sectionPath(section):null;
  return docs.filter(doc=>{
    if(!canRead(doc,identity)||site&&!matches(documentSite(doc),site))return false;
    if(path){const candidate=doc.section?sectionPath(doc.section):[];if(!path.every((part,i)=>candidate[i]===part))return false;}
    if(!year)return true;
    const date=dateParts(doc.date);
    return date!==null&&(year.from===null||date[0]>=year.from)&&(year.to===null||date[0]<=year.to);
  });
}

export function hasConfidentTextMatch(docs, query){
  const q=norm(query);
  return docs.some(d=>[d.title,...d.aliases].some(t=>norm(t).includes(q))||norm(d.body).includes(q));
}

export function fullText(docs, query) {
  const q=norm(query), terms=[...new Set(lexical(q))];
  const pool=docs.map(d=>{
    const title=[d.title,...d.aliases].map(norm);
    const words=lexical(d.body+' '+d.title+' '+d.aliases.join(' '));
    const tf=new Map; for(const w of words)tf.set(w,(tf.get(w)??0)+1);
    return {d,title,tf,len:words.length};
  });
  const avg=pool.reduce((sum,r)=>sum+r.len,0)/Math.max(pool.length,1)||1;
  const df=new Map(terms.map(t=>[t,pool.filter(r=>r.tf.has(t)).length]));
  return pool.map(r=>{
    const exact=r.title.includes(q);
    let score=exact?24:0;
    if(q.length>=2&&r.title.some(t=>t.includes(q)))score+=6;
    if(q.length>=2&&norm(r.d.body).includes(q))score+=1.5;
    for(const t of terms) {
      const count=r.tf.get(t)??0, n=df.get(t);
      if(count)score+=Math.log(1+(pool.length-n+.5)/(n+.5))*(count*2.2/(count+1.2*(.25+.75*r.len/avg)));
    }
    return {doc:r.d,score,exact};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||ord(a.doc.id,b.doc.id));
}
function cosine(a,b) {
  let dot=0,aa=0,bb=0;for(let i=0;i<a.length;i++){dot+=a[i]*b[i];aa+=a[i]*a[i];bb+=b[i]*b[i];}
  return aa&&bb?dot/Math.sqrt(aa*bb):0;
}

export class Embedder {
  #pipeline;
  constructor(cache) { this.cache=cache; this.key='multilingual-e5-small-q8-761b726d'; }
  async embed(text) {
    try {
      this.#pipeline ??= import('@huggingface/transformers').then(({pipeline,env})=>{
        env.allowLocalModels=false;env.cacheDir=path.join(this.cache,'model');
        return pipeline('feature-extraction','Xenova/multilingual-e5-small',{dtype:'q8',device:'cpu',revision:'761b726dd34fb83930e26aab4e9ac3899aa1fa78'});
      });
      const model=await this.#pipeline;
      const v=await model(text,{pooling:'mean',normalize:true});
      return [...v.data];
    } catch(e) {
      this.#pipeline=undefined;
      throw new Fault('EMBEDDINGS_UNAVAILABLE','The local embedding model could not load. Check the model cache or internet access, then retry.',503);
    }
  }
}

export async function hybrid(docs, identity, query, {embedder, cache, lexicalOnly = false, limit = 8, offset = 0, explain = false, signal}={}) {
  const {terms,filters}=parseSearch(query);
  signal?.throwIfAborted();
  const eligible=searchableDocs(docs,identity,filters),linkContent=pageLinks(docs,identity);
  const summary=Object.keys(filters).length||!terms?{terms,filters}:{};
  if(!terms){
    const sorted=eligible.sort((a,b)=>chronology(b)-chronology(a)||ord(a.id,b.id));
    return {query,...summary,mode:'browse',results:sorted.slice(offset,offset+limit).map(doc=>describe(doc,false,linkContent)),
      ...(sorted.length>offset+limit?{nextOffset:offset+limit}:{})};
  }
  const a=fullText(eligible,terms);
  const ranks=new Map;
  function add(order,key) {
    order.forEach(({doc,score,exact},i)=>{
      const row=ranks.get(doc.id)??{doc,fusion:0,exact:false};
      row.fusion+=1/(60+i+1);row.exact||=Boolean(exact);row[key]={rank:i+1,score:Number(score.toFixed(6))};ranks.set(doc.id,row);
    });
  }
  add(a,'text');
  const mode=lexicalOnly?'text-only':'hybrid';
  if(eligible.length&&!lexicalOnly){
    check(embedder,'EMBEDDINGS_UNAVAILABLE','The semantic search model is unavailable.',503);
    const embeddings=async (key,input)=>{
      signal?.throwIfAborted();
      const file=cache?path.join(cache,'vectors',digest(embedder.key+'\0'+key)+'.json'):null;
      if(file){
        const vector=await readJson(file,null).catch(e=>{if(e instanceof SyntaxError)return null;throw e;});
        if(Array.isArray(vector)&&vector.length&&vector.every(Number.isFinite))return vector;
      }
      const v=await abortable(()=>embedder.embed(input),signal).catch(e=>{
        signal?.throwIfAborted();
        if(e instanceof Fault)throw e;
        throw new Fault('EMBEDDINGS_UNAVAILABLE','The semantic search model could not run. Search was not performed.',503);
      });
      signal?.throwIfAborted();
      check(Array.isArray(v)&&v.length&&v.every(Number.isFinite),'EMBEDDINGS_UNAVAILABLE','The semantic search model returned an invalid vector.',503);
      if(file)await writeJson(file,v);
      return v;
    };
    const q=await embeddings('query:'+norm(terms),'query: '+norm(terms));
    const b=[];
    for(const doc of eligible){
      const v=await embeddings('doc:'+doc.version,'passage: '+[doc.title,...doc.aliases,doc.body].join('\n').slice(0,8000));
      check(v.length===q.length,'EMBEDDINGS_UNAVAILABLE','Semantic search vectors are incompatible. Search was not performed.',503);
      const score=cosine(q,v);if(score>=.70)b.push({doc,score});
    }
    b.sort((x,y)=>y.score-x.score||ord(x.doc.id,y.doc.id));
    add(b,'semantic');
  }
  signal?.throwIfAborted();
  const ranked=[...ranks.values()].sort((a,b)=>Number(b.exact)-Number(a.exact)||b.fusion-a.fusion||ord(a.doc.id,b.doc.id));
  const results=ranked.slice(offset,offset+limit).map(r=>({...describe(r.doc,false,linkContent),...(explain?{score:{rankFusion:r.fusion,text:r.text,semantic:r.semantic,exact:r.exact}}:{})}));
  return {query,...summary,mode,results,
    ...(ranked.length>offset+limit?{nextOffset:offset+limit}:{})};
}
