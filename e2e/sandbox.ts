import assert from 'node:assert/strict'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

export const program = resolve(import.meta.dirname, '../build/chonk')
const GB = 1024 ** 3

const quickRules = {
  memory: { reap_after: '1500ms', critical_after: '1s', settle: '1s' },
  // The machine running the tests may be busy with something else.
  cpu: { hold_above: 100 },
  reap: { grace: '1s', backoff: '500ms' },
  start: { warmup: '1s' },
}

type Rules = Record<string, Record<string, string | number | boolean>>

/** Phases with details are objects with the phase as their only key. */
type Process = { pid: number }
type Ending = { started: number; at: number }
type Progress = { keeper: Process; main: Process | null; phase: string | { Done: Ending } | { Running: object }; reaps: number }
type Overview = { memory: { used: number; total: number }; jobs: { order: { id: number }; expected: number | null }[] }

const createSandbox = () => {
  const root = mkdtempSync(join(tmpdir(), 'chonk-'))
  const memory = join(root, 'memory')
  mkdirSync(memory)
  mkdirSync(join(root, 'config/chonk'), { recursive: true })
  // Without this, tests that run inside a chonk job would run every command right here.
  delete process.env.CHONK_JOB
  const env = { XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config') }

  const setMemory = (percent: number) => {
    writeFileSync(join(memory, 'memory.current'), `${Math.round((percent / 100) * 10 * GB)}\n`)
  }
  /** Leaves no room for new jobs, and waits until chonk knows. */
  const fillMemory = async () => {
    setMemory(88)
    await until('chonk sees that memory is full', () => {
      const { used, total } = status().memory
      return used / total > 0.87
    })
  }
  writeFileSync(join(memory, 'memory.max'), `${10 * GB}\n`)
  writeFileSync(join(memory, 'memory.stat'), 'active_file 0\ninactive_file 0\nslab_reclaimable 0\n')
  setMemory(20)

  const setRules = (rules: Rules = {}) => {
    const sections: Rules = { ...quickRules, ...rules, memory: { cgroup: memory, ...quickRules.memory, ...rules.memory } }
    const toml = Object.entries(sections).map(
      ([name, keys]) => `[${name}]\n${Object.entries(keys).map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`).join('')}`,
    )
    writeFileSync(join(root, 'config/chonk/config.toml'), toml.join('\n'))
  }
  setRules()

  const chonkIn = (cwd: string, ...args: string[]) => {
    return spawnSync(program, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20_000 })
  }
  const chonk = (...args: string[]) => chonkIn('.', ...args)

  const children: ChildProcess[] = []

  const startIn = async (cwd: string, ...args: string[]) => {
    const child = spawn(program, ['run', ...args], { cwd, env: { ...process.env, ...env } })
    children.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => (stdout += data))
    child.stderr.on('data', (data) => (stderr += data))
    const done = new Promise<number | null>((settle) => child.on('close', settle))
    await until('the job has an id', () => /this is job \d+/.test(stderr))
    const job = Number(stderr.match(/this is job (\d+)/)?.[1])
    return { child, job, done, stdout: () => stdout, stderr: () => stderr }
  }

  const start = (...args: string[]) => startIn('.', ...args)

  /** `chonk top` refuses to run without a terminal, so `script` gives it one. */
  const startTop = () => {
    const child = spawn('script', ['-qec', `stty rows 40 cols 120; exec ${program} top`, '/dev/null'], {
      env: { ...process.env, ...env, TERM: 'xterm-256color' },
    })
    children.push(child)
    let screen = ''
    child.stdout.on('data', (data) => (screen += data))
    const quit = async () => {
      child.stdin.write('q')
      await until('it quits', () => child.exitCode !== null)
      return child.exitCode
    }
    return { screen: () => screen, quit }
  }

  const status = (): Overview => JSON.parse(chonk('status', '--json').stdout)
  const progress = (job: number): Progress => {
    return JSON.parse(readFileSync(join(root, `state/chonk/jobs/${job}/progress.json`), 'utf8'))
  }
  const phase = (job: number) => {
    const current = progress(job).phase
    return typeof current === 'string' ? current : Object.keys(current)[0]
  }
  const ending = (job: number) => {
    const { phase } = progress(job)
    assert.ok(typeof phase === 'object' && 'Done' in phase, `job ${job} isn't done`)
    return phase.Done
  }
  const isPhase = (job: number, wanted: string) => until(`job ${job} is ${wanted}`, () => phase(job) === wanted)

  /** Keeps chonk from saving how a job is doing, like a full disk does. */
  const setWritable = (job: number, writable: boolean) => {
    chmodSync(join(root, `state/chonk/jobs/${job}`), writable ? 0o700 : 0o500)
  }

  const daemonPid = () => Number(readFileSync(join(root, 'state/chonk/lock'), 'utf8'))

  const close = async () => {
    // One that's still waiting would bring the daemon back.
    for (const child of children) {
      child.kill('SIGKILL')
    }
    for (const line of status().jobs) {
      chonk('cancel', String(line.order.id))
    }
    await until('every job stopped', () => status().jobs.every((line) => phase(line.order.id) === 'Done'))
    const daemon = daemonPid()
    process.kill(daemon, 'SIGTERM')
    await until('the daemon stopped', () => !isAlive(daemon))
    rmSync(root, { recursive: true, force: true })
  }

  return { root, chonk, chonkIn, start, startTop, startIn, status, progress, phase, ending, isPhase, setMemory, fillMemory, setRules, setWritable, daemonPid, close }
}

export const until = async (what: string, check: () => boolean) => {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      if (check()) {
        return
      }
    } catch {
      // A file that isn't there yet counts as not yet.
    }
    await sleep(25)
  }
  throw new Error(`Gave up waiting until ${what}`)
}

export const isAlive = (pid: number) => {
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))
  } catch {
    return false
  }
}

type Sandbox = ReturnType<typeof createSandbox>

export const sandboxTest = (name: string, body: (box: Sandbox) => Promise<void> | void) =>
  test(name, async () => {
    const box = createSandbox()
    try {
      await body(box)
    } finally {
      await box.close()
    }
  })

export const untilFile = (path: string, code = 0) => {
  return ['--', 'sh', '-c', `echo started; until [ -e ${path} ]; do sleep 0.05; done; echo ended; exit ${code}`]
}

export const count = (text: string, part: string) => text.split(part).length - 1
