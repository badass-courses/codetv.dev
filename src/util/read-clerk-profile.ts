import type { User } from '@clerk/backend';
import { NonRetriableError } from 'inngest';

type ProfileUser = Pick<
	User,
	'id' | 'firstName' | 'lastName' | 'username' | 'imageUrl' | 'updatedAt'
>;

/** Load the current Clerk profile and retain only the fields needed for sync. */
export async function readClerkProfile(
	users: { getUser(id: string): Promise<ProfileUser> },
	userId: unknown,
) {
	if (typeof userId !== 'string' || !userId.trim()) {
		throw new NonRetriableError('Missing Clerk user ID');
	}

	const user = await users.getUser(userId);
	if (user.id !== userId) {
		throw new NonRetriableError('Clerk returned a different user');
	}

	const username = user.username || user.id;
	const name = [user.firstName, user.lastName]
		.map((part) => part?.trim())
		.filter(Boolean)
		.join(' ');

	return {
		userId: user.id,
		username,
		name: name || username,
		imageUrl: user.imageUrl,
		updatedAt: user.updatedAt,
	};
}
