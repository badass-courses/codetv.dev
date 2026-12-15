import { NonRetriableError } from 'inngest';
import type Stripe from 'stripe';

type CheckoutSession = Pick<
	Stripe.Checkout.Session,
	| 'customer'
	| 'metadata'
	| 'mode'
	| 'payment_status'
	| 'status'
	| 'subscription'
>;

/**
 * Read authoritative entitlement inputs from Stripe, using only the event's session ID.
 * Reject incomplete or unpaid sessions; no-payment-required covers free trials.
 */
export async function readCompletedCheckout(
	stripe: {
		checkout: { sessions: { retrieve(id: string): Promise<CheckoutSession> } };
	},
	sessionId: unknown,
) {
	if (typeof sessionId !== 'string' || !sessionId) {
		throw new NonRetriableError('Missing Checkout Session ID');
	}

	const session = await stripe.checkout.sessions.retrieve(sessionId);
	const userId = session.metadata?.userId?.trim();
	const customerId =
		typeof session.customer === 'string'
			? session.customer
			: session.customer?.id;
	const subscriptionId =
		typeof session.subscription === 'string'
			? session.subscription
			: session.subscription?.id;
	if (
		session.mode !== 'subscription' ||
		session.status !== 'complete' ||
		(session.payment_status !== 'paid' &&
			session.payment_status !== 'no_payment_required') ||
		!userId ||
		!customerId ||
		!subscriptionId
	) {
		throw new NonRetriableError(
			'Checkout Session is not eligible for subscription access',
		);
	}

	return { userId, customerId, subscriptionId };
}
