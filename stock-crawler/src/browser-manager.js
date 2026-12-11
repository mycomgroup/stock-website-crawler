import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

/**
 * Browser Manager - 管理Playwright浏览器实例
 * 负责浏览器的启动、页面创建、导航和关闭
 */
class BrowserManager {
  constructor() {
    this.browser = null;
    this.context = null;
    this.storageStatePath = null;
    this.ignoreHTTPSErrors = false;
    this.execFileAsync = promisify(execFile);
    this.proxies = [];
    this.proxyCursor = 0;
  }

  /**
   * Parse a proxy string or object into Playwright proxy configuration.
   */
  parseProxyConfig(proxyInput) {
    if (!proxyInput) return null;
    if (typeof proxyInput === 'object' && proxyInput.server) {
      return proxyInput;
    }
    if (typeof proxyInput === 'string') {
      try {
        const parsed = new URL(proxyInput);
        const proxyConfig = { server: `${parsed.protocol}//${parsed.host}` };
        if (parsed.username) proxyConfig.username = decodeURIComponent(parsed.username);
        if (parsed.password) proxyConfig.password = decodeURIComponent(parsed.password);
        return proxyConfig;
      } catch {
        return { server: proxyInput };
      }
    }
    return null;
  }

  selectNextProxy(options = {}) {
    const list = Array.isArray(options.proxies) && options.proxies.length > 0
      ? options.proxies
      : (options.proxy ? [options.proxy] : this.proxies);

    if (!list || list.length === 0) return null;
    this.proxies = list;
    const selected = list[this.proxyCursor % list.length];
    this.proxyCursor += 1;
    return this.parseProxyConfig(selected);
  }

  /**
   * Detect common anti-bot challenge, CAPTCHA, or rate-limit block pages.
   * @param {Page} page
   * @returns {Promise<{blocked: boolean, reason: string | null}>}
   */
  async detectAntiBotChallenge(page) {
    if (!page || typeof page.evaluate !== 'function') {
      return { blocked: false, reason: null };
    }

    try {
      const snapshot = await page.evaluate(() => ({
        title: (document.title || '').toLowerCase(),
        text: ((document.body && document.body.innerText) || '').slice(0, 2000).toLowerCase(),
        hasCfChallenge: Boolean(document.querySelector('#challenge-running, #cf-wrapper, .cf-browser-verification'))
      }));

      if (snapshot.hasCfChallenge || snapshot.title.includes('just a moment') || snapshot.title.includes('attention required')) {
        return { blocked: true, reason: 'Cloudflare challenge detected' };
      }
      if (snapshot.text.includes('verify you are human') || snapshot.text.includes('access denied') && snapshot.text.length < 600) {
        return { blocked: true, reason: 'Anti-bot verification or access denied page detected' };
      }
      if (snapshot.title.includes('429') || (snapshot.text.includes('too many requests') && snapshot.text.length < 600)) {
        return { blocked: true, reason: 'Rate limit (HTTP 429) detected' };
      }
      return { blocked: false, reason: null };
    } catch {
      return { blocked: false, reason: null };
    }
  }

  /**
   * Find an installed system Chromium/Chrome executable path as fallback.
   * @returns {string|null}
   */
  findSystemBrowserExecutable() {
    const candidates = [
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      process.env.CHROME_EXECUTABLE_PATH,
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ].filter(Boolean);

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      } catch {
        // ignore fs access errors
      }
    }
    return null;
  }

  /**
   * 启动浏览器
   * @param {Object} options - 浏览器选项
   * @param {boolean} options.headless - 是否无头模式，默认true
   * @param {number} options.timeout - 默认超时时间（毫秒），默认30000
   * @param {string} options.storageStatePath - Cookie存储路径，用于保持登录状态
   * @param {string} options.userDataDir - Chrome用户数据目录，用于复用当前浏览器的登录状态
   * @param {boolean} options.ignoreHTTPSErrors - 是否忽略HTTPS证书错误，默认false
   * @returns {Promise<void>}
   */
  async launch(options = {}) {
    const {
      headless = true,
      timeout = 30000,
      storageStatePath = null,
      userDataDir = null,
      ignoreHTTPSErrors = false,
      fetchMethod = 'playwright',
      executablePath = null
    } = options;
    
    this.storageStatePath = storageStatePath;
    this.ignoreHTTPSErrors = Boolean(ignoreHTTPSErrors);
    this.fetchMethod = fetchMethod;

    // If userDataDir is provided, use persistent context to reuse browser profile
    if (userDataDir) {
      const persistentOptions = {
        headless,
        timeout,
        channel: 'chrome',
        viewport: { width: 1920, height: 1080 },
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        locale: 'en-US',
        ignoreHTTPSErrors,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--disable-features=IsolateOrigins,site-per-process',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage'
        ]
      };

      try {
        this.context = await chromium.launchPersistentContext(userDataDir, persistentOptions);
        this.browser = this.context.browser();
        this.defaultTimeout = timeout;
        return;
      } catch (error) {
        console.warn('Failed to launch with user data dir, falling back to regular mode:', error.message);
        // Fall through to regular launch
      }
    }

    // Regular launch mode
    const selectedProxy = this.selectNextProxy(options);
    const launchOptions = {
      headless,
      timeout,
      ...(selectedProxy ? { proxy: selectedProxy } : {}),
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-features=IsolateOrigins,site-per-process',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage'
      ]
    };

    // Launch strategy: explicit executablePath -> Chrome channel -> bundled Playwright Chromium -> system Chromium/Chrome executable
    if (executablePath) {
      this.browser = await chromium.launch({ ...launchOptions, executablePath });
    } else {
      try {
        launchOptions.channel = 'chrome';
        this.browser = await chromium.launch(launchOptions);
      } catch (chromeError) {
        delete launchOptions.channel;
        try {
          this.browser = await chromium.launch(launchOptions);
        } catch (bundledError) {
          const systemExecutable = this.findSystemBrowserExecutable();
          if (!systemExecutable) {
            throw bundledError;
          }
          this.browser = await chromium.launch({
            ...launchOptions,
            executablePath: systemExecutable
          });
        }
      }
    }

    // Create a browser context with persistent storage
    const contextOptions = {
      viewport: { width: 1920, height: 1080 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      locale: 'en-US',
      ignoreHTTPSErrors
    };

    // Load saved cookies/storage if exists
    if (this.storageStatePath && fs.existsSync(this.storageStatePath)) {
      try {
        contextOptions.storageState = this.storageStatePath;
      } catch (error) {
        // If loading fails, continue without saved state
        console.warn('Failed to load storage state:', error.message);
      }
    }

    this.context = await this.browser.newContext(contextOptions);

    this.defaultTimeout = timeout;
  }

  /**
   * 保存浏览器状态（cookies等）以便下次复用
   * @returns {Promise<void>}
   */
  async saveStorageState() {
    if (this.context && this.storageStatePath) {
      try {
        // Ensure directory exists
        const dir = path.dirname(this.storageStatePath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }

        await this.context.storageState({ path: this.storageStatePath });
      } catch (error) {
        console.warn('Failed to save storage state:', error.message);
      }
    }
  }

  /**
   * 创建新页面
   * @returns {Promise<Page>} Playwright页面对象
   * @throws {Error} 如果浏览器未启动
   */
  async newPage() {
    if (!this.context) {
      throw new Error('Browser not launched. Call launch() first.');
    }

    const page = await this.context.newPage();
    return page;
  }

  async fallbackLoadHtml(page, url, timeout) {
    const curlArgs = [
      '-L',
      '--compressed',
      '--max-time',
      String(Math.ceil(timeout / 1000)),
      '--fail'
    ];
    if (this.ignoreHTTPSErrors) {
      curlArgs.push('-k');
    }
    curlArgs.push(url);

    const { stdout } = await this.execFileAsync('curl', curlArgs, {
      maxBuffer: 10 * 1024 * 1024
    });

    if (!stdout || !stdout.trim()) {
      throw new Error('Fallback curl returned empty html');
    }

    const withBase = stdout.includes('<head')
      ? stdout.replace(/<head(.*?)>/i, `<head$1><base href="${url}">`)
      : `<base href="${url}">${stdout}`;

    // 使用 about:blank 避免导航超时；容忍失败页向 chrome-error:// 的并发重定向竞争
    try {
      await page.goto('about:blank', { timeout: 5000 });
    } catch {
      await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      await page.goto('about:blank', { timeout: 5000 }).catch(() => {});
    }
    await page.setContent(withBase, {
      timeout,
      waitUntil: 'domcontentloaded'
    });
  }

  /**
   * 导航到URL
   * @param {Page} page - 页面对象
   * @param {string} url - 目标URL
   * @param {number} timeout - 超时时间（毫秒），可选
   * @param {Object} options - 导航选项
   * @returns {Promise<Response>} 页面响应对象
   * @throws {Error} 如果导航失败或超时
   */
  async goto(page, url, timeout, options = {}) {
    const actualTimeout = timeout || this.defaultTimeout;
    const forcePlaywright = options.forcePlaywright || false;

    // 如果配置为直接请求模式，拦截请求并只加载HTML（阻止所有JS/CSS/图片等资源以提升性能）
    if (this.fetchMethod === 'request' && !forcePlaywright) {
      try {
        await page.route('**/*', async (route) => {
          const request = route.request();
          if (request.resourceType() === 'document') {
            // 对主文档放行，使用Playwright内置的网络请求
            await route.continue();
          } else {
            // 阻止所有非文档资源（如 scripts, stylesheets, images, xhr）
            await route.abort();
          }
        });

        const response = await page.goto(url, {
          timeout: actualTimeout,
          waitUntil: 'domcontentloaded'
        });
        
        return response;
      } catch (error) {
        console.warn(`Request mode failed for ${url}, falling back to Playwright full mode: ${error.message}`);
        // 解除拦截以备回退
        await page.unroute('**/*');
      }
    }

    const domReadyTimeout = Math.min(actualTimeout, 15000);

    try {
      const response = await page.goto(url, {
        timeout: domReadyTimeout,
        waitUntil: 'domcontentloaded'
      });

      return response;
    } catch (error) {
      if (error?.message?.includes('Timeout')) {
        try {
          const response = await page.goto(url, {
            timeout: actualTimeout,
            waitUntil: 'commit'
          });

          // commit 后若 DOM 依然为空，改用 HTML 兜底注入
          const hasContent = await page.evaluate(() => {
            return Boolean(document.body && document.body.querySelector('*'));
          }).catch(() => false);

          if (!hasContent) {
            await this.fallbackLoadHtml(page, url, actualTimeout);
            return null;
          }

          return response;
        } catch (fallbackError) {
          try {
            await this.fallbackLoadHtml(page, url, actualTimeout);
            return null;
          } catch (htmlError) {
            throw new Error(`Failed to navigate to ${url}: ${fallbackError.message}; HTML fallback failed: ${htmlError.message}`);
          }
        }
      }

      if (error?.message?.includes('ERR_BLOCKED_BY_CLIENT') || error?.message?.includes('ERR_BLOCKED_BY_ADMINISTRATOR')) {
        try {
          await this.fallbackLoadHtml(page, url, actualTimeout);
          return null;
        } catch (htmlError) {
          throw new Error(`Failed to navigate to ${url}: ${error.message}; HTML fallback failed: ${htmlError.message}`);
        }
      }

      throw new Error(`Failed to navigate to ${url}: ${error.message}`);
    }
  }

  /**
   * 等待页面加载完成
   * @param {Page} page - 页面对象
   * @param {number} timeout - 超时时间（毫秒），可选
   * @returns {Promise<void>}
   * @throws {Error} 如果等待超时
   */
  async waitForLoad(page, timeout) {
    const actualTimeout = timeout || this.defaultTimeout;

    try {
      // 使用 load 而不是 networkidle，对于 SPA 更可靠
      await page.waitForLoadState('load', {
        timeout: actualTimeout
      });
    } catch (error) {
      // 如果 load 也超时，尝试 domcontentloaded
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 5000 });
      } catch (e) {
        // 忽略，页面可能已经加载
      }
    }
  }

  /**
   * 关闭浏览器
   * @returns {Promise<void>}
   */
  async close() {
    if (this.context) {
      await this.context.close();
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}

export default BrowserManager;
