// Cancellable countdown for delayed capture. No Electron dependency.

export const TRAY_DELAY_SECONDS = [2, 5, 10] as const;

export interface DelayTimerHooks {
  onTick?: (remainingSeconds: number) => void;
  /** Countdown or capture state changed; used to refresh the tray menu. */
  onChange?: () => void;
}

export type DelayState = 'idle' | 'waiting' | 'capturing';

export class DelayTimer {
  private stateValue: DelayState = 'idle';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cancelWait: (() => void) | null = null;
  private remainingValue = 0;

  constructor(private hooks: DelayTimerHooks = {}) {}

  get state(): DelayState { return this.stateValue; }
  get remaining(): number { return this.remainingValue; }

  /**
   * Wait the given number of seconds, then run the action.
   * Resolves true if the action ran, false if cancelled before capture.
   */
  async start(seconds: number, action: () => Promise<void>): Promise<boolean> {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) {
      throw new Error('Delay must be a whole number of seconds from 1 to 60');
    }
    if (this.stateValue !== 'idle') throw new Error('A delayed capture is already in progress');
    this.stateValue = 'waiting';
    this.remainingValue = seconds;
    this.hooks.onChange?.();
    try {
      while (this.remainingValue > 0) {
        this.hooks.onTick?.(this.remainingValue);
        // A hook could cancel synchronously.
        if (this.stateValue !== 'waiting' || this.cancelled) return false;
        const completed = await new Promise<boolean>(resolve => {
          this.cancelWait = () => resolve(false);
          this.timer = setTimeout(() => resolve(true), 1000);
        });
        this.timer = null;
        this.cancelWait = null;
        if (!completed) return false;
        this.remainingValue -= 1;
      }
      if (this.cancelled) return false;
      this.stateValue = 'capturing';
      this.hooks.onChange?.();
      await action();
      return true;
    } finally {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.cancelWait = null;
      this.cancelled = false;
      this.stateValue = 'idle';
      this.remainingValue = 0;
      this.hooks.onChange?.();
    }
  }

  private cancelled = false;

  /** Cancel only before the capture itself starts. */
  cancel(): boolean {
    if (this.stateValue !== 'waiting' || this.cancelled) return false;
    this.cancelled = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const resolve = this.cancelWait;
    this.cancelWait = null;
    resolve?.();
    return true;
  }
}
