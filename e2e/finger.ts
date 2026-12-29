/**
 * Real touch input for the specs: through CDP, with pauses, as Chromium tells a tap from a drag by time and travel.
 * `page.touchscreen` only taps.
 */
import type { CDPSession, Page } from '@playwright/test';

export type Pt = { x: number; y: number };

export class Finger {
  private constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}
  static async of(page: Page): Promise<Finger> {
    return new Finger(page, await page.context().newCDPSession(page));
  }
  private send(type: 'touchStart' | 'touchMove' | 'touchEnd', points: Pt[]) {
    return this.cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ ...p, id })) });
  }
  drag(from: Pt, by: Pt): Promise<void> {
    return this.move([from], by);
  }
  /** Two fingers side by side. */
  dragTwo(from: Pt, by: Pt): Promise<void> {
    return this.move([{ x: from.x - 40, y: from.y }, { x: from.x + 40, y: from.y }], by);
  }
  private async move(from: Pt[], by: Pt): Promise<void> {
    await this.send('touchStart', from);
    for (let k = 1; k <= 8; k++) {
      await this.page.waitForTimeout(16);
      await this.send('touchMove', from.map((p) => ({ x: p.x + (by.x * k) / 8, y: p.y + (by.y * k) / 8 })));
    }
    await this.send('touchEnd', []);
    await this.page.waitForTimeout(50);
  }
  async pinch(at: Pt, from: number, to: number): Promise<void> {
    const pair = (d: number) => [{ x: at.x - d / 2, y: at.y }, { x: at.x + d / 2, y: at.y }];
    await this.send('touchStart', pair(from));
    for (let k = 1; k <= 8; k++) {
      await this.page.waitForTimeout(16);
      await this.send('touchMove', pair(from + ((to - from) * k) / 8));
    }
    await this.send('touchEnd', []);
    await this.page.waitForTimeout(50);
  }
  /** A long press. Headless Chromium never makes it a `contextmenu`, so the event Android Chrome sends is sent here. */
  async hold(at: Pt): Promise<void> {
    await this.send('touchStart', [at]);
    await this.page.waitForTimeout(500);
    await this.page.evaluate(({ x, y }) => {
      const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerType: 'touch' };
      document.elementFromPoint(x, y)!.dispatchEvent(new PointerEvent('contextmenu', init));
    }, at);
    await this.send('touchEnd', []);
  }
}
