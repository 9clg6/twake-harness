import { describe, expect, it } from 'vitest';

import { attributionOf, callerOf, emailIdentifier } from '../src/agent/attribution.js';

// The names are those of the quota contracts' services, for the harness: a turn the owner started,
// the wake-up of an activity, a suggestion, the composition of a brief, and the sorting of the
// messages of a channel, which is no turn
describe('whose a model call is, and why', () => {
	it.each([
		['owner', 'harness.turn', 'user'],
		['event', 'harness.wakeup', 'system'],
		['suggestion', 'harness.suggestion', 'system'],
		['brief', 'harness.brief', 'system'],
		['room-sort', 'harness.room-sort', 'system']
	] as const)(
		'is, for the origin %s, the service detail %s, started by the %s',
		(origin, serviceDetail, initiator) => {
			expect(attributionOf('alice@example.org', origin)).toEqual({
				user: 'email:alice@example.org',
				serviceDetail,
				initiator
			});
		}
	);

	it('names the owner by the address of their token, as it was written', () => {
		expect(attributionOf('Alice.Martin@Example.ORG', 'owner').user).toBe(
			'email:Alice.Martin@Example.ORG'
		);
	});

	// The organization agent is not a person: its principal is the word org. A call that names no
	// user is the deployment's usage, as the quota contracts say, never a person's.
	it.each([
		['the organization agent', 'org'],
		['a token whose subject is no address', 'f47ac10b-58cc-4372-a567-0e02b2c3d479'],
		['an address with a space', 'alice @example.org'],
		['an address with two at signs', 'alice@example.org@example.com'],
		['nothing', '']
	])('names no user for %s', (_, principal) => {
		expect(emailIdentifier(principal)).toBeNull();
		expect(attributionOf(principal, 'owner')).toEqual({
			user: null,
			serviceDetail: 'harness.turn',
			initiator: 'user'
		});
	});

	// A typed identifier is at most 320 characters long, its kind included: an address of 314
	it('names no user whose identifier would be longer than the contracts allow', () => {
		const atTheLimit = `${'a'.repeat(302)}@example.org`;
		expect(atTheLimit).toHaveLength(314);
		expect(emailIdentifier(atTheLimit)).toBe(`email:${atTheLimit}`);
		expect(emailIdentifier(`a${atTheLimit}`)).toBeNull();
	});
});

// The principal of a person is the subject of their token. A deployment whose tokens carry an opaque
// subject instead of an address would have every call of every owner counted as the deployment's
// own, which no quota refuses: the log says it, where nothing else would
describe('the caller of a model call, and what the log says of a call that names no one', () => {
	function logged(): {
		readonly lines: { fields: Record<string, unknown>; msg: string }[];
		readonly log: { warn(fields: Record<string, unknown>, msg: string): void };
	} {
		const lines: { fields: Record<string, unknown>; msg: string }[] = [];
		return {
			lines,
			log: {
				warn(fields, msg) {
					lines.push({ fields, msg });
				}
			}
		};
	}

	it('is whose the principal is, and says nothing, when the principal is an address', () => {
		const { lines, log } = logged();
		expect(callerOf('alice@example.org', 'brief', log)).toEqual(
			attributionOf('alice@example.org', 'brief')
		);
		expect(lines).toEqual([]);
	});

	it('warns, with the principal, when a person’s principal is no address, whose calls are then no one’s', () => {
		const { lines, log } = logged();
		const subject = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
		expect(callerOf(subject, 'owner', log).user).toBeNull();
		expect(lines).toEqual([
			{
				fields: { principal: subject },
				msg: 'model call names no user: the principal is no email address'
			}
		]);
	});

	it('says nothing of the organization agent, which is no person’s and names no one by design', () => {
		const { lines, log } = logged();
		expect(callerOf('org', 'owner', log).user).toBeNull();
		expect(lines).toEqual([]);
	});
});
