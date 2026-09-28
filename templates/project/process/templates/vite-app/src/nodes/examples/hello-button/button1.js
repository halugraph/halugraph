/**
 * vibegraph node  button1
 * type            ui/button
 * graph           examples/hello-button
 * action          A big friendly “Click me” button
 *
 * Ports: in label (text), enabled (bool) · out element (HTMLButtonElement), clicked (bang), pressed (bool)
 */
import { h } from '../../../vg-runtime.js';

export default function node_button1(ctx) {
  const el = h('button', { class: 'vg-button vg-button--primary vg-button--big', type: 'button' }, 'Click me');

  const setPressed = (down) => {
    if (ctx.lastValue('pressed') !== down) ctx.emit('pressed', down);
  };
  ctx.listen(el, 'click', () => ctx.bang('clicked'));
  ctx.listen(el, 'pointerdown', () => setPressed(true));
  ctx.listen(el, 'pointerup', () => setPressed(false));
  ctx.listen(el, 'pointerleave', () => setPressed(false));
  ctx.listen(el, 'pointercancel', () => setPressed(false));

  ctx.emit('pressed', false);
  ctx.emit('element', el);

  return {
    inputs: {
      label(value) {
        el.textContent = String(value ?? '');
      },
      enabled(value) {
        el.disabled = value === false || value === 0 || value === 'false';
      },
    },
  };
}
