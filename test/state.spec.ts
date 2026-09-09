import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearFlow, getFlow, putFlow, type FlowState } from '../src/state';

function makeFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'edit',
		domain: 'equipo',
		key: 'EQ-01',
		fieldId: 'usuario',
		chatId: 1,
		promptMessageId: 42,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

describe('state.ts', () => {
	beforeEach(() => {
		vi.useRealTimers();
	});

	afterEach(async () => {
		await clearFlow(env.FLOW_KV, 'user-1');
		await clearFlow(env.FLOW_KV, 'user-2');
		vi.useRealTimers();
	});

	it('round-trips a flow through put/get/clear against the real FLOW_KV binding', async () => {
		const flow = makeFlow();

		await putFlow(env.FLOW_KV, 'user-1', flow);
		const fetched = await getFlow(env.FLOW_KV, 'user-1');
		expect(fetched).toEqual(flow);

		await clearFlow(env.FLOW_KV, 'user-1');
		const afterClear = await getFlow(env.FLOW_KV, 'user-1');
		expect(afterClear).toBeNull();
	});

	it('returns null for a userId with no stored flow', async () => {
		const fetched = await getFlow(env.FLOW_KV, 'never-stored-user');
		expect(fetched).toBeNull();
	});

	it('getFlow returns null once expiresAt has passed, even if the KV entry has not physically expired yet', async () => {
		const flow = makeFlow({ expiresAt: Date.now() + 1_000 });
		await putFlow(env.FLOW_KV, 'user-1', flow);

		vi.useFakeTimers();
		vi.setSystemTime(Date.now() + 2_000);

		const fetched = await getFlow(env.FLOW_KV, 'user-1');
		expect(fetched).toBeNull();
	});

	it('putFlow stores the entry with a 300 second expirationTtl', async () => {
		const putSpy = vi.spyOn(env.FLOW_KV, 'put');
		const flow = makeFlow();

		await putFlow(env.FLOW_KV, 'user-1', flow);

		expect(putSpy).toHaveBeenCalledWith(expect.stringContaining('user-1'), JSON.stringify(flow), { expirationTtl: 300 });
	});

	it('a second putFlow for the same user overwrites the first (no accumulation)', async () => {
		const first = makeFlow({ fieldId: 'usuario' });
		const second = makeFlow({ fieldId: 'ip' });

		await putFlow(env.FLOW_KV, 'user-1', first);
		await putFlow(env.FLOW_KV, 'user-1', second);

		const fetched = await getFlow(env.FLOW_KV, 'user-1');
		expect(fetched).toEqual(second);
	});

	it('stores flows for different users independently under different keys', async () => {
		const flowA = makeFlow({ key: 'EQ-01' });
		const flowB = makeFlow({ key: 'EQ-02' });

		await putFlow(env.FLOW_KV, 'user-1', flowA);
		await putFlow(env.FLOW_KV, 'user-2', flowB);

		expect(await getFlow(env.FLOW_KV, 'user-1')).toEqual(flowA);
		expect(await getFlow(env.FLOW_KV, 'user-2')).toEqual(flowB);
	});
});
