/**
 * App bootstrap — creates the shared app services, builds the ENTRY graph and starts it.
 *
 * The compiler agent edits exactly two things here:
 *   1. the `entry` import → the compiled graph's wiring module (src/graphs/<graph>.js)
 *   2. the app `name` → the compiled graph's name (it namespaces localStorage keys)
 * Everything else stays as is.
 */
import './style.css';
import { createApp } from './vg-runtime.js';
import entry from './graphs/examples/hello-button.js'; // ← the compiled entry graph

const app = createApp({ name: 'examples/hello-button', root: '#app' });

// Surface uncaught errors in the page (the artist watches the preview, not the console).
const onError = (event) => app.reportError(event.error || event.message);
const onRejection = (event) => app.reportError(event.reason);
window.addEventListener('error', onError);
window.addEventListener('unhandledrejection', onRejection);

const graph = entry({ app });
graph.start();

// Debug handle for the browser console: __vg.graph.lastValue('slider1', 'value'), __vg.app.state.snapshot() …
window.__vg = { app, graph };

// Vite dev server: this module accepts hot updates, so editing a node module re-runs the bootstrap
// after tearing the old app down (no full page reload, no duplicated listeners or elements).
if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(() => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    graph.dispose();
    app.dispose();
  });
}
