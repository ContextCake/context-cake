import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const dir = new URL('../../.github/workflows/', import.meta.url)
const read = (name) => readFileSync(new URL(name, dir), 'utf8').replace(/\r\n/g, '\n')
const workflows = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))

// Job name -> the job's raw text, relying on the workflows' two-space indent.
function jobsOf(text) {
  const body = text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length)
  const parts = body.split(/^ {2}([\w-]+):\n/m).slice(1)
  const jobs = {}
  for (let i = 0; i < parts.length; i += 2) jobs[parts[i]] = parts[i + 1]
  return jobs
}

test('only main can deploy the production site', () => {
  const site = read('site-deploy.yml')
  assert.match(jobsOf(site).deploy, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m)
  assert.match(site, /group: site-deploy-production-\$\{\{ github\.ref \}\}/)
})

test('the Cloudflare token reaches only the steps that use it', () => {
  for (const name of ['site-deploy.yml', 'console-preview.yml']) {
    const text = read(name)
    const beforeJobs = text.slice(0, text.indexOf('\njobs:\n'))
    assert.doesNotMatch(beforeJobs, /secrets\./, `${name} has a workflow-level secret`)
    for (const [job, body] of Object.entries(jobsOf(text))) {
      assert.doesNotMatch(body.split(/^ {4}steps:$/m)[0], /secrets\./, `${name} ${job} has a job-level secret`)
      for (const step of body.split(/^ {6}- /m).slice(1)) {
        if (!step.includes('secrets.CLOUDFLARE_API_TOKEN')) continue
        assert.match(step, /^name: (Check Cloudflare credentials|Deploy Cloudflare Pages)/, `${name} ${job}`)
      }
    }
  }
})

test('every third-party action is pinned to a commit with its version beside it', () => {
  for (const name of workflows) {
    for (const [line, ref] of read(name).matchAll(/^\s*(?:- )?uses: (\S+).*$/gm)) {
      if (ref.startsWith('./')) continue
      assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${name}: ${line.trim()}`)
    }
  }
})

test('every job that runs on a runner has a timeout', () => {
  for (const name of workflows) {
    for (const [job, body] of Object.entries(jobsOf(read(name)))) {
      // A job that calls a reusable workflow cannot set one; the callee does.
      if (/^ {4}uses: /m.test(body)) continue
      assert.match(body, /^ {4}timeout-minutes: \d+$/m, `${name}: ${job}`)
    }
  }
})

test('the required check covers DCO sign-off on pull requests', () => {
  const dco = read('dco.yml')
  assert.match(dco, /^on:\n {2}workflow_call:$/m)
  // In a called workflow github.workflow names the caller, so a concurrency
  // group here would collide with CI's own.
  assert.doesNotMatch(dco, /^concurrency:/m)

  const jobs = jobsOf(read('ci.yml'))
  assert.match(jobs.dco, /uses: \.\/\.github\/workflows\/dco\.yml/)
  assert.match(jobs.dco, /if: github\.event_name == 'pull_request'/)
  assert.match(jobs.required, /^ {6}- dco$/m)
})

// Runs the gate's shell with the expressions filled in.
test('the required gate fails unless sign-off passed, or a push skipped it', { skip: process.platform === 'win32' }, () => {
  const script = jobsOf(read('ci.yml')).required.split('        run: |\n')[1]
  const gate = (event, dco) => spawnSync('bash', ['-e', '-c', script
    .replaceAll('${{ github.event_name }}', event)
    .replaceAll('${{ needs.dco.result }}', dco)
    .replace(/\$\{\{ needs\.[\w-]+\.result \}\}/g, 'success')]).status
  assert.equal(gate('pull_request', 'success'), 0)
  assert.equal(gate('push', 'skipped'), 0)
  for (const [event, result] of [['pull_request', 'failure'], ['pull_request', 'skipped'], ['pull_request', 'cancelled'], ['push', 'failure']]) {
    assert.equal(gate(event, result), 1, `${event} ${result}`)
  }
})

test('the resolve-all scale test counts merges instead of comparing wall times', () => {
  const script = readFileSync(new URL('../../packages/core/tests/resolve-all-scale-test.sh', import.meta.url), 'utf8')
  assert.match(script, /startPreciseCoverage/)
  assert.match(script, /\[ "\$MERGES" = "\$NOTES" \]/)
  assert.doesNotMatch(script, /SOLO_WALL \*/)
})
