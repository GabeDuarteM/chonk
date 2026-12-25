# chonk

chonk keeps a Linux machine busy without overloading it. Put `chonk run --` in front of a heavy command, and the command starts when there's enough free memory and CPU for it.

![`chonk top` in a terminal: graphs of the memory and the CPU, the queues, running, waiting and finished jobs, and the output of the selected job](docs/top.png)

It's made for machines where several coding agents, or people, start builds and test suites at the same time. Without a queue, those runs fill the memory and slow each other down. With a fixed "two jobs at a time" limit, the machine sits half idle. chonk looks at how full the machine is and starts as many jobs as fit.

```console
$ chonk run -- bun run check
chonk: this is job 12. If you lose it, `chonk wait 12` picks it up again
chonk: job 12 is waiting: memory is too full
...
$ echo $?
0
```

`chonk run` shows the command's output and ends with its exit code, so scripts and agents can use it in place of the command itself.

chonk is new, and so is [Blood](https://blood-lang.org), the language it's written in. Expect rough edges.

## Install

There are no packages yet, so you build it yourself. You need Linux with cgroup v2, `clang`, musl (`musl-dev` on Debian and Ubuntu, `musl` on Arch), and Blood 0.0.23. Other Blood versions may not build it, because the language still changes with every release.

```sh
blood pkg fetch
make build
install build/chonk ~/.local/bin/
```

The program doesn't need anything else installed, so you can copy it to other machines with the same kind of processor.

There's nothing to set up. The first command starts a small daemon in the background.

## Use it

| Command | What it does |
| --- | --- |
| `chonk run -- COMMAND` | Waits for room, runs the command, shows its output and ends with its exit code |
| `chonk status` | Shows what's running, what's waiting and why, and the jobs that finished last. `--json` prints it for scripts |
| `chonk status 12` | Shows only that job, with its whole folder and command |
| `chonk top` | Shows the machine and the jobs live in the terminal: memory, CPU, queues, why jobs wait, and the output of the job you select |
| `chonk wait 12` | Shows job 12's output until it's done and ends with its exit code |
| `chonk logs 12` | Prints job 12's output so far |
| `chonk cancel 12` | Stops job 12, or takes it out of the queue |
| `chonk pause` | Starts nothing new until `chonk resume`. Running jobs carry on |

`chonk run` takes these options before the `--`:

| Option | What it does |
| --- | --- |
| `-q light` | Uses another queue. The default is `heavy` |
| `--protected` | Never stops the job to free memory. Use it for work that can't be cut off and run again, such as a database migration |
| `--alone` | Runs the job with nothing else from the queues, for benchmarks |
| `--memory 4G` | Says how much memory the job needs. Without it, chonk uses what the same command needed last time, or 2 GB for a command it has never seen |

A single argument with spaces in it runs in a shell, so `chonk run -- 'make && make test'` works.

### Tell your agents

Add something like this to your `AGENTS.md` or `CLAUDE.md`:

```md
Run builds, type checks and test suites through `chonk run -- COMMAND`, and quick ones through `chonk run -q light -- COMMAND`. It may wait before it starts, so don't use a short timeout. If you lose the command, `chonk wait JOB` picks it up again. If it says that the job was interrupted, run it again if you still need the result.
```

## How it decides

**Starting.** A job starts when memory use is below 70% and the memory that the job needs fits below 85%. chonk goes by what the command needed last time. A command it has never seen counts as 2 GB for its first minute (at most 15% of the memory, which is less on a small machine), and after that as what it really uses. Heavy commands like that also wait for each other's first minute, because some turn out much bigger. A CPU that's over 90% busy holds new jobs too. When none of your jobs are running, the first one in line starts as long as memory is below 85%.

**Light jobs.** Jobs in the `light` queue skip the line. They start as soon as they fit below 85%, no matter how busy the CPU is, and up to 8 run at once. A command that needed 2 GB or more last time waits in line like a heavy one.

**Waiting too long.** Light jobs could keep taking the memory that another job is waiting for. Once a job has waited 3 minutes and only light ones are in its way, chonk saves room for it, and later light jobs only start if there's enough for both. Jobs that have waited 10 minutes go first, in the order they came, and one that still needs memory by then holds back the heavy ones behind it. It also keeps a place in its queue, so later jobs from there only start if there's another one. It no longer waits for light jobs that have run for 10 minutes themselves, since those may never end. If nothing but those is running, it starts as long as memory is below 85%, even if it doesn't fit. A busy CPU doesn't hold it back either when only light jobs are running.

**Running alone.** An `--alone` job waits until no other job runs. Other jobs can still start in the meantime, but once it has waited 10 minutes, it holds back the ones behind it.

**Stopping.** When memory stays over 85% for a minute, or over 90% for 10 seconds, chonk stops the job that started last and puts it back in the queue. The job gets 15 seconds to clean up. Anything it moved to a session of its own (with `setsid`, for example) is left alone until the rest of the job is gone, then gets 5 seconds to finish by itself before chonk stops it too. That way a script's helper can still remove a container. The job runs again from the start after a minute, and that wait doubles each time. After being stopped three times, a job is protected. chonk never stops the oldest job, so at least one always gets to finish. A slow disk doesn't keep chonk from stopping jobs, even when the rest of it has to wait for a write.

A job that chonk may stop has to be safe to run twice. Use `--protected` for the others.

**When something dies.** Jobs don't depend on the terminal, the agent or the daemon that started them. If the daemon crashes, running jobs carry on, and the next command starts a new daemon that picks them up. If the machine restarts, chonk marks the jobs as interrupted and doesn't run them again by itself.

## Exit codes

| Code | Meaning |
| --- | --- |
| the command's own | The command ran and ended |
| 128 + N | Signal N killed the command |
| 75 | The job was interrupted, for example by a restart. chonk says so on stderr, since a command can end with 75 too |
| 125 | chonk itself couldn't do what you asked |
| 127 | The command couldn't start |
| 130 | Someone cancelled the job |

## Configure it

chonk reads `~/.config/chonk/config.toml` and picks up changes within a second or so. When the file has a mistake, chonk keeps the last good version and `chonk status` says what's wrong. If the daemon starts with a mistake in the file, there is no good version yet, so no job starts until you fix it. You only need to write down what you want to change. These are the defaults:

```toml
keep = "7d"               # how long finished jobs and their logs stay

[memory]
start_below = 70          # percent
reap_above = 85           # stop a job when memory stays over this...
reap_after = "1m"         # ...for this long
critical_above = 90
critical_after = "10s"
settle = "1m"             # how long memory must be low again after stopping a job

[cpu]
hold_above = 90           # percent

[reap]
grace = "15s"             # time to clean up before a job is killed, see Stopping above
backoff = "1m"            # wait before the first new try, doubles every time
backoff_max = "1h"
protect_after = 3         # a job stopped this often is protected

[start]
warmup = "1m"             # how long to watch a command chonk hasn't seen before...
assume = "2G"             # ...and the memory it counts as until then, at most 15% of all of it
save_room_after = "3m"    # how long a job waits before later light jobs have to leave it room
overtake_for = "10m"      # how long others can pass a job before it gets its turn

[queues.heavy]

[queues.light]
priority = 10
max_jobs = 8
skip_line_under = "2G"
```

### Add a queue

Any `[queues.NAME]` section adds a queue. All of its settings are optional:

| Setting | What it does |
| --- | --- |
| `priority` | Queues with a higher number go first. The default is 0 |
| `max_jobs` | The most jobs that run at once |
| `max_memory` | The most memory that its jobs use together, like `"8G"` |
| `protected` | Never stops its jobs to free memory |
| `background` | For things that run until you stop them, such as dev servers. `--alone` doesn't wait for them. They're protected too, unless you set `protected = false` |
| `skip_line_under` | Jobs that need less memory than this skip the line, and so do commands chonk has never seen. The others wait as if `priority` were 0 |

### Keep some memory for yourself

chonk counts the whole machine and every cgroup limit it runs under, and goes by the fullest one. Set `memory.limit` to have it count on less:

```toml
[memory]
limit = "24G"
```

### In a container

A container often can't see its own memory limit, or shares one with other containers. Mount the cgroup folder that has the limit into the container as read-only, and point chonk at it:

```toml
[memory]
cgroup = "/host-cgroup"
```

chonk then goes by that folder alone.

## Good to know

- CPU use only counts the cores that chonk may run on, which matters in a container that's limited to some of them.
- Memory use leaves out the file cache, because Linux gives that back when programs need it.
- chonk writes job output, commands and folders to `~/.local/state/chonk`, which only you can read. It never writes a job's environment to disk.
- What chonk itself has to say goes to stderr, so stdout only has the command's output.
- The command's stdout and stderr both end up on stdout, in the order they were written. Commands can't read from stdin.
- When a command ends, chonk stops everything that it left running in the background, and only then ends itself. What runs in a session of its own gets 5 seconds to finish first. Start things that should stay, like a dev server, as a job of their own in a `background` queue.
- Jobs get their umask and `ulimit` from the daemon, not from where you ran `chonk run`.
- On a machine you use over SSH, run `loginctl enable-linger` once. Without it, systemd may stop your jobs when you log out.
- Ctrl-C stops `chonk run` but not the job. Use `chonk cancel` for that.
- Inside a job, `chonk run` runs the command right away, because the job already has its place.

## Work on it

```sh
make check   # types and lint
make test    # unit tests
make e2e     # runs the real program against made-up memory numbers
```

The end-to-end tests don't put load on your machine. They point chonk at a folder with fake cgroup files.

The daemon starts in [daemon.blood](src/daemon.blood), and `src/daemon/` holds what it decides with. What `chonk` prints is in `src/client/`. The process that runs a single job is [keeper.blood](src/keeper.blood).

Everything specific to Linux is behind the `Machine` service in [model.blood](src/model.blood) and lives in [linux.blood](src/linux.blood). Another operating system needs its own version of that one file.

## License

[MIT](LICENSE)
