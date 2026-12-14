import CrawlerBootstrapService from './application/crawler-bootstrap-service.js';

/**
 * CrawlerMain - Thin orchestrator facade delegating to application/domain/storage services.
 */
class CrawlerMain {
  constructor(bootstrapService = new CrawlerBootstrapService()) {
    this.bootstrapService = bootstrapService;
    this.config = null;
    this.projectDir = null;
    this.logsDir = null;
    this.linksFile = null;
    this.pagesDir = null;
    this.linkManager = null;
    this.browserManager = null;
    this.loginHandler = null;
    this.linkFinder = null;
    this.pageParser = null;
    this.markdownGenerator = null;
    this.logger = null;
    this.statsTracker = null;
    this.pageStorage = null;
    this.llmDataExtractor = null;
    this.crawlJobService = null;
    this.urlProcessingService = null;
    this.metricsAdapter = null;
    this.loginOrchestrationService = null;
    this.browserCrawlProcessor = null;
    this.isLoggedIn = false;
    this.isClosed = false;
  }

  /**
   * Initialize crawler with configuration
   * @param {string} configPath - Path to configuration file
   */
  async initialize(configPath) {
    const context = await this.bootstrapService.initialize(configPath);
    Object.assign(this, context);
    this.isLoggedIn = false;
    this.isClosed = false;
  }

  /**
   * Execute batch URL processing with configurable concurrency.
   * @param {Array<{url: string}>} linksToProcess
   */
  async processBatch(linksToProcess) {
    const concurrency = Math.max(1, this.config.crawler.concurrency || 1);
    const waitMs = this.config.crawler.waitBetweenRequests || 0;

    if (concurrency === 1) {
      for (let i = 0; i < linksToProcess.length; i++) {
        const link = linksToProcess[i];
        this.logProgress(i + 1, linksToProcess.length);

        this.urlProcessingService.markFetching(link.url);
        const success = await this.processUrl(link.url);

        if (success) {
          this.statsTracker.incrementCrawled();
        } else {
          this.statsTracker.incrementFailed();
        }

        if (i < linksToProcess.length - 1 && waitMs > 0) {
          await this.sleep(waitMs);
        }
      }
      return;
    }

    let nextIndex = 0;
    let completed = 0;
    const workerCount = Math.min(concurrency, linksToProcess.length);
    this.logger.info(`Running batch with concurrency=${workerCount}`);

    const runWorker = async () => {
      while (nextIndex < linksToProcess.length) {
        const currentIndex = nextIndex++;
        const link = linksToProcess[currentIndex];

        this.urlProcessingService.markFetching(link.url);
        const success = await this.processUrl(link.url);

        if (success) {
          this.statsTracker.incrementCrawled();
        } else {
          this.statsTracker.incrementFailed();
        }

        completed += 1;
        this.logProgress(completed, linksToProcess.length);

        if (nextIndex < linksToProcess.length && waitMs > 0) {
          await this.sleep(waitMs);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  /**
   * Start crawling process
   */
  async start() {
    try {
      this.logger.info('Starting crawler...');
      this.statsTracker.start();

      await this.browserCrawlProcessor.launch();
      this.logger.info(
        `Browser launched (headless: ${this.config.crawler.headless}, fetchMethod: ${this.config.crawler.fetchMethod || 'playwright'})`
      );

      if (this.config.login.required) {
        this.logger.info('Login is required, attempting to login at start...');
        const loginSuccess = await this.attemptLogin();
        if (loginSuccess) {
          this.logger.info('Login successful at start');
        } else {
          this.logger.warn('Login failed at start, will retry on individual pages if needed');
        }
      }

      const batchSize = this.config.crawler.batchSize || 20;
      const linksToProcess = this.crawlJobService.buildLinksToProcess(batchSize);

      this.statsTracker.setTotalUrls(this.linkManager.links.length);

      const unfetchedCount = this.linkManager.getUnfetchedLinks().length;
      const seedUrlsPending = linksToProcess.filter(link =>
        (this.config.seedUrls || []).includes(link.url)
      ).length;

      this.logger.info(
        `Found ${unfetchedCount} unfetched URLs (including ${seedUrlsPending} pending seed URLs), processing ${linksToProcess.length} URLs in this batch`
      );

      if (linksToProcess.length === 0) {
        this.logger.info('No URLs to process in this batch. Crawling is up to date.');
      } else {
        await this.processBatch(linksToProcess);
      }

      await this.close();

      this.statsTracker.end();
      const stats = this.generateStats();
      this.displayStats(stats);

      const remainingUnfetched = this.linkManager.getUnfetchedLinks().length;
      if (remainingUnfetched > 0) {
        this.logger.info(`${remainingUnfetched} unfetched URLs remaining. Run again to continue crawling.`);
      }

      this.logger.info('Crawling completed successfully');
    } catch (error) {
      this.logger?.error('Fatal error during crawling', error);
      await this.close();
      throw error;
    }
  }

  /**
   * Attempt to login at the start of crawling
   * @returns {Promise<boolean>} Success status
   */
  async attemptLogin() {
    const success = await this.browserCrawlProcessor.attemptInitialLogin();
    this.isLoggedIn = Boolean(this.browserCrawlProcessor.isLoggedIn);
    return success;
  }

  /**
   * Process a single URL
   * @param {string} url - URL to process
   * @returns {Promise<boolean>} Success status
   */
  async processUrl(url) {
    const success = await this.browserCrawlProcessor.processUrl(url);
    this.isLoggedIn = Boolean(this.browserCrawlProcessor.isLoggedIn);
    return success;
  }

  /**
   * Gracefully close browser and persist links state
   */
  async close() {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;

    if (this.linkManager && this.linksFile) {
      try {
        this.linkManager.saveLinks(this.linksFile, this.linkManager.links);
      } catch (error) {
        this.logger?.warn(`Failed to persist links during close: ${error.message}`);
      }
    }

    if (this.browserCrawlProcessor) {
      try {
        await this.browserCrawlProcessor.close();
        this.logger?.info('Browser closed');
      } catch (error) {
        this.logger?.warn(`Failed to close browser cleanly: ${error.message}`);
      }
    }
  }

  /**
   * Log progress
   * @param {number} current - Current progress
   * @param {number} total - Total count
   */
  logProgress(current, total) {
    const percentage = ((current / total) * 100).toFixed(1);
    this.logger.info(`Progress: ${current}/${total} (${percentage}%)`);
  }

  /**
   * Log error
   * @param {string} url - URL that caused error
   * @param {Error} error - Error object
   */
  logError(url, error) {
    this.logger.error(`Error processing ${url}`, error);
  }

  /**
   * Generate statistics
   * @returns {Object} Statistics object
   */
  generateStats() {
    return this.statsTracker.getStats();
  }

  /**
   * Display statistics
   * @param {Object} stats - Statistics object
   */
  displayStats(stats) {
    this.logger.info('=== Crawling Statistics ===');
    this.logger.info(`Total URLs: ${stats.totalUrls}`);
    this.logger.info(`Crawled: ${stats.crawledUrls}`);
    this.logger.info(`Failed: ${stats.failedUrls}`);
    this.logger.info(`New Links Found: ${stats.newLinksFound}`);
    this.logger.info(`Files Generated: ${stats.filesGenerated}`);
    this.logger.info(`Duration: ${stats.duration}s`);

    if (this.metricsAdapter) {
      this.logger.info(`Metrics: ${JSON.stringify(this.metricsAdapter.snapshot())}`);
    }
  }

  /**
   * Sleep utility
   * @param {number} ms - Milliseconds to sleep
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

export default CrawlerMain;
