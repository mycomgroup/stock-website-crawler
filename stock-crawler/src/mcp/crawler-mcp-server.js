#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_OUTPUT_DIR = path.resolve(__dirname, '../../output');

/**
 * Lightweight zero-dependency stdio JSON-RPC 2.0 MCP Server
 * Exposes crawled financial/API documentation and changelogs to AI/quant agents.
 */
export class CrawlerMcpServer {
  constructor(outputDir = process.env.CRAWLER_OUTPUT_DIR || DEFAULT_OUTPUT_DIR) {
    this.outputDir = outputDir;
  }

  getToolDefinitions() {
    return [
      {
        name: 'list_crawled_sites',
        description: 'List all crawled financial/API documentation projects with Markdown counts and latest update time.',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      },
      {
        name: 'search_crawled_docs',
        description: 'Search crawled financial/API Markdown documentation by keyword or endpoint name.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search keywords (e.g., "balance sheet", "kline", "/api/v1")' },
            site: { type: 'string', description: 'Optional site folder name to restrict search (e.g., "lixinger", "finnhub")' },
            limit: { type: 'number', description: 'Max results to return (default 10)' }
          },
          required: ['query']
        }
      },
      {
        name: 'read_crawled_doc',
        description: 'Read the contents of a specific crawled Markdown document.',
        inputSchema: {
          type: 'object',
          properties: {
            relativePath: { type: 'string', description: 'Relative path from output dir returned by search_crawled_docs' },
            startLine: { type: 'number', description: 'Optional 1-based start line' },
            maxLines: { type: 'number', description: 'Optional max lines to return (default 200)' }
          },
          required: ['relativePath']
        }
      },
      {
        name: 'list_doc_changes',
        description: 'List recent API/documentation change events recorded in changelog.jsonl.',
        inputSchema: {
          type: 'object',
          properties: {
            site: { type: 'string', description: 'Optional site folder name' },
            limit: { type: 'number', description: 'Max change events (default 20)' }
          }
        }
      }
    ];
  }

  walkMarkdownFiles(dir, results = []) {
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'logs') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.walkMarkdownFiles(fullPath, results);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push(fullPath);
      }
    }
    return results;
  }

  listCrawledSites() {
    if (!fs.existsSync(this.outputDir)) {
      return [];
    }

    const entries = fs.readdirSync(this.outputDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'));

    return entries.map(entry => {
      const siteDir = path.join(this.outputDir, entry.name);
      const mdFiles = this.walkMarkdownFiles(siteDir);
      const stat = fs.statSync(siteDir);
      const hasChangelog = fs.existsSync(path.join(siteDir, 'changelog.jsonl'));
      return {
        site: entry.name,
        markdownCount: mdFiles.length,
        hasChangelog,
        updatedAt: stat.mtime.toISOString()
      };
    }).sort((a, b) => b.markdownCount - a.markdownCount);
  }

  searchCrawledDocs({ query, site = null, limit = 10 }) {
    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];

    const searchRoot = site ? path.join(this.outputDir, path.basename(site)) : this.outputDir;
    const files = this.walkMarkdownFiles(searchRoot);
    const scored = [];

    for (const filePath of files) {
      let content;
      try {
        content = fs.readFileSync(filePath, 'utf-8');
      } catch {
        continue;
      }

      const lower = content.toLowerCase();
      const relPath = path.relative(this.outputDir, filePath);
      const lowerPath = relPath.toLowerCase();
      let score = 0;

      for (const term of terms) {
        if (lowerPath.includes(term)) score += 5;
        let idx = lower.indexOf(term);
        let hits = 0;
        while (idx !== -1 && hits < 10) {
          hits += 1;
          idx = lower.indexOf(term, idx + term.length);
        }
        score += hits;
      }

      if (score > 0) {
        let firstTermIdx = -1;
        for (const term of terms) {
          const idx = lower.indexOf(term);
          if (idx !== -1) {
            firstTermIdx = idx;
            break;
          }
        }
        const snippetStart = firstTermIdx >= 0 ? Math.max(0, firstTermIdx - 120) : 0;
        const snippet = content.slice(snippetStart, snippetStart + 320).replace(/\s+/g, ' ').trim();
        const titleMatch = content.match(/^#\s+(.+)$/m);
        scored.push({
          relativePath: relPath,
          title: titleMatch ? titleMatch[1].trim() : path.basename(filePath, '.md'),
          score,
          snippet
        });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  readCrawledDoc({ relativePath, startLine = 1, maxLines = 200 }) {
    const resolved = path.resolve(this.outputDir, relativePath);
    const rootResolved = path.resolve(this.outputDir);
    if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved) {
      throw new Error('Access denied: path outside output directory');
    }
    if (!relativePath || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Document not found: ${relativePath}`);
    }

    const safeStartLine = Math.max(1, Number.parseInt(startLine, 10) || 1);
    const safeMaxLines = Math.max(1, Number.parseInt(maxLines, 10) || 200);
    const lines = fs.readFileSync(resolved, 'utf-8').split('\n');
    const startIdx = safeStartLine - 1;
    const slice = lines.slice(startIdx, startIdx + safeMaxLines);
    return {
      relativePath,
      totalLines: lines.length,
      startLine: startIdx + 1,
      returnedLines: slice.length,
      content: slice.join('\n')
    };
  }

  listDocChanges({ site = null, limit = 20 } = {}) {
    const sites = site
      ? [path.basename(site)]
      : this.listCrawledSites().map(s => s.site);

    const events = [];
    for (const s of sites) {
      const logPath = path.join(this.outputDir, s, 'changelog.jsonl');
      if (!fs.existsSync(logPath)) continue;
      const lines = fs.readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          events.push({ site: s, ...JSON.parse(line) });
        } catch {
          // skip malformed line
        }
      }
    }

    return events
      .sort((a, b) => String(b.detectedAt || '').localeCompare(String(a.detectedAt || '')))
      .slice(0, limit);
  }

  async handleRequest(request) {
    const { id, method, params = {} } = request;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'stock-website-crawler-mcp', version: '1.0.0' }
        }
      };
    }

    if (method === 'notifications/initialized') {
      return null;
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: this.getToolDefinitions() }
      };
    }

    if (method === 'tools/call') {
      const { name, arguments: args = {} } = params;
      try {
        let data;
        if (name === 'list_crawled_sites') {
          data = this.listCrawledSites();
        } else if (name === 'search_crawled_docs') {
          data = this.searchCrawledDocs(args);
        } else if (name === 'read_crawled_doc') {
          data = this.readCrawledDoc(args);
        } else if (name === 'list_doc_changes') {
          data = this.listDocChanges(args);
        } else {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown tool: ${name}` }
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
          }
        };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: error.message }]
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  startStdio() {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', async (line) => {
      if (!line.trim()) return;
      try {
        const request = JSON.parse(line);
        const response = await this.handleRequest(request);
        if (response) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      } catch (error) {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${error.message}` }
        })}\n`);
      }
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = new CrawlerMcpServer();
  server.startStdio();
}

export default CrawlerMcpServer;
