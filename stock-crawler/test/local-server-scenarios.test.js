import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import CrawlerMain from '../src/crawler-main.js';
import { startLocalTestServer } from '../scripts/local-test-server.js';

function readAllMarkdown(projectDir) {
  const dirs = fs.readdirSync(projectDir).filter(d => d.startsWith('pages'));
  const files = [];
  for (const d of dirs) {
    const full = path.join(projectDir, d);
    for (const f of fs.readdirSync(full)) {
      if (f.endsWith('.md')) {
        files.push(path.join(full, f));
      }
    }
  }
  return {
    files,
    combinedText: files.map(f => fs.readFileSync(f, 'utf-8')).join('\n')
  };
}

function runMcpStdio(outputDir, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('src/mcp/crawler-mcp-server.js')], {
      env: { ...process.env, CRAWLER_OUTPUT_DIR: outputDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const responses = [];
    let buf = '';

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {
          // ignore non-JSON
        }
      }
      if (responses.length >= requests.length) {
        child.kill('SIGTERM');
      }
    });

    child.on('error', reject);
    child.on('close', () => resolve(responses));

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

function runCli(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf-8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf-8'); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

describe('Local Test Server Real-World Scenarios', () => {
  let srv;
  let tempRoot;

  beforeAll(async () => {
    srv = await startLocalTestServer(0, '127.0.0.1');
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-srv-scenarios-'));
  }, 30000);

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await fetch(`${srv.baseUrl}/__admin/reset`, { method: 'POST' });
  });

  test('Scenario 1: multi-page crawl, dedup links, incremental diff, webhook, and live MCP stdio query', async () => {
    const outputDir = path.join(tempRoot, 's1-output');
    const cfgPath = path.join(tempRoot, 's1-config.json');
    const baseConfig = {
      name: 'quant-hub',
      seedUrls: [`${srv.baseUrl}/api-docs/index`],
      urlRules: {
        include: ['^http://127\\.0\\.0\\.1:[0-9]+/api-docs/.*'],
        exclude: []
      },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: {
        headless: true,
        timeout: 20000,
        waitBetweenRequests: 50,
        maxRetries: 2,
        batchSize: 5,
        concurrency: 2
      },
      notifications: {
        webhookUrl: `${srv.baseUrl}/__webhook`
      },
      output: { directory: outputDir, format: 'markdown' }
    };
    fs.writeFileSync(cfgPath, JSON.stringify(baseConfig, null, 2));

    // Pass 1: Seed index -> discovers exactly 2 unique new links (duplicate /api-docs/quote ignored)
    const c1 = new CrawlerMain();
    await c1.initialize(cfgPath);
    await c1.start();
    expect(c1.generateStats().newLinksFound).toBe(2);

    // Pass 2: Concurrently crawl /api-docs/quote & /api-docs/fundamentals
    const c2 = new CrawlerMain();
    await c2.initialize(cfgPath);
    await c2.start();

    const projectDir = path.join(outputDir, 'quant-hub');
    const { files, combinedText } = readAllMarkdown(projectDir);
    expect(files.length).toBe(3);
    expect(combinedText).toContain('60 calls/minute');
    expect(combinedText).toContain('roe_ttm');
    expect(combinedText).toContain('600519.SH');

    // Mutate /api-docs/quote via admin endpoint & expire fetchedAt
    await fetch(`${srv.baseUrl}/__admin/mutate`, { method: 'POST' });
    const linksFile = path.join(projectDir, 'links.txt');
    const links = fs.readFileSync(linksFile, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
    const oldTs = Date.now() - 48 * 3600 * 1000;
    links.forEach(l => { if (l.status === 'fetched') l.fetchedAt = oldTs; });
    fs.writeFileSync(linksFile, links.map(l => JSON.stringify(l)).join('\n') + '\n');

    fs.writeFileSync(cfgPath, JSON.stringify({
      ...baseConfig,
      crawler: { ...baseConfig.crawler, recrawlTtlHours: 24 }
    }, null, 2));

    // Pass 3: Incremental re-crawl
    const c3 = new CrawlerMain();
    await c3.initialize(cfgPath);
    await c3.start();

    const metrics = c3.metricsAdapter.snapshot();
    expect(metrics.crawl_content_unchanged_total).toBe(2);
    expect(metrics.crawl_content_changed_total).toBe(1);
    expect(c3.generateStats().newLinksFound).toBe(0);

    // Verify webhook received at local server
    const statsRes = await fetch(`${srv.baseUrl}/__admin/stats`).then(r => r.json());
    expect(statsRes.webhooks.length).toBe(1);
    expect(statsRes.webhooks[0].event).toBe('doc_changed');
    expect(statsRes.webhooks[0].url).toContain('/api-docs/quote');

    // Verify live MCP Server stdio JSON-RPC 2.0 queries
    const mcpResponses = await runMcpStdio(outputDir, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_crawled_docs', arguments: { query: 'roe_ttm', limit: 3 } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_doc_changes', arguments: { site: 'quant-hub', limit: 5 } } }
    ]);
    const searchHits = JSON.parse(mcpResponses[0].result.content[0].text);
    expect(searchHits.length).toBeGreaterThanOrEqual(1);
    expect(searchHits[0].snippet).toContain('roe_ttm');

    const changes = JSON.parse(mcpResponses[1].result.content[0].text);
    expect(changes.length).toBe(1);
    expect(changes[0].diffPreview.join('\n')).toContain('300 calls/minute');
  }, 120000);

  test('Scenario 2: detects both Cloudflare challenge and HTTP 429 anti-bot blocks', async () => {
    const outputDir = path.join(tempRoot, 's2-output');
    const cfgPath = path.join(tempRoot, 's2-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      name: 'antibot-test',
      seedUrls: [
        `${srv.baseUrl}/edge/cloudflare`,
        `${srv.baseUrl}/edge/rate-limit-429`
      ],
      urlRules: { include: ['^http://127\\.0\\.0\\.1:[0-9]+/edge/.*'], exclude: [] },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: { headless: true, timeout: 15000, waitBetweenRequests: 50, maxRetries: 1, batchSize: 2, concurrency: 2 },
      output: { directory: outputDir, format: 'markdown' }
    }, null, 2));

    const crawler = new CrawlerMain();
    await crawler.initialize(cfgPath);
    await crawler.start();

    const snap = crawler.metricsAdapter.snapshot();
    expect(snap.crawl_blocked_total).toBe(2);
    expect(snap.crawl_failed_total).toBe(2);
  }, 60000);

  test('Scenario 3: recovers flaky HTTP 500 endpoint on retry', async () => {
    const outputDir = path.join(tempRoot, 's3-output');
    const cfgPath = path.join(tempRoot, 's3-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      name: 'flaky-test',
      seedUrls: [`${srv.baseUrl}/edge/flaky`],
      urlRules: { include: ['^http://127\\.0\\.0\\.1:[0-9]+/edge/.*'], exclude: [] },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: { headless: true, timeout: 15000, waitBetweenRequests: 50, maxRetries: 2, batchSize: 1, concurrency: 1 },
      output: { directory: outputDir, format: 'markdown' }
    }, null, 2));

    // Attempt 1: hits HTTP 500 -> retryCount=1, remains unfetched
    const c1 = new CrawlerMain();
    await c1.initialize(cfgPath);
    await c1.start();
    expect(c1.metricsAdapter.snapshot().crawl_failed_total).toBe(1);

    // Attempt 2: hits HTTP 200 -> recovers and generates Markdown
    const c2 = new CrawlerMain();
    await c2.initialize(cfgPath);
    await c2.start();
    expect(c2.metricsAdapter.snapshot().crawl_success_total).toBe(1);

    const { combinedText } = readAllMarkdown(path.join(outputDir, 'flaky-test'));
    expect(combinedText).toContain('Succeeded on attempt #2');
  }, 60000);

  test('Scenario 4: resolves relative links on HTML page without <head> tag via baseUrl', async () => {
    const outputDir = path.join(tempRoot, 's4-output');
    const cfgPath = path.join(tempRoot, 's4-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      name: 'no-head-test',
      seedUrls: [`${srv.baseUrl}/edge/no-head-relative`],
      urlRules: { include: ['^http://127\\.0\\.0\\.1:[0-9]+/edge/.*'], exclude: [] },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: { headless: true, timeout: 15000, waitBetweenRequests: 50, maxRetries: 1, batchSize: 2, concurrency: 1 },
      output: { directory: outputDir, format: 'markdown' }
    }, null, 2));

    const c1 = new CrawlerMain();
    await c1.initialize(cfgPath);
    await c1.start();
    expect(c1.generateStats().newLinksFound).toBe(1);

    const c2 = new CrawlerMain();
    await c2.initialize(cfgPath);
    await c2.start();
    const { combinedText } = readAllMarkdown(path.join(outputDir, 'no-head-test'));
    expect(combinedText).toContain('Resolved cleanly via baseUrl');
  }, 60000);

  test('Scenario 5: multi-site CLI runner crawls 2 local configs concurrently', async () => {
    const outputDir = path.join(tempRoot, 's5-output');
    const cfgDir = path.join(tempRoot, 's5-configs');
    fs.mkdirSync(cfgDir, { recursive: true });

    fs.writeFileSync(path.join(cfgDir, 'site-a.json'), JSON.stringify({
      name: 'site-a',
      seedUrls: [`${srv.baseUrl}/api-docs/quote`],
      urlRules: { include: ['^http://127\\.0\\.0\\.1:[0-9]+/api-docs/.*'], exclude: [] },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: { headless: true, timeout: 15000, waitBetweenRequests: 50, maxRetries: 1, batchSize: 1, concurrency: 1 },
      output: { directory: outputDir, format: 'markdown' }
    }, null, 2));

    fs.writeFileSync(path.join(cfgDir, 'site-b.json'), JSON.stringify({
      name: 'site-b',
      seedUrls: [`${srv.baseUrl}/api-docs/fundamentals`],
      urlRules: { include: ['^http://127\\.0\\.0\\.1:[0-9]+/api-docs/.*'], exclude: [] },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: { headless: true, timeout: 15000, waitBetweenRequests: 50, maxRetries: 1, batchSize: 1, concurrency: 1 },
      output: { directory: outputDir, format: 'markdown' }
    }, null, 2));

    const res = await runCli(
      ['src/multi-site-runner.js', '--config-dir', cfgDir, '--concurrency', '2'],
      process.cwd()
    );
    expect(res.code).toBe(0);
    expect(readAllMarkdown(path.join(outputDir, 'site-a')).combinedText).toContain('Real-time Quote API');
    expect(readAllMarkdown(path.join(outputDir, 'site-b')).combinedText).toContain('Fundamentals API');
  }, 90000);
});
