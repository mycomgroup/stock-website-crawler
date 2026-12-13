/**
 * SessionService - Manages initial login, mid-crawl session expiration detection,
 * automatic re-authentication, and session health metrics.
 */
class SessionService {
  constructor({ browserManager, loginHandler, loginOrchestrationService, logger, config, metricsAdapter = null }) {
    this.browserManager = browserManager;
    this.loginHandler = loginHandler;
    this.loginOrchestrationService = loginOrchestrationService;
    this.logger = logger;
    this.config = config;
    this.metricsAdapter = metricsAdapter;
    this.isLoggedIn = false;
    this._reloginPromise = null;
  }

  isLoginRequired() {
    return Boolean(this.config?.login?.required);
  }

  async ensureInitialLogin() {
    if (!this.isLoginRequired()) {
      return true;
    }

    const success = await this.loginOrchestrationService.attemptLogin();
    if (success) {
      this.isLoggedIn = true;
      this.metricsAdapter?.increment('login_success_total');
    } else {
      this.metricsAdapter?.increment('login_failed_total');
    }
    return success;
  }

  /**
   * Detect if a navigated page requires authentication (either never logged in or session expired mid-run)
   * and transparently re-authenticate before navigating back to targetUrl.
   * @param {Page} page
   * @param {string} targetUrl
   * @returns {Promise<boolean>} true if authenticated or login not required
   */
  async ensurePageAuthenticated(page, targetUrl) {
    if (!this.isLoginRequired()) {
      return true;
    }

    const needsLogin = await this.loginHandler.needsLogin(page);
    if (!needsLogin) {
      return true;
    }

    // Single-flight guard: if another concurrent worker is already re-authenticating, await it
    if (this._reloginPromise) {
      const sharedSuccess = await this._reloginPromise;
      if (sharedSuccess && page.url() !== targetUrl) {
        await this.browserManager.goto(page, targetUrl, this.config.crawler.timeout);
      }
      return sharedSuccess;
    }

    const wasLoggedIn = this.isLoggedIn;
    if (wasLoggedIn) {
      this.logger?.warn(`Session appears expired on ${targetUrl}, attempting re-login...`);
      this.metricsAdapter?.increment('session_relogin_total');
    } else {
      this.logger?.info('Login required on this page, attempting to log in...');
    }

    const doLogin = async () => {
      const loginSuccess = await this.loginHandler.login(page, {
        username: this.config.login.username,
        password: this.config.login.password
      });

      if (loginSuccess) {
        this.logger?.info(wasLoggedIn ? 'Session re-login successful' : 'Login successful');
        this.isLoggedIn = true;
        this.metricsAdapter?.increment('login_success_total');
        return true;
      }

      this.isLoggedIn = false;
      this.logger?.warn(wasLoggedIn ? 'Session re-login failed' : 'Login failed on this page');
      this.metricsAdapter?.increment('login_failed_total');
      return false;
    };

    this._reloginPromise = doLogin();
    let loginSuccess = false;
    try {
      loginSuccess = await this._reloginPromise;
    } finally {
      this._reloginPromise = null;
    }

    if (loginSuccess && page.url() !== targetUrl) {
      await this.browserManager.goto(page, targetUrl, this.config.crawler.timeout);
    }
    return loginSuccess;
  }
}

export default SessionService;
