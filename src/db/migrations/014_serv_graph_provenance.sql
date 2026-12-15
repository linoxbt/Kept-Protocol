-- Graph Sharding provenance on metered SERV calls. A row a graph answered now stores the graph
-- prompt's version and sha256 in prompt_version / prompt_sha256 (not the direct prompt's), and:
--   route       'graph' or 'direct' (the route that answered, or was tried last when the call failed)
--   graph_id    the graph configured for the call site, also when it fell back
--   graph_error why that graph fell back to the direct route (transport error, 429, invalid output)
--   serv_tools  serv_* tools that actually ran (a graph runs none)
--   attempts    physical requests made for this call (graph runs, retries, the fallback)
-- Existing rows keep nulls; model_id keeps its old encoding, so the status page reads both.
alter table serv_calls add column if not exists route text;
alter table serv_calls add column if not exists graph_id text;
alter table serv_calls add column if not exists graph_error text;
alter table serv_calls add column if not exists serv_tools integer;
alter table serv_calls add column if not exists attempts integer;
