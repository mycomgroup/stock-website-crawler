import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import CrawlerMain from '../src/crawler-main.js';

function startLocalServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

function runMcpRequests(outputDir, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('src/mcp/crawler-mcp-server.js')], {
      env: { ...process.env, CRAWLER_OUTPUT_DIR: outputDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const responses = [];
    let buffer = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          responses.push(JSON.parse(trimmed));
        } catch {
          // ignore non-JSON lines
        }
      }
      if (responses.length >= requests.length) {
        child.kill('SIGTERM');
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf-8');
    });

    child.on('error', reject);
    child.on('close', () => resolve({ responses, stderr }));

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

function runNodeCli(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf-8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('Real End-to-End Pipeline (Playwright + HTTP + Incremental Diff + Webhook + MCP + Multi-Site)', () => {
  let docServer;
  let docBaseUrl;
  let webhookServer;
  let webhookUrl;
  let webhookEvents;
  let tempRoot;
  let quoteVersion = 1;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-crawler-e2e-'));
    webhookEvents = [];

    const wh = await startLocalServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf-8'); });
      req.on('end', () => {
        try {
          webhookEvents.push(JSON.parse(body));
        } catch {
          webhookEvents.push({ raw: body });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    webhookServer = wh.server;
    webhookUrl = `${wh.baseUrl}/webhook`;

    const docs = await startLocalServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/docs/index') {
        res.end(`<!DOCTYPE html>
          <html><head><title>Quant Finance API Overview</title></head>
          <body>
            <main>
              <h1>Quant Finance API Overview</h1>
              <p>Welcome to the real-time equity market data API documentation.</p>
              <nav>
                <ul>
                  <li><a href="/docs/quote">Stock Quote Endpoint</a></li>
                  <li><a href="/docs/candles">OHLCV Candles Endpoint</a></li>
                </ul>
              </nav>
            </main>
          </body></html>`);
        return;
      }

      if (req.url === '/docs/quote') {
        const rateLimit = quoteVersion === 1 ? '60 requests/min' : '120 requests/min (Pro Tier)';
        res.end(`<!DOCTYPE html>
          <html><head><title>Stock Quote API</title></head>
          <body>
            <main>
              <h1>Stock Quote API</h1>
              <p>Returns real-time Level-1 quote for a ticker symbol. Rate limit: ${rateLimit}.</p>
              <h2>Request Parameters</h2>
              <table>
                <thead><tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th></tr></thead>
                <tbody>
                  <tr><td>symbol</td><td>string</td><td>yes</td><td>Ticker symbol, e.g. AAPL</td></tr>
                  <tr><td>token</td><td>string</td><td>yes</td><td>API access token</td></tr>
                </tbody>
              </table>
              <h2>Example Response</h2>
              <pre><code class="language-json">{"symbol":"AAPL","price":228.50,"currency":"USD"}</code></pre>
            </main>
          </body></html>`);
        return;
      }

      if (req.url === '/docs/candles') {
        res.end(`<!DOCTYPE html>
          <html><head><title>OHLCV Candles API</title></head>
          <body>
            <main>
              <h1>OHLCV Candles API</h1>
              <p>Retrieve historical daily and intraday candlestick bars for backtesting.</p>
              <table>
                <thead><tr><th>Parameter</th><th>Type</th><th>Description</th></tr></thead>
                <tbody>
                  <tr><td>symbol</td><td>string</td><td>Equity ticker</td></tr>
                  <tr><td>resolution</td><td>string</td><td>1, 5, 15, 60, D, W</td></tr>
                </tbody>
              </table>
            </main>
          </body></html>`);
        return;
      }

      if (req.url === '/docs/blocked') {
        res.end('<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="cf-wrapper">Checking your browser before accessing... Verify you are human.</div></body></html>');
        return;
      }

      res.end('<html><head><title>Not Found</title></head><body><h1>404</h1></body></html>');
    });
    docServer = docs.server;
    docBaseUrl = docs.baseUrl;
  }, 30000);

  afterAll(async () => {
    await closeServer(docServer);
    await closeServer(webhookServer);
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('runs full crawl -> incremental re-crawl diff -> webhook -> MCP server -> multi-site runner', async () => {
    const outputDir = path.join(tempRoot, 'output');
    const configDir = path.join(tempRoot, 'configs');
    fs.mkdirSync(configDir, { recursive: true });

    const siteConfigPath = path.join(configDir, 'quant-api.json');
    const siteConfig = {
      name: 'quant-finance-api',
      seedUrls: [`${docBaseUrl}/docs/index`],
      urlRules: {
        include: [`^${docBaseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/docs/.*`],
        exclude: []
      },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: {
        headless: true,
        timeout: 20000,
        waitBetweenRequests: 100,
        maxRetries: 1,
        batchSize: 5,
        concurrency: 2
      },
      notifications: {
        webhookUrl
      },
      output: {
        directory: outputDir,
        format: 'markdown'
      }
    };
    fs.writeFileSync(siteConfigPath, JSON.stringify(siteConfig, null, 2), 'utf-8');

    // === RUN 1: Initial real crawl (discovers /docs/quote and /docs/candles from /docs/index) ===
    const crawler1 = new CrawlerMain();
    await crawler1.initialize(siteConfigPath);
    await crawler1.start();

    // Run 1b: Process newly discovered child links (/docs/quote, /docs/candles) in parallel with concurrency=2
    const crawler1b = new CrawlerMain();
    await crawler1b.initialize(siteConfigPath);
    await crawler1b.start();

    const projectDir = path.join(outputDir, 'quant-finance-api');
    const pagesDirs = fs.readdirSync(projectDir).filter(d => d.startsWith('pages'));
    expect(pagesDirs.length).toBeGreaterThanOrEqual(1);
    const mdFiles = [];
    for (const d of pagesDirs) {
      const fullDir = path.join(projectDir, d);
      for (const f of fs.readdirSync(fullDir)) {
        if (f.endsWith('.md')) mdFiles.push(path.join(fullDir, f));
      }
    }
    expect(mdFiles.length).toBeGreaterThanOrEqual(3);

    // Verify real Markdown content quality (tables, code blocks, titles)
    const allMarkdown = mdFiles.map(f => fs.readFileSync(f, 'utf-8')).join('\n');
    expect(allMarkdown).toContain('Quant Finance API Overview');
    expect(allMarkdown).toContain('Stock Quote API');
    expect(allMarkdown).toContain('60 requests/min');
    expect(allMarkdown).toContain('OHLCV Candles API');

    // Verify links.txt, content-manifest.json, .snapshots/
    expect(fs.existsSync(path.join(projectDir, 'links.txt'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'content-manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.snapshots'))).toBe(true);

    // Initial crawl creates v1 snapshots (no doc_changed webhook yet)
    expect(webhookEvents.length).toBe(0);

    // === RUN 2: Mutate /docs/quote content and trigger TTL-based incremental re-crawl ===
    quoteVersion = 2;
    const linksFilePath = path.join(projectDir, 'links.txt');
    const linksData = fs.readFileSync(linksFilePath, 'utf-8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    // Backdate fetchedAt by 48 hours so recrawlTtlHours=24 requeues all fetched links
    const oldTimestamp = Date.now() - 48 * 3600 * 1000;
    for (const link of linksData) {
      if (link.status === 'fetched') {
        link.fetchedAt = oldTimestamp;
      }
    }
    fs.writeFileSync(linksFilePath, linksData.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf-8');

    const incrementalConfig = {
      ...siteConfig,
      crawler: {
        ...siteConfig.crawler,
        recrawlTtlHours: 24
      }
    };
    fs.writeFileSync(siteConfigPath, JSON.stringify(incrementalConfig, null, 2), 'utf-8');

    const crawler2 = new CrawlerMain();
    await crawler2.initialize(siteConfigPath);
    await crawler2.start();

    // Verify changelog.jsonl captured the real diff on /docs/quote
    const changelogPath = path.join(projectDir, 'changelog.jsonl');
    expect(fs.existsSync(changelogPath)).toBe(true);
    const changelogLines = fs.readFileSync(changelogPath, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
    expect(changelogLines.length).toBeGreaterThanOrEqual(1);
    const quoteChange = changelogLines.find(e => e.url && e.url.includes('/docs/quote'));
    expect(quoteChange).toBeDefined();
    expect(Array.isArray(quoteChange.diffPreview) ? quoteChange.diffPreview.join('\n') : String(quoteChange.diff || '')).toContain('120 requests/min (Pro Tier)');

    // Verify unchanged pages were NOT falsely flagged as changed (crawl_time normalized!)
    expect(changelogLines.length).toBe(1);

    // Verify webhook notification was actually delivered to local HTTP server on doc_changed
    expect(webhookEvents.length).toBe(1);
    expect(webhookEvents[0].event).toBe('doc_changed');
    expect(webhookEvents[0].url).toContain('/docs/quote');

    // === RUN 3: Live MCP Server stdio JSON-RPC 2.0 against real crawled output ===
    const mcpResult = await runMcpRequests(outputDir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_crawled_sites', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_crawled_docs', arguments: { query: 'OHLCV candlestick', limit: 3 } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_doc_changes', arguments: { site: 'quant-finance-api', limit: 5 } } }
    ]);

    expect(mcpResult.responses.length).toBe(5);
    const sitesPayload = JSON.parse(mcpResult.responses[2].result.content[0].text);
    expect(sitesPayload.some(s => s.site === 'quant-finance-api' && s.markdownCount >= 3)).toBe(true);

    const searchPayload = JSON.parse(mcpResult.responses[3].result.content[0].text);
    expect(searchPayload.length).toBeGreaterThanOrEqual(1);
    expect(searchPayload[0].relativePath).toContain('quant-finance-api');

    // Verify read_crawled_doc live via stdio JSON-RPC using the path returned by search_crawled_docs
    const readRes = await runMcpRequests(outputDir, [
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'read_crawled_doc', arguments: { relativePath: searchPayload[0].relativePath, startLine: 1, maxLines: 50 } } }
    ]);
    expect(readRes.responses.length).toBe(1);
    expect(readRes.responses[0].result.content[0].text).toContain('OHLCV Candles API');

    const changesPayload = JSON.parse(mcpResult.responses[4].result.content[0].text);
    expect(changesPayload.length).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(changesPayload[0].diffPreview) ? changesPayload[0].diffPreview.join('\n') : String(changesPayload[0].diff || '')).toContain('120 requests/min');

    // === RUN 4: Live multi-site-runner CLI across 2 configs concurrently ===
    const site2ConfigPath = path.join(configDir, 'quant-api-mirror.json');
    fs.writeFileSync(site2ConfigPath, JSON.stringify({
      ...siteConfig,
      name: 'quant-finance-api-mirror',
      seedUrls: [`${docBaseUrl}/docs/candles`],
      crawler: { ...siteConfig.crawler, batchSize: 1, concurrency: 1 }
    }, null, 2), 'utf-8');

    const multiRes = await runNodeCli(
      ['src/multi-site-runner.js', '--config-dir', configDir, '--concurrency', '2'],
      process.cwd()
    );
    expect(multiRes.code).toBe(0);
    expect(fs.readdirSync(path.join(outputDir, 'quant-finance-api-mirror')).some(d => d.startsWith('pages'))).toBe(true);
  }, 120000);

  test('detects Cloudflare anti-bot challenge page end-to-end and increments crawl_blocked_total', async () => {
    const blockedOutput = path.join(tempRoot, 'blocked-output');
    const blockedConfigPath = path.join(tempRoot, 'blocked-config.json');
    fs.writeFileSync(blockedConfigPath, JSON.stringify({
      name: 'blocked-site-test',
      seedUrls: [`${docBaseUrl}/docs/blocked`],
      urlRules: {
        include: ['^http://127\\.0\\.0\\.1:[0-9]+/docs/.*'],
        exclude: []
      },
      login: { required: false, username: '', password: '', loginUrl: '' },
      crawler: {
        headless: true,
        timeout: 15000,
        waitBetweenRequests: 50,
        maxRetries: 1,
        batchSize: 1,
        concurrency: 1
      },
      output: { directory: blockedOutput, format: 'markdown' }
    }, null, 2), 'utf-8');

    const crawler = new CrawlerMain();
    await crawler.initialize(blockedConfigPath);
    await crawler.start();

    const snapshot = crawler.metricsAdapter.snapshot();
    expect(snapshot.crawl_blocked_total).toBe(1);
    expect(snapshot.crawl_failed_total).toBe(1);
  }, 30000);
});
