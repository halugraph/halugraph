# agents/compiles/ — compiles, builds and the shared toolchain

Every time you press **Compile**, vibegraph creates a folder named after the time of the request
(`YYYYMMDD-HHMMSS`, local time) and the agent turns the graph into an app there
(procedure: `process/compile.md`).

```
<id>/input/          snapshot of .vg, graphs/ and nodes/ at compile time (vibegraph; read-only)
<id>/compile.json    the compile record: graph, state, times, summary (vibegraph)
<id>/plan.md         the agent's reading of your graph: node → module map, assumptions, questions
<id>/app/            the generated Vite project — src/nodes/<graph>/<nodeId>.js is one file per node
<id>/build.log       output of the build
build/<id>/          the built app (index.html + assets), served at /preview/<id>/
build/latest/        copy of the newest successful build, served at /preview/latest/
package.json         the shared toolchain (vite + libraries the apps use)
node_modules/        installed once by the agent (npm install here); not committed
```

- `build/` and `node_modules/` are ignored by git; the compile folders (inputs, plans, sources) are
  kept, so you can always see what was compiled and what was generated from it.
- The apps have no `node_modules` of their own: Vite finds the toolchain here by walking up the
  folder tree.
- Old compile folders can be deleted when you no longer need them (keep the latest successful one:
  the agent reuses unchanged node modules from it).
- To run a build outside vibegraph, serve `build/<id>/` with any static web server — all URLs in it are
  relative.
