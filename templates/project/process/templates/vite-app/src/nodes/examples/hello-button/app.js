/**
 * vibegraph node  app
 * type            output
 * graph           examples/hello-button
 * action          A tiny page titled “Hello button”: the button and the click counter, centred on a dark background
 *
 * Ports: in content (elements, fan-in in wire order), title (text), style (CSS text, or theme
 *        variables { accent: '#f0a' } → --vg-accent on the page root)
 * The output node builds the page: it owns the root layout and mounts it into #app on start().
 */
import { h } from '../../../vg-runtime.js';

export default function node_app(ctx) {
  const root = h('main', { class: 'vg-output vg-output--centered' });
  const slots = []; // content by wire slot, so the page order follows the graph's wire order
  const styleEl = h('style', { 'data-vg-style': ctx.id });
  const themeVars = new Set(); // CSS variables this node set on <html>, removed on dispose
  let unmount = null;

  const toNode = (value) => {
    if (value && typeof value === 'object' && 'nodeType' in value) return value;
    if (value === null || value === undefined) return null;
    return h('p', { class: 'vg-text' }, String(value));
  };
  const render = () => root.replaceChildren(...slots.filter(Boolean));

  document.title = 'Hello button';

  return {
    inputs: {
      content(value, info) {
        const slot = info && info.slot >= 0 ? info.slot : slots.length;
        slots[slot] = toNode(value);
        render();
      },
      title(value) {
        document.title = String(value ?? '');
      },
      style(value) {
        if (typeof value === 'string') styleEl.textContent = value;
        else if (value && typeof value === 'object') {
          // Theme variables of style.css: { accent } → --vg-accent; explicit "--name" keys stay as they are.
          // Set on <html> so the body background, overlays and banners follow the theme too.
          for (const [k, v] of Object.entries(value)) {
            const name = k.startsWith('--') ? k : `--vg-${k}`;
            document.documentElement.style.setProperty(name, String(v));
            themeVars.add(name);
          }
        }
      },
    },
    start() {
      document.head.appendChild(styleEl);
      unmount = ctx.app.mount(root);
    },
    dispose() {
      if (unmount) unmount();
      styleEl.remove();
      for (const name of themeVars) document.documentElement.style.removeProperty(name);
    },
  };
}
