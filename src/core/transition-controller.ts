/**
 * Transition Controller
 * Orchestrates page transitions and manages the navigation stack
 */

import {
  createTransition,
  createReducedMotionTransition,
  prefersReducedMotion,
  clearAnimationTargetStyles,
  waitForAnimations,
  cancelAnimations,
  getDefaultDuration,
  getDefaultEasing,
  resolveEasing,
  detectPlatform,
} from './animations';
import type {
  TransitionConfig,
  TransitionGlobalConfig,
  TransitionResult,
  PageState,
  NavigationEvent,
  TransitionLifecycle,
  TransitionAnimationOptions,
  NavigationAction,
  TransitionDirection,
} from './types';
import {
  supportsViewTransitions,
  runViewTransition,
  injectViewTransitionsCSS,
  setViewTransitionName,
  clearViewTransitionName,
} from './view-transitions';

/** Default global configuration */
const DEFAULT_CONFIG: Required<TransitionGlobalConfig> = {
  platform: 'auto',
  duration: 0, // Will use platform default
  easing: '', // Will use platform default
  useViewTransitions: false,
  detectPlatform,
  respectReducedMotion: true,
  manageFocus: true,
};

const IOS_RELEASE_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const IOS_CANCEL_EASING = 'cubic-bezier(1, 0, 0.68, 0.28)';

interface InteractiveBackTransition {
  enteringState: PageState;
  leavingState: PageState;
  animations: Animation[];
  animationDurations: number[];
  duration: number;
  progress: number;
  navigationId: number;
}

interface FocusSnapshot {
  /** Element focused when the transition started */
  element: Element | null;
  /** Whether that element was inside the leaving page at that moment */
  inLeavingPage: boolean;
}

/**
 * Transition Controller
 * Central manager for all page transitions
 */
export class TransitionController {
  private config: Required<TransitionGlobalConfig>;
  private pageStack: PageState[] = [];
  private currentAnimations: Animation[] = [];
  private isAnimating = false;
  private interactiveBackTransition: InteractiveBackTransition | null = null;
  /** Finished interactive animations kept on screen until the router renders the destination. */
  private lingeringAnimations: Animation[] = [];
  /** Incremented for every navigation so a superseded one does not clean up the newer transition. */
  private navigationId = 0;
  private activeTransitionElements = new Set<HTMLElement>();
  /** Animations skipped by a superseded navigation whose hints the next completed navigation clears. */
  private deferredHintAnimations: Animation[] = [];
  private lifecycleCallbacks: Map<string, TransitionLifecycle> = new Map();
  /** Element that had focus when a page was left, restored when navigating back to it. */
  private focusMemory = new WeakMap<HTMLElement, HTMLElement>();

  constructor(config: TransitionGlobalConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    // Inject View Transitions CSS if using that feature
    if (this.config.useViewTransitions && supportsViewTransitions()) {
      injectViewTransitionsCSS();
    }
  }

  /**
   * Get the resolved platform
   */
  get platform(): 'ios' | 'android' {
    if (this.config.platform === 'ios') {
      return 'ios';
    }
    if (this.config.platform === 'android') {
      return 'android';
    }
    return this.config.detectPlatform();
  }

  /**
   * Get the current page state
   */
  get currentPage(): PageState | undefined {
    return this.pageStack[this.pageStack.length - 1];
  }

  /**
   * Get the page stack
   */
  get stack(): readonly PageState[] {
    return this.pageStack;
  }

  /**
   * Check if an animation is in progress
   */
  get animating(): boolean {
    return this.isAnimating;
  }

  /**
   * Update global configuration
   */
  configure(config: Partial<TransitionGlobalConfig>): void {
    this.config = { ...this.config, ...config };
    if (this.config.useViewTransitions && supportsViewTransitions()) {
      injectViewTransitionsCSS();
    }
  }

  /**
   * Register lifecycle callbacks for a page
   */
  registerLifecycle(pageId: string, lifecycle: TransitionLifecycle): void {
    this.lifecycleCallbacks.set(pageId, lifecycle);
  }

  /**
   * Unregister lifecycle callbacks for a page
   */
  unregisterLifecycle(pageId: string): void {
    this.lifecycleCallbacks.delete(pageId);
  }

  /**
   * Create a page state from an element
   */
  createPageState(element: HTMLElement, options: { id?: string; data?: Record<string, unknown> } = {}): PageState {
    const id = options.id || `page-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    // Find header, content, footer within the page
    const header = element.querySelector(
      '[data-cap-header], .cap-header, cap-header, [slot="header"]',
    ) as HTMLElement | null;
    const content = element.querySelector(
      '[data-cap-content], .cap-content, cap-content, [slot="content"]',
    ) as HTMLElement | null;
    const footer = element.querySelector(
      '[data-cap-footer], .cap-footer, cap-footer, [slot="footer"]',
    ) as HTMLElement | null;

    return {
      id,
      element,
      header: header || undefined,
      content: content || undefined,
      footer: footer || undefined,
      isActive: false,
      data: options.data,
    };
  }

  /**
   * Navigate to a new page (push)
   */
  async push(enteringEl: HTMLElement, config: TransitionConfig = {}): Promise<TransitionResult> {
    return this.navigate(enteringEl, { ...config, direction: 'forward' });
  }

  /**
   * Navigate back (pop)
   */
  async pop(config: TransitionConfig = {}): Promise<TransitionResult> {
    if (this.pageStack.length <= 1) {
      return { success: false, duration: 0, error: new Error('Cannot pop: no page to go back to') };
    }

    const leavingState = this.pageStack[this.pageStack.length - 1];
    const enteringState = this.pageStack[this.pageStack.length - 2];

    return this.navigateWithStates(enteringState, leavingState, { ...config, direction: 'back' }, () => {
      // Remove the leaving page from stack after animation
      this.pageStack.pop();
    });
  }

  /**
   * Start an interactive iOS-style back transition using the cached previous page.
   */
  beginInteractiveBack(config: TransitionConfig = {}): boolean {
    if (this.pageStack.length <= 1 || this.isAnimating || this.interactiveBackTransition) {
      return false;
    }

    const leavingState = this.pageStack[this.pageStack.length - 1];
    const enteringState = this.pageStack[this.pageStack.length - 2];
    const direction = 'back';
    const duration = config.duration ?? (this.config.duration || getDefaultDuration(this.platform, direction));

    this.isAnimating = true;
    const navigationId = ++this.navigationId;
    this.activeTransitionElements = new Set([enteringState.element, leavingState.element]);
    enteringState.element.style.display = '';
    enteringState.element.style.visibility = 'visible';

    const animOptions: TransitionAnimationOptions = {
      enteringEl: enteringState.element,
      leavingEl: leavingState.element,
      direction,
      duration,
      easing: 'linear',
      isBack: true,
    };

    const animations = createTransition(animOptions, this.platform);
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = 0;
    }
    const animationDurations = animations.map((animation) => this.getAnimationDuration(animation, duration));

    this.currentAnimations = animations;
    this.interactiveBackTransition = {
      enteringState,
      leavingState,
      animations,
      animationDurations,
      duration,
      progress: 0,
      navigationId,
    };

    return true;
  }

  /**
   * Move the current interactive back transition to a progress step from 0 to 1.
   */
  stepInteractiveBack(step: number): void {
    const transition = this.interactiveBackTransition;
    if (!transition) {
      return;
    }

    const progress = Math.max(0, Math.min(step, 0.9999));
    if (Math.abs(progress - transition.progress) < 0.0005) {
      return;
    }

    transition.progress = progress;

    for (const [index, animation] of transition.animations.entries()) {
      const duration = transition.animationDurations[index] ?? transition.duration;
      animation.currentTime = duration * progress;
    }
  }

  /**
   * Complete or cancel the current interactive back transition.
   */
  async endInteractiveBack(shouldComplete: boolean, releaseDuration: number, commitStack: boolean): Promise<void> {
    const transition = this.interactiveBackTransition;
    if (!transition) {
      return;
    }

    const focusBefore = this.captureFocus(transition.leavingState);
    const isCurrent = (): boolean => transition.navigationId === this.navigationId;

    try {
      await this.playInteractiveAnimationsTo(shouldComplete ? 1 : 0, releaseDuration);

      if (!isCurrent()) {
        // A navigation started while the swipe was settling and now owns these pages.
        this.releaseSupersededTransition(transition.enteringState, undefined, transition.animations);
      } else if (shouldComplete && commitStack) {
        this.pageStack.pop();
        this.updatePageVisibility(transition.enteringState, transition.leavingState);
        transition.enteringState.isActive = true;
        transition.leavingState.isActive = false;
        this.releaseAnimations(transition.animations);
        this.releaseDeferredHints();
        this.moveFocusAfterNavigation(transition.enteringState, transition.leavingState, 'back', focusBefore);
      } else if (!shouldComplete) {
        this.updatePageVisibility(transition.leavingState, transition.enteringState);
        transition.leavingState.isActive = true;
        transition.enteringState.isActive = false;
        this.releaseAnimations(transition.animations);
        this.releaseDeferredHints();
      } else {
        // The router renders the destination next; keep the finished frame on screen until then.
        this.lingeringAnimations.push(...transition.animations);
      }
    } finally {
      if (this.interactiveBackTransition === transition) {
        this.interactiveBackTransition = null;
      }
      if (isCurrent()) {
        this.currentAnimations = [];
        this.isAnimating = false;
        this.activeTransitionElements.clear();
      }
    }
  }

  /**
   * Cancel the current interactive back transition immediately.
   */
  cancelInteractiveBack(): void {
    const transition = this.interactiveBackTransition;
    if (!transition) {
      return;
    }

    this.interactiveBackTransition = null;

    if (transition.navigationId !== this.navigationId) {
      this.releaseSupersededTransition(transition.enteringState, undefined, transition.animations);
      return;
    }

    this.releaseAnimations(transition.animations);
    this.updatePageVisibility(transition.leavingState, transition.enteringState);
    this.currentAnimations = [];
    this.isAnimating = false;
    this.activeTransitionElements.clear();
  }

  /**
   * Replace all pages with a new root
   */
  async setRoot(enteringEl: HTMLElement, config: TransitionConfig = {}): Promise<TransitionResult> {
    return this.navigate(enteringEl, {
      ...config,
      direction: config.direction ?? 'root',
      navigationAction: 'root',
    });
  }

  /**
   * Main navigation method
   */
  async navigate(enteringEl: HTMLElement, config: TransitionConfig = {}): Promise<TransitionResult> {
    const direction = config.direction || 'forward';
    const navigationAction = this.resolveNavigationAction(direction, config.navigationAction);
    const enteringState = this.createPageState(enteringEl);
    const leavingState = this.currentPage;

    return this.navigateWithStates(enteringState, leavingState, config, () => {
      if (navigationAction === 'root') {
        // Clear the stack and set new root
        this.pageStack = [enteringState];
      } else if (navigationAction === 'back' && this.pageStack.length > 0) {
        // Routers usually create a fresh element for the destination route.
        // Drop both the leaving page and the stale cached destination so the
        // internal stack mirrors the visible route stack.
        this.pageStack.pop();
        const staleEnteringState = this.pageStack.pop();
        if (staleEnteringState && staleEnteringState.element !== enteringState.element) {
          staleEnteringState.element.remove();
          this.lifecycleCallbacks.delete(staleEnteringState.id);
        }
        this.pageStack.push(enteringState);
      } else if (navigationAction === 'none' && this.pageStack.length > 0) {
        const staleState = this.pageStack.pop();
        if (staleState && staleState.element !== enteringState.element) {
          staleState.element.remove();
          this.lifecycleCallbacks.delete(staleState.id);
        }
        this.pageStack.push(enteringState);
      } else {
        // Push new page onto stack
        this.pageStack.push(enteringState);
      }
    });
  }

  private resolveNavigationAction(
    direction: TransitionDirection,
    navigationAction: NavigationAction | undefined,
  ): NavigationAction {
    if (navigationAction) {
      return navigationAction;
    }

    if (direction === 'root' || direction === 'back') {
      return direction;
    }

    return 'forward';
  }

  /**
   * Navigate between two known page states
   */
  private async navigateWithStates(
    enteringState: PageState,
    leavingState: PageState | undefined,
    config: TransitionConfig,
    updateStack: () => void,
  ): Promise<TransitionResult> {
    const startTime = performance.now();
    const direction = config.direction || 'forward';
    const navigationId = ++this.navigationId;

    // Cancel any existing animations
    if (this.isAnimating) {
      cancelAnimations(this.currentAnimations);
    }

    this.isAnimating = true;
    this.activeTransitionElements = new Set(
      [enteringState.element, leavingState?.element].filter((element): element is HTMLElement => Boolean(element)),
    );
    const focusBefore = this.captureFocus(leavingState);

    const event: NavigationEvent = {
      direction,
      from: leavingState,
      to: enteringState,
    };

    try {
      // Call willLeave on leaving page
      if (leavingState) {
        const lifecycle = this.lifecycleCallbacks.get(leavingState.id);
        await lifecycle?.onWillLeave?.(event);
        config.onStart?.();
      }

      // Call willEnter on entering page
      const enteringLifecycle = this.lifecycleCallbacks.get(enteringState.id);
      await enteringLifecycle?.onWillEnter?.(event);

      // Determine animation parameters
      const duration = config.duration ?? (this.config.duration || getDefaultDuration(this.platform, direction));
      const easing = this.resolveTransitionEasing(config.easing || this.config.easing, direction);

      // Check if we should use View Transitions API
      // With "Reduce Motion", the Web Animations crossfade replaces the View Transitions slide.
      const reduceMotion = direction !== 'none' && duration > 0 && this.shouldReduceMotion();
      const useViewTransitions =
        !reduceMotion &&
        config.useViewTransitions !== false &&
        this.config.useViewTransitions &&
        supportsViewTransitions();

      if (useViewTransitions) {
        this.prepareViewTransitionElements(enteringState, leavingState);

        // Use View Transitions API
        await runViewTransition({
          direction,
          ignoreReducedMotion: this.config.respectReducedMotion === false,
          update: () => {
            updateStack();
            this.updatePageVisibility(enteringState, leavingState);
            this.applyViewTransitionNames(enteringState);
            this.clearViewTransitionNames(leavingState);
          },
        });

        this.clearViewTransitionNames(enteringState, leavingState);
      } else {
        // Use Web Animations API
        updateStack();

        const animOptions: TransitionAnimationOptions = {
          enteringEl: enteringState.element,
          leavingEl: leavingState?.element,
          direction,
          duration,
          easing: easing as string,
          isBack: direction === 'back',
        };

        // Create main content animations. With "Reduce Motion" enabled, crossfade instead of sliding.
        const animations = reduceMotion
          ? createReducedMotionTransition(animOptions)
          : createTransition(animOptions, this.platform);
        this.currentAnimations = animations;

        // Wait for animations
        await waitForAnimations(animations);

        if (navigationId === this.navigationId) {
          // Update visibility
          this.updatePageVisibility(enteringState, leavingState);
          this.releaseAnimations(animations);
        } else {
          // A newer navigation interrupted this one. Only normalize our pages when the
          // newer transition does not use them, so we never reset its in-flight styles.
          this.releaseSupersededTransition(enteringState, leavingState, animations);
        }
      }

      if (navigationId === this.navigationId) {
        this.releaseLingeringAnimations();
        this.releaseDeferredHints();
        this.moveFocusAfterNavigation(enteringState, leavingState, direction, focusBefore);
      }

      // Call didEnter on entering page
      enteringState.isActive = true;
      await enteringLifecycle?.onDidEnter?.(event);

      // Call didLeave on leaving page
      if (leavingState) {
        leavingState.isActive = false;
        const lifecycle = this.lifecycleCallbacks.get(leavingState.id);
        await lifecycle?.onDidLeave?.(event);
      }

      config.onComplete?.();

      const totalDuration = performance.now() - startTime;

      return { success: true, duration: totalDuration };
    } catch (error) {
      return {
        success: false,
        duration: performance.now() - startTime,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    } finally {
      if (navigationId === this.navigationId) {
        this.isAnimating = false;
        this.currentAnimations = [];
        this.activeTransitionElements.clear();
      }
    }
  }

  private shouldReduceMotion(): boolean {
    return this.config.respectReducedMotion !== false && prefersReducedMotion();
  }

  /**
   * Cancel finished animations and drop the compositor hints they added.
   */
  private releaseAnimations(animations: Animation[]): void {
    cancelAnimations(animations);
    clearAnimationTargetStyles(animations);
  }

  private releaseLingeringAnimations(): void {
    if (this.lingeringAnimations.length === 0) {
      return;
    }

    const animations = this.lingeringAnimations;
    this.lingeringAnimations = [];
    this.releaseAnimations(animations);
  }

  private releaseSupersededTransition(
    enteringState: PageState,
    leavingState: PageState | undefined,
    animations: Animation[],
  ): void {
    const activeElements = Array.from(this.activeTransitionElements);
    const ownedAnimations: Animation[] = [];
    for (const animation of animations) {
      const target = (animation.effect as KeyframeEffect | null | undefined)?.target as HTMLElement | null | undefined;
      const usedByNewerTransition =
        target && activeElements.some((element) => element === target || element.contains?.(target));
      if (usedByNewerTransition) {
        // The newer transition may not animate this exact node (e.g. toolbar items on a root
        // transition), so the next completed navigation removes its hints.
        this.deferredHintAnimations.push(animation);
      } else {
        ownedAnimations.push(animation);
      }
    }
    this.releaseAnimations(ownedAnimations);

    for (const state of [enteringState, leavingState]) {
      if (!state || this.activeTransitionElements.has(state.element)) continue;

      if (state === enteringState && this.currentPage?.element === state.element) {
        // Our entering page is still the visible page: make it interactive again.
        state.element.style.display = '';
        state.element.style.visibility = 'visible';
        state.element.style.opacity = '1';
        state.element.style.transform = 'none';
        state.element.style.position = 'relative';
      } else {
        state.element.style.display = 'none';
        state.element.style.visibility = 'hidden';
        state.element.style.opacity = '1';
        state.element.style.transform = 'none';
      }
      this.clearTransitionOnlyStyles(state.element);
      this.clearPagePartTransitionStyles(state);
    }
  }

  private releaseDeferredHints(): void {
    if (this.deferredHintAnimations.length === 0) {
      return;
    }

    const animations = this.deferredHintAnimations;
    this.deferredHintAnimations = [];
    clearAnimationTargetStyles(animations);
  }

  /**
   * Remember which element had focus before a transition starts. Hiding the leaving
   * page with display:none drops focus to <body>, so it has to be read up front.
   */
  private captureFocus(leavingState: PageState | undefined): FocusSnapshot {
    if (!this.config.manageFocus || !leavingState) {
      return { element: null, inLeavingPage: false };
    }

    const activeElement = leavingState.element.ownerDocument?.activeElement ?? null;
    const inLeavingPage =
      activeElement !== null &&
      (activeElement === leavingState.element || Boolean(leavingState.element.contains?.(activeElement)));
    if (activeElement && inLeavingPage && activeElement !== leavingState.element) {
      this.focusMemory.set(leavingState.element, activeElement as HTMLElement);
    }

    // Decided now, before lifecycle callbacks can detach the focused element.
    return { element: activeElement, inLeavingPage };
  }

  /**
   * Keep focus inside the visible page after navigation so keyboard and screen-reader
   * users are not left on a hidden element or on <body>.
   */
  private moveFocusAfterNavigation(
    enteringState: PageState,
    leavingState: PageState | undefined,
    direction: TransitionDirection,
    focusBefore: FocusSnapshot,
  ): void {
    if (!this.config.manageFocus || !leavingState) {
      return;
    }

    const page = enteringState.element;
    const doc = page.ownerDocument;
    if (!doc) {
      return;
    }

    const focusWasNowhere = focusBefore.element === null || focusBefore.element === doc.body;
    if (!focusBefore.inLeavingPage && !focusWasNowhere) {
      return;
    }

    // Respect focus that moved somewhere real during the transition: into the entering page
    // (e.g. autofocus), or outside both pages (a persistent control or a dialog).
    const currentFocus = doc.activeElement;
    const currentFocusInLeavingPage =
      currentFocus !== null &&
      (currentFocus === leavingState.element || Boolean(leavingState.element.contains?.(currentFocus)));
    if (currentFocus && currentFocus !== doc.body && !currentFocusInLeavingPage) {
      return;
    }

    const remembered = direction === 'back' ? this.focusMemory.get(page) : undefined;
    if (remembered?.isConnected && page.contains?.(remembered) && typeof remembered.focus === 'function') {
      remembered.focus({ preventScroll: true });
      if (doc.activeElement === remembered) {
        return;
      }
    }

    if (typeof page.focus !== 'function') {
      return;
    }

    if (!page.hasAttribute?.('tabindex')) {
      page.setAttribute?.('tabindex', '-1');
    }
    page.focus({ preventScroll: true });
  }

  /**
   * Update page visibility after animation
   */
  private updatePageVisibility(enteringState: PageState, leavingState: PageState | undefined): void {
    // Make entering page visible
    enteringState.element.style.display = '';
    enteringState.element.style.visibility = 'visible';
    enteringState.element.style.opacity = '1';
    enteringState.element.style.transform = 'none';
    enteringState.element.style.position = 'relative';
    this.clearTransitionOnlyStyles(enteringState.element);
    this.clearPagePartTransitionStyles(enteringState);

    // Hide leaving page but keep in DOM
    if (leavingState) {
      leavingState.element.style.display = 'none';
      leavingState.element.style.visibility = 'hidden';
      leavingState.element.style.opacity = '1';
      leavingState.element.style.transform = 'none';
      this.clearTransitionOnlyStyles(leavingState.element);
      this.clearPagePartTransitionStyles(leavingState);
    }
  }

  private getAnimationDuration(animation: Animation, fallback: number): number {
    const duration = animation.effect?.getTiming().duration;
    return typeof duration === 'number' && Number.isFinite(duration) ? duration : fallback;
  }

  private async playInteractiveAnimationsTo(targetProgress: 0 | 1, releaseDuration: number): Promise<void> {
    const transition = this.interactiveBackTransition;
    if (!transition) {
      return;
    }

    if (releaseDuration <= 0) {
      transition.progress = targetProgress;
      for (const [index, animation] of transition.animations.entries()) {
        const duration = transition.animationDurations[index] ?? transition.duration;
        animation.pause();
        animation.currentTime = duration * targetProgress;
      }
      return;
    }

    const releaseEasing = targetProgress === 1 ? IOS_RELEASE_EASING : IOS_CANCEL_EASING;
    const finished = transition.animations.map((animation, index) => {
      const duration = transition.animationDurations[index] ?? transition.duration;
      this.applyInteractiveReleaseEasing(animation, releaseEasing);
      const currentProgress = duration > 0 ? transition.progress : targetProgress;
      const easedStep = this.getIOSReleaseTimeForProgress(currentProgress, targetProgress);
      animation.currentTime = duration * easedStep;
      const currentTime = typeof animation.currentTime === 'number' ? animation.currentTime : 0;
      const targetTime = duration * targetProgress;
      const distance = Math.abs(targetTime - currentTime);

      if (distance < 1) {
        animation.currentTime = targetTime;
        return Promise.resolve();
      }

      animation.playbackRate = Math.max(distance / releaseDuration, 0.001) * (targetTime >= currentTime ? 1 : -1);
      animation.play();

      return animation.finished.catch(() => undefined);
    });

    await Promise.all(finished);
    transition.progress = targetProgress;
  }

  private applyInteractiveReleaseEasing(animation: Animation, easing: string): void {
    animation.effect?.updateTiming({ easing });
  }

  private getIOSReleaseTimeForProgress(progress: number, targetProgress: 0 | 1): number {
    const clampedProgress = Math.max(0, Math.min(progress, 0.9999));
    if (targetProgress === 1) {
      return this.getCubicBezierTimeForProgress(clampedProgress, 0.32, 0.72, 0, 1);
    }

    return this.getCubicBezierTimeForProgress(clampedProgress, 1, 0, 0.68, 0.28);
  }

  private getCubicBezierTimeForProgress(progress: number, x1: number, y1: number, x2: number, y2: number): number {
    let low = 0;
    let high = 1;

    for (let iteration = 0; iteration < 16; iteration += 1) {
      const mid = (low + high) / 2;
      if (this.sampleCubicBezier(mid, y1, y2) < progress) {
        low = mid;
      } else {
        high = mid;
      }
    }

    return this.sampleCubicBezier((low + high) / 2, x1, x2);
  }

  private sampleCubicBezier(time: number, point1: number, point2: number): number {
    const inverseTime = 1 - time;
    return 3 * inverseTime * inverseTime * time * point1 + 3 * inverseTime * time * time * point2 + time * time * time;
  }

  /**
   * Resolve configured easing presets after platform/direction are known.
   */
  private resolveTransitionEasing(
    easing: TransitionGlobalConfig['easing'],
    direction: TransitionConfig['direction'],
  ): string {
    if (!easing) {
      return getDefaultEasing(this.platform, direction || 'forward');
    }

    if (typeof easing === 'string' && ['ios', 'android'].includes(easing)) {
      return getDefaultEasing(easing as 'ios' | 'android', direction || 'forward');
    }

    return resolveEasing(easing);
  }

  /**
   * Remove styles that should only exist while a page is actively transitioning.
   */
  private clearTransitionOnlyStyles(element: HTMLElement): void {
    element.classList.remove('cap-transition-active');
    element.style.removeProperty('z-index');
    element.style.removeProperty('pointer-events');
    element.style.removeProperty('will-change');
    element.style.removeProperty('backface-visibility');
    element.style.removeProperty('transform-style');
    element.style.removeProperty('box-shadow');
  }

  private clearPagePartTransitionStyles(pageState: PageState): void {
    const { header, content, footer } = this.resolvePageParts(pageState);

    for (const element of [header, content, footer]) {
      if (!element) continue;

      this.clearTransitionOnlyStyles(element);
    }
  }

  /**
   * Prepare entering/leaving elements for a View Transition capture.
   * Entering page must be hidden in the "old" snapshot.
   */
  private prepareViewTransitionElements(enteringState: PageState, leavingState: PageState | undefined): void {
    this.clearAllKnownViewTransitionNames(enteringState, leavingState);

    if (leavingState) {
      this.applyViewTransitionNames(leavingState);
      enteringState.element.style.display = 'none';
      enteringState.element.style.visibility = 'hidden';
    }
  }

  /**
   * Assign view transition names to a page's layout parts.
   */
  private applyViewTransitionNames(pageState: PageState): void {
    const { header, content, footer } = this.resolvePageParts(pageState);

    if (header) {
      setViewTransitionName(header, 'cap-header');
    }
    if (content) {
      setViewTransitionName(content, 'cap-content');
    }
    if (footer) {
      setViewTransitionName(footer, 'cap-footer');
    }
  }

  /**
   * Clear view transition names for one or more page states.
   */
  private clearViewTransitionNames(...states: (PageState | undefined)[]): void {
    for (const state of states) {
      if (!state) continue;
      const { header, content, footer } = this.resolvePageParts(state);

      if (header) {
        clearViewTransitionName(header);
      }
      if (content) {
        clearViewTransitionName(content);
      }
      if (footer) {
        clearViewTransitionName(footer);
      }
    }
  }

  /**
   * Clear view transition names from all known pages plus transient states.
   */
  private clearAllKnownViewTransitionNames(...extraStates: (PageState | undefined)[]): void {
    const knownStates = new Set<PageState>();

    for (const state of this.pageStack) {
      knownStates.add(state);
    }
    for (const state of extraStates) {
      if (state) {
        knownStates.add(state);
      }
    }

    this.clearViewTransitionNames(...knownStates);
  }

  /**
   * Resolve page parts lazily to avoid timing issues with custom-element setup.
   */
  private resolvePageParts(pageState: PageState): {
    header?: HTMLElement;
    content?: HTMLElement;
    footer?: HTMLElement;
  } {
    const header =
      pageState.header ||
      (pageState.element.querySelector(
        '[data-cap-header], .cap-header, cap-header, [slot="header"]',
      ) as HTMLElement | null) ||
      undefined;
    const content =
      pageState.content ||
      (pageState.element.querySelector(
        '[data-cap-content], .cap-content, cap-content, [slot="content"]',
      ) as HTMLElement | null) ||
      undefined;
    const footer =
      pageState.footer ||
      (pageState.element.querySelector(
        '[data-cap-footer], .cap-footer, cap-footer, [slot="footer"]',
      ) as HTMLElement | null) ||
      undefined;

    if (header) pageState.header = header;
    if (content) pageState.content = content;
    if (footer) pageState.footer = footer;

    return { header, content, footer };
  }

  /**
   * Save scroll position for a page
   */
  saveScrollPosition(pageId: string): void {
    const page = this.pageStack.find((p) => p.id === pageId);
    if (page?.content) {
      page.scrollPosition = {
        x: page.content.scrollLeft,
        y: page.content.scrollTop,
      };
    }
  }

  /**
   * Restore scroll position for a page
   */
  restoreScrollPosition(pageId: string): void {
    const page = this.pageStack.find((p) => p.id === pageId);
    if (page?.content && page.scrollPosition) {
      page.content.scrollLeft = page.scrollPosition.x;
      page.content.scrollTop = page.scrollPosition.y;
    }
  }

  /**
   * Remove a page from the stack (used when cleaning up)
   */
  removePage(pageId: string): void {
    const index = this.pageStack.findIndex((p) => p.id === pageId);
    if (index !== -1) {
      this.pageStack.splice(index, 1);
      this.lifecycleCallbacks.delete(pageId);
    }
  }

  /**
   * Clear all pages
   */
  clear(): void {
    this.pageStack = [];
    this.lifecycleCallbacks.clear();
    this.releaseAnimations(this.currentAnimations);
    this.releaseLingeringAnimations();
    this.currentAnimations = [];
    this.isAnimating = false;
  }
}

// Singleton instance for convenience
let defaultController: TransitionController | null = null;

/**
 * Get or create the default transition controller
 */
export function getTransitionController(config?: TransitionGlobalConfig): TransitionController {
  if (!defaultController) {
    defaultController = new TransitionController(config);
  } else if (config) {
    defaultController.configure(config);
  }
  return defaultController;
}

/**
 * Create a new transition controller
 */
export function createTransitionController(config?: TransitionGlobalConfig): TransitionController {
  return new TransitionController(config);
}
