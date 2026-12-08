import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { McpManager } from '../src/ai/mcp-client.js';
import { AllowanceStore, signGrant, stdioCommandDigest } from '../src/security/allowance.js';
import { Wallet } from '../src/wallet/wallet.js';

// A minimal MCP stdio server (initialize / tools/list / tools/call) written to a
// temp file and spawned as a real child process — exercises the actual transport.
const SERVER_SRC = `
let buf='';process.stdin.setEncoding('utf8');
process.stdin.on('data',c=>{buf+=c;let n;while((n=buf.indexOf('\\n'))>=0){const l=buf.slice(0,n).trim();buf=buf.slice(n+1);if(l)h(JSON.parse(l));}});
const s=m=>process.stdout.write(JSON.stringify(m)+'\\n');
function h(m){
  if(m.method==='initialize')s({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'mock',version:'1'}}});
  else if(m.method==='notifications/initialized'){}
  else if(m.method==='tools/list')s({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'add',description:'Add',inputSchema:{type:'object',properties:{a:{type:'number'},b:{type:'number'}}}}]}});
  else if(m.method==='tools/call'){const{name,arguments:a}=m.params;if(name==='add')s({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:String((a.a||0)+(a.b||0))}]}});else s({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'unknown'}});}
  else if(m.id!=null)s({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'nf'}});
}
`;

const serverPath = path.join(os.tmpdir(), `dai-mcp-mock-${Date.now()}.mjs`);
fs.writeFileSync(serverPath, SERVER_SRC);

describe('McpManager', () => {
  afterAll(() => { try { fs.unlinkSync(serverPath); } catch {} });

  it('connects to a stdio server, lists namespaced tools, and calls them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-mcp-allow-'));
    const store = new AllowanceStore(dir);
    const wallet = Wallet.generate();
    const spec = { command: 'node', args: [serverPath] };
    store.add(signGrant(wallet, {
      v: 1,
      subject: { kind: 'mcp', id: 'mock' },
      resource: { kind: 'mcp', digest: stdioCommandDigest(spec.command, spec.args) },
      mode: 'x',
      limits: { calls: 20, cpuMs: 60_000, bytesOut: 1_000_000, maxDai: 1 },
      net: [],
      paths: [],
      expires: Math.floor(Date.now() / 1000) + 3600,
      leavesMachine: false,
    }));
    const mgr = new McpManager(() => ({
      mcpBuiltin: { enabled: false },
      mcpServers: { mock: spec },
    }), () => store);
    try {
      await mgr.connectAll();

      const status = mgr.status();
      expect(status.find(s => s.id === 'mock')?.connected).toBe(true);

      const tools = mgr.listTools();
      expect(tools.map(t => t.name)).toContain('mock__add');

      expect(await mgr.callTool('mock__add', { a: 2, b: 40 })).toBe('42');
      expect(await mgr.callTool('add', { a: 1, b: 1 })).toBe('2'); // bare unique name

      await expect(mgr.callTool('mock__nope', {})).rejects.toThrow();
      // Spawn checks without decrementing. Each tool call, including the rejected one, counts down.
      expect(store.get(store.list()[0].id).remaining.calls).toBe(17);
    } finally {
      mgr.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips disabled servers and no-ops with none configured', async () => {
    const mgr = new McpManager(() => ({
      mcpBuiltin: { enabled: false },
      mcpServers: { off: { command: 'node', args: [serverPath], enabled: false } },
    }));
    await mgr.connectAll();
    expect(mgr.hasTools()).toBe(false);
    mgr.closeAll();

    const empty = new McpManager(() => ({ mcpBuiltin: { enabled: false } }));
    await empty.connectAll();
    expect(empty.listTools()).toEqual([]);
  });

  it('attaches builtin packs by default without user mcpServers', async () => {
    const mgr = new McpManager(() => ({}));
    await mgr.connectAll();
    const names = mgr.listTools().map(t => t.name);
    expect(names).toContain('public-apis__public_weather_forecast');
    expect(names).toContain('onion-search__get_sources');
    expect(names).toContain('browser-use__browse');
    expect(mgr.listTools().filter(t => t.server === 'public-apis').length).toBe(22);
    expect(mgr.listTools().filter(t => t.source === 'builtin').length).toBe(37);
    mgr.closeAll();
  });
});
