// Parse GitHub-style pipe rows without treating escaped pipes as separators.
function cells(line){
  const raw=line.trim(), result=[''];
  for(let i=0;i<raw.length;i++){
    const char=raw[i], next=raw[i+1];
    if(char==='\\'&&(next==='|'||next==='\\')){
      result[result.length-1]+=(next==='|'?'|':'\\\\');i++;
    }else if(char==='|') result.push('');
    else result[result.length-1]+=char;
  }
  const piped=result.length>1;
  if(piped&&raw.startsWith('|'))result.shift();
  if(piped&&result.at(-1)==='')result.pop();
  return {piped,values:result.map(cell=>cell.trim())};
}
const otherBlock=/^\s*(?:>|#{1,6}(?:\s|$)|[`~]{3,}|[-+]\s|\*\s|\d+[.)]\s|(?:[-*_]\s*){3,}$)/;
export function tableAt(lines,start){
  if(lines[start+1]===undefined||otherBlock.test(lines[start])||/^(?: {4}|\t)/.test(lines[start]))return null;
  const {piped,values:headers}=cells(lines[start]), delimiter=cells(lines[start+1]).values;
  if(!piped||!headers.length||headers.length!==delimiter.length||!delimiter.every(cell=>/^:?-+:?$/.test(cell)))return null;
  const alignment=delimiter.map(cell=>cell.endsWith(':')?(cell.startsWith(':')?'center':'right'):'left');
  const rows=[];
  let next=start+2;
  for(;next<lines.length&&lines[next].trim()&&!otherBlock.test(lines[next]);next++){
    const {values}=cells(lines[next]);
    rows.push(headers.map((_,col)=>values[col]??''));
  }
  return {headers,alignment,rows,next};
}
