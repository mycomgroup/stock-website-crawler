import UrlStateMachine from '../domain/url-state-machine.js';
import RetryPolicy from '../domain/retry-policy.js';

class UrlProcessingService {
  constructor(linkManager, logger, maxRetries = 3, linksFile = null) {
    this.linkManager = linkManager;
    this.logger = logger;
    this.retryPolicy = new RetryPolicy(maxRetries);
    this.linksFile = linksFile;
  }

  normalizeUrl(url) {
    const hasHashRoute = /#\/[^/]+(?:\/|$)/.test(url);
    return hasHashRoute ? url : url.split('#')[0];
  }

  persistLink(url) {
    if (!this.linksFile) {
      return;
    }

    if (typeof this.linkManager.saveLink === 'function') {
      this.linkManager.saveLink(this.linksFile, url);
    } else if (typeof this.linkManager.saveLinks === 'function') {
      this.linkManager.saveLinks(this.linksFile, this.linkManager.links);
    }
  }

  markFetching(url) {
    this.updateStatus(url, 'fetching');
  }

  markFetched(url) {
    this.updateStatus(url, 'fetched');
  }

  handleFailure(url, error) {
    const retryCount = this.linkManager.incrementRetryCount(url);

    if (this.retryPolicy.shouldRetry(retryCount)) {
      this.logger.warn(`Retry ${retryCount}/${this.retryPolicy.maxRetries}, setting back to unfetched`);
      this.updateStatus(url, 'unfetched');
      return;
    }

    this.logger.error(`Failed after ${this.retryPolicy.maxRetries} retries, marking as failed`);
    this.updateStatus(url, 'failed', error?.message || String(error));
  }

  updateStatus(url, status, error = null) {
    const normalizedUrl = this.normalizeUrl(url);
    const link = this.linkManager.links.find(item => item.url === normalizedUrl);

    if (!link) {
      this.linkManager.updateLinkStatus(url, status, error);
      this.persistLink(url);
      return;
    }

    if (link.status === 'pending') {
      link.status = 'unfetched';
    }

    UrlStateMachine.transition(link, status, { error });
    this.persistLink(url);
  }
}

export default UrlProcessingService;
