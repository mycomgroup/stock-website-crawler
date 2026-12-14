#!/usr/bin/env node

import http from 'http';
import { URL } from 'url';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);

/**
 * Local realistic financial API test server for end-to-end crawler verification.
 * Simulates:
 * - Multi-page API docs with tables, code blocks, callouts, and relative links
 * - Cookie-based authentication + mid-crawl session expiration
 * - Anti-bot challenges (Cloudflare, HTTP 429)
 * - Flaky endpoint (500 on first hit, 200 on retry)
 * - HTML without <head> using relative links
 * - Built-in Webhook receiver & admin mutation endpoints
 */
export function createLocalTestServer() {
  const state = {
    quoteVersion: 1,
    sessionEpoch: 1,
    flakyHits: 0,
    loginPosts: 0,
    requestCounts: {},
    webhooks: []
  };

  function parseCookies(req) {
    const raw = req.headers.cookie || '';
    const map = {};
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return map;
  }

  function isAuthenticated(req) {
    const cookies = parseCookies(req);
    return cookies.crawler_session === `valid-epoch-${state.sessionEpoch}`;
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let body = '';
      req.on('data', chunk => { body += chunk.toString('utf-8'); });
      req.on('end', () => resolve(body));
    });
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    state.requestCounts[pathname] = (state.requestCounts[pathname] || 0) + 1;

    // === Admin & Webhook Endpoints ===
    if (pathname === '/__webhook' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        state.webhooks.push(JSON.parse(body));
      } catch {
        state.webhooks.push({ raw: body });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/__admin/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }

    if (pathname === '/__admin/mutate' && req.method === 'POST') {
      state.quoteVersion += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ quoteVersion: state.quoteVersion }));
      return;
    }

    if (pathname === '/__admin/expire-session' && req.method === 'POST') {
      state.sessionEpoch += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionEpoch: state.sessionEpoch }));
      return;
    }

    if (pathname === '/__admin/reset' && req.method === 'POST') {
      state.quoteVersion = 1;
      state.sessionEpoch = 1;
      state.flakyHits = 0;
      state.loginPosts = 0;
      state.requestCounts = {};
      state.webhooks = [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // === 1. Multi-page Financial API Documentation ===
    if (pathname === '/api-docs/index') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
        <html lang="en"><head><title>Quant Data API Hub</title></head>
        <body>
          <main>
            <h1>Quant Data API Hub</h1>
            <p>Institutional-grade equity quotes, fundamentals, and factor datasets.</p>
            <ul>
              <li><a href="/api-docs/quote">Real-time Quote API</a></li>
              <li><a href="/api-docs/fundamentals">Fundamentals API</a></li>
              <li><a href="/api-docs/quote">Real-time Quote API (Duplicate Link)</a></li>
            </ul>
          </main>
        </body></html>`);
      return;
    }

    if (pathname === '/api-docs/quote') {
      const tierInfo = state.quoteVersion === 1
        ? 'Standard rate limit: 60 calls/minute.'
        : `Updated v${state.quoteVersion} rate limit: 300 calls/minute with WebSocket tick stream.`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
        <html lang="en"><head><title>Real-time Quote API</title></head>
        <body>
          <main>
            <h1>Real-time Quote API</h1>
            <p>Endpoint: GET /v1/quote. ${tierInfo}</p>
            <h2>Parameters</h2>
            <table>
              <thead><tr><th>Name</th><th>Type</th><th>Required</th><th>Description</th></tr></thead>
              <tbody>
                <tr><td>symbol</td><td>string</td><td>true</td><td>Ticker symbol (e.g. AAPL, 600519.SH)</td></tr>
                <tr><td>fields</td><td>string</td><td>false</td><td>Comma-separated fields: bid,ask,last,volume</td></tr>
              </tbody>
            </table>
            <h2>JSON Example</h2>
            <pre><code class="language-json">{"symbol":"600519.SH","last":1520.50,"volume":2841900,"version":${state.quoteVersion}}</code></pre>
          </main>
        </body></html>`);
      return;
    }

    if (pathname === '/api-docs/fundamentals') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
        <html lang="en"><head><title>Fundamentals API</title></head>
        <body>
          <main>
            <h1>Fundamentals API</h1>
            <p>Quarterly balance sheet, income statement, and cashflow statements with point-in-time filing dates.</p>
            <table>
              <thead><tr><th>Metric</th><th>Unit</th><th>Description</th></tr></thead>
              <tbody>
                <tr><td>roe_ttm</td><td>percent</td><td>Trailing 12-month Return on Equity</td></tr>
                <tr><td>pe_ttm</td><td>ratio</td><td>Price to Earnings (TTM)</td></tr>
              </tbody>
            </table>
            <pre><code class="language-python">resp = requests.get("https://api.local/v1/fundamentals", params={"symbol": "AAPL"})</code></pre>
          </main>
        </body></html>`);
      return;
    }

    // === 2. Authenticated Portal with Session Expiration ===
    if (pathname === '/auth/login' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
        <html lang="en"><head><title>Sign In - Quant Portal</title></head>
        <body>
          <main>
            <h1>Sign In</h1>
            <form method="POST" action="/auth/login">
              <label>Username <input type="text" name="username" id="username" /></label>
              <label>Password <input type="password" name="password" id="password" /></label>
              <button type="submit" id="login-btn">Login</button>
            </form>
          </main>
        </body></html>`);
      return;
    }

    if (pathname === '/auth/login' && req.method === 'POST') {
      state.loginPosts += 1;
      const body = await readBody(req);
      const params = new URLSearchParams(body);
      const username = params.get('username');
      const password = params.get('password');

      if (username === 'quant_user' && password === 'secret_pass') {
        res.writeHead(302, {
          'Set-Cookie': `crawler_session=valid-epoch-${state.sessionEpoch}; Path=/; HttpOnly`,
          Location: '/auth/vip-factors'
        });
        res.end();
      } else {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Login Failed</title></head><body><p>Invalid credentials</p></body></html>');
      }
      return;
    }

    if (pathname === '/auth/vip-factors' || pathname === '/auth/vip-alpha') {
      if (!isAuthenticated(req)) {
        res.writeHead(302, { Location: '/auth/login' });
        res.end();
        return;
      }
      const isAlpha = pathname === '/auth/vip-alpha';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
        <html lang="en"><head><title>${isAlpha ? 'VIP Alpha Signals' : 'VIP Factor Library'}</title></head>
        <body>
          <main>
            <h1>${isAlpha ? 'VIP Alpha Signals' : 'VIP Factor Library'}</h1>
            <p>Authenticated institutional factor documentation (epoch ${state.sessionEpoch}).</p>
            ${isAlpha ? '' : '<a href="/auth/vip-alpha">Next: VIP Alpha Signals</a>'}
          </main>
        </body></html>`);
      return;
    }

    // === 3. Edge Cases: Anti-Bot, 429, Flaky Retry, No-<head> Relative Links ===
    if (pathname === '/edge/cloudflare') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="cf-wrapper">Checking your browser. Verify you are human.</div></body></html>');
      return;
    }

    if (pathname === '/edge/rate-limit-429') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><title>429 Too Many Requests</title></head><body><h1>429 Too Many Requests</h1><p>Please slow down.</p></body></html>');
      return;
    }

    if (pathname === '/edge/flaky') {
      state.flakyHits += 1;
      if (state.flakyHits === 1) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Transient Upstream 500 Error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
        <html><head><title>Recovered Flaky Endpoint</title></head>
        <body><main><h1>Recovered Flaky Endpoint</h1><p>Succeeded on attempt #${state.flakyHits}.</p></main></body></html>`);
      return;
    }

    if (pathname === '/edge/no-head-relative') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><main><h1>No Head Page</h1><p>Tests relative link resolution without a head tag.</p><a href="child-doc">Child Document</a></main></body></html>');
      return;
    }

    if (pathname === '/edge/child-doc') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><title>Relative Child Document</title></head><body><main><h1>Relative Child Document</h1><p>Resolved cleanly via baseUrl.</p></main></body></html>');
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1></body></html>');
  });

  return { server, state };
}

export function startLocalTestServer(port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const { server, state } = createLocalTestServer();
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        state,
        port: addr.port,
        baseUrl: `http://${host}:${addr.port}`,
        close: () => new Promise(res => { server.close(() => res()); server.closeIdleConnections?.(); server.closeAllConnections?.(); })
      });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const portArgIdx = process.argv.indexOf('--port');
  const port = portArgIdx !== -1 && process.argv[portArgIdx + 1]
    ? Number.parseInt(process.argv[portArgIdx + 1], 10)
    : 3456;

  startLocalTestServer(port).then(({ baseUrl }) => {
    console.log(`Local test server listening at ${baseUrl}`);
    console.log(`  API Docs:    ${baseUrl}/api-docs/index`);
    console.log(`  Auth Portal: ${baseUrl}/auth/login`);
    console.log(`  Edge Cases:  ${baseUrl}/edge/flaky, /edge/cloudflare, /edge/rate-limit-429, /edge/no-head-relative`);
    console.log(`  Webhook:     POST ${baseUrl}/__webhook`);
    console.log(`  Admin Stats: GET  ${baseUrl}/__admin/stats`);
  });
}
