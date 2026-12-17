import assert from 'node:assert/strict';
import test from 'node:test';

import { reconcileHistoryMessageBinding } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-history-message-binding';

const peer = '120363000000001@g.us';
const native = () => ({
  id: 'native-1', instanceId: 'instance-1', key: { id: 'SOURCE1', remoteJid: peer, fromMe: false },
  message: { conversation: 'Synthetic history' }, messageType: 'conversation', messageTimestamp: 1700000000,
  status: 'READ', chatwootMessageId: null, chatwootInboxId: null, chatwootConversationId: null,
  chatwootContactInboxSourceId: null, chatwootIsRead: null,
});
const destination = () => ({
  conversation_id: 900, source_id: 'WAID:SOURCE1', message_type: 0, private: false,
});
function fixture(options: { row?: any; target?: any; aliases?: any[]; lockedAliases?: any[]; canonical?: any; nativeRows?: any[]; boundPeer?: string; aliasEvidence?: any[]; lockedAliasEvidence?: any[]; oldContactInboxes?: any[] } = {}) {
  const expected = native();
  const row = options.row || structuredClone(expected);
  const events: string[] = [];
  const writes: any[] = [];
  const target = options.target || destination();
  const canonical = options.canonical || { id: 900, display_id: 37, inbox_id: 42, source_id: 'ci-source' };
  const aliases = options.aliases || [{ id: 101 }];
  const client = {
    query: async (sql: string, values?: any[]) => {
      events.push(sql);
      if (sql.startsWith('SELECT conversation_id')) {
        assert.deepEqual(values, [101, 1, 42]);
        return { rows: [target] };
      }
      if (sql.startsWith('SELECT public.provider_message_conversation_route')) {
        assert.deepEqual(values, [1, 42, 900]);
        return { rows: [{ id: 900 }] };
      }
      if (sql.startsWith('SELECT id FROM messages')) return { rows: options.lockedAliases || aliases };
      if (sql.startsWith('SELECT ci.id')) return { rows: options.oldContactInboxes || [] };
      if (sql.startsWith('SELECT c.id')) return { rows: [canonical] };
      if (sql.includes('SELECT b.peer')) return { rows: [{ peer: options.boundPeer || peer }] };
      return { rows: [] };
    },
    release: () => events.push('release'),
  };
  const pool = {
    query: async (sql: string, values: any[]) => {
      if (sql.startsWith('SELECT source_id')) {
        assert.deepEqual(values, [101, 1, 42]);
        return { rows: [target] };
      }
      assert.deepEqual(values, [1, 42, ['SOURCE1', 'WAID:SOURCE1']]);
      return { rows: aliases };
    },
    connect: async () => client,
  };
  const evidenceQueries: string[] = [];
  const prisma = {
    $queryRaw: async (sql: any) => (evidenceQueries.push(sql.text), options.aliasEvidence || []),
    $transaction: async (work: any) => work({
      $queryRaw: async (sql: any) => {
        if (sql.text.includes('FOR SHARE')) { events.push('alias-lock'); evidenceQueries.push(sql.text); return options.lockedAliasEvidence || options.aliasEvidence || []; }
        events.push('native-lock');
        assert.match(sql.text, /ORDER BY \(id \|\| ''\) LIMIT 33 FOR UPDATE/);
        assert.deepEqual(sql.values.slice(0, 2), ['instance-1', 'SOURCE1']);
        assert.match(sql.text, /key->>'remoteJid'/);
        assert.match(sql.text, /key->>'fromMe'/);
        return (options.nativeRows || [row]).filter((item) =>
          item.key.remoteJid === sql.values[2] && String(item.key.fromMe) === sql.values[3]);
      },
      message: { updateMany: async (data: any) => {
        events.push('native-write');
        writes.push(data);
        return { count: data.where.id.in.length };
      } },
    }),
  };
  const run = (dryRun = false, source: any = expected) => reconcileHistoryMessageBinding(pool as any, prisma as any, source, 1, 42, dryRun);
  return { run, row, expected, writes, events, evidenceQueries };
}

test('binds exact native ID under canonical peer lock, using display_id and leaving payload/read/status untouched', async () => {
  const f = fixture();
  const before = structuredClone(f.row);
  assert.deepEqual(await f.run(), { sourceId: 'WAID:SOURCE1', status: 'bound', messageId: 101, conversationId: 37, nativeRows: 1, unselectedNativeRows: 0, boundRows: 1 });
  assert.deepEqual(f.writes, [{ where: { id: { in: ['native-1'] }, instanceId: 'instance-1' }, data: {
    chatwootMessageId: 101, chatwootInboxId: 42, chatwootConversationId: 37, chatwootContactInboxSourceId: 'ci-source',
  } }]);
  assert.deepEqual(f.row, before);
  assert.ok(f.events.findIndex((sql) => sql.includes('provider_message_conversation_route')) < f.events.indexOf('native-write'));
  assert.ok(f.events.indexOf('native-write') < f.events.indexOf('COMMIT'));
});

function multipartFixture(prefixed = true, options: any = {}) {
  const id = (value: string) => prefixed ? `WAID:${value}` : value;
  const row = { ...native(), key: { ...native().key, fromMe: true }, chatwootMessageId: 101 };
  const target = { ...destination(), message_type: 1, source_id: id('PRIMARY'), additional_attributes: {
    we_digital_api_inbox_status: { confirmed_status: 'sent', provider_delivery: {
      contract_version: 1, part_count: 2, acknowledgements: {
        first: { part_index: 0, source_id: id('PRIMARY') }, second: { part_index: 1, source_id: id('SOURCE1') },
      },
    } },
  } };
  const f = fixture({ ...options, row, aliases: options.aliases || [], target: { ...target, ...options.target } });
  return { ...f, run: (dryRun = false) => f.run(dryRun, row) };
}

for (const prefixed of [false, true]) {
  test(`history qualifies the second acknowledged outgoing part under peer and native locks (WAID=${prefixed})`, async () => {
    const f = multipartFixture(prefixed);
    const result = await f.run();
    assert.equal(result.messageId, 101);
    assert.equal(result.nativeRows, 1);
    assert.equal(f.writes.length, 1);
    assert.ok(f.events.some(sql => sql.includes('SELECT b.peer')));
    assert.ok(f.events.some(sql => sql.includes('FOR SHARE')));
    assert.ok(f.events.every(sql => !/^(INSERT|UPDATE|DELETE)/i.test(sql)));
  });
}

test('multipart history dry run locks and qualifies the owner without native writes', async () => {
  const f = multipartFixture();
  assert.equal((await f.run(true)).status, 'would_bind');
  assert.equal(f.writes.length, 0);
});

for (const [label, options] of [
  ['foreign peer', { boundPeer: '120363999999999@g.us' }],
  ['private target', { target: { private: true } }],
  ['incoming target', { target: { message_type: 0 } }],
  ['missing provider acknowledgements', { target: { additional_attributes: {} } }],
  ['two ordinary owners', { aliases: [{ id: 101 }, { id: 102 }] }],
  ['new ordinary owner under lock', { lockedAliases: [{ id: 102 }] }],
] as const) {
  test(`multipart history refuses ${label} without writes`, async () => {
    const f = multipartFixture(true, options);
    await assert.rejects(f.run());
    assert.equal(f.writes.length, 0);
  });
}

test('dry run qualifies real scoped destination and locks source without writing', async () => {
  const f = fixture();
  assert.equal((await f.run(true)).status, 'would_bind');
  assert.equal(f.writes.length, 0);
});

test('exact existing pointers are idempotent; delivery-only native status change is harmless', async () => {
  const row = { ...native(), status: 'DELIVERY_ACK', chatwootMessageId: 101, chatwootInboxId: 42,
    chatwootConversationId: 37, chatwootContactInboxSourceId: 'ci-source' };
  const f = fixture({ row });
  assert.equal((await f.run()).status, 'existing');
  assert.equal(f.writes.length, 0);
});

for (const field of ['chatwootMessageId', 'chatwootInboxId', 'chatwootConversationId', 'chatwootContactInboxSourceId']) {
  test(`refuses a conflicting ${field}, including dry run, without overwriting it`, async () => {
    const f = fixture({ row: { ...native(), [field]: field.endsWith('SourceId') ? 'foreign' : 999 } });
    await assert.rejects(f.run(true), /conflicting native pointers/);
    assert.equal(f.writes.length, 0);
    assert.ok(f.events.includes('ROLLBACK'));
  });
}
for (const [label, options] of [
  ['wrong direction', { target: { ...destination(), message_type: 1 } }],
  ['private destination', { target: { ...destination(), private: true } }],
  ['wrong source', { target: { ...destination(), source_id: 'WAID:FOREIGN' } }],
  ['missing alias', { aliases: [] }],
  ['duplicate raw/WAID alias', { aliases: [{ id: 101 }, { id: 102 }] }],
  ['wrong canonical peer', { boundPeer: '120363999999999@g.us' }],
  ['foreign native instance', { row: { ...native(), instanceId: 'foreign' } }],
  ['source message changed', { row: { ...native(), message: { conversation: 'Edited since admission' } } }],
] as const) {
  test(`refuses ${label} before native write`, async () => {
    const f = fixture(options);
    await assert.rejects(f.run());
    assert.equal(f.writes.length, 0);
  });
}

test('LID peer uses only exact stored PN alternative; no alias inference', async () => {
  const source = { ...native(), key: { ...native().key, remoteJid: '999999999@lid', remoteJidAlt: '14155552671@s.whatsapp.net' } };
  const f = fixture({ row: source, boundPeer: '14155552671@s.whatsapp.net' });
  assert.equal((await f.run(false, source)).status, 'bound');
  const unresolved = { ...source, key: { ...source.key, remoteJidAlt: undefined } };
  await assert.rejects(fixture({ row: unresolved, boundPeer: '14155552671@s.whatsapp.net' }).run(false, unresolved), /peer/);
});

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { Validator } from 'jsonschema';
import { classifyCachedHistoryRecord } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-cached-history-record';
import { historyRecoveryDestination, matchesHistoryRecoveryDestination } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-history-sync';
import { chatwootHistoryMappingReconcileSchema } from '../src/api/integrations/chatbot/chatwoot/validate/chatwoot.schema';

function publicConsumer(options: { changed?: any; edited?: boolean; busy?: boolean; inbox?: number; source?: any } = {}) {
  const source = { ...native(), ...options.source };
  const code = fs.readFileSync(path.resolve('src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts'), 'utf8');
  const parsed = ts.createSourceFile('service.ts', code, ts.ScriptTarget.Latest, true);
  const klass = parsed.statements.find(ts.isClassDeclaration)!;
  const method = klass.members.find((member) => member.name?.getText(parsed) === 'reconcileStoredHistoryMappings')!.getText(parsed);
  const javascript = ts.transpileModule(`module.exports=class Consumer {${method}}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const calls: any[] = [];
  let releases = 0;
  const context = {
    // The provider bus is off in these sandboxes (utils/chatwoot-bus.ts).
    busInstanceEnabled: () => false,
    BUS_CAPTURE_CONVERSATION: -1,
    module: { exports: undefined as any },
    BadRequestException: Error,
    tryAcquireHistoryWriter: () => options.busy ? null : () => releases++,
    matchesHistoryRecoveryDestination, historyRecoveryDestination, classifyCachedHistoryRecord,
    toChatwootSourceId: (id: string) => `WAID:${id}`,
    isDeepStrictEqual: (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b),
    postgresClient: { getChatwootConnection: () => 'synthetic-pool' },
    reconcileHistoryMessageBinding: async (...args: any[]) => {
      calls.push(args);
      return { sourceId: 'WAID:SOURCE1', status: 'would_bind' };
    },
  };
  vm.runInNewContext(javascript, context);
  const consumer = new context.module.exports();
  consumer.isImportHistoryAvailable = () => true;
  consumer.configService = { get: () => ({ PROVIDER_CONVERSATION_BINDINGS: true }) };
  consumer.getProvider = async () => ({ accountId: '1', importMessages: true, enabled: true });
  consumer.getStoredHistoryRecoveryInbox = async () => ({ id: options.inbox || 42 });
  consumer.prismaRepository = {
    message: { findMany: async (query: any) => {
      assert.equal(query.where.Instance.name, 'synthetic');
      return [{ ...source, ...options.changed }];
    } },
    messageUpdate: { findMany: async () => options.edited ? [{ messageId: source.id }] : [] },
  };
  const data = { contractVersion: '2026-10-08', dryRun: true,
    ...{ expectedDestinationKey: historyRecoveryDestination('1', 42).destinationKey, expectedInboxId: 42 },
    messages: [{ sourceId: 'WAID:SOURCE1', expectedDirection: 'incoming', message: source }] };
  return { data, calls, run: () => consumer.reconcileStoredHistoryMappings({ instanceName: 'synthetic' }, data), releases: () => releases };
}

test('actual service endpoint binds only exact ordinary current instance source, explicit destination and dry-run', async () => {
  const f = publicConsumer();
  const result = await f.run();
  assert.equal(result.selectedMessages, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][3], 1);
  assert.equal(f.calls[0][4], 42);
  assert.equal(f.calls[0][5], true);
  assert.equal(f.releases(), 1);
});

for (const [label, options] of [
  ['destination rotation', { inbox: 43 }],
  ['changed native payload', { changed: { message: { conversation: 'Latest source' } } }],
  ['unavailable NULL edit record', { edited: true, source: { message: null, status: 'EDITED' } }],
  ['existing active history writer', { busy: true }],
] as const) {
  test(`actual endpoint rejects ${label} without entering mapping`, async () => {
    const f = publicConsumer(options);
    await assert.rejects(f.run());
    assert.equal(f.calls.length, 0);
    assert.equal(f.releases(), options.busy ? 0 : 1);
  });
}

test('public schema bounds250 and requires explicit dryRun and all source-version fields', () => {
  const data = publicConsumer().data;
  const validator = new Validator();
  assert.equal(validator.validate(data, chatwootHistoryMappingReconcileSchema).valid, true);
  for (const field of ['dryRun', 'expectedInboxId']) {
    const copy = structuredClone(data);
    delete copy[field];
    assert.equal(validator.validate(copy, chatwootHistoryMappingReconcileSchema).valid, false);
  }
  const oversized = { ...data, messages: Array(251).fill(data.messages[0]) };
  assert.equal(validator.validate(oversized, chatwootHistoryMappingReconcileSchema).valid, false);
  const missingVersion = structuredClone(data);
  delete missingVersion.messages[0].message.messageTimestamp;
  assert.equal(validator.validate(missingVersion, chatwootHistoryMappingReconcileSchema).valid, false);
});


test('exact duplicate native copies bind together; every pointer must be null or exact and critical payloads equal', async () => {
  const rows = [native(), { ...native(), id: 'native-2', status: 'DELIVERY_ACK' }];
  const f = fixture({ nativeRows: rows });
  const result = await f.run();
  assert.equal(result.nativeRows, 2);
  assert.equal(result.boundRows, 2);
  assert.deepEqual(f.writes[0].where.id.in, ['native-1', 'native-2']);
  await assert.rejects(fixture({ nativeRows: [rows[0], { ...rows[1], chatwootInboxId: 99 }] }).run(), /conflicting/);
});


test('the same provider ID in another peer or direction is neither locked as a source copy nor modified', async () => {
  const otherPeer = { ...native(), id: 'other-peer', key: { ...native().key, remoteJid: '120363999999999@g.us' } };
  const otherDirection = { ...native(), id: 'other-direction', key: { ...native().key, fromMe: true } };
  const before = structuredClone([otherPeer, otherDirection]);
  const f = fixture({ nativeRows: [native(), otherPeer, otherDirection] });
  assert.equal((await f.run()).nativeRows, 1);
  assert.deepEqual(f.writes[0].where.id.in, ['native-1']);
  assert.deepEqual([otherPeer, otherDirection], before);
});


test('identical copies with different receive timestamps retain their own source while binding the same native peer', async () => {
  const copies = [native(), { ...native(), id: 'received-copy', messageTimestamp: 1700000500 }];
  const before = structuredClone(copies);
  const f = fixture({ nativeRows: copies });
  assert.equal((await f.run()).nativeRows, 2);
  assert.deepEqual(f.writes[0].where.id.in, ['native-1', 'received-copy']);
  assert.deepEqual(copies, before);
  const changed = fixture({ nativeRows: [{ ...native(), messageTimestamp: 1700000500 }] });
  await assert.rejects(changed.run(), /source version/);
  assert.equal(changed.writes.length, 0);
});


test('admitted source binds while differing locked copies and their conflicting pointers stay untouched', async () => {
  const admitted = native();
  const other = { ...native(), id: 'passive-copy', messageTimestamp: 1699999998,
    key: { ...native().key, addressingMode: 'lid' },
    message: { conversation: 'Synthetic history', messageContextInfo: { threadId: 'synthetic', messageSecret: 'synthetic' } },
    chatwootMessageId: 999 };
  const before = structuredClone(other);
  const f = fixture({ nativeRows: [other, admitted] });
  const result = await f.run();
  assert.equal(result.nativeRows, 1);
  assert.equal(result.unselectedNativeRows, 1);
  assert.equal(result.boundRows, 1);
  assert.deepEqual(f.writes[0].where.id.in, ['native-1']);
  assert.deepEqual(other, before);
});

test('an already canonical admitted source remains existing despite an unrelated null copy', async () => {
  const admitted = { ...native(), chatwootMessageId: 101, chatwootInboxId: 42,
    chatwootConversationId: 37, chatwootContactInboxSourceId: 'ci-source' };
  const other = { ...native(), id: 'other', message: { conversation: 'Other content' } };
  const f = fixture({ nativeRows: [admitted, other] });
  const result = await f.run();
  assert.equal(result.status, 'existing');
  assert.equal(result.nativeRows, 1);
  assert.equal(result.unselectedNativeRows, 1);
  assert.equal(f.writes.length, 0);
});


function danglingLidFixture(options: any = {}) {
  const lid = '999999999@lid';
  const phone = '14155552671@s.whatsapp.net';
  const source = { ...native(), key: { ...native().key, remoteJid: lid },
    chatwootMessageId: 101, chatwootInboxId: 42, chatwootConversationId: 37,
    chatwootContactInboxSourceId: 'removed-ci-source' };
  const evidence = { id: 'paired-native', instanceId: source.instanceId,
    key: { id: 'PAIR1', remoteJid: lid, remoteJidAlt: phone, fromMe: true }, messageTimestamp: 1700000001 };
  const f = fixture({ row: source, boundPeer: phone, aliasEvidence: [evidence], ...options });
  return { ...f, source, evidence, run: (dryRun = false) => f.run(dryRun, source) };
}

test('official history repair replaces only a dangling contact-inbox pointer using fresh native pair evidence', async () => {
  const f = danglingLidFixture();
  const before = structuredClone(f.source);
  const result = await f.run();
  assert.equal(result.status, 'bound');
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].data, { chatwootMessageId: 101, chatwootInboxId: 42,
    chatwootConversationId: 37, chatwootContactInboxSourceId: 'ci-source' });
  assert.deepEqual(f.writes[0].where.OR, [{ id: 'native-1', chatwootMessageId: 101,
    chatwootInboxId: 42, chatwootConversationId: 37, chatwootContactInboxSourceId: 'removed-ci-source' }]);
  assert.deepEqual(f.source, before);
  assert.ok(f.events.indexOf('alias-lock') < f.events.indexOf('native-write'));
});

test('dangling repair dry run performs all guards without modifying pointers', async () => {
  const f = danglingLidFixture();
  assert.equal((await f.run(true)).status, 'would_bind');
  assert.equal(f.writes.length, 0);
});

for (const [label, options] of [
  ['existing wrong contact owner', { oldContactInboxes: [{ id: 999 }] }],
  ['ambiguous canonical source', { aliases: [{ id: 101 }, { id: 102 }] }],
  ['missing native alias evidence', { aliasEvidence: [] }],
  ['wrong current canonical owner', { boundPeer: '14155559999@s.whatsapp.net' }],
] as const) {
  test(`dangling repair refuses ${label} without writes`, async () => {
    const f = danglingLidFixture(options);
    await assert.rejects(f.run());
    assert.equal(f.writes.length, 0);
  });
}

test('native alias ambiguity is rejected rather than allowing normalizer last-write wins', async () => {
  const first = danglingLidFixture().evidence;
  const second = { ...first, id: 'pair-two', key: { ...first.key, remoteJidAlt: '14155559999@s.whatsapp.net' } };
  const f = danglingLidFixture({ aliasEvidence: [first, second] });
  await assert.rejects(f.run(), /ambiguous/);
  assert.equal(f.writes.length, 0);
});

test('alias evidence is read per phone form, so the number of messages in a chat never makes it ambiguous', async () => {
  const f = danglingLidFixture();
  assert.equal((await f.run()).status, 'bound');
  assert.equal(f.evidenceQueries.length, 2); // before the write and again under the lock
  for (const sql of f.evidenceQueries) assert.match(sql, /WHERE id IN \(\s*SELECT min\(id\)[\s\S]+GROUP BY key->>'remoteJidAlt'\)/);
});

test('alias evidence freshness is fenced before replacing the dangling pointer', async () => {
  const evidence = danglingLidFixture().evidence;
  const f = danglingLidFixture({ lockedAliasEvidence: [{ ...evidence, messageTimestamp: 1700000002 }] });
  await assert.rejects(f.run(), /peer evidence changed/);
  assert.equal(f.writes.length, 0);
});

test('critical native pointer changed since request fails its compare-and-set preimage', async () => {
  const source = danglingLidFixture().source;
  const f = danglingLidFixture({ row: { ...source, chatwootContactInboxSourceId: 'racing-pointer' } });
  await assert.rejects(f.run(), /pointer preimage changed/);
  assert.equal(f.writes.length, 0);
});

for (const field of ['chatwootMessageId', 'chatwootInboxId', 'chatwootConversationId']) {
  test(`dangling repair still refuses an existing wrong non-null ${field}`, async () => {
    const source = { ...danglingLidFixture().source, [field]: 999 };
    const f = fixture({ row: source, boundPeer: '14155552671@s.whatsapp.net',
      aliasEvidence: [danglingLidFixture().evidence] });
    await assert.rejects(f.run(false, source), /conflicting native pointers/);
    assert.equal(f.writes.length, 0);
  });
}
