// Operator tool: apply encrypted WhatsApp edits (secretEncryptedMessage, MESSAGE_EDIT)
// that EVO stored but never applied. Read-only report by default; --apply changes exactly
// the reported plan and refuses unless --confirm matches the plan hash computed at that moment.
//
//   node dist/whatsapp-encrypted-edit-replay.js [--since=2026-11-14T00:00:00Z] [--until=ISO]
//     [--instances=a,b] [--scope=group|dm|all] [--chatwoot-message-ids=6353884,...]
//     [--show-text]  (only with --chatwoot-message-ids: first 40 chars of each sample)
//     [--apply --confirm=<planHash> [--pace-ms=250]]  (pause between messages, default 250)
//   --kind=reactions: encrypted reactions (encReactionMessage) instead of edits; same
//     --since/--until/--instances/--scope/--apply/--confirm/--pace-ms options.
// Chatwoot gets the same provider edit request as the live fallback (new text + "edited" mark),
// or for reactions the same reaction request a plain reaction gets (skip_native).
import { PrismaClient } from '@prisma/client';
import axios from 'axios';

import {
  applyEncryptedEditReplay,
  encryptedEditReplayReport,
  planEncryptedEditReplay,
  prismaReplayReader,
  prismaReplayWriter,
} from '../api/integrations/channel/whatsapp/whatsapp-encrypted-edit-replay';
import {
  applyEncryptedReactionReplay,
  encryptedReactionReplayReport,
  planEncryptedReactionReplay,
  prismaReactionReplayReader,
  prismaReactionReplayWriter,
} from '../api/integrations/channel/whatsapp/whatsapp-encrypted-reaction-replay';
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
  const kind = option('kind') || 'edits';
  if (!['edits', 'reactions'].includes(kind)) usage('invalid --kind');
  const prisma = new PrismaClient();
  try {
    const apply = process.argv.includes('--apply');
    const paceMs = Number(option('pace-ms') ?? 250);
    if (!Number.isSafeInteger(paceMs) || paceMs < 0) usage('invalid --pace-ms');
    const plan =
      kind === 'reactions'
        ? await planEncryptedReactionReplay(prismaReactionReplayReader(prisma as any), filter)
        : await planEncryptedEditReplay(prismaReplayReader(prisma as any), filter);
    const report =
      kind === 'reactions'
        ? encryptedReactionReplayReport(plan as any)
        : encryptedEditReplayReport(plan as any, ids, ids.length > 0 && process.argv.includes('--show-text'));
    if (!apply) {
      console.log(JSON.stringify({ mode: 'dry-run', kind, filter, ...report }, null, 2));
      return;
    }
    if (option('confirm') !== plan.planHash) {
      console.error(
        JSON.stringify({ mode: 'apply', kind, refused: 'plan hash mismatch: run the dry-run again', ...report }),
      );
      process.exitCode = 2;
      return;
    }
    const trustedBase = process.env.CHATWOOT_TRUSTED_BASE_URL || '';
    const bridgeToken = process.env.CHATWOOT_NATIVE_BRIDGE_TOKEN || '';
    if (!bridgeToken) usage('CHATWOOT_NATIVE_BRIDGE_TOKEN is not set');
    const chatwoot = {
      trustedUrl: (providerUrl: string, path: string) => requireTrustedChatwootUrl(providerUrl, trustedBase, path),
      post: async (url: string, token: string, data: unknown) => {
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
    };
    const result =
      kind === 'reactions'
        ? await applyEncryptedReactionReplay(plan as any, prismaReactionReplayWriter(prisma as any, chatwoot), {
            paceMs,
          })
        : await applyEncryptedEditReplay(plan as any, prismaReplayWriter(prisma as any, chatwoot), { paceMs });
    console.log(JSON.stringify({ mode: 'apply', kind, filter, planHash: plan.planHash, ...result }, null, 2));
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
