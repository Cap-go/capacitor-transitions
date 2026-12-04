import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTransitionController } from './transition-controller';

interface MockStyle {
  [key: string]: unknown;
  removeProperty: ReturnType<typeof vi.fn>;
}

interface MockElement {
  style: MockStyle;
  animate: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  [key: string]: unknown;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockDocument() {
  return {
    dir: 'ltr',
    documentElement: { dir: 'ltr' },
    body: { tagName: 'BODY' },
    activeElement: null as unknown,
  };
}

type MockDocument = ReturnType<typeof createMockDocument>;

function createMockElement(
  doc: MockDocument,
  options: {
    children?: MockElement[];
    querySelectorAll?: (selector: string) => MockElement[];
    finished?: () => Promise<void>;
  } = {},
): MockElement {
  const style: MockStyle = {
    removeProperty: vi.fn((property: string) => {
      const camel = property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      delete style[camel];
    }),
  };
  const attributes = new Map<string, string>();
  const children = options.children ?? [];

  const element: MockElement = {
    tagName: 'DIV',
    isConnected: true,
    classList: { add: vi.fn(), remove: vi.fn() },
    ownerDocument: doc,
    style,
    querySelector: vi.fn(() => null),
    querySelectorAll: vi.fn((selector: string) => options.querySelectorAll?.(selector) ?? []),
    matches: vi.fn(() => false),
    contains: (other: unknown) =>
      other === element || children.some((child) => (child.contains as (o: unknown) => boolean)(other)),
    remove: vi.fn(),
    hasAttribute: (name: string) => attributes.has(name),
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    focus: vi.fn(() => {
      doc.activeElement = element;
    }),
    animate: vi.fn(() => {
      const deferred = createDeferred();
      const finished = options.finished ? options.finished() : Promise.resolve();
      void finished.then(deferred.resolve, deferred.reject);
      return {
        cancel: vi.fn(() => deferred.reject(new Error('cancelled'))),
        effect: {
          target: element,
          getTiming: () => ({ duration: 0 }),
          updateTiming: vi.fn(),
        },
        finished: deferred.promise,
        pause: vi.fn(),
        play: vi.fn(),
        currentTime: 0,
        playbackRate: 1,
      };
    }),
  };

  return element;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('transition style hygiene', () => {
  it('removes will-change from every animated toolbar item after the transition', async () => {
    const doc = createMockDocument();
    const toolbarItem = createMockElement(doc);
    const header = createMockElement(doc, {
      children: [toolbarItem],
      querySelectorAll: (selector) => (selector.includes('toolbar') ? [toolbarItem] : []),
    });
    const pageWithHeader = () =>
      createMockElement(doc, {
        children: [header],
        querySelectorAll: (selector) =>
          selector.includes('[data-cap-header]') && !selector.includes('footer') ? [header] : [],
      });

    const controller = createTransitionController({ platform: 'ios' });
    const first = pageWithHeader();
    await controller.setRoot(first as unknown as HTMLElement, { duration: 0 });
    await controller.push(createMockElement(doc) as unknown as HTMLElement, { duration: 10 });

    // The leaving page's toolbar item was animated with a will-change hint...
    expect(toolbarItem.animate).toHaveBeenCalled();
    // ...which must be removed once the transition is over.
    expect(toolbarItem.style.removeProperty).toHaveBeenCalledWith('will-change');
    expect(toolbarItem.style.willChange).toBeUndefined();
  });
});

describe('interrupted navigation', () => {
  it('does not reset styles of a page that a newer transition is animating', async () => {
    const doc = createMockDocument();
    const controller = createTransitionController({ platform: 'ios' });
    const pageA = createMockElement(doc);
    await controller.setRoot(pageA as unknown as HTMLElement, { duration: 0 });

    const firstAnimation = createDeferred();
    const pageB = createMockElement(doc, { finished: () => firstAnimation.promise });
    const firstNavigation = controller.push(pageB as unknown as HTMLElement, { duration: 100 });
    await vi.waitFor(() => expect(pageB.animate).toHaveBeenCalled());

    const secondAnimation = createDeferred();
    const pageC = createMockElement(doc, { finished: () => secondAnimation.promise });
    const secondNavigation = controller.push(pageC as unknown as HTMLElement, { duration: 100 });

    // Interrupting cancels B's animations; the first navigation then resumes its cleanup.
    await firstNavigation;

    // B is now the leaving page of the second transition and must stay an absolute layer.
    expect(pageB.style.position).toBe('absolute');
    expect(pageB.style.display).not.toBe('none');
    // A is not part of the newer transition, so it is hidden.
    expect(pageA.style.display).toBe('none');
    expect(controller.animating).toBe(true);

    firstAnimation.resolve();
    secondAnimation.resolve();
    await secondNavigation;
    expect(controller.animating).toBe(false);
    expect(pageC.style.position).toBe('relative');
    expect(pageB.style.display).toBe('none');
  });
});

describe('reduced motion', () => {
  it('crossfades instead of sliding when the user prefers reduced motion', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true })),
    );
    const doc = createMockDocument();
    const controller = createTransitionController({ platform: 'ios' });
    await controller.setRoot(createMockElement(doc) as unknown as HTMLElement, { duration: 0 });

    const next = createMockElement(doc);
    await controller.push(next as unknown as HTMLElement);

    expect(next.animate.mock.calls[0][0]).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(next.animate.mock.calls[0][1]).toMatchObject({ duration: 200 });
  });

  it('keeps the slide when respectReducedMotion is disabled', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true })),
    );
    const doc = createMockDocument();
    const controller = createTransitionController({ platform: 'ios', respectReducedMotion: false });
    await controller.setRoot(createMockElement(doc) as unknown as HTMLElement, { duration: 0 });

    const next = createMockElement(doc);
    await controller.push(next as unknown as HTMLElement);

    expect(next.animate.mock.calls[0][0]).toEqual([
      { transform: 'translate3d(99.5%, 0, 0)' },
      { transform: 'translate3d(0%, 0, 0)' },
    ]);
  });
});

describe('focus management', () => {
  it('moves focus into the entering page and restores it when going back', async () => {
    const doc = createMockDocument();
    const button = createMockElement(doc);
    const home = createMockElement(doc, { children: [button] });
    const controller = createTransitionController({ platform: 'ios' });
    await controller.setRoot(home as unknown as HTMLElement, { duration: 0 });

    doc.activeElement = button;
    const details = createMockElement(doc);
    await controller.push(details as unknown as HTMLElement, { duration: 0 });

    expect(details.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect((details.getAttribute as (name: string) => string | null)('tabindex')).toBe('-1');

    await controller.pop({ duration: 0 });

    expect(button.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(doc.activeElement).toBe(button);
  });

  it('leaves focus alone when it is outside the navigating pages', async () => {
    const doc = createMockDocument();
    const outside = createMockElement(doc);
    const controller = createTransitionController({ platform: 'ios' });
    await controller.setRoot(createMockElement(doc) as unknown as HTMLElement, { duration: 0 });

    doc.activeElement = outside;
    const details = createMockElement(doc);
    await controller.push(details as unknown as HTMLElement, { duration: 0 });

    expect(details.focus).not.toHaveBeenCalled();
  });
});

describe('swipe-back release', () => {
  async function createOutlet() {
    class TestHTMLElement {
      ownerDocument = {
        dir: 'ltr',
        documentElement: { dir: 'ltr' },
        defaultView: {
          cancelAnimationFrame: vi.fn(),
          requestAnimationFrame: vi.fn(),
        },
      };
      style = {};
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      releasePointerCapture = vi.fn();
    }

    vi.resetModules();
    vi.stubGlobal('HTMLElement', TestHTMLElement);
    vi.stubGlobal('customElements', { define: vi.fn(), get: vi.fn(() => true) });
    vi.stubGlobal(
      'getComputedStyle',
      vi.fn(() => ({ direction: 'ltr' })),
    );

    const { CapRouterOutlet } = await import('../components/cap-router-outlet');
    const outlet = new CapRouterOutlet() as unknown as {
      controller: unknown;
      swipeBackDepth: number;
      swipeGesturePointer: unknown;
      handleSwipeGesturePointerEnd: (event: PointerEvent) => void;
      finishSwipeGestureBack: ReturnType<typeof vi.fn>;
    };
    outlet.controller = { stack: [{}, {}], stepInteractiveBack: vi.fn() };
    outlet.swipeBackDepth = 1;
    outlet.finishSwipeGestureBack = vi.fn(async () => undefined);
    return outlet;
  }

  function pointerState(samples: { x: number; time: number }[]) {
    const last = samples[samples.length - 1];
    return {
      pointerId: 1,
      startX: samples[0].x,
      startY: 0,
      currentX: last.x,
      currentY: 0,
      width: 400,
      startTime: samples[0].time,
      dragging: true,
      transitionStarted: true,
      samples,
    };
  }

  it('cancels when the finger flicks back before release, even past halfway', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const outlet = await createOutlet();
    // Dragged 300px to the right over 600ms, then flicked back 40px in the last 50ms.
    outlet.swipeGesturePointer = pointerState([
      { x: 0, time: 400 },
      { x: 300, time: 950 },
    ]);

    outlet.handleSwipeGesturePointerEnd({ pointerId: 1, clientX: 260, clientY: 0 } as PointerEvent);

    const [shouldComplete, releaseDuration] = outlet.finishSwipeGestureBack.mock.calls[0];
    expect(shouldComplete).toBe(false);
    // The page springs back with an animation instead of jumping.
    expect(releaseDuration).toBeGreaterThan(0);
    vi.restoreAllMocks();
  });

  it('animates the spring-back when released slowly below the threshold', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(2000);
    const outlet = await createOutlet();
    // Moved 120px, then rested for a second before lifting the finger.
    outlet.swipeGesturePointer = pointerState([
      { x: 0, time: 0 },
      { x: 120, time: 1000 },
    ]);

    outlet.handleSwipeGesturePointerEnd({ pointerId: 1, clientX: 120, clientY: 0 } as PointerEvent);

    const [shouldComplete, releaseDuration] = outlet.finishSwipeGestureBack.mock.calls[0];
    expect(shouldComplete).toBe(false);
    expect(releaseDuration).toBeGreaterThan(100);
    expect(releaseDuration).toBeLessThanOrEqual(540);
    vi.restoreAllMocks();
  });

  it('completes on a quick flick even when the page moved less than halfway', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const outlet = await createOutlet();
    // Slow drag to 100px, then a fast 80px flick in the last 60ms.
    outlet.swipeGesturePointer = pointerState([
      { x: 0, time: 0 },
      { x: 100, time: 940 },
    ]);

    outlet.handleSwipeGesturePointerEnd({ pointerId: 1, clientX: 180, clientY: 0 } as PointerEvent);

    expect(outlet.finishSwipeGestureBack.mock.calls[0][0]).toBe(true);
    vi.restoreAllMocks();
  });

  it('passes the release duration to the controller when a swipe is cancelled', async () => {
    const outlet = (await createOutlet()) as unknown as {
      controller: { stack: unknown[]; endInteractiveBack: ReturnType<typeof vi.fn> };
      swipeBackDepth: number;
    };
    const { CapRouterOutlet } = await import('../components/cap-router-outlet');
    const endInteractiveBack = vi.fn(async () => undefined);
    outlet.controller = { stack: [{}, {}], endInteractiveBack };

    await (
      CapRouterOutlet.prototype as unknown as {
        finishSwipeGestureBack: (shouldComplete: boolean, releaseDuration: number) => Promise<void>;
      }
    ).finishSwipeGestureBack.call(outlet, false, 240);

    expect(endInteractiveBack).toHaveBeenCalledWith(false, 240, true);
  });
});
