import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NonRetriableError } from 'inngest';
import { readClerkProfile } from './read-clerk-profile.ts';

const profile = {
	id: 'user_fixture',
	username: 'fixture',
	firstName: '  Test',
	lastName: 'Person ',
	imageUrl: 'https://example.test/current-profile.png',
	updatedAt: 1234,
};

test('loads the current profile using only the user id', async () => {
	const calls = [];
	const result = await readClerkProfile(
		{
			async getUser(id) {
				calls.push(id);
				return { ...profile, privateMetadata: { flag: true } };
			},
		},
		profile.id,
	);
	assert.deepEqual(calls, [profile.id]);
	assert.deepEqual(result, {
		userId: profile.id,
		username: 'fixture',
		name: 'Test Person',
		imageUrl: profile.imageUrl,
		updatedAt: 1234,
	});
});

test('accepts Clerk users with no username or names', async () => {
	const result = await readClerkProfile(
		{
			getUser: async () => ({
				...profile,
				firstName: null,
				lastName: null,
				username: null,
			}),
		},
		profile.id,
	);
	assert.equal(result.name, profile.id);
	assert.equal(result.username, profile.id);
});

test('rejects missing and mismatched user ids', async () => {
	const users = { getUser: async () => profile };
	await assert.rejects(readClerkProfile(users, undefined), NonRetriableError);
	await assert.rejects(
		readClerkProfile(users, 'user_other'),
		NonRetriableError,
	);
});

test('keeps Clerk read failures retryable', async () => {
	const unavailable = new Error('Clerk temporarily unavailable');
	await assert.rejects(
		readClerkProfile(
			{
				getUser: async () => {
					throw unavailable;
				},
			},
			profile.id,
		),
		unavailable,
	);
});
