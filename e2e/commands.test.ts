import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { sandboxTest, until, untilFile } from './sandbox.ts'

describe('being told what to do', { concurrency: true }, () => {
  sandboxTest('cancels a running job and one that is still waiting', async (box) => {
    const running = await box.start(...untilFile(join(box.root, 'never')))
    await box.isPhase(running.job, 'Running')
    await box.fillMemory()
    const waiting = await box.start('--', 'echo', 'ran')
    await box.isPhase(waiting.job, 'Waiting')
    assert.equal(box.chonk('cancel', String(waiting.job)).status, 0)
    assert.equal(box.chonk('cancel', String(running.job)).status, 0)
    assert.deepEqual(await Promise.all([running.done, waiting.done]), [130, 130])
    assert.equal(waiting.stdout(), '')
    assert.equal(box.chonk('cancel', String(running.job)).status, 125)
  })

  sandboxTest('lets a helper clean up after the job it watches is stopped', async (box) => {
    box.setRules({ reap: { grace: '3s' } })
    // The helper runs in a session of its own, and cleans up once the job is gone.
    const script = `eval "$2"
      setsid sh -c 'while kill -0 $1; do sleep 0.05; done; sleep 0.3; rm "$0"' "$1" $$ >/dev/null 2>&1 &
      touch "$1"; while :; do sleep 0.05; done`
    const stop = async (name: string, setup: string) => {
      const leftover = join(box.root, name)
      const run = await box.start('--', 'sh', '-c', script, 'sh', leftover, setup)
      await until('it started', () => existsSync(leftover))
      assert.equal(box.chonk('cancel', String(run.job)).status, 0)
      assert.equal(await run.done, 130)
      assert.ok(!existsSync(leftover), `${name} was left behind`)
    }
    await Promise.all([stop('polite', ':'), stop('stubborn', 'trap "" TERM')])
  })

  sandboxTest('status shows the jobs that finished last, even one that started long ago', async (box) => {
    const go = join(box.root, 'go')
    const long = await box.start(...untilFile(go))
    await box.isPhase(long.job, 'Running')
    for (let i = 0; i < 10; i++) {
      box.chonk('run', '-q', 'light', '--', 'true')
    }
    writeFileSync(go, '')
    await long.done
    const shown = () => box.status().jobs.map((line) => line.order.id)
    await until('it shows as the latest', () => shown().length === 10 && shown().at(-1) === long.job)
    process.kill(box.daemonPid(), 'SIGKILL')
    assert.equal(shown().at(-1), long.job)
  })

  sandboxTest('starts nothing while paused', async (box) => {
    box.chonk('pause')
    const run = await box.start('--', 'echo', 'ran')
    await until('it says why', () => run.stderr().includes('paused'))
    assert.equal(run.stdout(), '')
    box.chonk('resume')
    assert.equal(await run.done, 0)
  })

  sandboxTest('gives an --alone job the machine to itself', async (box) => {
    box.setRules({ start: { warmup: '1s', overtake_for: '0s' } })
    const [first, second] = [join(box.root, 'first'), join(box.root, 'second')]
    const before = await box.start(...untilFile(first))
    await box.isPhase(before.job, 'Running')
    const alone = await box.start('--alone', ...untilFile(second))
    await until('it waits for the other', () => alone.stderr().includes('runs alone'))
    const after = await box.start('--', 'echo', 'ran')
    await until('that one waits for it', () => after.stderr().includes('run alone'))
    writeFileSync(first, '')
    await box.isPhase(alone.job, 'Running')
    assert.equal(box.phase(after.job), 'Waiting')
    writeFileSync(second, '')
    assert.deepEqual(await Promise.all([before.done, alone.done, after.done]), [0, 0, 0])
  })

  sandboxTest('gives the machine a moment of rest before an --alone job, even after a very short one', async (box) => {
    box.chonk('pause')
    const short = await box.start('--', 'true')
    const alone = await box.start('--alone', '--', 'true')
    // Nothing ran for long enough by now, so only the short job can make the other one wait.
    await sleep(6000)
    box.chonk('resume')
    assert.deepEqual(await Promise.all([short.done, alone.done]), [0, 0])
    const rest = box.ending(alone.job).started - box.ending(short.job).at
    assert.ok(rest > 4000, `it rested ${rest} ms`)
  })

  sandboxTest('lets an --alone job run next to background jobs', async (box) => {
    const go = join(box.root, 'go')
    box.setRules({ 'queues.servers': { background: true } })
    const server = await box.start('-q', 'servers', ...untilFile(go))
    await box.isPhase(server.job, 'Running')
    assert.equal(box.chonk('run', '--alone', '--', 'echo', 'ran').status, 0)
    assert.equal(box.phase(server.job), 'Running')
    writeFileSync(go, '')
    assert.equal(await server.done, 0)
  })

  sandboxTest('picks up config changes, and keeps the last good one when the new one is broken', async (box) => {
    box.setRules({ 'queues.nightly': { priority: -5 } })
    await until('the new queue works', () => box.chonk('run', '-q', 'nightly', '--', 'true').status === 0)
    box.setRules({ memory: { start_below: 'lots' } })
    await until('the problem shows', () => box.chonk('status').stdout.includes('start_below'))
    assert.equal(box.chonk('run', '-q', 'nightly', '--', 'true').status, 0)
  })
})
