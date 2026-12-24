import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { describe } from 'node:test'
import { isAlive, sandboxTest, until } from './sandbox.ts'

const askAs = (version: string, socket: string) => {
  return new Promise<string>((settle, fail) => {
    const caller = connect(socket, () => caller.write(`${JSON.stringify({ version, request: { Status: { job: null } } })}\n`))
    caller.once('data', (data) => settle(data.toString()))
    caller.once('error', fail)
  })
}

describe('updating chonk', { concurrency: true }, () => {
  sandboxTest('the daemon makes room for a newer version, but not for an older one', async (box) => {
    box.chonk('status')
    const socket = join(box.root, 'state/chonk/socket')
    const daemon = box.daemonPid()
    assert.match(await askAs('0.0.1', socket), /is already running/)
    assert.ok(isAlive(daemon))
    assert.match(await askAs('999.0.0', socket), /Outdated/)
    await until('the daemon stopped', () => !isAlive(daemon))
  })

  sandboxTest('an open `chonk run` keeps following its job when a newer daemon takes over', async (box) => {
    box.chonk('pause')
    const run = await box.start('--', 'echo', 'ran')
    await box.isPhase(run.job, 'Waiting')
    process.kill(box.daemonPid(), 'SIGKILL')

    const socket = join(box.root, 'state/chonk/socket')
    rmSync(socket, { force: true })
    let refusals = 0
    const newer = createServer((caller) => {
      caller.on('error', () => {})
      caller.once('data', () => {
        refusals += 1
        caller.end(`${JSON.stringify({ Refused: { why: 'too old' } })}\n`)
      })
    })
    await new Promise<void>((settle) => newer.listen(socket, settle))
    await until('it was refused twice', () => refusals >= 2)
    assert.equal(run.child.exitCode, null)
    await new Promise((settle) => newer.close(settle))

    box.chonk('resume')
    assert.equal(await run.done, 0)
    assert.equal(run.stdout(), 'ran\n')
  })
})
