import { mkdtemp, rm, readFile, mkdir, utimes } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserGateway } from '../src/gateway.js';
import { JsonlAuditLog, MemoryAuditLog } from '../src/core/audit-log.js';
import { IdempotencyStore } from '../src/core/idempotency-store.js';
import { PerTabFifo } from '../src/core/per-tab-fifo.js';
import { chromeArguments, reserveChromeLaunch } from '../src/cdp/launch-chrome.js';
import { GatewayHttpServer } from '../src/http/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MockBrowserDriver, mockTab } from './helpers/mock-browser-driver.js';
import { loadConfig } from '../src/config.js';
import { testConfig } from './helpers/config.js';

const context = { agentId:'a', taskId:'work', leaseOwnerId:'attempt', clientSessionId:'original' };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const f of cleanup.reverse()) await f(); cleanup.length = 0; });

describe('shared gateway failure boundaries', () => {
  it('allows one launch reservation per profile across independent processes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bg-launch-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const profile = join(dir, 'profile');
    const script = "import { reserveChromeLaunch } from './src/cdp/launch-chrome.ts'; console.log(await reserveChromeLaunch(process.argv[1]));";
    const contenders = await Promise.all(Array.from({ length: 5 }, () =>
      promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, profile], { windowsHide: true })
    ));
    expect(contenders.filter(result => result.stdout.trim() === 'true')).toHaveLength(1);
    expect(await reserveChromeLaunch(profile)).toBe(false);
    const expired = new Date(Date.now() - 61_000);
    await utimes(profile + '.browsergator-launch', expired, expired);
    expect(await reserveChromeLaunch(profile)).toBe(true);
  }, 20_000);

  it('retains the outcome of an unacknowledged click across a gateway restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bg-receipts-'));
    cleanup.push(() => rm(dir, {recursive:true, force:true}));
    const path = join(dir,'receipts.sqlite');
    const driver = new MockBrowserDriver([mockTab('p')]);
    const journal = () => new IdempotencyStore(undefined, undefined, Date.now, path);
    const gateway = new BrowserGateway(testConfig(), driver, new MemoryAuditLog(), journal());
    await gateway.start();
    const click = vi.spyOn(driver, 'click').mockRejectedValueOnce(Error('lost reply'));
    const args = { context, idempotencyKey:'one-click' };
    await expect(gateway.click('p', {selector:'button'}, args)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});
    expect(click).toHaveBeenCalledTimes(1);
    await gateway.stop();
    const nextDriver = new MockBrowserDriver([mockTab('p')]);
    const next = new BrowserGateway(testConfig(), nextDriver, new MemoryAuditLog(), journal());
    await next.start();
    cleanup.push(() => next.stop());
    const replay = vi.spyOn(nextDriver, 'click');
    expect(next.operationReceipt('a','work','one-click')).toMatchObject({state:'outcome_unknown'});
    await expect(next.click('p', {selector:'button'}, { ...args, context:{ ...context,clientSessionId:'new' } }))
      .rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});
    expect(replay).not.toHaveBeenCalled();
  });

  it('protects another agent’s draft and drops work queued for a prior browser generation', async () => {
    const driver = new MockBrowserDriver([mockTab('busy'), mockTab('healthy')]);
    const gateway = new BrowserGateway(testConfig(), driver, new MemoryAuditLog());
    await gateway.start();
    cleanup.push(() => gateway.stop());
    const tab = await gateway.openTab('https://draft.example', {context});
    await expect(gateway.fill(tab.pageId, {selector:'input'}, 'text', {context:{...context, agentId:'foreign'}}))
      .rejects.toMatchObject({code:'LEASE_CONFLICT'});
    let release!: () => void;
    const stuck = gateway.queue.enqueue('busy', () => new Promise<void>(r=>{release=r;}));
    const click = vi.spyOn(driver,'click');
    const deferred = gateway.click('busy',{selector:'button'}, {context,idempotencyKey:'queued'});
    expect(gateway.operationReceipt('a','work','queued')).toMatchObject({state:'queued'});
    await gateway.click('healthy',{selector:'button'}, {context});
    driver.disconnect();
    driver.reconnect();
    release();
    await stuck;
    await expect(deferred).rejects.toMatchObject({code:'BROWSER_DISCONNECTED'});
    expect(click).toHaveBeenCalledTimes(1);
    expect(gateway.operationReceipt('a','work','queued')).toMatchObject({state:'failed'});
  });

  it('bounds queues and serializes declared account operations across pages', async () => {
    const queue = new PerTabFifo(2, 4, 2);
    let release!: () => void;
    const first = queue.enqueue('p1', () => new Promise<void>(r=>{release=r;}), 'account:one');
    const order: string[] = [];
    const second = queue.enqueue('p2',async()=>{order.push('second');}, 'account:one');
    await expect(queue.enqueue('p3',async()=>{},'account:one')).rejects.toMatchObject({code:'QUEUE_FULL'});
    await queue.enqueue('p4',async()=>{order.push('independent');});
    expect(order).toEqual(['independent']);
    release(); await Promise.all([first,second]);
    expect(order).toEqual(['independent','second']);
  });

  it('gives a fresh agent a turn before a busy agent can fill every queue', async () => {
    const queue = new PerTabFifo(1, 16, 3);
    let release!: () => void;
    const held = queue.enqueue('first', () => new Promise<void>(resolve => { release = resolve; }), undefined, 'busy');
    const order: string[] = [];
    const later = ['two', 'three'].map(page => queue.enqueue(page, async () => { order.push(page); }, undefined, 'busy'));
    await expect(queue.enqueue('four', async () => {}, undefined, 'busy')).rejects.toMatchObject({ code: 'QUEUE_FULL' });
    const newcomer = queue.enqueue('other', async () => { order.push('other'); }, undefined, 'fresh');
    release();
    await Promise.all([held, newcomer, ...later]);
    expect(order).toEqual(['other', 'two', 'three']);
  });

  it('forgets closed targets, retains bounded history and reports a login marker as unverified', async () => {
    const driver = new MockBrowserDriver([mockTab('p')]);
    const gateway = new BrowserGateway(testConfig(), driver, new MemoryAuditLog());
    await gateway.start(); cleanup.push(()=>gateway.stop());
    for (let i=0;i<400;i++) driver.emit({pageId:String(i),timestamp:'now',kind:'network',
      method:'Network.requestWillBeSent',data:{requestId:'1'}});
    expect(Number(gateway.status()['observedPages'])).toBeLessThanOrEqual(128);
    driver.emit({pageId:'399',timestamp:'now',kind:'lifecycle',method:'Target.targetDestroyed',data:{}});
    expect(gateway.networkList('399', 10)).toEqual([]);
    expect(await gateway.verifyPage('p','mock-browser-session-1','https://p.example/','#quota',undefined,'wrong'))
      .toMatchObject({ state: 'unexpected_context', verified: false });
    driver.defaultEvaluateResult = 'login_required';
    expect(await gateway.verifyPage('p','mock-browser-session-1','https://p.example/','#quota','#login'))
      .toMatchObject({state:'login_required',verified:false});
    expect(gateway.status()['lastVerified']).toBeNull();
    driver.defaultEvaluateResult = 'verified';
    expect(await gateway.verifyPage('p','mock-browser-session-1','https://p.example/','#quota')).toMatchObject({verified:true});
    driver.disconnect();
    expect(gateway.status()['lastVerified']).toBeNull();
  });

  it('serves 30 independent MCP clients and continues after one disconnects', async () => {
    const n = 30;
    const config = testConfig();
    const driver = new MockBrowserDriver(Array.from({length:n}, (_,i)=>mockTab('p'+i)));
    driver.navigationDelayMs = 12;
    const gateway = new BrowserGateway(config, driver, new MemoryAuditLog());
    await gateway.start(); cleanup.push(()=>gateway.stop());
    const http = new GatewayHttpServer(gateway, config);
    const { port } = await http.listen(0); cleanup.push(()=>http.close());
    const clients = await Promise.all(Array.from({length:n}, async (_,i)=>{
      const client = new Client({name:'client-'+i,version:'1'});
      const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+port+'/mcp'),{
        requestInit:{headers:{Authorization:'Bearer '+config.token}}
      });
      await client.connect(transport);
      cleanup.push(()=>client.close());
      return {client,transport};
    }));
    expect(new Set(clients.map(c=>c.transport.sessionId)).size).toBe(n);
    await clients[0]!.transport.terminateSession();
    await Promise.all(clients.slice(1).map(async ({client},i)=>{
      const pageId='p'+(i+1);
      const result=await client.callTool({name:'navigate',arguments:{pageId,url:'https://example.test/',
        agentId:'a'+i,taskId:'t'+i,leaseOwnerId:'o'+i}});
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({pageId});
    }));
    expect(driver.maxActiveGlobal).toBeLessThanOrEqual(8);
    expect(driver.maxActiveGlobal).toBeGreaterThan(1);
    expect(driver.status().connected).toBe(true);
  },20000);

  it('recovers interrupted dispatch and protects surviving drafts after restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bg-abrupt-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'journal.sqlite');
    const child = `
      import { IdempotencyStore } from './src/core/idempotency-store.ts';
      const journal = new IdempotencyStore(undefined, undefined, Date.now, process.argv[1]);
      journal.setPageOwner('draft', 'writer');
      const wait = () => new Promise(() => {});
      void journal.run('scope', 'waiting', 'one', wait);
      void journal.run('scope', 'sent', 'two', accepted => { accepted(); return wait(); });
      setImmediate(() => process.exit(0));
    `;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child, db], { windowsHide: true });
    const journal = new IdempotencyStore(undefined, undefined, Date.now, db);
    const driver = new MockBrowserDriver([mockTab('draft')]);
    const gateway = new BrowserGateway(testConfig(), driver, new MemoryAuditLog(), journal);
    await gateway.start();
    cleanup.push(() => gateway.stop());
    expect(journal.receipt('scope', 'waiting')).toMatchObject({ state: 'failed' });
    expect(journal.receipt('scope', 'sent')).toMatchObject({ state: 'outcome_unknown' });
    await expect(gateway.fill('draft', { selector: 'input' }, 'change', { context }))
      .rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    const replay = vi.fn();
    await expect(journal.run('scope', 'sent', 'two', replay)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(replay).not.toHaveBeenCalled();
  });

  it('limits concurrent admission and expires an idle MCP session', async () => {
    const config = testConfig();
    const gateway = new BrowserGateway(config, new MockBrowserDriver([]), new MemoryAuditLog());
    await gateway.start();
    cleanup.push(() => gateway.stop());
    const http = new GatewayHttpServer(gateway, config, undefined, { maximum: 1, idleMs: 200 });
    const { port } = await http.listen(0);
    cleanup.push(() => http.close());
    const endpoint = new URL('http://127.0.0.1:' + port + '/mcp');
    const headers = { authorization: 'Bearer ' + config.token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' };
    const init = () => fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0',
      id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {},
        clientInfo: { name: 'recovery-test', version: '1' } } }) });
    const pair = await Promise.all([init(), init()]);
    expect(pair.map(r => r.status).sort()).toEqual([200, 503]);
    const id = pair.find(r => r.ok)!.headers.get('mcp-session-id')!;
    await Promise.all(pair.map(r => r.text()));
    const controller = new AbortController();
    const stream = await fetch(endpoint, { headers: { ...headers, accept: 'text/event-stream', 'mcp-session-id': id }, signal: controller.signal });
    try {
      expect(stream.status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 600));
      const status = await fetch(new URL('/status', endpoint), { headers });
      expect((await status.json()).sessions).toBe(1);
    } finally { controller.abort(); }

    await vi.waitFor(async () => {
      const status = await fetch(new URL('/status', endpoint), { headers });
      expect((await status.json()).sessions).toBe(0);
    }, { timeout: 3000 });
    const stale = await fetch(endpoint, { method: 'POST', headers: { ...headers, 'mcp-session-id': id },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 2 }) });
    expect(stale.status).toBe(404);
    const recovered = await init();
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get('mcp-session-id')).not.toBe(id);
    await recovered.text();
  });

  it('reserves the page for a whole form and records a lost second field once', async () => {
    const driver = new MockBrowserDriver([mockTab('form')]);
    const gateway = new BrowserGateway(testConfig(), driver, new MemoryAuditLog());
    await gateway.start();
    cleanup.push(() => gateway.stop());
    const fill = vi.spyOn(driver, 'fill');
    fill.mockImplementationOnce(async (pageId) => ({ pageId, action: 'fill', tagName: 'INPUT', text: '' }))
      .mockRejectedValueOnce(Error('lost acknowledgement'));
    const fields = [{ selector: '#one', value: '1' }, { selector: '#two', value: '2' }];
    const args = { context, idempotencyKey: 'both' };
    await expect(gateway.fillForm('form', fields, args)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    await expect(gateway.fillForm('form', fields, args)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(fill).toHaveBeenCalledTimes(2);
    expect(gateway.operationReceipt('a', 'work', 'both')).toMatchObject({ state: 'outcome_unknown' });
  });

  it('bounds unacknowledged temporary targets across retries and a gateway restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bg-temp-recover-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'journal.sqlite');
    const driver = new MockBrowserDriver([mockTab('human-draft')]);
    const journal = () => new IdempotencyStore(undefined, undefined, Date.now, db);
    const begin = async () => {
      const gateway = new BrowserGateway(testConfig(), driver, new MemoryAuditLog(), journal());
      await gateway.start();
      return gateway;
    };
    let gateway = await begin();
    const fetchPage = () => gateway.fetchRenderedPage('https://example.test/', { maxBytes: 1024, timeoutMs: 2000 }, { context });
    const create = driver.openTab.bind(driver);
    const opens = vi.spyOn(driver, 'openTab').mockImplementation(async url => {
      await create(url);
      throw new Error('lost createTarget response');
    });
    const close = vi.spyOn(driver, 'closeTab');
    for (let i = 0; i < 4; i++) await expect(fetchPage()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    await gateway.stop();
    driver.reconnect();
    gateway = await begin();
    cleanup.push(() => gateway.stop());
    for (let i = 0; i < 30; i++) await expect(fetchPage()).rejects.toMatchObject({ code: 'QUEUE_FULL' });
    expect(opens).toHaveBeenCalledTimes(4);
    expect(close).not.toHaveBeenCalled();
    const reservations = gateway.status()['temporaryPages'] as Array<{pageId: string; active: boolean}>;
    expect(reservations).toHaveLength(4);
    expect(reservations.every(row => row.pageId && !row.active)).toBe(true);
    // Simulate the confirmed removal of one individually identified abandoned page.
    driver.tabs.delete(reservations[0]!.pageId);
    await expect(fetchPage()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(opens).toHaveBeenCalledTimes(5);
    expect(driver.tabs.has('human-draft')).toBe(true);
  });

  it('recovers the created page ID after restart without opening a second tab', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bg-open-receipt-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'journal.sqlite');
    const driver = new MockBrowserDriver([mockTab('other')]);
    const opens = vi.spyOn(driver, 'openTab');
    const create = () => new BrowserGateway(testConfig(), driver, new MemoryAuditLog(),
      new IdempotencyStore(undefined, undefined, Date.now, db));
    const args = { context, idempotencyKey: 'work-tab' };
    const first = create();
    await first.start();
    const tab = await first.openTab('https://example.test/', args);
    await first.stop();
    driver.reconnect();
    const next = create();
    await next.start();
    cleanup.push(() => next.stop());
    expect(next.operationReceipt(context.agentId, context.taskId, 'work-tab')).toMatchObject({
      pageId: tab.pageId, state: 'accepted', finished: true
    });
    await expect(next.openTab('https://example.test/', args)).rejects.toMatchObject({ code: 'OPERATION_RECORDED' });
    expect((await next.listTabs()).some(item => item.pageId === tab.pageId)).toBe(true);
    expect(opens).toHaveBeenCalledTimes(1);
  });

  it('rotates serialized audit writes', async () => {
    const dir = await mkdtemp(join(tmpdir(),'bg-audit-')); cleanup.push(()=>rm(dir,{recursive:true,force:true}));
    const path=join(dir,'audit.jsonl');
    const audit=new JsonlAuditLog(path, 120);
    await audit.initialize();
    for (const action of ['old','next','latest']) await audit.write({action,outcome:'success'});
    expect(await readFile(path,'utf8')).toContain('latest');
    expect(await readFile(path+'.1','utf8')).toContain('next');
  });

  it('requires an explicit setting for unattended Chrome starts', () => {
    const env = { BROWSER_GATEWAY_TOKEN: 'test-token-of-sufficient-length' };
    expect(loadConfig(env).autoLaunchChrome).toBe(false);
    expect(loadConfig({ ...env, BROWSER_GATEWAY_AUTO_LAUNCH_CHROME: '1' }).autoLaunchChrome).toBe(true);
  });

  it.each([false,true])('uses the existing profile and explicit headless=%s launch mode', async headless => {
    const dir=await mkdtemp(join(tmpdir(),'bg-args-')); cleanup.push(()=>rm(dir,{recursive:true,force:true}));
    const profile=join(dir,'existing profile'); await mkdir(profile);
    const args=chromeArguments('127.0.0.1',9222,profile,headless);
    expect(args).toContain('--user-data-dir='+profile);
    expect(args.every(arg => arg.startsWith('--'))).toBe(true);
    expect(args.includes('--headless=new')).toBe(headless);
    expect(args.includes('--start-minimized')).toBe(false);
    expect(args.includes('--no-startup-window')).toBe(!headless);
    const manual = chromeArguments('127.0.0.1', 9222, profile, headless, true);
    expect(manual.includes('--start-minimized')).toBe(!headless);
  });
});
