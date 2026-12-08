const userPrompt=/^User identity: "(?:[^"\\]|\\.)*". The user says:\n/;
export function projectChat(turns){
  return turns.flatMap(turn=>{
    const user=turn.items.find(item=>item.type==='userMessage')?.content
      ?.filter(item=>item.type==='text').map(item=>item.text).join('\n');
    if(!user||!userPrompt.test(user))return [];
    const uuidTime=parseInt(turn.id.replaceAll('-','').slice(0,12),16);
    const started=Number.isFinite(turn.startedAt)?turn.startedAt*1000:
      /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(turn.id)?uuidTime:0;
    const completed=Number.isFinite(turn.completedAt)?Math.max(started,turn.completedAt*1000+999):started+1;
    const row=(role,text,time)=>({role,text,turn:turn.id,at:new Date(time).toISOString()});
    const reply=turn.status==='completed'?turn.items.findLast(item=>
      item.type==='agentMessage'&&item.phase!=='commentary'&&typeof item.text==='string'&&item.text.trim()):null;
    return [row('user',user.replace(userPrompt,''),started),...(reply?[row('assistant',reply.text,completed)]:[])];
  });
}
