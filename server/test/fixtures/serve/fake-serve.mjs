// A stand-in for docker/magi-serve in tests (no sudo, no Docker): `node fake-serve.mjs <recordDir> <sub> <args…>`.
// Each call appends `<sub> <args…>` to <recordDir>/calls.log.
//   prepare <conv> <name>   stdin saved as <recordDir>/prepare.tar; with <recordDir>/refuse-prepare, exit 2 without reading stdin
//   run <conv> <name> <cwd> env names saved in <recordDir>/run-env.json; bash -c "$MAGI_SERVICE_COMMAND" in a new process group,
//                           its pgid printed first on stderr as magi-serve does; exits with the command's code
//   stop <pgid>             TERM to that group; with <recordDir>/slow-stop, 1 s later, then `stop-done` appended to calls.log
//   clean <conv>            nothing else
import { spawn } from 'node:child_process'
import { appendFileSync, createWriteStream, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [rec, sub, ...args] = process.argv.slice(2)
appendFileSync(join(rec, 'calls.log'), [sub, ...args].join(' ') + '\n')

if (sub === 'prepare' && existsSync(join(rec, 'refuse-prepare'))) {
  // Like magi-serve refusing before tar: exits without reading stdin.
  process.stderr.write('serve: refused: test\n')
  process.exit(2)
} else if (sub === 'prepare') {
  const out = createWriteStream(join(rec, 'prepare.tar'))
  process.stdin.pipe(out)
  out.on('finish', () => process.exit(0))
} else if (sub === 'run') {
  writeFileSync(join(rec, 'run-env.json'), JSON.stringify(process.env))
  const child = spawn('/bin/bash', ['-c', process.env.MAGI_SERVICE_COMMAND], {
    detached: true,
    stdio: 'inherit',
    env: { PATH: '/usr/bin:/bin', HOST: process.env.HOST, PORT: process.env.PORT },
  })
  process.stderr.write(`magi-serve: pgid ${child.pid}\n`)
  child.on('exit', (code) => process.exit(code ?? 1))
} else if (sub === 'stop') {
  try {
    process.kill(-Number(args[0]), 'SIGTERM')
  } catch {}
  if (existsSync(join(rec, 'slow-stop')))
    setTimeout(() => {
      appendFileSync(join(rec, 'calls.log'), 'stop-done\n')
      process.exit(0)
    }, 1_000)
  else process.exit(0)
} else if (sub === 'clean') {
  process.exit(0)
} else {
  process.stderr.write(`serve: refused: unknown subcommand ${sub}\n`)
  process.exit(2)
}
