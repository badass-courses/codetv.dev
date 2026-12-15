import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { NonRetriableError } from 'inngest';
import { readCompletedCheckout } from './read-completed-checkout.ts';

const completed = {
	mode: 'subscription',
	status: 'complete',
	payment_status: 'paid',
	metadata: { userId: 'user_verified' },
	customer: 'cus_verified',
	subscription: 'sub_verified',
};

function stripeReturning(session) {
	const retrieve = mock.fn(async () => session);
	return { retrieve, stripe: { checkout: { sessions: { retrieve } } } };
}

test('uses only the Stripe Checkout Session for entitlement inputs', async () => {
	const event = {
		id: 'cs_checkout',
		metadata: { userId: 'user_untrusted' },
		customer: 'cus_untrusted',
		subscription: 'sub_untrusted',
	};
	const { retrieve, stripe } = stripeReturning(completed);
	assert.deepEqual(await readCompletedCheckout(stripe, event.id), {
		userId: 'user_verified',
		customerId: 'cus_verified',
		subscriptionId: 'sub_verified',
	});
	assert.deepEqual(
		retrieve.mock.calls.map(({ arguments: args }) => args),
		[['cs_checkout']],
	);
});

test('allows a completed free trial without a payment', async () => {
	const { stripe } = stripeReturning({
		...completed,
		payment_status: 'no_payment_required',
	});
	assert.equal(
		(await readCompletedCheckout(stripe, 'cs_checkout')).userId,
		'user_verified',
	);
});

test('does not contact Stripe when the event has no session ID', async () => {
	const { retrieve, stripe } = stripeReturning(completed);
	await assert.rejects(
		readCompletedCheckout(stripe, undefined),
		NonRetriableError,
	);
	assert.equal(retrieve.mock.callCount(), 0);
});

for (const invalid of [
	{ metadata: {} },
	{ customer: null },
	{ subscription: null },
	{ status: 'open' },
	{ payment_status: 'unpaid' },
	{ mode: 'payment' },
]) {
	test(`rejects a session with ${JSON.stringify(invalid)}`, async () => {
		const { stripe } = stripeReturning({ ...completed, ...invalid });
		await assert.rejects(
			readCompletedCheckout(stripe, 'cs_checkout'),
			NonRetriableError,
		);
	});
}
