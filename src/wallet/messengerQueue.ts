import type { Chat } from "@tenrai/sdk/wallet";

export interface Outgoing {
  id: string;
  kind: Chat["messages"][number]["kind"];
  to: string | null;
  request: string | null;
  text: string;
  created: number;
  transactionId: string | null;
  failed: string | null;
}

export interface CoinWait {
  retryAt: number;
  heldBy: Set<string>;
}

function ready(item: Outgoing, chats: Chat[], queue: Outgoing[]): boolean {
  if (item.kind === "request") return true;
  const chat = chats.find((entry) => entry.request === item.request);
  if (!chat || item.kind === "accept") return Boolean(chat);
  const accepts = queue.filter((entry) => entry.kind === "accept" && entry.request === item.request);
  return !accepts.some((entry) => !entry.transactionId) && (Boolean(chat.chatId) || accepts.length > 0);
}

export function nextOutgoing(
  queue: Outgoing[], chats: Chat[], waits: WeakMap<Outgoing, CoinWait>, pending: Set<string>, now: number,
): { item: Outgoing | null; retryAt: number | null } {
  const waitingChats = new Set<string | null>();
  let retryAt: number | null = null;
  for (const item of queue) {
    const key = item.request ?? item.to;
    if (item.transactionId || item.failed || waitingChats.has(key) || !ready(item, chats, queue)) continue;
    const wait = waits.get(item);
    if (wait && wait.retryAt > now && [...wait.heldBy].every((id) => pending.has(id))) {
      waitingChats.add(key);
      retryAt = retryAt === null ? wait.retryAt : Math.min(retryAt, wait.retryAt);
      continue;
    }
    return { item, retryAt };
  }
  return { item: null, retryAt };
}
