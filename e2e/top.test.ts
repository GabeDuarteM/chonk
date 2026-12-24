import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { describe } from 'node:test'
import { sandboxTest, until } from './sandbox.ts'

describe('chonk top', { concurrency: true }, () => {
  sandboxTest('shows the jobs and their output, keeps up with them, and quits with q', async (box) => {
    const go = join(box.root, 'go')
    // The command shows on the screen too, so it can't hold the exact output.
    const run = await box.start('--', 'sh', '-c', `echo sum $((40+2)); until [ -e ${go} ]; do sleep 0.05; done; echo end $((50+4))`)
    await box.isPhase(run.job, 'Running')

    const top = box.startTop()
    await until('it shows the output', () => top.screen().includes(`output of ${run.job}`) && top.screen().includes('sum 42'))
    await until('it shows a sample of the memory', () => /[⠁-⣿]/.test(top.screen()))
    writeFileSync(go, '')
    assert.equal(await run.done, 0)
    await until('it shows that the job ended', () => top.screen().includes('✓') && top.screen().includes('end 54'))
    assert.equal(await top.quit(), 0)
    assert.ok(top.screen().includes('\x1b[?1049l'), 'it leaves the full-screen mode')
  })

  sandboxTest('keeps showing the last it knows while the daemon is stuck, and still quits', async (box) => {
    const run = await box.start('--', 'sleep', '60')
    const top = box.startTop()
    await until('it shows the job', () => top.screen().includes(`output of ${run.job}`))
    process.kill(box.daemonPid(), 'SIGSTOP')
    // More callers than the daemon's socket has room for.
    const callers = Array.from({ length: 100 }, () => connect(join(box.root, 'state/chonk/socket')).on('error', () => {}))
    try {
      await until('it says so', () => top.screen().includes("daemon doesn't answer"))
      const asked = Date.now()
      assert.equal(await top.quit(), 0)
      assert.ok(Date.now() - asked < 5000, 'it quits soon')
    } finally {
      for (const caller of callers) {
        caller.destroy()
      }
      process.kill(box.daemonPid(), 'SIGCONT')
    }
  })

  sandboxTest('needs a terminal', (box) => {
    const top = box.chonk('top')
    assert.equal(top.status, 125)
    assert.match(top.stderr, /needs a terminal/)
  })
})
