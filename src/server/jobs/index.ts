import type { Dispatcher } from './dispatcher.ts'
import type { Poller } from './poller.ts'

export class Jobs {
  readonly dispatcher: Dispatcher
  readonly poller: Poller
  private timers: NodeJS.Timeout[] = []

  constructor(dispatcher: Dispatcher, poller: Poller) {
    this.dispatcher = dispatcher
    this.poller = poller
  }

  start(dispatchIntervalMs = 3000, pollIntervalMs = 4000): void {
    this.stop()
    void this.dispatcher.kick()
    const dispatchTimer = setInterval(() => {
      void this.dispatcher.kick()
    }, dispatchIntervalMs)
    const pollTimer = setInterval(() => {
      void this.poller.tick()
    }, pollIntervalMs)
    dispatchTimer.unref()
    pollTimer.unref()
    this.timers = [dispatchTimer, pollTimer]
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
  }

  async tickNow(): Promise<void> {
    await this.dispatcher.kick()
    await this.poller.tick()
  }
}
