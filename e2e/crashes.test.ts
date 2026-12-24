import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { isAlive, sandboxTest, until, untilFile } from './sandbox.ts'

describe('when something dies', { concurrency: true }, () => {
  sandboxTest('a job outlives the daemon, and so does one that was still waiting', async (box) => {
    const go = join(box.root, 'go')
    process.env.CHONK_TEST_WAITING = 'still here'
    const running = await box.start(...untilFile(go, 7))
    await box.isPhase(running.job, 'Running')
    await box.fillMemory()
    const waiting = await box.start('--', 'sh', '-c', 'echo $CHONK_TEST_WAITING')
    await box.isPhase(waiting.job, 'Waiting')

    process.kill(box.daemonPid(), 'SIGKILL')
    writeFileSync(go, '')
    assert.equal(await running.done, 7)
    box.setMemory(20)
    assert.equal(await waiting.done, 0)
    assert.equal(waiting.stdout(), 'still here\n')
  })

  sandboxTest('a job outlives whoever asked for it, and wait picks it up', async (box) => {
    const go = join(box.root, 'go')
    const run = await box.start(...untilFile(go, 9))
    await until('it started', () => run.stdout().includes('started'))
    run.child.kill('SIGKILL')
    await run.done
    writeFileSync(go, '')
    const waited = box.chonk('wait', String(run.job))
    assert.equal(waited.stdout, 'started\nended\n')
    assert.equal(waited.status, 9)
    assert.equal(box.chonk('logs', String(run.job)).stdout, 'started\nended\n')
  })

  const leftBehind = {
    'a command that left a program behind': '(setsid sleep 30 & echo $!); until false; do sleep 0.05; done',
    'a command that cleared its environment': "exec env -i /bin/sh -c 'echo $$; until false; do sleep 0.05; done'",
  }
  for (const [name, script] of Object.entries(leftBehind)) {
    sandboxTest(`a job whose keeper is gone counts as interrupted, and nothing stays of ${name}`, async (box) => {
      const run = await box.start('--', 'sh', '-c', script)
      await until('it started', () => run.stdout().endsWith('\n'))
      await until('its process is saved', () => box.progress(run.job).main !== null)
      process.kill(box.progress(run.job).keeper.pid, 'SIGKILL')
      assert.equal(await run.done, 75)
      assert.match(run.stderr(), /interrupted/)
      await until('nothing of it is left', () => !isAlive(Number(run.stdout())))
    })
  }

  sandboxTest('a full disk does not keep a job from being stopped', async (box) => {
    const go = join(box.root, 'go')
    const oldest = await box.start(...untilFile(go))
    await box.isPhase(oldest.job, 'Running')
    const middle = await box.start(...untilFile(go))
    await box.isPhase(middle.job, 'Running')
    const newest = await box.start('--', 'sh', '-c', `echo $$; until [ -e ${go} ]; do sleep 0.05; done`)
    await until('it started', () => newest.stdout().endsWith('\n'))
    await until('its process is saved', () => box.progress(newest.job).main !== null)
    box.setWritable(newest.job, false)
    box.setMemory(95)
    await until('it was stopped', () => !isAlive(Number(newest.stdout())))
    await until('the next one was stopped too', () => box.progress(middle.job).reaps === 1)

    box.setMemory(20)
    writeFileSync(go, '')
    box.setWritable(newest.job, true)
    assert.deepEqual(await Promise.all([oldest.done, middle.done, newest.done]), [0, 0, 0])
    assert.equal(box.progress(newest.job).reaps, 1)
  })

  sandboxTest('a job that was cancelled while the disk was full never starts', async (box) => {
    box.chonk('pause')
    const run = await box.start('--', 'echo', 'ran')
    await box.isPhase(run.job, 'Waiting')
    box.setWritable(run.job, false)
    box.chonk('resume')
    // Long enough for the daemon to tell it to start.
    await sleep(1000)
    assert.equal(box.chonk('cancel', String(run.job)).status, 0)
    box.setWritable(run.job, true)
    assert.equal(await run.done, 130)
    assert.equal(run.stdout(), '')
  })

  sandboxTest('a daemon that starts with a broken config starts nothing until it is fixed', async (box) => {
    await box.fillMemory()
    const run = await box.start('--', 'echo', 'ran')
    await box.isPhase(run.job, 'Waiting')
    box.setRules({ memory: { start_below: 'lots' } })
    process.kill(box.daemonPid(), 'SIGKILL')
    await until('it says why', () => run.stderr().includes('config has a mistake'))
    const refused = box.chonk('run', '--', 'true')
    assert.equal(refused.status, 125)
    assert.match(refused.stderr, /start_below/)
    assert.equal(run.stdout(), '')
    box.setRules()
    await until('it reads memory again', () => run.stderr().includes('memory is too full'))
    box.setMemory(20)
    assert.equal(await run.done, 0)
  })

  sandboxTest('a job whose keeper and daemon are both gone still ends', async (box) => {
    const run = await box.start(...untilFile(join(box.root, 'go')))
    await box.isPhase(run.job, 'Running')
    process.kill(box.daemonPid(), 'SIGKILL')
    process.kill(box.progress(run.job).keeper.pid, 'SIGKILL')
    assert.equal(await run.done, 75)
  })

  sandboxTest('a running job shows its output and ends while the daemon is stuck', async (box) => {
    const go = join(box.root, 'go')
    const run = await box.start(...untilFile(go, 3))
    await until('it started', () => run.stdout().includes('started'))
    process.kill(box.daemonPid(), 'SIGSTOP')
    // Long enough for the caller to have asked the stuck daemon.
    await sleep(3000)
    writeFileSync(go, '')
    const code = await run.done
    process.kill(box.daemonPid(), 'SIGCONT')
    assert.equal(code, 3)
    assert.equal(run.stdout(), 'started\nended\n')
  })

  sandboxTest('a daemon that takes too long to answer does not run a job twice', async (box) => {
    box.chonk('status')
    const daemon = box.daemonPid()
    process.kill(daemon, 'SIGSTOP')
    const run = box.start('--', 'echo', 'ran')
    // Longer than a caller waits before it asks again.
    await sleep(6000)
    process.kill(daemon, 'SIGCONT')
    const { done, stderr } = await run
    assert.equal(await done, 0)
    assert.match(stderr(), /slow to answer/)
    assert.equal(box.status().jobs.length, 1)
  })
})
