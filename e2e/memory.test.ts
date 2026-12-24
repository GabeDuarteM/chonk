import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe } from 'node:test'
import { count, isAlive, sandboxTest, until, untilFile } from './sandbox.ts'

describe('memory', { concurrency: true }, () => {
  sandboxTest('holds a job while memory is full, says why, and starts it when there is room', async (box) => {
    await box.fillMemory()
    const run = await box.start('--', 'echo', 'ran')
    await until('it says why', () => run.stderr().includes('memory is too full'))
    assert.equal(run.stdout(), '')
    box.setMemory(20)
    assert.equal(await run.done, 0)
    assert.equal(run.stdout(), 'ran\n')
  })

  sandboxTest('stops the newest job with everything it started, then runs it again', async (box) => {
    const go = join(box.root, 'go')
    const pids = join(box.root, 'pids')
    const oldest = await box.start(...untilFile(go))
    await box.isPhase(oldest.job, 'Running')
    const script = `trap '' TERM; setsid sh -c "trap '' TERM; while :; do sleep 0.05; done" & echo $! >> ${pids}; echo started; until [ -e ${go} ]; do sleep 0.05; done; exit 5`
    const newest = await box.start('--', 'sh', '-c', script)
    await until('it started a child', () => existsSync(pids) && readFileSync(pids, 'utf8').endsWith('\n'))

    box.setMemory(95)
    await until('it was stopped', () => box.progress(newest.job).reaps === 1)
    const [hidden] = readFileSync(pids, 'utf8').trim().split('\n').map(Number)
    assert.ok(!isAlive(hidden))
    assert.equal(box.phase(oldest.job), 'Running')
    assert.equal(box.progress(oldest.job).reaps, 0)

    box.setMemory(20)
    await until('it runs again', () => box.phase(newest.job) === 'Running')
    writeFileSync(go, '')
    assert.equal(await newest.done, 5)
    assert.equal(newest.stdout(), 'started\nstarted\n')
    assert.match(newest.stderr(), /was stopped to free memory/)
    assert.equal(await oldest.done, 0)
    assert.equal(count(oldest.stdout(), 'started\n'), 1)
  })

  sandboxTest('never stops a protected job', async (box) => {
    const go = join(box.root, 'go')
    const oldest = await box.start(...untilFile(go))
    await box.isPhase(oldest.job, 'Running')
    const middle = await box.start(...untilFile(go))
    await box.isPhase(middle.job, 'Running')
    const newest = await box.start('--protected', ...untilFile(go))
    await box.isPhase(newest.job, 'Running')

    box.setMemory(95)
    await until('the unprotected one was stopped', () => box.progress(middle.job).reaps === 1)
    box.setMemory(20)
    writeFileSync(go, '')
    assert.deepEqual(await Promise.all([oldest.done, middle.done, newest.done]), [0, 0, 0])
    assert.equal(box.progress(newest.job).reaps, 0)
  })

  sandboxTest('remembers what a command needed in every worktree of a repository', async (box) => {
    const [repository, worktree] = [join(box.root, 'repository'), join(box.root, 'worktree')]
    mkdirSync(join(repository, '.git/worktrees/worktree'), { recursive: true })
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), `gitdir: ${repository}/.git/worktrees/worktree\n`)
    // Holds about 200 MB for long enough to be measured.
    const command = `node -e "const b = Buffer.alloc(2e8, 1); setTimeout(() => b.length, 2500)"`
    assert.equal(box.chonkIn(repository, 'run', '--', command).status, 0)
    await box.fillMemory()
    const again = await box.startIn(worktree, '--', command)
    const line = box.status().jobs.find((each) => each.order.id === again.job)
    assert.ok(line?.expected && line.expected > 1.8e8 && line.expected < 6e8, `expected ${line?.expected}`)
  })
})
