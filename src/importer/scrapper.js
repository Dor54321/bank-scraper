import { CompanyTypes, createScraper } from '../../lib/israeli-bank-scrapers/lib/index.js';
import config from 'nconf';
import moment from 'moment';
import logger from '../logger.js';
import { getLastImport } from './last-import-helper.js';
import manipulateScrapResult from './scrap-manipulater/index.js';

function toUserOptions(creditCard, index) {
  return {
    type: creditCard.type,
    credentials: creditCard.credentials,
    parentBankIndex: index,
    name: creditCard.name,
  };
}

function enrichAccount(accounts, currentAccount) {
  const accountDetails = currentAccount.parentBankIndex !== undefined ? {
    type: currentAccount.type,
    kind: 'credit-card',
  } : {
    type: currentAccount.type,
    kind: 'bank',
  };
  return accounts.map((x) => ({
    ...x,
    accountDetails,
  }));
}

function getScrapFrom(account) {
  if (account.lastImport) {
    return moment(account.lastImport)
      .subtract(7, 'days');
  }

  // Fallback to 5y ago
  return moment()
    .subtract('5', 'years');
}

export function getFlatUsers(useOnlyAccounts, state, since) {
  if (!config.get('banks')) {
    throw new Error('No banks in config');
  }
  return config.get('banks')
    .flatMap((bank, i) => ([toUserOptions(bank), ...(bank.creditCards || [])
      .map((cc) => toUserOptions(cc, i))]))
    .filter((x) => !useOnlyAccounts || useOnlyAccounts.includes(x.name))
    .map((x) => ({
      ...x,
      lastImport: getLastImport(x, state, since),
    }))
    .map((x) => ({
      ...x,
      scrapFrom: getScrapFrom(x),
    }));
}

export function parseScrapResult(results, flatUsers) {
  return results
    .reduce((m, x, i) => ([...m, ...(enrichAccount(x.accounts || [], flatUsers[i]))]), [])
    .map(manipulateScrapResult)
    .filter((x) => x);
}

export function getSuccessfulScrappedUsers(results, flatUsers) {
  return results
    .map((x, i) => (x.success ? flatUsers[i] : null))
    .filter((x) => x);
}

export function logErrorResult(results, flatUsers) {
  const error = results
    .map((x, i) => (x.success ? null : ({
      ...x,
      options: flatUsers[i],
    })))
    .filter((x) => x)
    .map((x) => `${x.options.type} ${x.options.name ? ` (${x.options.name})` : ''} failed with type ${x.errorType}: ${x.errorMessage}`)
    .join(', ');
  if (error) {
    logger()
      .error(error, 'Scrapping failed. Ignoring...');
  }
}

export function getLightResult(results) {
  return results.map((r) => ({
    ...r,
    accounts: r.accounts
      ?.map((a) => ({
        ...a,
        txCount: a.txns.length,
        txns: undefined,
      })),
  }));
}

export async function scrapAccountsForMonth(flatUsers, monthMoment) {
  const scraperConfig = config.get('scraper');

  logger().info({
    userCount: flatUsers.length,
    month: monthMoment.format('YYYY-MM'),
    parallel: scraperConfig.parallel,
  }, 'Preparing to scrape accounts for single month');

  const actions = flatUsers
    .map((user, index) => {
      // Create unique browser session for each scraper to prevent conflicts
      const uniqueUserDataDir = `/tmp/chrome-debug-${user.type}-${index}-${monthMoment.format('YYYY-MM')}`;
      const uniquePort = 9222 + index;

      const options = {
        companyId: CompanyTypes[user.type],
        startDate: monthMoment.startOf('month').toDate(),
        // Each scraper gets its own browser instance to prevent context conflicts
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        userDataDir: uniqueUserDataDir,
        args: [
          `--remote-debugging-port=${uniquePort}`,
          '--no-first-run',
          '--disable-extensions',
          '--disable-web-security',
          '--disable-features=VizDisplayCompositor',
        ],
        timeout: 120000, // 2 minute timeout per operation
        ...scraperConfig.options,
        // Enable categories and set to scrape only this specific month
        additionalTransactionInformation: true,
        futureMonthsToScrape: 0, // No future months
        // Pass month-specific context to scraper
        monthToScrape: monthMoment,
      };

      logger().debug({
        index: index + 1,
        total: flatUsers.length,
        companyId: user.type,
        month: monthMoment.format('YYYY-MM'),
        startDate: monthMoment.startOf('month').format('YYYY-MM-DD'),
        userDataDir: uniqueUserDataDir,
        debugPort: uniquePort,
      }, 'Preparing single month scrape action');

      return () => scrapeMonthSpecific(options, user.credentials, monthMoment);
    });

  logger().info(`Starting single month scrape execution for ${monthMoment.format('YYYY-MM')}...`);
  return runActions(actions, scraperConfig.parallel);
}

async function scrapeMonthSpecific(options, credentials, monthMoment) {
  try {
    const scraper = createScraper(options);
    await scraper.initialize();
    
    const loginResult = await scraper.login(credentials);
    if (loginResult.success) {
      logger().debug(`Login successful for month ${monthMoment.format('YYYY-MM')}`);
      
      // Use the month-specific API if available
      if (typeof scraper.fetchDataForMonth === 'function') {
        logger().debug(`Using month-specific API for ${monthMoment.format('YYYY-MM')}`);
        return await scraper.fetchDataForMonth(monthMoment);
      } else {
        logger().debug(`Fallback to standard API for ${monthMoment.format('YYYY-MM')}`);
        return await scraper.fetchData();
      }
    }
    
    return loginResult;
  } catch (error) {
    logger().error({
      error,
      month: monthMoment.format('YYYY-MM'),
    }, 'Month-specific scraping failed');
    throw error;
  }
}

export async function scrapAccounts(flatUsers, scraperOptions = {}) {
  const scraperConfig = config.get('scraper');

  logger().info({
    userCount: flatUsers.length,
    parallel: scraperConfig.parallel,
    scraperOptions: scraperConfig.options,
  }, 'Preparing to scrape accounts');

  const actions = flatUsers
    .map((user, index) => {
      // Create unique browser session for each scraper to prevent conflicts
      const uniqueUserDataDir = `/tmp/chrome-debug-${user.type}-${index}`;
      const uniquePort = 9222 + index;

      const options = {
        companyId: CompanyTypes[user.type],
        startDate: user.scrapFrom.toDate(),
        // Each scraper gets its own browser instance to prevent context conflicts
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        userDataDir: uniqueUserDataDir,
        args: [
          `--remote-debugging-port=${uniquePort}`,
          '--no-first-run',
          '--disable-extensions',
          '--disable-web-security',
          '--disable-features=VizDisplayCompositor',
        ],
        timeout: 120000, // 2 minute timeout per operation
        ...scraperConfig.options,
        // Override with any options passed from doImport
        ...(scraperOptions.futureMonthsToScrape !== undefined && { futureMonthsToScrape: scraperOptions.futureMonthsToScrape }),
      };

      logger().debug({
        index: index + 1,
        total: flatUsers.length,
        companyId: user.type,
        scrapFrom: user.scrapFrom.format('YYYY-MM-DD'),
        hasLastImport: !!user.lastImport,
        userDataDir: uniqueUserDataDir,
        debugPort: uniquePort,
      }, 'Preparing scrape action');

      return () => scrape(options, user.credentials);
    });

  logger().info('Starting scrape execution...');
  return runActions(actions, scraperConfig.parallel);
}

async function scrape(options, credentials) {
  logger().info({
    companyId: options.companyId,
    startDate: options.startDate,
    showBrowser: options.showBrowser,
    hasCredentials: {
      username: !!credentials.username,
      password: !!credentials.password,
      id: !!credentials.id,
      card6Digits: !!credentials.card6Digits,
    },
    browserOptions: {
      executablePath: !!options.executablePath,
      userDataDir: !!options.userDataDir,
      hasArgs: !!options.args?.length,
    },
  }, 'Starting scrape process...');

  let scraper = null;
  try {
    logger().debug({ options }, 'Creating scraper...');
    scraper = createScraper(options);
    logger().debug('Scraper created successfully, beginning scrape...');

    const startTime = Date.now();
    const result = await scraper.scrape(credentials);
    const duration = Date.now() - startTime;

    logger().info({
      duration: `${duration}ms`,
      success: result.success,
      accountCount: result.accounts?.length || 0,
      totalTransactions: result.accounts?.reduce(
        (sum, acc) => sum + (acc.txns?.length || 0),
        0,
      ) || 0,
    }, 'Scrape completed');

    if (!result.success) {
      const isGenericError = result.errorType === 'GENERIC';
      const logLevel = isGenericError ? 'error' : 'warn';

      logger()[logLevel]({
        errorType: result.errorType,
        errorMessage: result.errorMessage,
        companyId: options.companyId,
        duration: `${duration}ms`,
        isGenericError,
        possibleCauses: isGenericError ? [
          'Browser context destroyed during navigation',
          'Browser connection lost',
          'Page closed unexpectedly',
          'Network timeout',
          'Browser process crashed',
        ] : undefined,
      }, 'Scrape failed with error from library');
    }

    return result;
  } catch (error) {
    logger().error({
      error: {
        name: error.name,
        message: error.message,
        stack: `${error.stack?.substring(0, 500)}...`,
        cause: error.cause,
      },
      options: {
        companyId: options.companyId,
        showBrowser: options.showBrowser,
      },
      scraperCreated: !!scraper,
    }, 'Unexpected exception during scrapping');

    return {
      success: false,
      errorType: 'GENERAL_ERROR',
      errorMessage: error.message,
    };
  }
}

function runActions(actions, parallel) {
  if (parallel) {
    return Promise.all(actions.map((x) => x()));
  }
  return actions.reduce((m, a) => m.then(async (x) => [...x, await a()]), Promise.resolve([]));
}

export async function createPersistentScraper(user, index = 0) {
  const scraperConfig = config.get('scraper');
  
  // Create unique browser session for persistent scraper
  const uniqueUserDataDir = `/tmp/chrome-debug-persistent-${user.type}-${index}`;
  const uniquePort = 9222 + index + 1000; // Use different port range to avoid conflicts

  const options = {
    companyId: CompanyTypes[user.type],
    startDate: user.scrapFrom.toDate(),
    // Each scraper gets its own browser instance to prevent context conflicts
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    userDataDir: uniqueUserDataDir,
    args: [
      `--remote-debugging-port=${uniquePort}`,
      '--no-first-run',
      '--disable-extensions',
      '--disable-web-security',
      '--disable-features=VizDisplayCompositor',
    ],
    timeout: 120000, // 2 minute timeout per operation
    ...scraperConfig.options,
    // Enable categories and set to scrape month-by-month
    additionalTransactionInformation: true,
    futureMonthsToScrape: 0, // No future months - we'll handle this month by month
  };

  logger().info({
    companyId: user.type,
    userDataDir: uniqueUserDataDir,
    debugPort: uniquePort,
    name: user.name,
  }, 'Creating persistent scraper for historical import...');

  const scraper = createScraper(options);
  await scraper.initialize();
  
  const loginResult = await scraper.login(user.credentials);
  if (!loginResult.success) {
    logger().error({
      errorType: loginResult.errorType,
      companyId: user.type,
      name: user.name,
    }, 'Failed to login to persistent scraper');
    throw new Error(`Login failed for ${user.type}: ${loginResult.errorType}`);
  }

  logger().info({
    companyId: user.type,
    name: user.name,
  }, 'Persistent scraper created and authenticated successfully');

  return scraper;
}

export async function scrapSingleMonthWithScraper(scraper, monthMoment, user) {
  logger().debug({
    month: monthMoment.format('YYYY-MM'),
    companyId: user.type,
    name: user.name,
  }, 'Scraping single month with persistent scraper...');

  try {
    // Use the month-specific API if available (which it is for Isracard)
    if (typeof scraper.fetchDataForMonth === 'function') {
      logger().debug(`Using month-specific API for ${monthMoment.format('YYYY-MM')}`);
      const result = await scraper.fetchDataForMonth(monthMoment);
      
      logger().debug({
        month: monthMoment.format('YYYY-MM'),
        success: result.success,
        accountCount: result.accounts?.length || 0,
        totalTransactions: result.accounts?.reduce((sum, acc) => sum + (acc.txns?.length || 0), 0) || 0,
      }, 'Month scraping completed');
      
      return result;
    } else {
      throw new Error(`Scraper for ${user.type} does not support month-specific API`);
    }
  } catch (error) {
    logger().error({
      error: {
        name: error.name,
        message: error.message,
        stack: error.stack?.substring(0, 500),
      },
      month: monthMoment.format('YYYY-MM'),
      companyId: user.type,
      name: user.name,
    }, 'Failed to scrape single month with persistent scraper');
    
    return {
      success: false,
      errorType: 'MONTH_SCRAPE_ERROR',
      errorMessage: error.message,
    };
  }
}
