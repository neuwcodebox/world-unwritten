import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { abortable, check, Fault } from '../core/files.mjs';
import { createToolContract, toolDefinitions, toolError } from '../core/tool-contract.mjs';

export function toolServer(invoke,{progressIntervalMs=10000}={}) {
  const server=new McpServer({name:'World records and communications',version:'0.1.0'});
  for(const [name, definition] of Object.entries(toolDefinitions))server.registerTool(name,definition,async (args,extra)=>{
    const progressToken=extra._meta?.progressToken,started=performance.now();
    const interval=progressToken===undefined?null:setInterval(()=>{
      void extra.sendNotification({method:'notifications/progress',params:{progressToken,progress:performance.now()-started,message:'Still waiting for the result.'}}).catch(()=>{});
    },progressIntervalMs);
    try{const r=await invoke(name,args,extra.signal);if(r?.isError)return r;const value=r?.structuredContent??r;return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value};}
    catch(e){return {isError:true,content:[{type:'text',text:JSON.stringify(toolError(e))}]};}
    finally{clearInterval(interval);}
  });
  return server;
}

export function mcpHttp(library) {
  const sessions = new Map();
  const live = new Set();
  const contract = createToolContract();
  async function handle(req, res, worldId, body) {
    const auth = String(req.headers.authorization ?? '').match(/^Bearer ([^\s]+)$/i);
    check(auth, 'FORBIDDEN', 'Player bearer token required.', 401);
    const world = await library.get(worldId);
    const identity = await world.access.authenticate(auth[1]);
    const sid = req.headers['mcp-session-id'];
    let entry = sessions.get(sid);
    if (sid) {
      check(entry?.worldId === worldId && entry.identity === identity.id && entry.credential === identity.credential,
        'NOT_FOUND', 'MCP session not found.', 404);
      entry.track(req, res);
      await entry.transport.handleRequest(req, res, body);
      return;
    }

    check(req.method === 'POST' && body?.method === 'initialize', 'BAD_REQUEST', 'Initialize the MCP connection first.');
    check(sessions.size < 128, 'BUSY', 'Too many local MCP sessions.', 429);
    const worldSession = await world.newSession(identity.id);
    const lifetime = new AbortController();
    const server = toolServer(async (name, args, signal) => {
      const operationSignal = AbortSignal.any([signal, lifetime.signal]);
      return abortable(async () => {
        const current = await world.access.identity(identity.id);
        const scope = JSON.stringify([worldId, identity.id, identity.credential, worldSession, [...current.roles].sort()]);
        return contract.invoke(name, args,
          (tool, input) => world.invoke(identity.id, worldSession, tool, input, { signal: operationSignal }), scope);
      }, operationSignal);
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: id => sessions.set(id, entry),
    });
    let posting = 0, revoked = false;
    const closeIfDrained = () => {
      if (revoked && posting === 0) void server.close().catch(() => {});
    };
    const track = (req, res) => {
      if (req.method !== 'POST') return;
      posting++;
      const done = () => {
        res.off('finish', done);
        res.off('close', done);
        posting--;
        closeIfDrained();
      };
      res.once('finish', done);
      res.once('close', done);
    };
    const stop = () => {
      lifetime.abort(new Fault('CANCELLED', 'The connection was closed.'));
      if (transport.sessionId) sessions.delete(transport.sessionId);
      live.delete(entry);
      unsubscribe();
    };
    const unsubscribe = world.access.onCredentialRevoked(credential => {
      if (credential !== identity.credential) return;
      revoked = true;
      lifetime.abort(new Fault('CANCELLED', 'The connection was closed.'));
      if (transport.sessionId) sessions.delete(transport.sessionId);
      unsubscribe();
      // Let accepted requests deliver cancellation, then close their connection.
      closeIfDrained();
    });
    entry = { server, transport, worldId, identity: identity.id, credential: identity.credential, track };
    live.add(entry);
    transport.onclose = stop;
    try {
      // The credential may have been revoked while the conversation was opening.
      await world.access.authenticate(auth[1]);
      lifetime.signal.throwIfAborted();
      await server.connect(transport);
      entry.track(req, res);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) await server.close();
    } catch (e) {
      stop();
      await server.close().catch(() => {});
      throw e;
    }
  }
  return { handle, close: async () => {
    await Promise.allSettled([...live].map(x => x.server.close()));
  } };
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
