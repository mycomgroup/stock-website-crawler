import fs from 'fs';
import os from 'os';
import path from 'path';
import CrawlerMcpServer from '../../src/mcp/crawler-mcp-server.js';

describe('CrawlerMcpServer', () => {
  let tmpDir;
  let server;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-crawler-'));
    const siteDir = path.join(tmpDir, 'finnhub', 'pages-20261211');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(
      path.join(siteDir, 'stock-candles.md'),
      '# Stock Candles API\n\nGET /api/v1/stock/candle\nParameters: symbol, resolution, from, to\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'finnhub', 'changelog.jsonl'),
      `${JSON.stringify({ url: 'https://finnhub.io/docs/api/stock-candles', version: 2, detectedAt: '2026-12-11T00:00:00Z' })}\n`,
      'utf-8'
    );
    server = new CrawlerMcpServer(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('should handle initialize and tools/list JSON-RPC requests', async () => {
    const initResp = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(initResp.result.serverInfo.name).toBe('stock-website-crawler-mcp');

    const toolsResp = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = toolsResp.result.tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'list_crawled_sites',
      'search_crawled_docs',
      'read_crawled_doc',
      'list_doc_changes'
    ]));
  });

  test('should list sites, search docs, read doc, list changes, and block path traversal', async () => {
    const sitesResp = await server.handleRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'list_crawled_sites', arguments: {} }
    });
    const sites = JSON.parse(sitesResp.result.content[0].text);
    expect(sites).toHaveLength(1);
    expect(sites[0].site).toBe('finnhub');

    const searchResp = await server.handleRequest({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'search_crawled_docs', arguments: { query: 'candle resolution', site: 'finnhub' } }
    });
    const hits = JSON.parse(searchResp.result.content[0].text);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('Stock Candles API');

    const readResp = await server.handleRequest({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'read_crawled_doc', arguments: { relativePath: hits[0].relativePath } }
    });
    const doc = JSON.parse(readResp.result.content[0].text);
    expect(doc.content).toContain('/api/v1/stock/candle');

    const traversalResp = await server.handleRequest({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'read_crawled_doc', arguments: { relativePath: '../../etc/passwd' } }
    });
    expect(traversalResp.result.isError).toBe(true);

    const changesResp = await server.handleRequest({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'list_doc_changes', arguments: { site: 'finnhub' } }
    });
    const changes = JSON.parse(changesResp.result.content[0].text);
    expect(changes).toHaveLength(1);
    expect(changes[0].version).toBe(2);
  });
  test('centers snippet on matching secondary term and rejects directory paths', async () => {
    const searchRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'search_crawled_docs', arguments: { query: 'nonexistentterm resolution', limit: 5 } }
    });
    const hits = JSON.parse(searchRes.result.content[0].text);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].snippet.toLowerCase()).toContain('resolution');

    const dirRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: { name: 'read_crawled_doc', arguments: { relativePath: 'finnhub' } }
    });
    expect(dirRes.result.isError).toBe(true);
    expect(dirRes.result.content[0].text).toContain('Document not found');
  });
});
