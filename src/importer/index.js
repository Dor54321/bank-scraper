import hash from 'object-hash';
import config from 'nconf';
import moment from 'moment';
import manipulateTxs from './credit-cards.js';
import {
  createAccount,
  createTx,
  deleteTx,
  getAccounts,
  getAllTxs,
  getConfig,
  searchTxs,
  updateTx,
  upsertConfig,
} from '../firefly.js';
import {
  getFlatUsers,
  getLightResult,
  getSuccessfulScrappedUsers,
  logErrorResult,
  parseScrapResult,
  scrapAccounts,
  scrapAccountsForMonth,
  createPersistentScraper,
  scrapSingleMonthWithScraper,
} from './scrapper.js';
import logger from '../logger.js';
import { getStateWithLastImport, getLastCompletedMonth, updateStateWithCompletedMonth } from './last-import-helper.js';

async function getMappedTransactions(scrapeFormattedTxs) {
  const minimalDate = scrapeFormattedTxs
    .map((x) => moment(x.date))
    .reduce((m, x) => (x.isBefore(m) ? x : m), moment());
  const getTxSince = moment(minimalDate).subtract(1, 'day');
  const since = getTxSince.format('YYYY-MM-DD');
  logger().info({ since }, 'Getting firefly transactions to compare...');
  const workingTxs = await searchTxs({ date_after: since });
  logger()
    .debug({
      numberOfTransactionsFromFirefly: workingTxs.length,
      since,
    }, 'Got transactions from firefly');
  return getExistsTxMap(workingTxs);
}

function getCurrencyCode(x) {
  const currency = x.chargedCurrency || x.originalCurrency;
  if (!currency) {
    return undefined;
  }
  return config.get('currencySymbolMap')[currency] || currency;
}

async function getFireflyState() {
  try {
    const axiosState = await getConfig();
    return JSON.parse(axiosState.data.data.attributes.data);
  } catch (err) {
    if (err?.response?.status === 404) {
      logger()
        .debug('Firefly previous state not found (its ok if its first run), using empty object.');
      return {};
    }
    throw err;
  }
}

async function processMonthIncremental(monthMoment, flatUsers, accountsMaps, state) {
  logger().info(`🔍 Month Processing: Starting ${monthMoment.format('YYYY-MM')}...`);
  
  try {
    // Scrape single month with categories and retry logic
    const scrapResult = await scrapAccountsForMonth(flatUsers, monthMoment);
    logErrorResult(scrapResult, flatUsers);
    
    const accounts = parseScrapResult(scrapResult, flatUsers);
    if (accounts.length === 0 || accounts.every(a => a.txns.length === 0)) {
      logger().info(`✅ Month Processing: ${monthMoment.format('YYYY-MM')} - No transactions found`);
      
      // Update state even for empty months to mark progress
      const updatedState = updateStateWithCompletedMonth(flatUsers, monthMoment, state);
      await upsertConfig(JSON.stringify(updatedState));
      
      return { success: true, month: monthMoment.format('YYYY-MM'), transactionCount: 0, updatedState };
    }

    // Process transactions for Firefly
    const scrapeFormattedTxs = accounts
      .reduce((m, a) => ([...m, ...a.txns
        .map((tx) => ({
          ...tx,
          account: accountsMaps[a.accountNumber],
        }))]), [])
      .filter((x) => x.status === 'completed')
      .filter((x) => x.chargedAmount)
      .map((x) => ({
        type: x.chargedAmount > 0 ? 'deposit' : 'withdrawal',
        date: x.date,
        amount: Math.abs(x.chargedAmount),
        description: x.description,
        notes: x.memo,
        source_id: x.chargedAmount > 0 ? undefined : x.account.id,
        destination_id: x.chargedAmount > 0 ? x.account.id : undefined,
        internal_reference: x.identifier,
        external_id: getExternalId(x),
        currency_code: getCurrencyCode(x),
        process_date: x.processedDate,
        category_name: x.category,
      }));

    if (scrapeFormattedTxs.length === 0) {
      logger().info(`✅ Month Processing: ${monthMoment.format('YYYY-MM')} - No valid transactions after filtering`);
      
      // Update state for completed month
      const updatedState = updateStateWithCompletedMonth(flatUsers, monthMoment, state);
      await upsertConfig(JSON.stringify(updatedState));
      
      return { success: true, month: monthMoment.format('YYYY-MM'), transactionCount: 0, updatedState };
    }

    // Process transactions through manipulation
    const preparedFireTxs = await manipulateTxs(scrapeFormattedTxs, accountsMaps);
    const currentTxMap = await getMappedTransactions(scrapeFormattedTxs);

    // Create new transactions
    const toCreate = preparedFireTxs.filter((x) => !currentTxMap[x.external_id]);
    if (toCreate.length > 0) {
      logger().info({ count: toCreate.length, month: monthMoment.format('YYYY-MM') }, 'Creating month transactions in Firefly...');
      await toCreate.reduce((p, x, i) => p
        .then(() => innerCreateTx(x, i + 1)), Promise.resolve());
    }

    // Update transaction types
    const toTypeUpdate = preparedFireTxs
      .filter((x) => currentTxMap[x.external_id] && currentTxMap[x.external_id].type !== x.type);
    if (toTypeUpdate.length > 0) {
      logger().info({ count: toTypeUpdate.length, month: monthMoment.format('YYYY-MM') }, 'Updating month transaction types in Firefly...');
      await toTypeUpdate.reduce((p, x, i) => p
        .then(() => innerUpdateTx(currentTxMap[x.external_id], x, i + 1)), Promise.resolve());
    }

    // Update state with completed month
    const updatedState = updateStateWithCompletedMonth(flatUsers, monthMoment, state);
    await upsertConfig(JSON.stringify(updatedState));

    const totalTransactions = toCreate.length + toTypeUpdate.length;
    logger().info(`✅ Month Processing: ${monthMoment.format('YYYY-MM')} completed - ${totalTransactions} transactions processed`);

    return { success: true, month: monthMoment.format('YYYY-MM'), transactionCount: totalTransactions, updatedState };
  } catch (err) {
    logger().error({
      error: err,
      message: err?.response?.data?.message,
      month: monthMoment.format('YYYY-MM'),
    }, `❌ Month Processing: Failed to process ${monthMoment.format('YYYY-MM')}`);
    
    return { success: false, month: monthMoment.format('YYYY-MM'), error: err };
  }
}

async function processMonthWithPersistentScraper(monthMoment, scraper, user, accountsMaps, state) {
  logger().info(`🔍 Month Processing: Starting ${monthMoment.format('YYYY-MM')} with persistent scraper...`);
  
  try {
    // Scrape single month using the persistent scraper
    const scrapResult = await scrapSingleMonthWithScraper(scraper, monthMoment, user);
    
    if (!scrapResult.success) {
      logger().error({
        month: monthMoment.format('YYYY-MM'),
        errorType: scrapResult.errorType,
        errorMessage: scrapResult.errorMessage,
      }, 'Month scraping failed');
      return { success: false, month: monthMoment.format('YYYY-MM'), error: scrapResult };
    }
    
    // Convert to consistent format for processing
    const scrapResultArray = [scrapResult]; // Wrap single result in array for parseScrapResult
    const flatUsersArray = [user]; // Single user array for parseScrapResult
    
    logErrorResult(scrapResultArray, flatUsersArray);
    
    const accounts = parseScrapResult(scrapResultArray, flatUsersArray);
    if (accounts.length === 0 || accounts.every(a => a.txns.length === 0)) {
      logger().info(`✅ Month Processing: ${monthMoment.format('YYYY-MM')} - No transactions found`);
      
      // Update state even for empty months to mark progress
      const updatedState = updateStateWithCompletedMonth([user], monthMoment, state);
      await upsertConfig(JSON.stringify(updatedState));
      
      return { success: true, month: monthMoment.format('YYYY-MM'), transactionCount: 0, updatedState };
    }

    // Process transactions for Firefly
    const scrapeFormattedTxs = accounts
      .reduce((m, a) => ([...m, ...a.txns
        .map((tx) => ({
          ...tx,
          account: accountsMaps[a.accountNumber],
        }))]), [])
      .filter((x) => x.status === 'completed')
      .filter((x) => x.chargedAmount)
      .map((x) => ({
        type: x.chargedAmount > 0 ? 'deposit' : 'withdrawal',
        date: x.date,
        amount: Math.abs(x.chargedAmount),
        description: x.description,
        notes: x.memo,
        source_id: x.chargedAmount > 0 ? undefined : x.account.id,
        destination_id: x.chargedAmount > 0 ? x.account.id : undefined,
        internal_reference: x.identifier,
        external_id: getExternalId(x),
        currency_code: getCurrencyCode(x),
        process_date: x.processedDate,
        category_name: x.category,
      }));

    if (scrapeFormattedTxs.length === 0) {
      logger().info(`✅ Month Processing: ${monthMoment.format('YYYY-MM')} - No valid transactions after filtering`);
      
      // Update state for completed month
      const updatedState = updateStateWithCompletedMonth([user], monthMoment, state);
      await upsertConfig(JSON.stringify(updatedState));
      
      return { success: true, month: monthMoment.format('YYYY-MM'), transactionCount: 0, updatedState };
    }

    // Process transactions through manipulation
    const preparedFireTxs = await manipulateTxs(scrapeFormattedTxs, accountsMaps);
    const currentTxMap = await getMappedTransactions(scrapeFormattedTxs);

    // Create new transactions
    const toCreate = preparedFireTxs.filter((x) => !currentTxMap[x.external_id]);
    if (toCreate.length > 0) {
      logger().info({ count: toCreate.length, month: monthMoment.format('YYYY-MM') }, 'Creating month transactions in Firefly...');
      await toCreate.reduce((p, x, i) => p
        .then(() => innerCreateTx(x, i + 1)), Promise.resolve());
    }

    // Update transaction types
    const toTypeUpdate = preparedFireTxs
      .filter((x) => currentTxMap[x.external_id] && currentTxMap[x.external_id].type !== x.type);
    if (toTypeUpdate.length > 0) {
      logger().info({ count: toTypeUpdate.length, month: monthMoment.format('YYYY-MM') }, 'Updating month transaction types in Firefly...');
      await toTypeUpdate.reduce((p, x, i) => p
        .then(() => innerUpdateTx(currentTxMap[x.external_id], x, i + 1)), Promise.resolve());
    }

    // Update state with completed month
    const updatedState = updateStateWithCompletedMonth([user], monthMoment, state);
    await upsertConfig(JSON.stringify(updatedState));

    const totalTransactions = toCreate.length + toTypeUpdate.length;
    logger().info(`✅ Month Processing: ${monthMoment.format('YYYY-MM')} completed - ${totalTransactions} transactions processed`);

    return { success: true, month: monthMoment.format('YYYY-MM'), transactionCount: totalTransactions, updatedState };
  } catch (err) {
    logger().error({
      error: err,
      message: err?.response?.data?.message,
      month: monthMoment.format('YYYY-MM'),
    }, `❌ Month Processing: Failed to process ${monthMoment.format('YYYY-MM')}`);
    
    return { success: false, month: monthMoment.format('YYYY-MM'), error: err };
  }
}

async function retryMonthWithExponentialBackoff(
  operation,
  operationName,
  maxRetries = 5,
) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const isAutomationError = error instanceof Error && 
        (error.message.includes('Automation detected') || 
         error.message.includes('MONTH_SCRAPE_ERROR') ||
         error.message.includes('Bot detection'));

      if (attempt < maxRetries) {
        // Exponential backoff: 30s, 60s, 120s, 240s, 480s (capped at 8 minutes)
        const baseDelay = 30000; // 30 seconds
        const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), 480000);
        const jitter = delay * 0.2 * (Math.random() - 0.5); // ±20% randomization
        const actualDelay = Math.max(delay + jitter, 1000); // Minimum 1 second

        logger().warn({
          attempt,
          maxRetries,
          delaySeconds: Math.round(actualDelay / 1000),
          isAutomationError,
          operationName,
        }, `⚠️ Retry: ${operationName} failed (attempt ${attempt}/${maxRetries}) - Retrying in ${Math.round(actualDelay / 1000)}s...`);
        
        await new Promise(resolve => setTimeout(resolve, actualDelay));
      } else {
        logger().error({
          attempt,
          maxRetries,
          isAutomationError,
          error: {
            message: error instanceof Error ? error.message : String(error),
            name: error instanceof Error ? error.name : 'Unknown',
          },
          operationName,
        }, `❌ Retry: ${operationName} failed after ${maxRetries} attempts. ${isAutomationError ? 'Bot detection persisted.' : 'Final error: ' + (error instanceof Error ? error.message : String(error))}`);
        
        throw error;
      }
    }
  }

  // This should never be reached, but JavaScript needs it
  throw new Error(`Retry logic error for ${operationName}`);
}

export default async function doImport(options) {
  const { skipEdit } = options;
  const { onlyAccounts } = options;
  const { cleanup } = options;
  const { since } = options;
  const { futureMonthsToScrape } = options;

  if (cleanup) {
    await drop();
  }

  logger().info('Getting state from firefly...');
  const state = await getFireflyState();
  const lastImportState = state.lastImport;

  logger().info('Getting flat users for processing...');
  const flatUsers = getFlatUsers(onlyAccounts, lastImportState, since);

  // Check if this is historical scraping mode
  const isHistoricalMode = process.env.HISTORICAL_SCRAPING === 'true';
  
  if (isHistoricalMode) {
    logger().info('🔍 Historical Mode: Starting month-by-month processing with incremental submission...');
    return await doHistoricalImport(flatUsers, futureMonthsToScrape, state, skipEdit);
  } else {
    logger().info('📅 Standard Mode: Processing all months in batch...');
    return await doStandardImport(flatUsers, futureMonthsToScrape, state, skipEdit);
  }
}

async function doHistoricalImport(flatUsers, futureMonthsToScrape, initialState, skipEdit) {
  logger().info('Getting or creating accounts for historical import...');
  
  // Filter to only credit card scrapers that support month-by-month processing with categories
  const supportedTypes = ['isracard', 'amex'];
  const creditCardUsers = flatUsers.filter(user => supportedTypes.includes(user.type));
  
  if (creditCardUsers.length === 0) {
    throw new Error(`Historical scraping requires credit card accounts (${supportedTypes.join(', ')}). Found: ${flatUsers.map(u => u.type).join(', ')}`);
  }
  
  logger().info(`🔍 Historical Mode: Processing ${creditCardUsers.length} credit card accounts: ${creditCardUsers.map(u => `${u.type}${u.name ? ` (${u.name})` : ''}`).join(', ')}`);
  logger().info(`🔍 Historical Mode: Skipping ${flatUsers.length - creditCardUsers.length} bank accounts (not supported in historical mode)`);
  
  // Use the first credit card to establish accounts, then process month-by-month
  const firstUser = creditCardUsers[0];
  const startMoment = firstUser.scrapFrom;
  const currentMonth = moment().startOf('month');
  
  // Create persistent scraper for the first user (will be reused for all months)
  logger().info('🔍 Historical Mode: Creating persistent scraper...');
  let scraper = null;
  
  try {
    scraper = await createPersistentScraper(firstUser, 0);
  } catch (error) {
    logger().error({
      error,
      companyId: firstUser.type,
      name: firstUser.name,
    }, 'Failed to create persistent scraper');
    throw error;
  }

  // Create accounts using a single month sample with persistent scraper
  logger().info('🔍 Historical Mode: Getting sample accounts...');
  const sampleScrapResult = await scrapSingleMonthWithScraper(scraper, startMoment, firstUser);
  if (!sampleScrapResult.success) {
    throw new Error(`Failed to get sample accounts: ${sampleScrapResult.errorMessage}`);
  }
  
  const sampleAccounts = parseScrapResult([sampleScrapResult], [firstUser]);
  const accountsMaps = await createAndMapAccounts(sampleAccounts);
  
  logger().info('🔍 Historical Mode: Starting month-by-month processing with persistent scraper...');
  
  let state = initialState;
  let totalProcessed = 0;
  let monthsProcessed = 0;
  let monthsSkipped = 0;

  // Generate all months to process
  const lastMonth = futureMonthsToScrape > 0 ? 
    currentMonth.clone().add(futureMonthsToScrape, 'month') : 
    currentMonth;

  const allMonths = [];
  let monthIterator = startMoment.clone().startOf('month');
  while (monthIterator.isSameOrBefore(lastMonth)) {
    allMonths.push(monthIterator.clone());
    monthIterator.add(1, 'month');
  }

  logger().info(`🔍 Historical Mode: Processing ${allMonths.length} months from ${allMonths[0].format('YYYY-MM')} to ${allMonths[allMonths.length - 1].format('YYYY-MM')}`);

  // Check for resume point
  const lastCompletedMonth = getLastCompletedMonth(firstUser, state);
  let startIndex = 0;
  
  if (lastCompletedMonth) {
    startIndex = allMonths.findIndex(m => m.isAfter(lastCompletedMonth));
    if (startIndex > 0) {
      logger().info(`🔍 Resume: Continuing from ${allMonths[startIndex].format('YYYY-MM')} (last completed: ${lastCompletedMonth.format('YYYY-MM')})`);
      monthsSkipped = startIndex;
    }
  }

  try {
    // Process each month using the persistent scraper with retry logic
    for (let i = startIndex; i < allMonths.length; i++) {
      const monthMoment = allMonths[i];
      
      try {
        // Use retry logic for each month processing
        const result = await retryMonthWithExponentialBackoff(
          () => processMonthWithPersistentScraper(monthMoment, scraper, firstUser, accountsMaps, state),
          `Month ${monthMoment.format('YYYY-MM')} processing`,
          5, // Max 5 retries
        );
        
        if (result.success) {
          state = result.updatedState;
          totalProcessed += result.transactionCount;
          monthsProcessed++;
          
          logger().info(`✅ Progress: ${monthsProcessed}/${allMonths.length - monthsSkipped} months completed, ${totalProcessed} transactions total`);
        } else {
          logger().error(`❌ Month ${monthMoment.format('YYYY-MM')} failed after all retry attempts, continuing with next month...`);
        }
        
        // No inter-month delay needed - retry logic handles delays when there are failures
        
      } catch (error) {
        logger().error({
          error,
          month: monthMoment.format('YYYY-MM'),
        }, `❌ Critical error processing month ${monthMoment.format('YYYY-MM')} after all retries, stopping historical import`);
        break;
      }
    }
  } finally {
    // Clean up the persistent scraper
    if (scraper) {
      try {
        logger().info('🔍 Historical Mode: Cleaning up persistent scraper...');
        await scraper.terminate();
      } catch (cleanupError) {
        logger().warn({
          error: cleanupError,
        }, 'Warning: Failed to cleanly terminate persistent scraper');
      }
    }
  }

  logger().info(`🎉 Historical Import Complete: ${monthsProcessed} months processed, ${monthsSkipped} months skipped, ${totalProcessed} total transactions`);
}

async function doStandardImport(flatUsers, futureMonthsToScrape, state, skipEdit) {
  logger().info('Getting scrap data...');
  const scrapResult = await scrapAccounts(flatUsers, { futureMonthsToScrape });
  logErrorResult(scrapResult, flatUsers);
  if (logger().level === 'debug') {
    logger()
      .debug({ results: getLightResult(scrapResult) }, 'Scrap result');
  }
  const accounts = parseScrapResult(scrapResult, flatUsers);

  logger().info('Getting or creating accounts...');
  const accountsMaps = await createAndMapAccounts(accounts);

  const scrapeFormattedTxs = accounts
    .reduce((m, a) => ([...m, ...a.txns
      .map((tx) => ({
        ...tx,
        account: accountsMaps[a.accountNumber],
      }))]), [])
    .filter((x) => x.status === 'completed')
    .filter((x) => x.chargedAmount)
    .map((x) => ({
      type: x.chargedAmount > 0 ? 'deposit' : 'withdrawal',
      date: x.date,
      amount: Math.abs(x.chargedAmount),
      description: x.description,
      notes: x.memo,
      source_id: x.chargedAmount > 0 ? undefined : x.account.id,
      destination_id: x.chargedAmount > 0 ? x.account.id : undefined,
      internal_reference: x.identifier,
      external_id: getExternalId(x),
      currency_code: getCurrencyCode(x),
      process_date: x.processedDate,
      category_name: x.category,
    }));

  logger().info('Manipulating...');
  const preparedFireTxs = await manipulateTxs(scrapeFormattedTxs, accountsMaps);
  const currentTxMap = await getMappedTransactions(scrapeFormattedTxs);

  const toCreate = preparedFireTxs.filter((x) => !currentTxMap[x.external_id]);
  const insertDebugData = logger().level === 'debug' ? { toCreate } : {};
  logger()
    .info({ count: toCreate.length, ...insertDebugData }, 'Creating transactions to firefly...');
  await toCreate.reduce((p, x, i) => p
    .then(() => innerCreateTx(x, i + 1)), Promise.resolve());

  const toTypeUpdate = preparedFireTxs
    .filter((x) => currentTxMap[x.external_id] && currentTxMap[x.external_id].type !== x.type);
  const updateDebugData = logger().level === 'debug' ? { toTypeUpdate } : {};
  logger()
    .info({ count: toTypeUpdate.length, ...updateDebugData }, 'Updating transactions types to firefly...');
  await toTypeUpdate.reduce((p, x, i) => p
    .then(() => innerUpdateTx(currentTxMap[x.external_id], x, i + 1)), Promise.resolve());

  if (!skipEdit) {
    const toUpdate = preparedFireTxs
      .filter((x) => currentTxMap[x.external_id] && currentTxMap[x.external_id].type === x.type);
    logger().info({ count: toUpdate.length }, 'Updating transactions to firefly...');
    await toUpdate.reduce((p, x, i) => p
      .then(() => innerUpdateTx(currentTxMap[x.external_id], x, i + 1)), Promise.resolve());
  }

  const accountsBalance = await getFireflyAccountsBalance();
  logBalanceOutOfSync(accountsBalance, accounts);

  logger().info('Updating last import...');
  const scrappedUsers = getSuccessfulScrappedUsers(scrapResult, flatUsers);
  const updatedState = getStateWithLastImport(scrappedUsers, state);
  await upsertConfig(JSON.stringify(updatedState));

  logger().info('Done.');
}

function getExistsTxMap(fireflyData) {
  return fireflyData
    .map((x) => ({
      type: x.attributes.transactions[0].type,
      ext_id: x.attributes.transactions[0].external_id,
      id: x.id,
    }))
    .reduce((m, {
      id,
      ext_id: extId,
      type,
    }) => ({
      ...m,
      [extId]: {
        id,
        type,
      },
    }), {});
}

function calcMonthlyPaymentDate(account) {
  const sumMap = account.txns
    .map((x) => moment(x.processedDate).date())
    .reduce((m, x) => ({
      ...m,
      [x]: (m[x] || 0) + 1,
    }), {});

  const topDate = Object.keys(sumMap).reduce((m, x) => (m && sumMap[m] > sumMap[x] ? m : x), 0);

  return moment().set('date', topDate).format('YYYY-MM-DD');
}

async function getFireflyAccountsBalance() {
  const rawAccounts = await getAccounts();
  return rawAccounts.data.data
    .map((x) => ({
      accountNumber: x.attributes.account_number,
      balance: parseFloat(x.attributes.current_balance),
    }));
}

function logBalanceOutOfSync(fireflyAccounts, scrapeAccounts) {
  const fireflyAccountsBalanceMap = fireflyAccounts
    .reduce((m, x) => ({
      ...m,
      [x.accountNumber]: x.balance,
    }), {});
  scrapeAccounts
    .map((x) => ({
      accountNumber: x.accountNumber,
      scrapeBalance: x.balance,
      fireflyBalance: fireflyAccountsBalanceMap[x.accountNumber],
    }))
    .filter((x) => x.scrapeBalance && x.scrapeBalance !== x.fireflyBalance)
    .forEach((x) => logger().warn(x, 'Non synced balance'));
}

async function createAndMapAccounts(scrapperAccounts) {
  const map = scrapperAccounts.reduce((m, x) => ({
    ...m,
    [x.accountNumber]: x,
  }), {});

  const rawAccounts = await getAccounts();
  const accountsMap = rawAccounts.data.data
    .filter((x) => x.attributes.account_number && map[x.attributes.account_number])
    .map((x) => ({
      id: x.id,
      accountNumber: x.attributes.account_number,
    }))
    .reduce((m, x) => ({
      ...m,
      [x.accountNumber]: {
        ...map[x.accountNumber].accountDetails,
        id: x.id,
      },
    }), {});
  const missedAccounts = scrapperAccounts
    .map((x) => x.accountNumber)
    .filter((x) => !accountsMap[x]);

  if (missedAccounts.length === 0) {
    return accountsMap;
  }

  logger().info({ missedAccounts }, 'Accounts are missing from Firefly, creating them...');

  const results = await missedAccounts
    .reduce((m, a) => m.then(async (x) => [...x, await createAccount({
      name: a,
      account_number: a,
      type: 'asset',
      account_role: map[a].accountDetails.kind === 'bank' ? 'defaultAsset' : 'ccAsset',
      ...(map[a].accountDetails.kind !== 'bank' ? {
        credit_card_type: 'monthlyFull',
        monthly_payment_date: calcMonthlyPaymentDate(map[a]),
      } : {}),
    })]), Promise.resolve([]));

  return results.reduce((m, x) => ({
    ...m,
    [x.data.data.attributes.account_number]: {
      ...map[x.data.data.attributes.account_number].accountDetails,
      id: x.data.data.id,
    },
  }), accountsMap);
}

async function drop() {
  logger().info('Getting data for drop');
  const fireflyData = await getAllTxs();
  const toDrop = fireflyData
    .map((x) => ({ id: x.id, ...x.attributes.transactions[0] }));

  logger().info({
    count: toDrop.length,
    total: fireflyData.length,
  }, 'Dropping transactions');

  let count = 1;
  await toDrop.reduce((p, tx) => p.then(async () => {
    await deleteTx(tx.id);
    count += 1;
    if (count % 50 === 0) {
      logger().info({ currentAmount: count }, 'Transactions deleted');
    }
  }, Promise.resolve()));
}

async function innerCreateTx(tx, count) {
  try {
    await createTx([tx]);
    if (count % 50 === 0) {
      logger().info({ currentAmount: count }, 'Transactions created.');
    }
  } catch (e) {
    logger()
      .error({
        message: e?.response?.data?.message,
        error: e,
        tx,
      }, 'Error creating transaction');
  }
}

async function innerUpdateTx({
  id,
  type,
}, tx, count) {
  try {
    logger().debug({
      transactionId: id,
      existingType: type,
      newType: tx.type,
      willDelete: type !== tx.type,
      externalId: tx.external_id,
    }, 'Processing transaction update');

    if (type !== tx.type) {
      logger().debug({ transactionId: id }, 'Deleting transaction due to type change');
      await deleteTx(id);
      logger().debug({ externalId: tx.external_id }, 'Creating replacement transaction');
      await createTx([tx]);
    } else {
      logger().debug({ transactionId: id }, 'Updating existing transaction');
      await updateTx(id, [tx]);
    }
    if (count % 50 === 0) {
      logger().info({ currentAmount: count }, 'Transactions updated.');
    }
  } catch (e) {
    if (e?.response?.status === 404) {
      logger().warn({
        transactionId: id,
        externalId: tx.external_id,
        action: 'Transaction not found, creating new one instead',
      }, 'Transaction 404 - creating replacement');

      try {
        await createTx([tx]);
        logger().info({ externalId: tx.external_id }, 'Successfully created replacement transaction');
      } catch (createError) {
        logger().error({
          message: createError?.response?.data?.message,
          error: createError,
          tx,
        }, 'Failed to create replacement transaction');
      }
    } else {
      logger()
        .error({
          transactionId: id,
          status: e?.response?.status,
          message: e?.response?.data?.message,
          error: e,
          tx,
        }, 'Error updating transaction');
    }
  }
}

const getters = {
  hash: (x) => hash(omitFields(x)),
  identifier: (x) => x.identifier,
};

function omitFields(tx) {
  const {
    account,
    category,
    ...rest
  } = tx;
  return rest;
}

function getExternalId(tx) {
  const identifyMethod = config.get('identifyMethod')[tx.account.type] || 'identifier';
  const getter = getters[identifyMethod] || getters.identifier;
  return getter(tx);
}
