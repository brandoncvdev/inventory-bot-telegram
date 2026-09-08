import type { DomainId } from './domains';

/**
 * KV-backed guided-edit flow state, one active flow per user.
 *
 * Never stores `rowNumber` — the target row is always re-resolved by `key`
 * at write time (design decision D5), so a row insertion/deletion between
 * field-pick and confirm can never cause a write to the wrong row.
 */
export interface FlowState {
	v: 1;
	domain: DomainId;
	key: string;
	fieldId: string;
	chatId: number;
	promptMessageId: number;
	value?: string;
	createdAt: number;
	expiresAt: number;
}

const TTL_SECONDS = 300;

function flowKey(userId: string): string {
	return `flow:${userId}`;
}

export async function getFlow(kv: KVNamespace, userId: string): Promise<FlowState | null> {
	const raw = await kv.get(flowKey(userId));
	if (!raw) return null;

	const flow = JSON.parse(raw) as FlowState;
	// D8: expiresAt is checked explicitly here rather than relying on KV's
	// expirationTtl alone — KV expiry is eventually consistent and has a 60s
	// floor, so this is the deterministic expiry mechanism.
	if (flow.expiresAt <= Date.now()) return null;

	return flow;
}

export async function putFlow(kv: KVNamespace, userId: string, flow: FlowState): Promise<void> {
	await kv.put(flowKey(userId), JSON.stringify(flow), { expirationTtl: TTL_SECONDS });
}

export async function clearFlow(kv: KVNamespace, userId: string): Promise<void> {
	await kv.delete(flowKey(userId));
}
