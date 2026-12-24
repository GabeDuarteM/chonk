import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe } from 'node:test'
import { isAlive, program, sandboxTest, until } from './sandbox.ts'

describe('running a command', { concurrency: true }, () => {
  sandboxTest('shows its output and ends with its exit code', (box) => {
    const passed = box.chonk('run', '--', 'sh', '-c', 'echo out; echo err >&2')
    assert.equal(passed.stdout, 'out\nerr\n')
    assert.equal(passed.status, 0)

    assert.equal(box.chonk('run', '--', 'sh', '-c', 'exit 42').status, 42)
    assert.equal(box.chonk('run', '--', 'sh', '-c', 'kill -9 $$').status, 137)
    assert.equal(box.chonk('run', '--', 'echo one | tr o x').stdout, 'xne\n')
  })

  sandboxTest('says so when the command does not exist', (box) => {
    const result = box.chonk('run', '--', 'no-such-command')
    assert.equal(result.status, 127)
    assert.match(result.stderr, /no-such-command/)
  })

  sandboxTest('refuses what it cannot do, and creates no job', (box) => {
    for (const args of [['echo', 'hi'], ['--'], ['-q', 'nope', '--', 'true'], ['--memory', 'lots', '--', 'true']]) {
      const result = box.chonk('run', ...args)
      assert.equal(result.status, 125, args.join(' '))
      assert.match(result.stderr, /^chonk: /, args.join(' '))
    }
    assert.deepEqual(box.status().jobs, [])
  })

  sandboxTest('uses the caller\'s folder and environment, and keeps the environment off the disk', async (box) => {
    process.env.CHONK_TEST_SECRET = 'pa=ss word'
    const go = join(box.root, 'go')
    const run = await box.start('--', 'sh', '-c', `pwd; echo "$CHONK_TEST_SECRET"; until [ -e ${go} ]; do sleep 0.05; done`)
    await until('it printed', () => run.stdout().includes('word'))
    const order = readFileSync(join(box.root, `state/chonk/jobs/${run.job}/order.json`), 'utf8')
    writeFileSync(go, '')
    assert.equal(await run.done, 0)
    assert.equal(run.stdout(), `${realpathSync('.')}\npa=ss word\n`)
    assert.ok(!order.includes('pa=ss word'))
  })

  sandboxTest('lets nobody else look into its folder', (box) => {
    const folder = join(box.root, 'state/chonk')
    mkdirSync(folder, { recursive: true, mode: 0o755 })
    box.chonk('status')
    assert.equal(statSync(folder).mode & 0o777, 0o700)
  })

  sandboxTest('runs right here when a job uses chonk itself', (box) => {
    const result = box.chonk('run', '--', program, 'run', '--alone', '--', 'sh', '-c', 'echo inner; exit 3')
    assert.equal(result.stdout, 'inner\n')
    assert.equal(result.status, 3)
    assert.equal(box.chonk('run', '--', program, 'run', '--', 'no-such-command').status, 127)
  })

  sandboxTest('does not quietly change text that is not UTF-8', (box) => {
    const script = `export ODD="$(printf 'a\\377b')"; ${program} run -- echo "$ODD"; echo $?; env -u CHONK_JOB ${program} run -- true`
    const { stdout } = box.chonk('run', '--', 'sh', '-c', script)
    assert.match(stdout, /isn't valid UTF-8, and chonk would change it\n125\n/)
    assert.match(stdout, /the job won't get ODD/)
  })

  sandboxTest('says so right away when its folder has too long a path', () => {
    const env = { ...process.env, XDG_STATE_HOME: `/${'long'.repeat(30)}` }
    const result = spawnSync(program, ['status'], { env, encoding: 'utf8', timeout: 3000 })
    assert.equal(result.status, 125)
    assert.match(result.stderr, /XDG_STATE_HOME/)
  })

  sandboxTest('asks what a job started on its own to stop once the job is done', async (box) => {
    const asked = join(box.root, 'asked')
    const helper = `trap 'touch ${asked}; exit' TERM; while :; do sleep 0.05; done`
    const run = await box.start('--', 'sh', '-c', 'setsid sh -c "$1" >/dev/null 2>&1 & sleep 0.2', 'sh', helper)
    assert.equal(await run.done, 0)
    assert.ok(existsSync(asked))
  })

  sandboxTest('leaves nothing running once it is done', (box) => {
    const result = box.chonk('run', '--', 'sh', '-c', `setsid sh -c "trap '' TERM; while :; do sleep 0.05; done" & echo $!; exec true`)
    const straggler = Number(result.stdout.trim())
    assert.ok(straggler > 0)
    assert.ok(!isAlive(straggler))
  })
})
