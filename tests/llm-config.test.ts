import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';

const base = {
	HARNESS_ROLE: 'api',
	DATABASE_URL: 'postgres://x@localhost/x',
	AUTH_JWKS_URL: 'https://example.test/jwks',
	AUTH_ISSUER: 'https://example.test/',
	AUTH_AUDIENCE: 'twake-harness',
	APISIX_BASE_URL: 'http://apisix.test',
	APISIX_CONSUMER_KEY: 'k'
};

describe('the time limit of a model call', () => {
	it('is two minutes unless the deployment says otherwise', () => {
		expect(loadConfig(base).llm.timeoutMs).toBe(120_000);
		expect(loadConfig({ ...base, LLM_TIMEOUT_MS: '300000' }).llm.timeoutMs).toBe(300_000);
	});

	// Past five minutes, fetch gives a call up itself, as the headers of the gateway did not come:
	// a longer limit would promise a wait that never happens
	it('refuses, at startup, more than five minutes', () => {
		expect(() => loadConfig({ ...base, LLM_TIMEOUT_MS: '300001' })).toThrow(/LLM_TIMEOUT_MS/);
	});
});

describe('where the model calls go', () => {
	it('is the llm route of APISIX, with its consumer key, unless the deployment sets a gateway', () => {
		expect(loadConfig(base).llm.route).toEqual({
			kind: 'apisix',
			baseUrl: new URL('http://apisix.test'),
			consumerKey: 'k'
		});
		// Empty is unset, as a chart that renders nothing leaves it
		expect(loadConfig({ ...base, LLM_GATEWAY_URL: '', LLM_GATEWAY_KEY: '' }).llm.route.kind).toBe(
			'apisix'
		);
	});

	it('is the Twake gateway, with the key it gave the harness, once the deployment sets both', () => {
		const config = loadConfig({
			...base,
			LLM_GATEWAY_URL: 'http://litellm.ai.svc:4000',
			LLM_GATEWAY_KEY: 'gateway-key'
		});
		expect(config.llm.route).toEqual({
			kind: 'ai-gateway',
			baseUrl: new URL('http://litellm.ai.svc:4000'),
			key: 'gateway-key'
		});
		// APISIX is still the harness's way to the contracts, to Matrix and to the rest
		expect(config.apisix.baseUrl).toEqual(new URL('http://apisix.test'));
	});

	it.each([
		['an address without a key', { LLM_GATEWAY_URL: 'http://litellm.ai.svc:4000' }],
		['a key without an address', { LLM_GATEWAY_KEY: 'gateway-key' }]
	])('refuses, at startup, %s', (_, gateway) => {
		expect(() => loadConfig({ ...base, ...gateway })).toThrow(
			/LLM_GATEWAY_URL and LLM_GATEWAY_KEY go together/
		);
	});

	// An address that already holds the route would have the harness call /v1/v1/chat/completions,
	// which no gateway answers: a mistake every call would pay for, which the start tells instead
	it.each([
		'http://litellm.ai.svc:4000/v1',
		'http://litellm.ai.svc:4000/v1/',
		'http://litellm.ai.svc:4000/ai/v1/chat/completions',
		'http://litellm.ai.svc:4000/chat/completions'
	])('refuses, at startup, the address %s, which holds the route the harness adds', (url) => {
		expect(() => loadConfig({ ...base, LLM_GATEWAY_URL: url, LLM_GATEWAY_KEY: 'k' })).toThrow(
			/LLM_GATEWAY_URL is the root of the gateway/
		);
	});

	// The harness appends its route to the path, and sends the key as a bearer token: a query or a
	// fragment would make it call another path than the gateway's, and credentials make fetch throw
	// on every call
	it.each([
		['credentials', 'http://user:secret@litellm.ai.svc:4000'],
		['a query', 'http://litellm.ai.svc:4000/ai?team=a'],
		['a fragment', 'http://litellm.ai.svc:4000/ai#top']
	])('refuses, at startup, an address with %s, which every call would fail on', (_, url) => {
		expect(() => loadConfig({ ...base, LLM_GATEWAY_URL: url, LLM_GATEWAY_KEY: 'k' })).toThrow(
			/LLM_GATEWAY_URL must hold no credentials, query or fragment/
		);
	});

	// `litellm:4000` is a URL whose scheme is litellm, which a missing http:// makes of a host and a port
	it.each(['litellm:4000', 'litellm.ai.svc', 'ftp://litellm.ai.svc'])(
		'refuses, at startup, %s, which is no http address',
		(url) => {
			expect(() => loadConfig({ ...base, LLM_GATEWAY_URL: url, LLM_GATEWAY_KEY: 'k' })).toThrow(
				/LLM_GATEWAY_URL is not an http or https URL/
			);
		}
	);
});
