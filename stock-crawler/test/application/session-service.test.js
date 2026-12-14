import { jest } from '@jest/globals';
import SessionService from '../../src/application/session-service.js';

describe('SessionService', () => {
  let mockBrowserManager;
  let mockLoginHandler;
  let mockLoginOrchestrationService;
  let mockLogger;
  let mockMetricsAdapter;
  let mockPage;

  beforeEach(() => {
    mockPage = { url: jest.fn().mockReturnValue('https://example.com/login') };
    mockBrowserManager = { goto: jest.fn().mockResolvedValue(undefined) };
    mockLoginHandler = {
      needsLogin: jest.fn().mockResolvedValue(false),
      login: jest.fn().mockResolvedValue(true)
    };
    mockLoginOrchestrationService = {
      attemptLogin: jest.fn().mockResolvedValue(true)
    };
    mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    mockMetricsAdapter = { increment: jest.fn() };
  });

  test('should detect mid-crawl session expiry and transparently re-login', async () => {
    const service = new SessionService({
      browserManager: mockBrowserManager,
      loginHandler: mockLoginHandler,
      loginOrchestrationService: mockLoginOrchestrationService,
      logger: mockLogger,
      config: {
        login: { required: true, username: 'u', password: 'p' },
        crawler: { timeout: 30000 }
      },
      metricsAdapter: mockMetricsAdapter
    });

    await service.ensureInitialLogin();
    expect(service.isLoggedIn).toBe(true);

    // Simulate session expiring mid-crawl
    mockLoginHandler.needsLogin.mockResolvedValueOnce(true);
    const ok = await service.ensurePageAuthenticated(mockPage, 'https://example.com/api/data');

    expect(ok).toBe(true);
    expect(mockMetricsAdapter.increment).toHaveBeenCalledWith('session_relogin_total');
    expect(mockLoginHandler.login).toHaveBeenCalledTimes(1);
    expect(mockBrowserManager.goto).toHaveBeenCalledWith(mockPage, 'https://example.com/api/data', 30000);
  });
  test('deduplicates concurrent re-login attempts with single-flight lock', async () => {
    let resolveLogin;
    const loginPromise = new Promise(resolve => { resolveLogin = resolve; });
    const loginHandler = {
      needsLogin: jest.fn().mockResolvedValue(true),
      login: jest.fn().mockReturnValue(loginPromise)
    };
    const browserManager = { goto: jest.fn().mockResolvedValue() };
    const service = new SessionService({
      browserManager,
      loginHandler,
      loginOrchestrationService: { attemptLogin: jest.fn().mockResolvedValue(true) },
      logger: { info: jest.fn(), warn: jest.fn() },
      config: { login: { required: true, username: 'u', password: 'p' }, crawler: { timeout: 5000 } }
    });
    service.isLoggedIn = true;

    const p1 = { url: () => 'https://example.com/login' };
    const p2 = { url: () => 'https://example.com/login' };
    const req1 = service.ensurePageAuthenticated(p1, 'https://example.com/a');
    const req2 = service.ensurePageAuthenticated(p2, 'https://example.com/b');

    await new Promise(r => setTimeout(r, 10));
    resolveLogin(true);
    const [r1, r2] = await Promise.all([req1, req2]);

    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(loginHandler.login).toHaveBeenCalledTimes(1);
    expect(browserManager.goto).toHaveBeenCalledTimes(2);
  });
});
