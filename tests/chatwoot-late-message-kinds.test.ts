import assert from 'node:assert/strict';
import test from 'node:test';

import { postgresClient } from '../src/api/integrations/chatbot/chatwoot/libs/postgres.client';
import { chatwootImport } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';

const PEER = '628111111111@s.whatsapp.net';
const message = (id: string, messageType: string, body: any, change: any = {}) => ({
  id: `db-${id}`,
  instanceId: 'synthetic-instance',
  messageType,
  messageTimestamp: 1700000000,
  pushName: 'Synthetic author',
  key: { id, remoteJid: PEER, fromMe: false },
  message: body,
  ...change,
});

test('the history lane writes a poll, an invitation and a company message as text, with the marks of the live lane', async (t) => {
  const modulePath = require.resolve('../src/api/server.module.ts');
  const previous = require.cache[modulePath];
  require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports: new Proxy({}, { get: () => ({}) }),
    children: [],
    paths: [],
  } as NodeModule;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Server construction is replaced before loading the literal service.
  const { ChatwootService } = require('../src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts');
  const methods = [
    'activateHistorySourceGuards',
    'reconcileOutboundHistoryBindings',
    'getVerifiedRecoverySourceIds',
    'reconcileProviderHistoryEdits',
    'getChatwootUser',
    'getExistingSourceIds',
    'selectOrCreateFksFromChatwoot',
    'insertHistoryMessagesSerialized',
  ];
  const helper = chatwootImport as any;
  const originals = methods.map((name) => helper[name]);
  const originalPool = postgresClient.getChatwootConnection;
  t.after(() => {
    methods.forEach((name, i) => (helper[name] = originals[i]));
    postgresClient.getChatwootConnection = originalPool;
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
  });
  postgresClient.getChatwootConnection = (() => ({ query: async () => ({ rows: [] }) })) as any;

  const rows = [
    message('poll', 'pollCreationMessageV3', {
      pollCreationMessageV3: { name: 'When?', options: [{ optionName: 'Monday' }] },
    }),
    message('wrapped', 'ephemeralMessage', {
      ephemeralMessage: { message: { groupInviteMessage: { groupName: 'Trip' } } },
    }),
    // The header image is not loaded: the live lane shows the text only.
    message('template', 'templateMessage', {
      templateMessage: { hydratedTemplate: { hydratedContentText: 'Ready', imageMessage: { caption: 'photo' } } },
    }),
    message('ours', 'buttonsMessage', { buttonsMessage: { contentText: 'Confirm?' } }, {
      key: { id: 'ours', remoteJid: PEER, fromMe: true },
    }),
    message('text', 'conversation', { conversation: 'plain *text*' }),
  ];
  const provider = { accountId: '1', importMessages: true, enabled: true, nameInbox: 'synthetic', ignoreJids: [] };
  const service = Object.create(ChatwootService.prototype) as any;
  service.isImportHistoryAvailable = () => true;
  service.getProvider = async () => provider;
  service.getStoredHistoryRecoveryInbox = async () => ({ id: 99 });
  service.configService = { get: () => ({ PROVIDER_CONVERSATION_BINDINGS: false }) };
  service.resolvePhoneJidForLid = async () => null;
  service.readRecoveryMedia = async () => assert.fail('no download');
  service.readCachedRecoveryObject = async () => assert.fail('no download');
  service.getGroupIdentityNames = async () => new Map();
  service.waMonitor = { waInstances: {} };
  service.prismaRepository = {
    message: { findMany: async () => rows },
    messageUpdate: { findMany: async () => [] },
    media: { findFirst: async () => null },
    setting: { findUnique: async () => null },
    chatwoot: { findUnique: async () => provider },
  };
  const saved = new Map<string, any>();
  let sql = '';
  helper.activateHistorySourceGuards = async () => undefined;
  helper.reconcileOutboundHistoryBindings = async () => new Set();
  helper.reconcileProviderHistoryEdits = async () => new Map();
  helper.getVerifiedRecoverySourceIds = async (asked: any[]) =>
    new Set(asked.map((row) => `WAID:${row.key.id}`).filter((id) => saved.has(id)));
  helper.getExistingSourceIds = async () => new Set(saved.keys());
  helper.getChatwootUser = async () => ({ user_id: '7', user_type: 'User' });
  helper.selectOrCreateFksFromChatwoot = async () =>
    new Map([[PEER, { identity_key: PEER, contact_id: '5', conversation_id: '123' }]]);
  helper.insertHistoryMessagesSerialized = async (statements: any[]) => {
    for (const statement of statements) {
      sql = statement.sql;
      for (let i = 2; i < statement.params.length; i += 8) {
        const [content, , , , , sourceId, time, attributes] = statement.params.slice(i, i + 8);
        assert.equal(time, 1700000000);
        saved.set(sourceId, [content, JSON.parse(attributes)]);
      }
    }
    return saved.size;
  };
  const request = {
    contractVersion: '2026-08-28',
    dryRun: false,
    scope: 'direct',
    unresolvedLidMode: 'skip',
    recoveryMode: 'standard',
    refreshLidMappings: false,
    expectedDestinationKey: 'chatwoot:1:99',
    expectedInboxId: 99,
    messages: rows.map((row) => ({
      message: structuredClone(row),
      sourceId: `WAID:${row.key.id}`,
      expectedDirection: row.key.fromMe ? 'outgoing' : 'incoming',
    })),
  };
  const before = structuredClone(rows);
  const instance = { instanceName: 'synthetic', instanceId: 'synthetic-instance' };
  // Not from the queue: an import of a number's whole history keeps refusing a poll.
  await assert.rejects(service.syncStoredHistoryRecoveryBatch(instance, request));
  assert.equal(saved.size, 0);

  const result = await service.syncStoredHistoryRecoveryBatch(instance, request, true);
  assert.equal(result.importedMessages, 5);
  assert.equal(result.placeholderMessages, 0);
  const marks = { no_auto_reply: true, provider: 'evo_whatsapp' };
  assert.deepEqual(Object.fromEntries(saved), {
    'WAID:poll': ['**Poll**\nWhen?\n- Monday', { we_digital_ingress: marks }],
    'WAID:wrapped': ['**Invitation to a WhatsApp group**\nTrip', { we_digital_ingress: marks }],
    'WAID:template': ['Ready', { we_digital_ingress: { ...marks, quiet: true } }],
    'WAID:ours': ['Confirm?', { we_digital_ingress: { ...marks, quiet: true } }],
    'WAID:text': ['plain *text*', {}],
  });
  // A company message makes no chat unread: the mark Chatwoot's own code would have set.
  assert.match(sql, /additional_attributes\)/);
  assert.match(sql, /message_type = 0[\s\S]*'quiet' = 'true'[\s\S]*quiet_group_message/);
  assert.deepEqual(rows, before);

  const repeat = await service.syncStoredHistoryRecoveryBatch(instance, request, true);
  assert.equal(repeat.importedMessages, 0);
  assert.equal(saved.size, 5);
});
