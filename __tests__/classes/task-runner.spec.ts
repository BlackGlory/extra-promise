import { describe, test, vi, expect } from 'vitest'
import { delay } from '@functions/delay.js'
import { getCalledTimes, runAllMicrotasks, advanceTimersByTime } from '@test/utils.js'
import { TaskRunner, TaskRunnerDestroyedError } from '@classes/task-runner.js'
import { getErrorPromise } from 'return-style'
import { passAsync } from '@blackglory/pass'
import { AbortController, AbortError } from 'extra-abort'
import { setTimeout } from 'extra-timers'

describe('TaskRunner', () => {
  test('resolved', async () => {
    const runner = new TaskRunner(1)
    const task = vi.fn(async () => {
      return 'result'
    })

    const result = await runner.run(task)

    expect(result).toBe('result')
  })

  test('rejected', async () => {
    const runner = new TaskRunner(1)
    const task = vi.fn(async () => {
      throw new Error('custom error')
    })

    const err = await getErrorPromise(runner.run(task))

    expect(err).toBeInstanceOf(Error)
  })

  test('destroy', async () => {
    const runner = new TaskRunner(1)
    const task1 = vi.fn(async (_: AbortSignal) => {
      runner.destroy()
      return 'result'
    })
    const task2 = vi.fn(passAsync)

    const promise1 = runner.run(task1)
    const promise2 = getErrorPromise(runner.run(task2))
    await advanceTimersByTime(0)

    expect(task1).toHaveBeenCalled()
    expect(task1.mock.calls[0][0].aborted).toBe(true)
    expect(task1.mock.calls[0][0].reason).toBeInstanceOf(TaskRunnerDestroyedError)
    expect(task2).not.toHaveBeenCalled()
    expect(await promise1).toBe('result')
    expect(await promise2).toBeInstanceOf(TaskRunnerDestroyedError)
  })

  test('concurrency', async () => {
    const runner = new TaskRunner(2)
    const task1 = vi.fn(async () => {
      await delay(500)
      return 1
    })
    const task2 = vi.fn(async () => {
      await delay(1000)
      return 2
    })
    const task3 = vi.fn(async () => {
      await delay (1000)
      return 3
    })

    runner.run(task1)
    runner.run(task2)
    runner.run(task3)
    await runAllMicrotasks() // 0ms: task1, task2 start
    const task1CalledStep1 = getCalledTimes(task1)
    const task2CalledStep1 = getCalledTimes(task2)
    const task3CalledStep1 = getCalledTimes(task3)
    await advanceTimersByTime(500) // 500ms: task1 done, task3 start
    const task3CalledStep2 = getCalledTimes(task3)
    await advanceTimersByTime(500) // 1000ms: task2 done
    await advanceTimersByTime(500) // 1500ms: task3 done

    expect(task1CalledStep1).toBe(1)
    expect(task2CalledStep1).toBe(1)
    expect(task3CalledStep1).toBe(0)
    expect(task3CalledStep2).toBe(1)
  })

  describe('signal', () => {
    test('aborted', async () => {
      const controller = new AbortController()
      controller.abort()
      const runner = new TaskRunner(1)
      const task = vi.fn(async (_: AbortSignal) => {
        return 'result'
      })

      const err = await getErrorPromise(runner.run(task, controller.signal))

      expect(task).not.toHaveBeenCalled()
      expect(err).toBeInstanceOf(AbortError)
    })

    test('will be aborted', async () => {
      const controller = new AbortController()
      const runner = new TaskRunner(1)
      const task = vi.fn(async (signal: AbortSignal) => {
        await delay(1000)
        signal.throwIfAborted()
        return 'result'
      })

      setTimeout(500, () => controller.abort())
      const err = await getErrorPromise(runner.run(task, controller.signal))

      expect(task).toHaveBeenCalled()
      expect(err).toBeInstanceOf(AbortError)
    })

    test('will not be aborted', async () => {
      const controller = new AbortController()
      const runner = new TaskRunner(1)
      const task = vi.fn(async (signal: AbortSignal) => {
        await delay(500)
        signal.throwIfAborted()
        return 'result'
      })

      const result = await runner.run(task, controller.signal)

      expect(task).toHaveBeenCalled()
      expect(result).toBe('result')
    })
  })

  describe('rate limiting', () => {
    describe('single rule', () => {
      test('no need to wait', async () => {
        const runner = new TaskRunner(Infinity, {
          duration: 500
        , limit: 1
        })
        const task = vi.fn(async () => {
          return Date.now()
        })

        const startTime = Date.now()
        const time = await runner.run(task)

        expect(time - startTime).toBeLessThan(500)
      })

      test('wait for an available window', async () => {
        const runner = new TaskRunner(Infinity, {
          duration: 500
        , limit: 1
        })
        const task = vi.fn(async () => {
          return Date.now()
        })

        const startTime = Date.now()
        const time1 = await runner.run(task)
        const time2 = await runner.run(task)

        expect(time1 - startTime).toBeGreaterThanOrEqual(0)
        expect(time1 - startTime).toBeLessThan(500)
        expect(time2 - startTime).toBeGreaterThanOrEqual(500)
        expect(time2 - startTime).toBeLessThan(1000)
      })
    })

    describe('multiple rules', () => {
      test('no need to wait', async () => {
        const runner = new TaskRunner(Infinity, [
          { duration: 500, limit: 1 }
        , { duration: 1500, limit: 2 }
        ])
        const task = vi.fn(async () => {
          return Date.now()
        })

        const startTime = Date.now()
        const time = await runner.run(task)

        expect(time - startTime).toBeLessThan(500)
      })

      test('wait for an available window', async () => {
        const runner = new TaskRunner(Infinity, [
          { duration: 500, limit: 1 }
        , { duration: 1500, limit: 2 }
        ])
        const task = vi.fn(async () => {
          return Date.now()
        })

        const startTime = Date.now()
        const time1 = await runner.run(task)
        const time2 = await runner.run(task)
        const time3 = await runner.run(task)

        expect(time1 - startTime).toBeGreaterThanOrEqual(0)
        expect(time1 - startTime).toBeLessThan(500)
        expect(time2 - startTime).toBeGreaterThanOrEqual(500)
        expect(time2 - startTime).toBeLessThan(1000)
        expect(time3 - startTime).toBeGreaterThanOrEqual(1500)
        expect(time3 - startTime).toBeLessThan(2000)
      })
    })

    test('with initial states', async () => {
      const startTime = Date.now()
      const runner = new TaskRunner(Infinity, {
        duration: 500
      , limit: 1
      , initialState: {
          startTime
        , count: 1
        }
      })
      const task = vi.fn(async () => {
        return Date.now()
      })

      const time = await runner.run(task)

      expect(time - startTime).toBeGreaterThanOrEqual(500)
    })
  })
})
