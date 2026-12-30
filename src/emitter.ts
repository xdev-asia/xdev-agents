export interface Disposable { dispose(): void }
/** Subscribes a listener; `dispose` of the answer ends it. */
export type Event<T> = (listener: (value: T) => void) => Disposable;

/** An event: `event` subscribes, and `fire` tells every listener. */
export function emitter<T>(): { event: Event<T>; fire(value: T): void } {
  const listeners = new Set<(value: T) => void>();
  return {
    event: listener => {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
    fire: value => { for (const listener of [...listeners]) listener(value); }
  };
}
