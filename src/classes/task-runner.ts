import { Deferred } from '@classes/deferred.js'
import { UniqueQueue } from '@blackglory/structures'
import { FiniteStateMachine } from 'extra-fsm'
import { validateConcurrency } from '@utils/validate-concurrency.js'
import { Arrayable, Awaitable } from 'justypes'
import { LinkedAbortController, AbortController, AbortError } from 'extra-abort'
import { assert, CustomError } from '@blackglory/errors'
import { isFinite, ensureArray, isntEmptyArray, max } from 'extra-utils'
import { delay } from '@functions/delay.js'
import { pass } from '@blackglory/pass'

interface ITask {
  fn: (signal: AbortSignal) => Awaitable<unknown>
  deferred: Deferred<any>
  controller: AbortController
}

interface IRateLimiterState {
  startTime: number
  count: number
}

export class TaskRunnerDestroyedError extends CustomError {}

export class TaskRunner {
  private fsm = new FiniteStateMachine(
    {
      running: {
        destroy: 'destroyed'
      }
    , destroyed: {}
    }
  , 'running'
  )
  private queue = new UniqueQueue<ITask>()
  private runningTasks = new Set<ITask>()
  private scheduleController?: AbortController
  private rateLimiters: Array<{
    duration: number
    limit: number

    state: IRateLimiterState | null
  }> = []

  constructor(
    private concurrency: number = Infinity
  , rateLimitRules?: Arrayable<{
      duration: number
      limit: number
      initialState?: IRateLimiterState
    }>
  ) {
    validateConcurrency('concurrency', concurrency)

    if (rateLimitRules) {
      for (const rateLimitRule of ensureArray(rateLimitRules)) {
        assert(
          isFinite(rateLimitRule.duration) && rateLimitRule.duration > 0
        , 'The parameter rateLimit.duration must be a finite number greater than zero'
        )
        assert(
          Number.isInteger(rateLimitRule.limit) && rateLimitRule.limit > 0
        , 'The parameter rateLimit.limit must be an integer greater than zero'
        )
        if (rateLimitRule.initialState) {
          assert(
            isFinite(rateLimitRule.initialState.startTime) &&
            rateLimitRule.initialState.startTime >= 0
          , 'The parameter rateLimit.initialState.startTime must be a finite number greater than or equal to zero'
          )
          assert(
            Number.isInteger(rateLimitRule.initialState.count) &&
            rateLimitRule.initialState.count >= 0
          , 'The parameter rateLimit.initialState.count must be an integer greater than or equal to zero'
          )
        }

        this.rateLimiters.push({
          duration: rateLimitRule.duration
        , limit: rateLimitRule.limit
        , state: rateLimitRule.initialState
               ? {
                   startTime: rateLimitRule.initialState.startTime
                 , count: rateLimitRule.initialState.count
                 }
               : null
        })
      }
    }
  }

  /**
   * @throws {TaskRunnerDestroyedError}
   */
  async run<T>(
    fn: (signal: AbortSignal) => Awaitable<T>
  , signal?: AbortSignal
  ): Promise<T> {
    if (this.fsm.matches('destroyed')) throw new TaskRunnerDestroyedError()
    signal?.throwIfAborted()

    const deferred = new Deferred<T>()
    const controller = signal
      ? new LinkedAbortController(signal)
      : new AbortController()
    const task: ITask = {
      fn
    , deferred
    , controller
    }
    this.queue.enqueue(task)
    signal?.addEventListener('abort', () => {
      deferred.reject(signal.reason)
      this.queue.remove(task)
    })

    this.schedule()

    return await deferred
  }

  destroy(): void {
    this.fsm.send('destroy')

    this.scheduleController?.abort()

    const error = new TaskRunnerDestroyedError()

    this.runningTasks.forEach(task => {
      task.controller.abort(error)
    })

    let task: ITask | undefined
    while (task = this.queue.dequeue()) {
      task.deferred.reject(error)
    }
  }

  private async schedule(): Promise<void> {
    if (this.scheduleController) return

    const self = this

    const controller = new AbortController()
    this.scheduleController = controller

    while (
      this.fsm.matches('running') &&
      !controller.signal.aborted &&
      this.queue.size > 0 &&
      this.runningTasks.size < this.concurrency
    ) {
      if (isntEmptyArray(this.rateLimiters)) {
        const now = Date.now()

        const nextAvailableRateLimiterTimeout = this.computeNextAvailableRateLimiterTimeout(now)
        if (nextAvailableRateLimiterTimeout === 0) {
          this.rateLimiters.forEach(rateLimiter => {
            if (rateLimiter.state) {
              const elapsedTime = now - rateLimiter.state.startTime
              if (elapsedTime >= rateLimiter.duration) {
                rateLimiter.state = createRateLimiterState(now, 1)
              } else {
                rateLimiter.state.count++
              }
            } else {
              rateLimiter.state = createRateLimiterState(now, 1)
            }
          })

          processNextTask()
        } else {
          try {
            await delay(nextAvailableRateLimiterTimeout, controller.signal)
          } catch (e) {
            if (e instanceof AbortError) {
              pass()
            } else {
              throw e
            }
          }
        }
      } else {
        processNextTask()
      }
    }

    this.scheduleController = undefined

    function processNextTask(): void {
      const task = self.queue.dequeue()
      if (task) self.process(task)
    }

    function createRateLimiterState(
      startTime: number
    , count: number = 0
    ): IRateLimiterState {
      return {
        startTime
      , count
      }
    }
  }

  private computeNextAvailableRateLimiterTimeout(now: number): number {
    return this.rateLimiters
      .map(rateLimiter => {
        if (rateLimiter.state) {
          if (rateLimiter.state.count < rateLimiter.limit) {
            // 当前窗口仍有余量.
            return 0
          } else {
            const elapsedTime = now - rateLimiter.state.startTime

            return Math.max(
              rateLimiter.duration - elapsedTime
            , 0
            )
            // 等价于:
            // return elapsedTime < rateLimiter.duration
            //      ? rateLimiter.duration - elapsedTime
            //      : 0
          }
        } else {
          return 0
        }
      })
      .reduce(max, 0)
  }

  private async process(task: ITask): Promise<void> {
    this.runningTasks.add(task)
    try {
      task.controller.signal.throwIfAborted()

      const result = await task.fn(task.controller.signal)
      task.deferred.resolve(result)
    } catch (e) {
      task.deferred.reject(e)
    }
    this.runningTasks.delete(task)

    this.schedule()
  }
}
