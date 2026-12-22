-- How sure the decision model was that the messages behind a suggestion arrange a meeting, kept
-- until the purge counts how the suggestion ended (harness_suggestions_closed_total) and forgets it.
-- Null when the words decided, for a second try, and for the rows a replica of the previous version
-- writes during a rollout.
alter table suggestions
	add column probability double precision;
