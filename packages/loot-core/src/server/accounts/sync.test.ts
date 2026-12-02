// @ts-strict-ignore
import * as asyncStorage from '#platform/server/asyncStorage';
import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import { post } from '#server/post';
import { getServer } from '#server/server-config';
import { setSyncingMode } from '#server/sync';
import { handlers } from '#server/tests/mockSyncServer';
import { insertRule, loadRules } from '#server/transactions/transaction-rules';
import * as monthUtils from '#shared/months';
import type { SyncedPrefs } from '#types/prefs';

import { app as accountsApp } from './app';
import {
  addTransactions,
  reconcileTransactions,
  simpleFinBatchSync,
} from './sync';

vi.mock('#shared/months', async () => ({
  ...(await vi.importActual('#shared/months')),
  currentDay: vi.fn(),
  currentMonth: vi.fn(),
}));

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(monthUtils.currentDay).mockReturnValue('2017-10-15');
  vi.mocked(monthUtils.currentMonth).mockReturnValue('2017-10');
  await global.emptyDatabase()();
  await loadMappings();
  await loadRules();
});

function getAllTransactions() {
  return db.all<
    db.DbViewTransactionInternal & { payee_name: db.DbPayee['name'] }
  >(
    `SELECT t.*, p.name as payee_name
       FROM v_transactions_internal t
       LEFT JOIN payees p ON p.id = t.payee
       ORDER BY date DESC, amount DESC, id
     `,
  );
}

async function prepareDatabase() {
  await db.insertCategoryGroup({ id: 'group1', name: 'group1', is_income: 1 });
  await db.insertCategory({
    name: 'income',
    cat_group: 'group1',
    is_income: 1,
  });

  const { accounts } = await post(getServer().GOCARDLESS_SERVER + '/accounts', {
    client_id: '',
    group_id: '',
    item_id: '1',
  });
  const acct = accounts[0];

  const id = await db.insertAccount({
    id: 'one',
    account_id: acct.account_id,
    name: acct.official_name,
    balance_current: acct.balances.current,
  });
  await db.insertPayee({
    id: 'transfer-' + id,
    name: '',
    transfer_acct: id,
  });

  return { id, account_id: acct.account_id };
}

async function getAllPayees() {
  return (await db.getPayees()).filter(p => p.transfer_acct == null);
}

describe('Account sync', () => {
  test('reconcile creates payees correctly', async () => {
    const { id } = await prepareDatabase();

    let payees = await getAllPayees();
    expect(payees.length).toBe(0);

    await reconcileTransactions(id, [
      { date: '2020-01-02', payee_name: 'bakkerij', amount: 4133 },
      { date: '2020-01-03', payee_name: 'kroger', amount: 5000 },
    ]);

    payees = await getAllPayees();
    expect(payees.length).toBe(2);

    const transactions = await getAllTransactions();
    expect(transactions.length).toBe(2);
    expect(transactions.find(t => t.amount === 4133).payee).toBe(
      payees.find(p => p.name === 'Bakkerij').id,
    );
    expect(transactions.find(t => t.amount === 5000).payee).toBe(
      payees.find(p => p.name === 'Kroger').id,
    );
  });

  test('reconcile handles transactions with undefined fields', async () => {
    const { id: acctId } = await prepareDatabase();

    await db.insertTransaction({
      id: 'one',
      account: acctId,
      amount: 2948,
      date: '2020-01-01',
    });

    await reconcileTransactions(acctId, [
      { date: '2020-01-02' },
      { date: '2020-01-01', amount: 2948 },
    ]);

    const transactions = await getAllTransactions();
    expect(transactions.length).toBe(2);
    expect(transactions).toMatchSnapshot();

    // No payees should be created
    const payees = await getAllPayees();
    expect(payees.length).toBe(0);

    // Make _at least_ the date is required
    await expect(reconcileTransactions(acctId, [{}])).rejects.toThrow(
      /`date` is required/,
    );
  });

  test('reconcile doesnt rematch deleted transactions if reimport disabled', async () => {
    const { id: acctId } = await prepareDatabase();
    const reimportKey =
      `sync-reimport-deleted-${acctId}` satisfies keyof SyncedPrefs;
    await db.update('preferences', { id: reimportKey, value: 'false' });

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid' },
    ]);

    const transactions1 = await getAllTransactions();
    expect(transactions1.length).toBe(1);

    await db.deleteTransaction(transactions1[0]);

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid' },
    ]);
    const transactions2 = await getAllTransactions();
    expect(transactions2.length).toBe(1);
    expect(transactions2).toMatchSnapshot();
  });

  test('reconcile does rematch deleted transactions by default', async () => {
    const { id: acctId } = await prepareDatabase();

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid' },
    ]);

    const transactions1 = await getAllTransactions();
    expect(transactions1.length).toBe(1);

    await db.deleteTransaction(transactions1[0]);

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid' },
    ]);
    const transactions2 = await getAllTransactions();
    expect(transactions2.length).toBe(2);
    expect(transactions2).toMatchSnapshot();
  });

  test('reconcile doesnt rematch deleted transactions with reimportDeleted override false', async () => {
    const { id: acctId } = await prepareDatabase();

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid-override' },
    ]);

    const transactions1 = await getAllTransactions();
    expect(transactions1.length).toBe(1);

    await db.deleteTransaction(transactions1[0]);

    await reconcileTransactions(
      acctId,
      [{ date: '2020-01-01', imported_id: 'finid-override' }],
      false,
      true,
      false,
      true,
      false,
      false,
    );
    const transactions2 = await getAllTransactions();
    expect(transactions2.length).toBe(1);
  });

  test('reconcile does rematch deleted transactions with reimportDeleted override true', async () => {
    const { id: acctId } = await prepareDatabase();

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid-override2' },
    ]);

    const transactions1 = await getAllTransactions();
    expect(transactions1.length).toBe(1);

    await db.deleteTransaction(transactions1[0]);

    await reconcileTransactions(
      acctId,
      [{ date: '2020-01-01', imported_id: 'finid-override2' }],
      false,
      true,
      false,
      true,
      false,
      true,
    );
    const transactions2 = await getAllTransactions();
    expect(transactions2.length).toBe(2);
  });

  test('reimportDeleted override takes precedence over stored preference', async () => {
    const { id: acctId } = await prepareDatabase();
    const reimportKey =
      `sync-reimport-deleted-${acctId}` satisfies keyof SyncedPrefs;
    // Preference says reimport (true), but override says don't (false)
    await db.update('preferences', { id: reimportKey, value: 'true' });

    await reconcileTransactions(acctId, [
      { date: '2020-01-01', imported_id: 'finid-precedence' },
    ]);

    const transactions1 = await getAllTransactions();
    expect(transactions1.length).toBe(1);

    await db.deleteTransaction(transactions1[0]);

    await reconcileTransactions(
      acctId,
      [{ date: '2020-01-01', imported_id: 'finid-precedence' }],
      false,
      true,
      false,
      true,
      false,
      false,
    );
    const transactions2 = await getAllTransactions();
    expect(transactions2.length).toBe(1);
  });

  test('reconcile run rules with inferred payee', async () => {
    const { id: acctId } = await prepareDatabase();
    await db.insertCategoryGroup({
      id: 'group2',
      name: 'group2',
    });
    const catId = await db.insertCategory({
      name: 'Food',
      cat_group: 'group2',
    });

    const payeeId = await db.insertPayee({ name: 'bakkerij' });

    await insertRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ op: 'is', field: 'payee', value: payeeId }],
      actions: [{ op: 'set', field: 'category', value: catId }],
    });

    await reconcileTransactions(acctId, [
      { date: '2020-01-02', payee_name: 'Bakkerij', amount: 4133 },
    ]);

    const transactions = await getAllTransactions();
    // Even though the payee was inferred from the string name (no
    // renaming rules ran), it should match the above rule and set the
    // category
    expect(transactions.length).toBe(1);
    expect(transactions[0].payee).toBe(payeeId);
    expect(transactions[0].category).toBe(catId);

    // It also should not have created a payee
    const payees = await getAllPayees();
    expect(payees.length).toBe(1);
    expect(payees[0].id).toBe(payeeId);
  });

  test('reconcile avoids creating blank payees', async () => {
    const { id: acctId } = await prepareDatabase();

    await reconcileTransactions(acctId, [
      { date: '2020-01-02', payee_name: '     ', amount: 4133 },
    ]);

    const transactions = await getAllTransactions();
    // Even though the payee was inferred from the string name (no
    // renaming rules ran), it should match the above rule and set the
    // category
    expect(transactions.length).toBe(1);
    expect(transactions[0].payee).toBe(null);
    expect(transactions[0].amount).toBe(4133);
    expect(transactions[0].date).toBe(20200102);

    // It also should not have created a payee
    const payees = await getAllPayees();
    expect(payees.length).toBe(0);
  });

  test('reconcile run rules dont create unnecessary payees', async () => {
    const { id: acctId } = await prepareDatabase();

    const payeeId = await db.insertPayee({ name: 'bakkerij-renamed' });

    await insertRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ op: 'is', field: 'imported_payee', value: 'Bakkerij' }],
      actions: [{ op: 'set', field: 'payee', value: payeeId }],
    });

    await reconcileTransactions(acctId, [
      { date: '2020-01-02', payee_name: 'bakkerij', amount: 4133 },
    ]);

    const payees = await getAllPayees();
    expect(payees.length).toBe(1);
    expect(payees[0].id).toBe(payeeId);

    const transactions = await getAllTransactions();
    expect(transactions.length).toBe(1);
    expect(transactions[0].payee).toBe(payeeId);
  });

  const testMapped = version => {
    test(`reconcile matches unmapped and mapped payees (${version})`, async () => {
      const { id: acctId } = await prepareDatabase();

      if (version === 'v1') {
        // This is quite complicated, but important to test. If a payee is
        // merged with another, a rule sets the payee of a transaction to
        // the updated one, make sure it still matches an existing
        // transaction that points to the old merged payee
      } else if (version === 'v2') {
        // This is similar to v1, but inverted: make sure that
        // if a rule sets the payee to an *old* payee, that it still
        // matches to a transaction with the new payee that it was merged
        // to
      }

      const payeeId1 = await db.insertPayee({ name: 'bakkerij2' });
      const payeeId2 = await db.insertPayee({ name: 'bakkerij-renamed' });

      // Insert a rule *before* payees are merged. Not that v2 would
      // fail if we inserted this rule after, because the rule would
      // set to an *old* payee but the matching would take place on a
      // *new* payee. But that's ok - it would fallback to matching
      // amount anyway, so while it loses some fidelity, it's an edge
      // case that we don't need to worry much about because the user
      // shouldn't be able able to create rules for a merged payee.
      // Unless they sync in a rule...
      await insertRule({
        stage: null,
        conditionsOp: 'and',
        conditions: [{ op: 'is', field: 'imported_payee', value: 'Bakkerij' }],
        actions: [{ op: 'set', field: 'payee', value: payeeId2 }],
      });

      if (version === 'v1') {
        await db.mergePayees(payeeId2, [payeeId1]);
      } else if (version === 'v2') {
        await db.mergePayees(payeeId1, [payeeId2]);
      }

      await db.insertTransaction({
        id: 'one',
        account: acctId,
        amount: -2947,
        date: '2017-10-15',
        payee: payeeId1,
      });
      // It will try to match to this one first, make sure it matches
      // the above transaction though
      await db.insertTransaction({
        id: 'two',
        account: acctId,
        amount: -2947,
        date: '2017-10-17',
        payee: null,
      });

      const { updated } = await reconcileTransactions(acctId, [
        {
          date: '2017-10-17',
          payee_name: 'bakkerij',
          amount: -2947,
          imported_id: 'imported1',
        },
      ]);

      const payees = await getAllPayees();
      expect(payees.length).toBe(1);
      expect(payees[0].id).toBe(version === 'v1' ? payeeId2 : payeeId1);

      expect(updated.length).toBe(1);
      expect(updated[0]).toBe('one');

      const transactions = await getAllTransactions();
      expect(transactions.length).toBe(2);
      expect(transactions.find(t => t.id === 'one').imported_id).toBe(
        'imported1',
      );
    });
  };

  testMapped('v1');
  testMapped('v2');

  test('addTransactions simply adds transactions', async () => {
    const { id: acctId } = await prepareDatabase();

    const payeeId = await db.insertPayee({ name: 'bakkerij-renamed' });

    // Make sure it still runs rules
    await insertRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ op: 'is', field: 'imported_payee', value: 'Bakkerij' }],
      actions: [{ op: 'set', field: 'payee', value: payeeId }],
    });

    const transactions = [
      {
        date: '2017-10-17',
        payee_name: 'BAKKerij',
        amount: -2947,
      },
      {
        date: '2017-10-18',
        payee_name: 'bakkERIj2',
        amount: -2947,
      },
      {
        date: '2017-10-19',
        payee_name: 'bakkerij3',
        amount: -2947,
      },
      {
        date: '2017-10-20',
        payee_name: 'BakkeriJ3',
        amount: -2947,
      },
    ];

    const added = await addTransactions(acctId, transactions);
    expect(added.length).toBe(transactions.length);

    const payees = await getAllPayees();
    expect(payees.length).toBe(3);

    const getName = id => payees.find(p => p.id === id).name;

    const allTransactions = await getAllTransactions();
    expect(allTransactions.length).toBe(4);
    expect(allTransactions.map(t => getName(t.payee))).toEqual([
      'bakkerij3',
      'bakkerij3',
      'bakkERIj2',
      'bakkerij-renamed',
    ]);
  });

  test("reconcile does not merge transactions with different 'imported_id' values", async () => {
    const { id } = await prepareDatabase();

    let payees = await getAllPayees();
    expect(payees.length).toBe(0);

    // Add first transaction
    await reconcileTransactions(id, [
      {
        date: '2024-04-05',
        amount: -1239,
        imported_payee: 'Acme Inc.',
        payee_name: 'Acme Inc.',
        imported_id: 'b85cdd57-5a1c-4ca5-bd54-12e5b56fa02c',
        notes: 'TEST TRANSACTION',
        cleared: true,
      },
    ]);

    payees = await getAllPayees();
    expect(payees.length).toBe(1);

    let transactions = await getAllTransactions();
    expect(transactions.length).toBe(1);

    // Add second transaction
    await reconcileTransactions(id, [
      {
        date: '2024-04-06',
        amount: -1239,
        imported_payee: 'Acme Inc.',
        payee_name: 'Acme Inc.',
        imported_id: 'ca1589b2-7bc3-4587-a157-476170b383a7',
        notes: 'TEST TRANSACTION',
        cleared: true,
      },
    ]);

    payees = await getAllPayees();
    expect(payees.length).toBe(1);

    transactions = await getAllTransactions();
    expect(transactions.length).toBe(2);

    expect(
      transactions.find(
        t => t.imported_id === 'b85cdd57-5a1c-4ca5-bd54-12e5b56fa02c',
      ).amount,
    ).toBe(-1239);
    expect(
      transactions.find(
        t => t.imported_id === 'ca1589b2-7bc3-4587-a157-476170b383a7',
      ).amount,
    ).toBe(-1239);
  });

  test(
    'given an imported tx with no imported_id, ' +
      'when using fuzzy search V2, existing transaction has an imported_id, matches amount, and is within 7 days of imported tx, ' +
      'then imported tx should reconcile with existing transaction from fuzzy match',
    async () => {
      const { id } = await prepareDatabase();

      let payees = await getAllPayees();
      expect(payees.length).toBe(0);

      const existingTx = {
        date: '2024-04-05',
        amount: -1239,
        imported_payee: 'Acme Inc.',
        payee_name: 'Acme Inc.',
        imported_id: 'b85cdd57-5a1c-4ca5-bd54-12e5b56fa02c',
        notes: 'TEST TRANSACTION',
        cleared: true,
      };

      // Add transaction to represent existing transaction with imoprted_id
      await reconcileTransactions(id, [existingTx]);

      payees = await getAllPayees();
      expect(payees.length).toBe(1);

      let transactions = await getAllTransactions();
      expect(transactions.length).toBe(1);

      // Import transaction similar to existing but with different date and no imported_id
      await reconcileTransactions(id, [
        {
          ...existingTx,
          date: '2024-04-06',
          imported_id: null,
        },
      ]);

      payees = await getAllPayees();
      expect(payees.length).toBe(1);

      transactions = await getAllTransactions();
      expect(transactions.length).toBe(1);

      expect(transactions[0].amount).toBe(-1239);
    },
  );

  test(
    'given an imported tx has an imported_id, ' +
      'when not using fuzzy search V2, existing transaction has an imported_id, matches amount, and is within 7 days of imported tx, ' +
      'then imported tx should reconcile with existing transaction from fuzzy match',
    async () => {
      const { id } = await prepareDatabase();

      let payees = await getAllPayees();
      expect(payees.length).toBe(0);

      const existingTx = {
        date: '2024-04-05',
        amount: -1239,
        imported_payee: 'Acme Inc.',
        payee_name: 'Acme Inc.',
        imported_id: 'b85cdd57-5a1c-4ca5-bd54-12e5b56fa02c',
        notes: 'TEST TRANSACTION',
        cleared: true,
      };

      // Add transaction to represent existing transaction with imoprted_id
      await reconcileTransactions(id, [existingTx]);

      payees = await getAllPayees();
      expect(payees.length).toBe(1);

      let transactions = await getAllTransactions();
      expect(transactions.length).toBe(1);

      // Import transaction similar to existing but with different date and imported_id
      await reconcileTransactions(
        id,
        [
          {
            ...existingTx,
            date: '2024-04-06',
            imported_id: 'something-else-entirely',
          },
        ],
        false,
        false,
      );

      payees = await getAllPayees();
      expect(payees.length).toBe(1);

      transactions = await getAllTransactions();
      expect(transactions.length).toBe(1);

      expect(transactions[0].amount).toBe(-1239);
    },
  );
});

test('a pending transaction that later posts is matched and cleared, not duplicated', async () => {
  const { id } = await prepareDatabase();

  // First sync: the transaction arrives as pending. SimpleFIN assigns a
  // pending-specific id that changes once the transaction posts.
  await reconcileTransactions(id, [
    {
      date: '2024-04-05',
      amount: -1239,
      imported_payee: 'Acme Inc.',
      payee_name: 'Acme Inc.',
      imported_id: 'pending-tx-id',
      notes: 'TEST TRANSACTION',
      cleared: false,
    },
  ]);

  let transactions = await getAllTransactions();
  expect(transactions.length).toBe(1);
  expect(transactions[0].cleared).toBe(0);

  // Second sync: the same transaction is now posted with a new id
  await reconcileTransactions(id, [
    {
      date: '2024-04-06',
      amount: -1239,
      imported_payee: 'Acme Inc.',
      payee_name: 'Acme Inc.',
      imported_id: 'booked-tx-id',
      notes: 'TEST TRANSACTION',
      cleared: true,
    },
  ]);

  transactions = await getAllTransactions();
  expect(transactions.length).toBe(1);
  expect(transactions[0].cleared).toBe(1);
  expect(transactions[0].imported_id).toBe('booked-tx-id');
});

test('a pending transaction with a stable internalTransactionId is matched when it posts', async () => {
  const { id } = await prepareDatabase();

  // Pending download: no visible transaction id yet, but the provider
  // supplies a stable internal id
  await reconcileTransactions(
    id,
    [
      {
        account: id,
        booked: false,
        date: '2024-04-05',
        amount: -12.39,
        payeeName: 'Acme Inc.',
        transactionId: null,
        internalTransactionId: 'internal-tx-1',
      },
    ],
    true,
  );

  let transactions = await getAllTransactions();
  expect(transactions.length).toBe(1);
  expect(transactions[0].cleared).toBe(0);
  expect(transactions[0].imported_id).toBe(`${id}-internal-tx-1`);

  // Booked download: still no visible id, but the internal id matches so
  // the pending row is found directly and flipped to cleared
  await reconcileTransactions(
    id,
    [
      {
        account: id,
        booked: true,
        date: '2024-04-06',
        amount: -12.39,
        payeeName: 'Acme Inc.',
        transactionId: null,
        internalTransactionId: 'internal-tx-1',
      },
    ],
    true,
  );

  transactions = await getAllTransactions();
  expect(transactions.length).toBe(1);
  expect(transactions[0].cleared).toBe(1);
});

describe('SimpleFin batch sync', () => {
  function mockSimpleFinTransactions(response) {
    vi.mocked(asyncStorage.getItem).mockResolvedValue('test-token');
    handlers['/simplefin/transactions'] = () => response;
  }

  afterEach(() => {
    delete handlers['/simplefin/transactions'];
  });

  test('does not emit transaction CRDT messages when provider category appears later', async () => {
    const providerAccountId = 'sf-account-1';
    const acctId = await db.insertAccount({
      id: 'acct-1',
      account_id: providerAccountId,
      name: 'Account 1',
      account_sync_source: 'simpleFin',
    });

    const syncTransaction = category => {
      mockSimpleFinTransactions({
        [providerAccountId]: {
          transactions: {
            all: [
              {
                booked: true,
                ...(category ? { category } : {}),
                date: '2017-10-02',
                payeeName: 'Coffee Shop',
                transactionAmount: {
                  amount: '-12.34',
                },
                transactionId: 'provider-tx-1',
              },
            ],
            booked: [],
            pending: [],
          },
          balances: [],
          startingBalance: 0,
        },
        errors: {},
      });

      return accountsApp.handlers['simplefin-batch-sync']({ ids: [acctId] });
    };

    setSyncingMode('offline');
    try {
      const firstResult = await syncTransaction(null);
      expect(firstResult[0].res.errors).toHaveLength(0);
      expect(firstResult[0].res.newTransactions).toHaveLength(2);

      const { count: crdtMessageCount } = await db.first<{ count: number }>(
        'SELECT COUNT(*) as count FROM messages_crdt',
      );
      expect(crdtMessageCount).toBeGreaterThan(0);

      global.stepForwardInTime();
      const secondResult = await syncTransaction('provider-category');
      expect(secondResult[0].res.errors).toHaveLength(0);
      expect(secondResult[0].res.newTransactions).toHaveLength(0);
      expect(secondResult[0].res.matchedTransactions).toHaveLength(0);

      const secondSyncMessages = await db.all<db.DbCrdtMessage>(
        'SELECT * FROM messages_crdt WHERE id > ? ORDER BY id',
        [crdtMessageCount],
      );

      expect(secondSyncMessages).toHaveLength(3);
      expect(secondSyncMessages.map(message => message.dataset)).toEqual([
        'accounts',
        'accounts',
        'accounts',
      ]);
      expect(secondSyncMessages.map(message => message.column).sort()).toEqual([
        'balance_current',
        'bank_sync_status',
        'last_sync',
      ]);
      expect(
        secondSyncMessages.some(message => message.dataset === 'transactions'),
      ).toBe(false);

      const transactions = await getAllTransactions();
      const syncedTransaction = transactions.find(
        transaction => transaction.imported_id === 'provider-tx-1',
      );
      expect(syncedTransaction).toBeDefined();
      expect(syncedTransaction.category).toBeNull();
    } finally {
      setSyncingMode('disabled');
    }
  });

  test('returns ACCOUNT_MISSING error when an account is not in the response', async () => {
    const presentAccountId = 'sf-account-1';
    const missingAccountId = 'sf-account-2';

    // Mock SimpleFin response that only returns data for one of two accounts
    mockSimpleFinTransactions({
      [presentAccountId]: {
        transactions: { all: [], booked: [], pending: [] },
        balances: [],
        startingBalance: 0,
      },
      errors: {},
    });

    // Insert two accounts linked to SimpleFin
    const acct1Id = await db.insertAccount({
      id: 'acct-1',
      account_id: presentAccountId,
      name: 'Account 1',
      account_sync_source: 'simpleFin',
    });
    await db.insertPayee({
      id: 'transfer-' + acct1Id,
      name: '',
      transfer_acct: acct1Id,
    });

    const acct2Id = await db.insertAccount({
      id: 'acct-2',
      account_id: missingAccountId,
      name: 'Account 2',
      account_sync_source: 'simpleFin',
    });
    await db.insertPayee({
      id: 'transfer-' + acct2Id,
      name: '',
      transfer_acct: acct2Id,
    });

    const results = await simpleFinBatchSync([
      { id: 'acct-1', account_id: presentAccountId },
      { id: 'acct-2', account_id: missingAccountId },
    ]);

    // The present account should succeed (no error_code)
    const presentResult = results.find(r => r.accountId === 'acct-1');
    expect(presentResult).toBeDefined();
    expect(presentResult.res.error_code).toBeUndefined();

    // The missing account should have ACCOUNT_MISSING error
    const missingResult = results.find(r => r.accountId === 'acct-2');
    expect(missingResult).toBeDefined();
    expect(missingResult.res.error_code).toBe('ACCOUNT_MISSING');
    expect(missingResult.res.error_type).toBe('ACCOUNT_MISSING');
  });

  test('propagates ACCOUNT_MISSING error from SimpleFin response errors', async () => {
    const presentAccountId = 'sf-account-1';
    const missingAccountId = 'sf-account-2';

    // Mock SimpleFin response with error entry for missing account
    mockSimpleFinTransactions({
      [presentAccountId]: {
        transactions: { all: [], booked: [], pending: [] },
        balances: [],
        startingBalance: 0,
      },
      errors: {
        [missingAccountId]: [
          {
            error_type: 'ACCOUNT_MISSING',
            error_code: 'ACCOUNT_MISSING',
            reason: 'Account not found',
          },
        ],
      },
    });

    const acct1Id = await db.insertAccount({
      id: 'acct-1',
      account_id: presentAccountId,
      name: 'Account 1',
      account_sync_source: 'simpleFin',
    });
    await db.insertPayee({
      id: 'transfer-' + acct1Id,
      name: '',
      transfer_acct: acct1Id,
    });

    const acct2Id = await db.insertAccount({
      id: 'acct-2',
      account_id: missingAccountId,
      name: 'Account 2',
      account_sync_source: 'simpleFin',
    });
    await db.insertPayee({
      id: 'transfer-' + acct2Id,
      name: '',
      transfer_acct: acct2Id,
    });

    const results = await simpleFinBatchSync([
      { id: 'acct-1', account_id: presentAccountId },
      { id: 'acct-2', account_id: missingAccountId },
    ]);

    // The missing account should get the ACCOUNT_MISSING error from the errors map
    const missingResult = results.find(r => r.accountId === 'acct-2');
    expect(missingResult).toBeDefined();
    expect(missingResult.res.error_code).toBe('ACCOUNT_MISSING');
    expect(missingResult.res.error_type).toBe('ACCOUNT_MISSING');
  });

  test('syncs all accounts across multiple chunked requests', async () => {
    // 6 accounts -> 2 chunked requests (5 + 1)
    const providerAccountIds = [
      'sf-account-1',
      'sf-account-2',
      'sf-account-3',
      'sf-account-4',
      'sf-account-5',
      'sf-account-6',
    ];
    const acctIds = [];
    for (let i = 0; i < providerAccountIds.length; i++) {
      const id = 'acct-' + (i + 1);
      await db.insertAccount({
        id,
        account_id: providerAccountIds[i],
        name: 'Account ' + (i + 1),
        account_sync_source: 'simpleFin',
      });
      await db.insertPayee({
        id: 'transfer-' + id,
        name: '',
        transfer_acct: id,
      });
      acctIds.push(id);
    }

    // Track the account ids sent in each request
    const requests = [];
    vi.mocked(asyncStorage.getItem).mockResolvedValue('test-token');
    handlers['/simplefin/transactions'] = data => {
      const ids = data.accountId;
      requests.push(ids);
      const response = {};
      for (const id of ids) {
        response[id] = {
          transactions: {
            all: [
              {
                booked: true,
                date: '2017-10-02',
                payeeName: 'Coffee Shop',
                transactionAmount: { amount: '-12.34' },
                transactionId: 'provider-tx-' + id,
              },
            ],
            booked: [],
            pending: [],
          },
          balances: [],
          startingBalance: 0,
        };
      }
      return response;
    };

    const results = await simpleFinBatchSync(
      providerAccountIds.map((accountId, i) => ({
        id: acctIds[i],
        account_id: accountId,
      })),
    );

    // Every account should sync successfully
    expect(results).toHaveLength(6);
    for (const r of results) {
      expect(r.res.error_code).toBeUndefined();
      // starting balance + the imported transaction
      expect(r.res.added).toHaveLength(2);
    }

    // The accounts should have been split into multiple requests, each no
    // larger than the chunk size
    expect(requests.length).toBeGreaterThan(1);
    for (const req of requests) {
      expect(req.length).toBeLessThanOrEqual(5);
    }
  });

  test('continues syncing other chunks when one chunk request fails', async () => {
    const providerAccountIds = [
      'sf-account-1',
      'sf-account-2',
      'sf-account-3',
      'sf-account-4',
      'sf-account-5',
      'sf-account-6',
    ];
    const acctIds = [];
    for (let i = 0; i < providerAccountIds.length; i++) {
      const id = 'acct-' + (i + 1);
      await db.insertAccount({
        id,
        account_id: providerAccountIds[i],
        name: 'Account ' + (i + 1),
        account_sync_source: 'simpleFin',
      });
      await db.insertPayee({
        id: 'transfer-' + id,
        name: '',
        transfer_acct: id,
      });
      acctIds.push(id);
    }

    // The first chunk (accounts 1-5) fails; the second chunk (account 6) works
    vi.mocked(asyncStorage.getItem).mockResolvedValue('test-token');
    handlers['/simplefin/transactions'] = data => {
      const ids = data.accountId;
      if (ids.includes('sf-account-1')) {
        throw new Error('network failure');
      }
      const response = {};
      for (const id of ids) {
        response[id] = {
          transactions: {
            all: [
              {
                booked: true,
                date: '2017-10-02',
                payeeName: 'Coffee Shop',
                transactionAmount: { amount: '-12.34' },
                transactionId: 'provider-tx-' + id,
              },
            ],
            booked: [],
            pending: [],
          },
          balances: [],
          startingBalance: 0,
        };
      }
      return response;
    };

    const results = await simpleFinBatchSync(
      providerAccountIds.map((accountId, i) => ({
        id: acctIds[i],
        account_id: accountId,
      })),
    );

    // The failed chunk's accounts should report an error...
    for (let i = 0; i < 5; i++) {
      const r = results.find(r => r.accountId === acctIds[i]);
      expect(r).toBeDefined();
      expect(r.res.error_code).toBe('TIMED_OUT');
    }

    // ...while the remaining chunk still syncs successfully
    const okResult = results.find(r => r.accountId === acctIds[5]);
    expect(okResult).toBeDefined();
    expect(okResult.res.error_code).toBeUndefined();
    expect(okResult.res.added).toHaveLength(2);
  });

  test('retries an account that has existing transactions but comes back empty', async () => {
    const providerAccountId = 'sf-account-1';
    const acctId = await db.insertAccount({
      id: 'acct-1',
      account_id: providerAccountId,
      name: 'Account 1',
      account_sync_source: 'simpleFin',
    });
    await db.insertPayee({
      id: 'transfer-' + acctId,
      name: '',
      transfer_acct: acctId,
    });

    // Give the account an existing transaction so it's not treated as a new
    // account (new accounts legitimately have no transactions to import)
    await db.insertTransaction({
      id: 'existing-tx',
      account: acctId,
      amount: -1000,
      date: '2017-10-01',
    });

    // The batch request comes back with an empty transaction list (the SimpleFin
    // Bridge intermittently drops transactions for some accounts in a
    // multi-account request); the per-account retry returns the transactions.
    let callCount = 0;
    vi.mocked(asyncStorage.getItem).mockResolvedValue('test-token');
    handlers['/simplefin/transactions'] = data => {
      callCount++;
      const isBatch = Array.isArray(data.accountId);
      const tx = {
        transactions: {
          all: [
            {
              booked: true,
              date: '2017-10-02',
              payeeName: 'Coffee Shop',
              transactionAmount: { amount: '-12.34' },
              transactionId: 'provider-tx-1',
            },
          ],
          booked: [],
          pending: [],
        },
        balances: [],
        startingBalance: 0,
      };
      if (callCount === 1) {
        // Batch call: empty transactions
        return {
          [providerAccountId]: {
            transactions: { all: [], booked: [], pending: [] },
            balances: [],
            startingBalance: 0,
          },
          errors: {},
        };
      }
      // Retry (single account): return the transactions
      return isBatch ? { [providerAccountId]: tx, errors: {} } : tx;
    };

    const results = await simpleFinBatchSync([
      { id: acctId, account_id: providerAccountId },
    ]);

    // The batch call plus the per-account retry
    expect(callCount).toBe(2);
    const result = results[0];
    expect(result.res.error_code).toBeUndefined();
    // The retried transaction should have been added
    expect(result.res.added).toHaveLength(1);
    const transactions = await getAllTransactions();
    expect(
      transactions.find(t => t.imported_id === 'provider-tx-1'),
    ).toBeDefined();
  });

  test('retries an account whose batch response is truncated (newest tx older than existing)', async () => {
    const providerAccountId = 'sf-account-1';
    const acctId = await db.insertAccount({
      id: 'acct-1',
      account_id: providerAccountId,
      name: 'Account 1',
      account_sync_source: 'simpleFin',
    });
    await db.insertPayee({
      id: 'transfer-' + acctId,
      name: '',
      transfer_acct: acctId,
    });

    // The account already has a transaction dated 2017-10-05
    await db.insertTransaction({
      id: 'existing-tx',
      account: acctId,
      amount: -1000,
      date: '2017-10-05',
    });

    // The batch response is truncated: its newest transaction (2017-10-02) is
    // older than what the account already has (2017-10-05), so the retry should
    // fire and fetch the account alone.
    let callCount = 0;
    vi.mocked(asyncStorage.getItem).mockResolvedValue('test-token');
    handlers['/simplefin/transactions'] = data => {
      callCount++;
      const isBatch = Array.isArray(data.accountId);
      const tx = {
        transactions: {
          all: [
            {
              booked: true,
              date: '2017-10-02',
              payeeName: 'Coffee Shop',
              transactionAmount: { amount: '-12.34' },
              transactionId: 'provider-tx-1',
            },
          ],
          booked: [],
          pending: [],
        },
        balances: [],
        startingBalance: 0,
      };
      return isBatch ? { [providerAccountId]: tx, errors: {} } : tx;
    };

    const results = await simpleFinBatchSync([
      { id: acctId, account_id: providerAccountId },
    ]);

    // The batch call plus the per-account retry
    expect(callCount).toBe(2);
    const result = results[0];
    expect(result.res.error_code).toBeUndefined();
    // The truncated batch's transaction should have been added
    expect(result.res.added).toHaveLength(1);
    const transactions = await getAllTransactions();
    expect(
      transactions.find(t => t.imported_id === 'provider-tx-1'),
    ).toBeDefined();
  });

  function sweepTransaction(id, date, amount) {
    return {
      booked: true,
      date,
      payeeName: 'Into Core Account Fdic Insured Deposit at Wells Fargo',
      notes: `${amount < 0 ? 'PURCHASE INTO CORE ACCOUNT' : 'REDEMPTION FROM CORE ACCOUNT'} FDIC INSURED DEPOSIT (Cash)`,
      transactionAmount: { amount: String(amount) },
      transactionId: id,
    };
  }

  function simpleFinResponse(providerAccountId, transactionList, balance) {
    return {
      [providerAccountId]: {
        transactions: { all: transactionList, booked: [], pending: [] },
        balances: [],
        startingBalance: balance,
      },
      errors: {},
    };
  }

  async function getAccountRows(acctId) {
    return db.all<{
      amount: number;
      financial_id: string | null;
      imported_description: string | null;
    }>(
      `SELECT amount, financial_id, imported_description FROM transactions
       WHERE acct = ? AND tombstone = 0 ORDER BY date, id`,
      [acctId],
    );
  }

  test('leaves internal core-account sweeps out of the register', async () => {
    const providerAccountId = 'sf-account-hsa';
    const acctId = await db.insertAccount({
      id: 'acct-hsa',
      account_id: providerAccountId,
      name: 'HSA',
      account_sync_source: 'simpleFin',
      offbudget: 1,
    });

    mockSimpleFinTransactions(
      simpleFinResponse(
        providerAccountId,
        [
          {
            booked: true,
            date: '2017-10-02',
            payeeName: 'Coffee Shop',
            transactionAmount: { amount: '-12.34' },
            transactionId: 'tx-coffee',
          },
          sweepTransaction('tx-sweep-1', '2017-10-03', -300),
          sweepTransaction('tx-sweep-2', '2017-10-04', 300),
        ],
        100000,
      ),
    );

    const results = await simpleFinBatchSync([
      { id: acctId, account_id: providerAccountId },
    ]);
    expect(results[0].res.error_code).toBeUndefined();

    const rows = await getAccountRows(acctId);
    // Starting balance + the real transaction only.
    expect(rows).toHaveLength(2);
    expect(rows.some(row => row.financial_id?.startsWith('tx-sweep'))).toBe(
      false,
    );

    // The starting balance absorbs the filtered rows, so the account still
    // matches the reported balance.
    const total = rows.reduce((sum, row) => sum + row.amount, 0);
    expect(total).toBe(100000);
  });

  test('carries later sweeps into the offset so the balance stays put', async () => {
    const providerAccountId = 'sf-account-hsa';
    const acctId = await db.insertAccount({
      id: 'acct-hsa',
      account_id: providerAccountId,
      name: 'HSA',
      account_sync_source: 'simpleFin',
      offbudget: 1,
    });

    mockSimpleFinTransactions(
      simpleFinResponse(
        providerAccountId,
        [
          {
            booked: true,
            date: '2017-10-02',
            payeeName: 'Coffee Shop',
            transactionAmount: { amount: '-12.34' },
            transactionId: 'tx-coffee',
          },
        ],
        100000,
      ),
    );
    await simpleFinBatchSync([{ id: acctId, account_id: providerAccountId }]);

    mockSimpleFinTransactions(
      simpleFinResponse(
        providerAccountId,
        [sweepTransaction('tx-sweep-1', '2017-10-05', -50)],
        95000,
      ),
    );
    await simpleFinBatchSync([{ id: acctId, account_id: providerAccountId }]);

    const rows = await getAccountRows(acctId);
    const offset = rows.find(
      row => row.financial_id === '__internal_transfer_offset__',
    );
    expect(offset).toBeDefined();
    expect(offset.amount).toBe(-5000);
    expect(rows.some(row => row.financial_id === 'tx-sweep-1')).toBe(false);

    // The offset replaces the filtered sweep, so the balance is unchanged.
    const total = rows.reduce((sum, row) => sum + row.amount, 0);
    expect(total).toBe(95000);

    // Bank syncs re-download the same window every time; a repeat sync must
    // not double-count the sweep into the offset.
    await simpleFinBatchSync([{ id: acctId, account_id: providerAccountId }]);
    const afterRepeat = await getAccountRows(acctId);
    const repeatOffset = afterRepeat.find(
      row => row.financial_id === '__internal_transfer_offset__',
    );
    expect(repeatOffset.amount).toBe(-5000);
    expect(afterRepeat.reduce((sum, row) => sum + row.amount, 0)).toBe(95000);
  });

  test('removes sweeps that were imported before the filter existed', async () => {
    const providerAccountId = 'sf-account-hsa';
    const acctId = await db.insertAccount({
      id: 'acct-hsa',
      account_id: providerAccountId,
      name: 'HSA',
      account_sync_source: 'simpleFin',
      offbudget: 1,
    });
    await db.insertTransaction({
      id: 'start',
      account: acctId,
      amount: 100000,
      date: '2017-10-01',
      starting_balance_flag: true,
    });
    await db.insertTransaction({
      id: 'old-sweep',
      account: acctId,
      amount: 5000,
      date: '2017-10-02',
      imported_payee: 'Into Core Account Fdic Insured Deposit',
      imported_id: 'old-sweep',
    });

    mockSimpleFinTransactions(
      simpleFinResponse(
        providerAccountId,
        [
          {
            booked: true,
            date: '2017-10-06',
            payeeName: 'Coffee Shop',
            transactionAmount: { amount: '-10.00' },
            transactionId: 'tx-coffee',
          },
        ],
        104000,
      ),
    );
    await simpleFinBatchSync([{ id: acctId, account_id: providerAccountId }]);

    const rows = await getAccountRows(acctId);
    expect(rows.some(row => row.financial_id === 'old-sweep')).toBe(false);

    const offset = rows.find(
      row => row.financial_id === '__internal_transfer_offset__',
    );
    expect(offset).toBeDefined();
    expect(offset.amount).toBe(5000);

    // Starting balance + old sweep + new transaction, unchanged by the
    // removal because the sweep's value moved into the offset.
    const total = rows.reduce((sum, row) => sum + row.amount, 0);
    expect(total).toBe(104000);
  });
});
