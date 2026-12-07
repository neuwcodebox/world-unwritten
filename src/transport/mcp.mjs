import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { check, publicError } from '../core/files.mjs';

const definitions=[
 ['search','Find records available to you.',{query:z.string().min(1),offset:z.number().int().nonnegative().optional(),revision:z.string().optional(),mode:z.enum(['hybrid','text-only']).optional()}],
 ['open','Read a record by its ID.',{id:z.string().min(1).max(72)}],
 ['interact','Declare in natural language an action the user intends to take.',{action:z.string().min(1)}],
];

export function toolServer(invoke,{progressIntervalMs=10000}={}) {
  const server=new McpServer({name:'World records and communications',version:'0.1.0'});
  for(const [name, description, inputSchema] of definitions)server.registerTool(name,{description,inputSchema},async (args,extra)=>{
    const progressToken=extra._meta?.progressToken,started=performance.now();
    const interval=progressToken===undefined?null:setInterval(()=>{
      void extra.sendNotification({method:'notifications/progress',params:{progressToken,progress:performance.now()-started,message:'Request still open. This heartbeat measures elapsed time, not task progress.'}}).catch(()=>{});
    },progressIntervalMs);
    try{const r=await invoke(name,args,extra.signal);if(r?.isError)return r;const value=r?.structuredContent??r;return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value};}
    catch(e){return {isError:true,content:[{type:'text',text:JSON.stringify(publicError(e))}]};}
    finally{clearInterval(interval);}
  });
  return server;
}

export function mcpHttp(library) {
  const sessions=new Map();
  async function handle(req,res,worldId,body){
    const m=String(req.headers.authorization??'').match(/^Bearer ([^\s]+)$/i);
    check(m,'FORBIDDEN','Player bearer token required.',401);
    const world=await library.get(worldId), identity=await world.authenticate(m[1]);
    const sid=req.headers['mcp-session-id'];
    let entry=sessions.get(sid);
    if(sid)check(entry?.worldId===worldId&&entry.identity===identity.id,'NOT_FOUND','MCP session not found.',404);
    if(!entry){
      check(req.method==='POST'&&body?.method==='initialize','BAD_REQUEST','Initialize the MCP connection first.');
      check(sessions.size<128,'BUSY','Too many local MCP sessions.',429);
      const worldSession=await world.newSession(identity.id);
      const server=toolServer(async (name,args,signal)=>world.invoke(identity.id,worldSession,name,args,{signal}));
      const transport=new StreamableHTTPServerTransport({
        sessionIdGenerator:randomUUID,
        onsessioninitialized:newId=>sessions.set(newId,{server,transport,worldId,identity:identity.id}),
      });
      transport.onclose=()=>{if(transport.sessionId)sessions.delete(transport.sessionId);};
      await server.connect(transport);entry={transport};
    }
    await entry.transport.handleRequest(req,res,body);
  }
  return {handle,close:async()=>{await Promise.allSettled([...sessions.values()].map(x=>x.server.close()));}};
}

export async function stdioBridge(url,secret) {
  const endpoint=new URL(url);
  check(endpoint.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)&&/^\/mcp\/[a-z0-9_-]+$/.test(endpoint.pathname)&&!endpoint.username&&!endpoint.password&&!endpoint.search&&!endpoint.hash,'INVALID_URL','Use the loopback MCP address shown in World Unwritten.');
  check(typeof secret==='string'&&secret.length>15,'FORBIDDEN','Set WU_PLAYER_TOKEN to the player credential.',401);
  const client=new Client({name:'world-unwritten-stdio',version:'0.1.0'});
  const remote=new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{authorization:'Bearer '+secret}}});
  await client.connect(remote);
  const local=toolServer((name,args,signal)=>client.callTool({name,arguments:args},undefined,{signal,resetTimeoutOnProgress:true,onprogress:()=>{}}));
  const transport=new StdioServerTransport();
  await local.connect(transport);
  process.stdin.once('end',()=>{void local.close().then(()=>remote.terminateSession()).catch(()=>{}).finally(()=>client.close());});
}
