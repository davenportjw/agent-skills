// Ensure verifier/headless environments that set AST_GRAPH_DISABLE_HOOKS=1 do not silence hook tests.
delete process.env.AST_GRAPH_DISABLE_HOOKS;
