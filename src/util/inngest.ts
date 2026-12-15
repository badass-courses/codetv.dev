import { purgeCache } from '@netlify/functions';
import { NETLIFY_PERSONAL_ACCESS_TOKEN } from 'astro:env/server';
import { Inngest, EventSchemas, NonRetriableError } from 'inngest';
import type { InvocationResult } from 'inngest/types';
import type Stripe from 'stripe';

import {
	createPerson,
	getPersonByClerkId,
	updatePerson,
	updatePersonFromClerk,
	updatePersonSubscription,
} from './sanity';
import { cloudinary } from './cloudinary';
import { stripe } from './stripe';
import { readCompletedCheckout } from './read-completed-checkout';
import { clerk } from './clerk';
import { readClerkProfile } from './read-clerk-profile';
import { sendDiscordMessage } from './discord';

type ClerkWebhookUser = {
	data: {
		id: string;
	};
};

type Events = {
	'clerk/user.updated': ClerkWebhookUser;
	'clerk/user.created': ClerkWebhookUser;
	'internal/stripe.subscription.retrieve': {
		data: {
			subscriptionId: string;
		};
	};
	'internal/stripe.product.retrieve': {
		data: {
			productId: string;
		};
	};
	'internal/clerk.user.update-subscription': {
		data: {
			clerkUserId: string;
			stripeCustomerId: string;
			subscriptionStatus: string;
			productName: string;
		};
	};
	'internal/sanity.person.update-subscription': {
		data: {
			sanityUserId: string;
			stripeCustomerId: string;
			subscriptionStatus: string;
			productName: string;
		};
	};
	'internal/netlify.cache-tag.invalidate': {
		data: {
			cacheTag: string;
		};
	};
	'stripe/checkout.session.completed': {
		data: {
			object: { id: string };
		};
	};
	'stripe/customer.subscription.updated': {
		data: {
			object: {
				id: string;
				cancel_at_period_end: boolean;
			};
		};
	};
	'stripe/customer.subscription.deleted': {
		data: {
			object: {
				id: string;
			};
		};
	};
	'codetv/user.profile.update': {
		data: {
			id: string;
			username: string;
			bio: string;
			links: Array<{ label: string; url: string }>;
		};
	};
};

export const schemas = new EventSchemas().fromRecord<Events>();

export const inngest = new Inngest({
	id: 'codetv',
	schemas,
	eventKey: import.meta.env.INNGEST_EVENT_KEY,
});

export const handleClerkUserCreatedOrUpdatedWebhook = inngest.createFunction(
	{ id: 'clerk/user-created-or-updated' },
	[{ event: 'clerk/user.created' }, { event: 'clerk/user.updated' }],
	async ({ event, step }) => {
		const {
			userId: user_id,
			username,
			name,
			imageUrl,
			updatedAt,
		} = await step.run('clerk/read-current-user-profile', () =>
			readClerkProfile(clerk.users, event.data.id),
		);

		const checkUser = step.run(
			'sanity/find-user-from-clerk-profile',
			async () => {
				// use Clerk ID to look for an existing user in Sanity
				return getPersonByClerkId({ user_id });
			},
		);

		const uploadPhoto = step.run(
			'cloudinary/upload-current-clerk-profile-photo',
			async () => {
				return cloudinary.uploader.upload(imageUrl, {
					public_id: user_id + '-' + updatedAt,
					folder: 'codetv/people',
					overwrite: false,
				});
			},
		);

		const [user, photo] = await Promise.all([checkUser, uploadPhoto]);

		if (!user) {
			await step.run('sanity/create-user-from-clerk-profile', async () => {
				return createPerson(name, user_id, username, photo);
			});
		} else {
			await step.run('sanity/update-user-from-clerk-profile', async () => {
				return updatePersonFromClerk(user._id, {
					name,
					username,
					photo,
				});
			});
		}

		// TODO update Clerk user with Sanity external ID
	},
);

// TODO verify Stripe webhook signature: https://www.inngest.com/docs/platform/webhooks#verifying-request-signatures
// export const handleStripeSubscriptionChangeWebhook = inngest.createFunction(
// 	{ id: 'stripe/subscription-changed' },
// 	[{ event: 'stripe/checkout.session.completed'},{ event: 'stripe/customer.subscription.updated'},{ event: 'stripe/customer.subscription.deleted'}],
// 	async ({ event, step }) => {
// 		/**
// 		 * TODO Inngest doesn't support webhook signature validation yet
// 		 * @see https://www.inngest.com/docs/platform/webhooks#advanced-configuration
// 		 */
// 		// const { type, data } = await step.run('validate-stripe-webhook-signature', async () => {
// 		// 	return validateWebhookSignature(event)
// 		// });
// 	},
// )

const invalidateNetlifyProfileCacheTag = inngest.createFunction(
	{ id: 'netlify/invalidate-cache-tag' },
	{ event: 'internal/netlify.cache-tag.invalidate' },
	async function ({ event, step }) {
		return step.run('netlify/invalidate-cache-tag', async () => {
			return purgeCache({
				siteID: '38f74995-47a6-4a22-9cd6-6ccc0ba17d4e',
				tags: [event.data.cacheTag],
				token: NETLIFY_PERSONAL_ACCESS_TOKEN,
			});
		});
	},
);

// Keep the serialized step contract focused on what the invoking functions read.
type StripeSubscriptionStepResult = Pick<Stripe.Subscription, 'status'> & {
	customer: string | { id: string };
	items: { data: Array<{ plan: { product: string | { id: string } | null } }> };
};

const retrieveStripeSubscription = inngest.createFunction(
	{ id: 'stripe/subscription.retrieve' },
	{ event: 'internal/stripe.subscription.retrieve' },
	async function ({ event, step }): Promise<StripeSubscriptionStepResult> {
		return step.run('stripe/retrieve-subscription', async () => {
			return stripe.subscriptions.retrieve(event.data.subscriptionId);
		});
	},
);

const retrieveStripeProduct = inngest.createFunction(
	{ id: 'stripe/product.retrieve' },
	{ event: 'internal/stripe.product.retrieve' },
	async function ({ event, step }): Promise<Stripe.Product> {
		return step.run('stripe/retrieve-product', async () => {
			if (!event.data.productId) {
				throw new NonRetriableError('No product ID found');
			}

			return stripe.products.retrieve(event.data.productId);
		});
	},
);

const updateClerkUserSubscription = inngest.createFunction(
	{ id: 'clerk/user.subscription.update' },
	{ event: 'internal/clerk.user.update-subscription' },
	async ({ event, step }) => {
		return step.run('clerk/update-subscription-details', async () => {
			return clerk.users.updateUserMetadata(event.data.clerkUserId, {
				publicMetadata: {
					stripe: {
						customer: event.data.stripeCustomerId,
						status: event.data.subscriptionStatus,
						level: event.data.productName,
					},
				},
			});
		});
	},
);

const updateSanityPersonSubscription = inngest.createFunction(
	{ id: 'sanity/person.subscription.update' },
	{ event: 'internal/sanity.person.update-subscription' },
	async ({ event, step }) => {
		return step.run('sanity/update-subscription-details', async () => {
			return updatePersonSubscription(event.data.sanityUserId, {
				customer: event.data.stripeCustomerId,
				status: event.data.subscriptionStatus,
				level: event.data.productName,
				date: new Date(),
			});
		});
	},
);

const handleUpdateUserProfile = inngest.createFunction(
	{ id: 'codetv/user.profile.update' },
	{ event: 'codetv/user.profile.update' },
	async function ({ event, step }) {
		const { id, username, bio, links } = event.data;

		// send update to Sanity
		const updateSanityUser = step.run('sanity/update-user', async () => {
			return updatePerson(id, { bio, links });
		});

		// invalidate Netlify cache
		const purgeCache = step.invoke('netlify/invalidate-cache-tag', {
			function: invalidateNetlifyProfileCacheTag,
			data: {
				cacheTag: `profile-${username ?? ''}`,
			},
		});

		await Promise.all([updateSanityUser, purgeCache]);
	},
);

export const handleStripeSubscriptionCompletedWebhook = inngest.createFunction(
	{ id: 'stripe/subscription-changed' },
	{ event: 'stripe/checkout.session.completed' },
	async ({ event, step }) => {
		const { userId, customerId, subscriptionId } = await step.run(
			'stripe/read-completed-checkout',
			async () => readCompletedCheckout(stripe, event.data.object?.id),
		);

		const subscription = await step.invoke(
			'stripe/retrieve-checkout-subscription',
			{
				function: retrieveStripeSubscription,
				data: { subscriptionId },
			},
		);
		const subscriptionCustomerId =
			typeof subscription.customer === 'string'
				? subscription.customer
				: subscription.customer.id;
		if (subscriptionCustomerId !== customerId) {
			throw new NonRetriableError(
				'Checkout customer does not match subscription',
			);
		}

		const getStripeProduct = step.invoke('stripe/retrieve-product', {
			function: retrieveStripeProduct,
			data: {
				productId: subscription.items.data.at(0)?.plan?.product as string,
			},
		});

		const getSanityUser = step.run('sanity/find-checkout-owner', async () => {
			return getPersonByClerkId({ user_id: userId });
		});

		const updateStripeMetadata = step.run(
			'stripe/update-metadata',
			async () => {
				return stripe.customers.update(customerId, {
					metadata: {
						userId: userId,
					},
				});
			},
		);

		const [product, user] = await Promise.all([
			getStripeProduct,
			getSanityUser,
			updateStripeMetadata,
		]);

		if (!user) {
			throw new NonRetriableError('no user found');
		}

		const updateClerkUser = step.invoke('clerk-update-user-subscription', {
			function: updateClerkUserSubscription,
			data: {
				clerkUserId: userId,
				stripeCustomerId: customerId,
				subscriptionStatus: subscription.status,
				productName: product.name,
			},
		});

		const updateSanityUser = step.invoke('sanity-update-person-subscription', {
			function: updateSanityPersonSubscription,
			data: {
				sanityUserId: user._id,
				stripeCustomerId: customerId,
				subscriptionStatus: subscription.status,
				productName: product.name,
			},
		});

		const sendMessage = step.run('discord-send-message', async () => {
			const n = user.name;
			const p = product.name;
			const s = subscription.status;

			return sendDiscordMessage({
				content: `New supporter! ${n} joined as a ${p} (${s})`,
			});
		});

		const purgeCache = step.invoke('netlify/invalidate-cache-tag', {
			function: invalidateNetlifyProfileCacheTag,
			data: {
				cacheTag: `profile-${user.slug?.current ?? ''}`,
			},
		});

		await Promise.all([
			updateClerkUser,
			updateSanityUser,
			sendMessage,
			purgeCache,
		]);
	},
);

export const handleStripeSubscriptionUpdatedWebhook = inngest.createFunction(
	{ id: 'stripe/subscription-updated' },
	[
		{ event: 'stripe/customer.subscription.updated' },
		{ event: 'stripe/customer.subscription.deleted' },
	],
	async ({ event, step }) => {
		const data = event.data;

		const subscription = await step.invoke('stripe/retrieve-subscription', {
			function: retrieveStripeSubscription,
			data: {
				subscriptionId: data.object.id,
			},
		});

		const retrieveCustomer = step.run('stripe/retrieve-customer', async () => {
			return stripe.customers.retrieve(subscription.customer as string);
		}) as InvocationResult<Stripe.Customer>;

		const retrieveProduct = step.invoke('stripe/retrieve-product', {
			function: retrieveStripeProduct,
			data: {
				productId: subscription.items.data.at(0)?.plan?.product as string,
			},
		});

		const [customer, product] = await Promise.all([
			retrieveCustomer,
			retrieveProduct,
		]);

		if (!customer) {
			throw new NonRetriableError('No customer found');
		}

		const getSanityUser = step.run(
			'sanity/check-for-existing-user',
			async () => {
				return getPersonByClerkId({ user_id: customer.metadata.userId });
			},
		);

		const updateClerkUser = step.invoke('clerk-update-user-subscription', {
			function: updateClerkUserSubscription,
			data: {
				clerkUserId: customer.metadata.userId,
				stripeCustomerId: subscription.customer as string,
				subscriptionStatus: subscription.status,
				productName: product.name,
			},
		});

		const [user] = await Promise.all([getSanityUser, updateClerkUser]);

		if (!user) {
			throw new NonRetriableError('unable to find user');
		}

		const updateSanityPerson = step.invoke(
			'sanity-update-person-subscription',
			{
				function: updateSanityPersonSubscription,
				data: {
					sanityUserId: user._id,
					stripeCustomerId: subscription.customer as string,
					subscriptionStatus: subscription.status,
					productName: product.name,
				},
			},
		);

		const purgeCache = step.invoke('netlify/invalidate-cache-tag', {
			function: invalidateNetlifyProfileCacheTag,
			data: {
				cacheTag: `profile-${user.slug?.current ?? ''}`,
			},
		});

		const sendMessage = step.run('discord-send-message', async () => {
			const n = user.name;
			const p = product.name;
			const s = subscription.status;
			const msg = `${n} updated their subscription to ${p} (${s})`;

			return sendDiscordMessage({
				content: msg,
			});
		});

		await Promise.all([updateSanityPerson, sendMessage, purgeCache]);
	},
);

export const functions = [
	handleClerkUserCreatedOrUpdatedWebhook,
	handleStripeSubscriptionCompletedWebhook,
	handleStripeSubscriptionUpdatedWebhook,
	retrieveStripeSubscription,
	retrieveStripeProduct,
	updateClerkUserSubscription,
	updateSanityPersonSubscription,
	invalidateNetlifyProfileCacheTag,
	handleUpdateUserProfile,
];
