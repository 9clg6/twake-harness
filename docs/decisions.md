# Decisions

Decisions taken on twake-harness, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-06, [Architecture] The AI gateway is a configuration switch, and APISIX stays the default

- Decision: The harness sends its model calls to the Twake AI gateway when `LLM_GATEWAY_URL` and `LLM_GATEWAY_KEY` are both set, at `{LLM_GATEWAY_URL}/v1/chat/completions` with the key as a bearer token. With neither set it calls the `llm` route of APISIX as before. One without the other, or a URL that ends in `/v1`, refuses the start.
- Decided by: agent (session on the AI quotas work), to be confirmed by the harness maintainers.
- Why: Dev must keep working until the gateway is deployed, so the move is a setting. The root URL is how Mail configures its gateway (`scribe.url`), so that the two applications set it the same way. The bearer scheme and the `/v1/chat/completions` path are those of LiteLLM; that the deployed gateway takes them is a hypothesis nobody ran.
- Scope: `src/llm/client.ts`, `src/config.ts`, the chart (`config.llmGatewayUrl`, `secretEnv.LLM_GATEWAY_KEY`), `docs/configuration.md`.
