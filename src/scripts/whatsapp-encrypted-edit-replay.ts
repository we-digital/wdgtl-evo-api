// Operator tool: apply encrypted WhatsApp edits (secretEncryptedMessage, MESSAGE_EDIT)
// that EVO stored but never applied. Read-only report by default; --apply changes exactly
// the reported plan and refuses unless --confirm matches the plan hash computed at that moment.
//
//   node dist/whatsapp-encrypted-edit-replay.js [--since=2026-11-14T00:00:00Z] [--until=ISO]
//     [--instances=a,b] [--scope=group|dm|all] [--chatwoot-message-ids=6353884,...]
//     [--show-text]  (only with --chatwoot-message-ids: first 40 chars of each sample)
//     [--apply --confirm=<planHash> [--pace-ms=250]]  (pause between messages, default 250)
// Chatwoot gets the same provider edit request as the live fallback (new text + "edited" mark).
import { PrismaClient } from '@prisma/client';
import axios from 'axios';

import {
  applyEncryptedEditReplay,
  encryptedEditReplayReport,
  planEncryptedEditReplay,
  prismaReplayReader,
  prismaReplayWriter,
} from '../api/integrations/channel/whatsapp/whatsapp-encrypted-edit-replay';
import { requireTrustedChatwootUrl } from '../api/integrations/chatbot/chatwoot/utils/chatwoot-trusted-egress';

function option(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
}
function usage(message: string): never {
  throw Object.assign(new Error(message), { name: 'UsageError' });
}
function date(name: string, fallback?: string): Date | undefined {
  const value = option(name) ?? fallback;
  if (!value) return undefined;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) usage(`invalid --${name}`);
  return parsed;
}

async function main() {
  const scope = (option('scope') || 'all') as 'group' | 'dm' | 'all';
  if (!['group', 'dm', 'all'].includes(scope)) usage('invalid --scope');
  const ids = (option('chatwoot-message-ids') || '').split(',').filter(Boolean).map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) usage('invalid --chatwoot-message-ids');
  const filter = {
    since: date('since', '2026-11-14T00:00:00Z')!,
    until: date('until'),
    instanceNames: option('instances')?.split(',').filter(Boolean),
    scope,
    chatwootMessageIds: ids,
  };
  const prisma = new PrismaClient();
  try {
    const plan = await planEncryptedEditReplay(prismaReplayReader(prisma as any), filter);
    const report = encryptedEditReplayReport(plan, ids, ids.length > 0 && process.argv.includes('--show-text'));
    if (!process.argv.includes('--apply')) {
      console.log(JSON.stringify({ mode: 'dry-run', filter, ...report }, null, 2));
      return;
    }
    if (option('confirm') !== plan.planHash) {
      console.error(JSON.stringify({ mode: 'apply', refused: 'plan hash mismatch: run the dry-run again', ...report }));
      process.exitCode = 2;
      return;
    }
    const trustedBase = process.env.CHATWOOT_TRUSTED_BASE_URL || '';
    const bridgeToken = process.env.CHATWOOT_NATIVE_BRIDGE_TOKEN || '';
    if (!bridgeToken) usage('CHATWOOT_NATIVE_BRIDGE_TOKEN is not set');
    const paceMs = Number(option('pace-ms') ?? 250);
    if (!Number.isSafeInteger(paceMs) || paceMs < 0) usage('invalid --pace-ms');
    const result = await applyEncryptedEditReplay(
      plan,
      prismaReplayWriter(prisma as any, {
        trustedUrl: (providerUrl, path) => requireTrustedChatwootUrl(providerUrl, trustedBase, path),
        post: async (url, token, data) => {
          await axios.post(url, data, {
            headers: {
              'api-access-token': token,
              'X-Chatwoot-Native-Bridge-Token': bridgeToken,
              'Content-Type': 'application/json',
            },
            timeout: 20_000,
            maxRedirects: 0,
          });
        },
      }),
      { paceMs },
    );
    console.log(JSON.stringify({ mode: 'apply', filter, planHash: plan.planHash, ...result }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      error: error?.name || 'Error',
      ...(error?.name === 'UsageError' ? { message: error.message } : {}),
    }),
  );
  process.exitCode = 1;
});
