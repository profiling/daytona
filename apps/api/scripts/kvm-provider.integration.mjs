/*
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

// Built Nest API + disposable PostgreSQL and Redis containers + the real crons + a trusted Provider checkout with a
// stub worker. Everything listens on ephemeral ports of this machine and is removed at the end.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { Client } = require('pg')
const Redis = require('ioredis')

if (!process.env.KVM_PROVIDER_DIR) throw new Error('Set KVM_PROVIDER_DIR to a local Provider checkout')
const { createProviderServer } = await import(pathToFileURL(resolve(process.env.KVM_PROVIDER_DIR, 'server.mjs')))
const apiMain = resolve(
  process.env.KVM_API_MAIN ?? fileURLToPath(new URL('../../../dist/apps/api/main.js', import.meta.url)),
)
const images = {
  postgres: process.env.KVM_POSTGRES_IMAGE ?? 'postgres:15-alpine',
  redis: process.env.KVM_REDIS_IMAGE ?? 'redis:7-alpine',
}
const template = 'win11-kvm-sealed-v3'
const secret = () => randomBytes(24).toString('hex')
const started = Date.now()
const log = (...args) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s]`, ...args)

const workDir = mkdtempSync(join(tmpdir(), 'kvm-integration-'))
const cleanups = [() => rmSync(workDir, { recursive: true, force: true })]
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()

async function until(what, check, timeoutMs = 30_000, everyMs = 250) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      last = error
    }
    await delay(everyMs)
  }
  throw new Error(`Timed out after ${timeoutMs} ms: ${what}${last ? ` (${last.message})` : ''}`)
}

function container(image, port, data, ...args) {
  const id = docker(
    'run',
    '-d',
    '--rm',
    '--label',
    'kvm-integration=1',
    '--tmpfs',
    data,
    '-p',
    `127.0.0.1::${port}`,
    ...args,
    image,
  )
  cleanups.push(() => docker('rm', '-f', '-v', id))
  return Number(docker('port', id, String(port)).split('\n')[0].split(':').pop())
}

const listen = (server, port = 0) =>
  new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', () => done(server.address().port))
  })

// A Provider behind a TCP relay. `down()` refuses connections without stopping the Provider or its VM work.
async function startRunner(name, callTimeoutMs) {
  const dataDir = join(workDir, name)
  mkdirSync(dataDir, { mode: 0o700 })
  const runnersFile = join(dataDir, 'runners.json')
  const apiKey = secret()
  const keySha256 = createHash('sha256').update(apiKey).digest('hex')
  writeFileSync(runnersFile, JSON.stringify({ runners: [{ runnerId: name, keySha256 }] }), { mode: 0o600 })
  const provider = await createProviderServer({
    mode: 'stub',
    host: '127.0.0.1',
    port: 0,
    maxSlots: 1,
    callTimeoutMs,
    dataDir,
    runnersFile,
    env: { PATH: process.env.PATH },
  })
  const requests = { POST: 0, GET: 0, DELETE: 0, keys: [], statuses: [] }
  provider.server.on('request', (req, res) => {
    if (!/^\/v1\/sandboxes(\/[^/]+)?$/.test(req.url)) return
    requests[req.method]++
    if (req.method !== 'POST') return
    requests.keys.push(req.headers['idempotency-key'])
    res.on('finish', () => requests.statuses.push(res.statusCode))
  })

  const sockets = new Set()
  const relay = createServer((client) => {
    const upstream = connect(provider.port, '127.0.0.1')
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ]) {
      sockets.add(from)
      from.on('close', () => (sockets.delete(from), to.destroy()))
      from.on('error', () => to.destroy())
      from.pipe(to)
    }
  })
  const port = await listen(relay)
  const down = async () => {
    const closed = new Promise((done) => relay.close(done))
    for (const socket of sockets) socket.destroy()
    await closed
  }
  cleanups.push(async () => {
    if (relay.listening) await down()
    provider.server.closeAllConnections()
    await provider.close()
  })
  return { name, apiKey, requests, provider, apiUrl: `http://127.0.0.1:${port}/`, down, up: () => listen(relay, port) }
}

// Replaces one operation of the stub worker; `real` is the stub's own implementation.
function onWorker({ provider }, name, handler) {
  const call = provider.worker.call.bind(provider.worker)
  const count = { runs: 0 }
  provider.worker.call = (op, ...args) => {
    if (op !== name) return call(op, ...args)
    count.runs++
    return handler(() => call(op, ...args))
  }
  return count
}
const onCreate = (runner, handler) => onWorker(runner, 'create', handler)
const workerError = (code, status = 500) => Object.assign(new Error(code), { code, status })

let failed = false
let api
try {
  const db = { user: 'kvm', password: secret(), database: 'kvm' }
  const dbPort = container(
    images.postgres,
    5432,
    '/var/lib/postgresql/data',
    ...['-e', `POSTGRES_USER=${db.user}`, '-e', `POSTGRES_PASSWORD=${db.password}`, '-e', `POSTGRES_DB=${db.database}`],
  )
  const redisPort = container(images.redis, 6379, '/data')

  const issuer = createHttpServer((req, res) => {
    const base = `http://127.0.0.1:${issuer.address().port}`
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ issuer: base, jwks_uri: `${base}/jwks`, keys: [] }))
  })
  const issuerPort = await listen(issuer)
  cleanups.push(() => (issuer.closeAllConnections(), issuer.close()))

  const probe = createServer()
  const apiPort = await listen(probe)
  await new Promise((done) => probe.close(done))

  const adminKey = secret()
  const dummyUrl = 'http://127.0.0.1:9'
  const env = {
    PATH: process.env.PATH,
    HOME: workDir,
    NO_PROXY: '*',
    NODE_ENV: 'production',
    RUN_MIGRATIONS: 'true',
    ENVIRONMENT: 'kvm-integration',
    PORT: String(apiPort),
    DB_HOST: '127.0.0.1',
    DB_PORT: String(dbPort),
    DB_USERNAME: db.user,
    DB_PASSWORD: db.password,
    DB_DATABASE: db.database,
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(redisPort),
    OIDC_CLIENT_ID: 'kvm',
    OIDC_AUDIENCE: 'kvm',
    OIDC_ISSUER_BASE_URL: `http://127.0.0.1:${issuerPort}`,
    ENCRYPTION_KEY: secret(),
    ENCRYPTION_SALT: secret(),
    ADMIN_API_KEY: adminKey,
    PROXY_API_KEY: secret(),
    SSH_GATEWAY_API_KEY: secret(),
    HEALTH_CHECK_API_KEY: secret(),
    OTEL_COLLECTOR_API_KEY: secret(),
    PROXY_DOMAIN: '127.0.0.1:9',
    PROXY_PROTOCOL: 'http',
    PROXY_TEMPLATE_URL: dummyUrl,
    DASHBOARD_URL: dummyUrl,
    DEFAULT_SNAPSHOT: 'unused',
    // Empty values pass the presence check and skip the registry setup.
    ...Object.fromEntries(['URL', 'ADMIN', 'PASSWORD', 'PROJECT_ID'].map((name) => [`TRANSIENT_REGISTRY_${name}`, ''])),
    // Unreachable, but it must exist: BackupManager crashes the API on `destroyed` when there is no registry row.
    INTERNAL_REGISTRY_URL: dummyUrl,
    INTERNAL_REGISTRY_ADMIN: 'unused',
    INTERNAL_REGISTRY_PASSWORD: secret(),
    INTERNAL_REGISTRY_PROJECT_ID: 'unused',
    DEFAULT_REGION_ENFORCE_QUOTAS: 'false',
    NOTIFICATION_GATEWAY_DISABLED: 'true',
    DONT_SERVE_DASHBOARD: 'true',
    SKIP_USER_EMAIL_VERIFICATION: 'true',
    LOG_LEVEL: 'info',
    ...Object.fromEntries(['TOTAL_CPU', 'TOTAL_MEMORY', 'TOTAL_DISK'].map((name) => [`ADMIN_${name}_QUOTA`, '10000'])),
    ADMIN_MAX_CPU_PER_SANDBOX: '100',
    ADMIN_MAX_MEMORY_PER_SANDBOX: '100',
    ADMIN_MAX_DISK_PER_SANDBOX: '1000',
  }
  const apiLog = process.env.KVM_API_LOG ?? join(workDir, 'api.log')
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${apiPort}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text }
  }
  const startApi = async () => {
    const out = openSync(apiLog, 'a')
    const child = spawn(process.execPath, [apiMain], { cwd: workDir, env, stdio: ['ignore', out, out] })
    closeSync(out)
    child.exited = new Promise((done) => child.once('exit', (code, signal) => done(signal ?? code)))
    api = child
    await until(
      'API ready',
      async () => {
        if (child.exitCode !== null) return true
        return (await call('GET', '/sandbox')).status === 200
      },
      60_000,
    )
    if (child.exitCode !== null) throw new Error(`API exited with ${child.exitCode}; see KVM_API_LOG`)
  }

  const connectDb = async () => {
    const client = new Client({ host: '127.0.0.1', port: dbPort, ...db })
    try {
      await client.connect()
      return client
    } catch (error) {
      await client.end().catch(() => undefined)
      throw error
    }
  }
  const pg = await until('PostgreSQL ready', connectDb, 30_000)
  pg.on('error', () => undefined)
  cleanups.push(() => pg.end())
  const redis = new Redis({ host: '127.0.0.1', port: redisPort })
  redis.on('error', () => undefined)
  cleanups.push(() => redis.disconnect())
  await startApi()
  log('API ready on an empty database, migrations applied')

  const organizationId = (await pg.query('select "organizationId" id from api_key limit 1')).rows[0].id
  const readRow = async (id) =>
    (
      await pg.query(
        'select state, "desiredState", pending, "runnerId", "errorReason", recoverable from sandbox where id = $1',
        [id],
      )
    ).rows[0]
  const readRecord = async (id) => (await pg.query('select * from job where id = $1', [id])).rows[0]
  const states = async (id, state, timeoutMs = 45_000) =>
    until(`sandbox ${state}`, async () => (await readRow(id)).state === state, timeoutMs).then(() => readRow(id))
  // The only simulated part: move the persisted start of the create, start or stop 16 minutes back.
  const passDeadline = async (id) => {
    await pg.query(
      `update job set "createdAt" = now() - interval '16 minutes',
       "startedAt" = now() - interval '16 minutes' where id = $1`,
      [id],
    )
    await redis.set(`sandbox:${id}:kvm-operation-started-at`, String(Date.now() - 16 * 60_000), 'XX')
  }

  // Regions, runners and one READY Windows snapshot for each, so that a scenario owns its runner.
  async function prepare(name, callTimeoutMs = 30_000) {
    const runner = await startRunner(name, callTimeoutMs)
    await pg.query(`insert into region (id, name, "regionType", "enforceQuotas") values ($1, $1, 'shared', false)`, [
      name,
    ])
    const created = await call('POST', '/admin/runners', {
      name,
      regionId: name,
      apiVersion: 'kvm-v1',
      sandboxClass: 'windows',
      apiUrl: runner.apiUrl,
      proxyUrl: runner.apiUrl,
      domain: `${name}.invalid`,
      apiKey: runner.apiKey,
      cpu: 4,
      memoryGiB: 4,
      diskGiB: 20,
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    runner.id = created.body.id
    const snapshotId = randomUUID()
    await pg.query(
      `insert into snapshot (id, "organizationId", name, ref, state, cpu, mem, disk, "sandboxClass")
       values ($1, $2, $3, $4, 'active', 4, 4, 20, 'windows')`,
      [snapshotId, organizationId, name, template],
    )
    await pg.query('insert into snapshot_region ("snapshotId", "regionId") values ($1, $2)', [snapshotId, name])
    await pg.query(`insert into snapshot_runner (state, "snapshotRef", "runnerId") values ('ready', $1, $2)`, [
      template,
      runner.id,
    ])
    const state = async () => (await pg.query('select state from runner where id = $1', [runner.id])).rows[0].state
    runner.reaches = (expected, timeoutMs = 45_000) =>
      until(`runner ${expected}`, async () => (await state()) === expected, timeoutMs)
    // The API answers only after it stops waiting for `started`, so read the ID from the row.
    runner.create = async () => {
      let refused
      call('POST', '/sandbox', { snapshot: name, target: name }).then(
        ({ status, body }) => status >= 400 && status < 500 && (refused = JSON.stringify(body)),
        () => undefined, // The API was killed.
      )
      return until('sandbox row', async () => {
        const id = (await pg.query('select id from sandbox where region = $1', [name])).rows[0]?.id
        return id ?? (refused && { refused })
      }).then((id) => (assert.equal(typeof id, 'string', id.refused), id))
    }
    return runner
  }
  const assertUndecided = async (id, runner) => {
    const row = await readRow(id)
    assert.equal(row.pending, true, JSON.stringify(row))
    assert.ok(['unknown', 'creating'].includes(row.state), JSON.stringify(row))
    assert.equal(row.runnerId, runner.id)
  }
  const assertExpired = (row, runner) => {
    assert.equal(row.pending, false)
    assert.equal(row.recoverable, true)
    assert.equal(row.runnerId, runner.id)
    assert.match(row.errorReason, /outcome is still unknown/)
  }
  const assertSentOnce = (id, runner) => {
    assert.equal(runner.requests.POST, 1)
    assert.deepEqual(runner.requests.keys, [id])
  }
  // Only for the time until the next state is due: an undecided start or stop must never show a result.
  const staysUndecided = async (id, runner, state, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await delay(500)) {
      const row = await readRow(id)
      assert.equal(row.state, state, JSON.stringify(row))
      assert.equal(row.pending, true, JSON.stringify(row))
      assert.equal(row.runnerId, runner.id)
    }
  }
  const assertSettled = async (id, runner, state) => {
    const row = await states(id, state, 60_000)
    assert.equal(row.desiredState, state)
    assert.equal(row.pending, false)
    assert.equal(row.recoverable, false)
    assert.equal(row.errorReason, null)
    assert.equal(row.runnerId, runner.id)
    assertSentOnce(id, runner)
  }
  // `start` answers only after it stops waiting for `started`, so wait for the row instead.
  const request = async (id, op) => {
    call('POST', `/sandbox/${id}/${op}`).catch(() => undefined)
    await until(`${op} accepted`, async () => (await readRow(id)).state !== { stop: 'started', start: 'stopped' }[op])
  }
  const recover = async (id, status) => {
    const response = await call('POST', `/sandbox/${id}/recover`)
    assert.equal(response.status, status, JSON.stringify(response.body))
  }
  const remove = async (id) => {
    const response = await call('DELETE', `/sandbox/${id}`)
    assert.equal(response.status, 200, JSON.stringify(response.body))
  }

  // The delete is accepted while recover waits for the runner, so recover must lose its write.
  const deleteDuringRecover = (op, before, code) => async (runner) => {
    const id = await runner.create()
    await states(id, 'started')
    if (before === 'stopped') {
      await request(id, 'stop')
      await assertSettled(id, runner, 'stopped')
    }
    onWorker(runner, op, () => Promise.reject(workerError(code)))
    await request(id, op)
    const failure = await states(id, 'error')
    assert.equal(failure.recoverable, true, JSON.stringify(failure))
    const { promise, resolve: release } = Promise.withResolvers()
    const confirm = onWorker(runner, op === 'stop' ? 'start' : 'stop', (real) => promise.then(real))
    const recovery = call('POST', `/sandbox/${id}/recover`)
    await until('recover waits for the runner', () => confirm.runs === 1)
    await remove(id)
    const assertDeleted = async () => {
      const row = await readRow(id)
      assert.ok(['destroying', 'destroyed'].includes(row.state), JSON.stringify(row))
      assert.equal(row.desiredState, 'destroyed')
      assert.equal(row.runnerId, runner.id)
    }
    await assertDeleted()
    release()
    const response = await recovery
    await assertDeleted()
    assert.equal(response.status, 409, JSON.stringify(response.body))
    await states(id, 'destroyed')
    assertSentOnce(id, runner)
  }

  const scenarios = {
    async 'normal create and delete'(runner) {
      const id = await runner.create()
      await states(id, 'started')
      assertSentOnce(id, runner)
      const record = await readRecord(id)
      assert.equal(record.status, 'COMPLETED')
      assert.equal(record.runnerId, runner.id)
      assert.equal(JSON.parse(record.payload).idempotencyKey, id)
      await remove(id)
      await states(id, 'destroyed')
    },
    async '504, then a late success'(runner) {
      onCreate(runner, (real) => delay(15_000).then(real))
      const id = await runner.create()
      await until('504', () => runner.requests.statuses[0] === 504, 20_000)
      await assertUndecided(id, runner)
      const refused = await call('DELETE', `/sandbox/${id}`)
      assert.equal(refused.status, 409, JSON.stringify(refused.body))
      await states(id, 'started')
      assertSentOnce(id, runner)
    },
    async '504, then a late failure, expiry and delete'(runner) {
      onCreate(runner, () => delay(4_000).then(() => Promise.reject(workerError('DISK_CREATE_FAILED'))))
      const id = await runner.create()
      await until('504', () => runner.requests.statuses[0] === 504, 20_000)
      const seen = runner.requests.GET
      await until('three more checks', () => runner.requests.GET >= seen + 3, 50_000)
      await assertUndecided(id, runner)
      assertSentOnce(id, runner)
      await passDeadline(id)
      assertExpired(await states(id, 'error'), runner)
      await remove(id)
      const asked = runner.requests.GET
      await until('two more checks', () => runner.requests.GET >= asked + 2, 50_000)
      const row = await readRow(id)
      assert.equal(row.state, 'destroying') // the Provider kept no tombstone, and a 404 does not release it
      assert.equal(row.runnerId, runner.id)
      assertSentOnce(id, runner)
    },
    async 'lasting 503, expiry, refused recovery and delete'(runner) {
      onCreate(runner, () => Promise.reject(workerError('HOST_WORKER_UNAVAILABLE', 503)))
      const id = await runner.create()
      await until('503', () => runner.requests.statuses[0] === 503, 20_000)
      await delay(21_000) // two cron rounds
      await assertUndecided(id, runner)
      assertSentOnce(id, runner)
      await passDeadline(id)
      assertExpired(await states(id, 'error'), runner)
      const { GET } = runner.requests
      await delay(11_000)
      assert.equal(runner.requests.GET, GET) // no automatic work after the deadline
      await remove(id)
      await states(id, 'destroyed')
      assertSentOnce(id, runner)
    },
    async '504, then refused connections while the VM starts'(runner) {
      onCreate(runner, (real) => delay(6_000).then(real))
      const id = await runner.create()
      await until('504', () => runner.requests.statuses[0] === 504, 20_000)
      await runner.down()
      for (let i = 0; i < 25; i++) {
        await assertUndecided(id, runner)
        await delay(1_000)
      }
      await runner.up()
      await states(id, 'started', 60_000)
      assertSentOnce(id, runner)
    },
    async 'explicit failure is final and deletable'(runner) {
      onCreate(runner, () => Promise.reject(workerError('DISK_CREATE_FAILED')))
      const id = await runner.create()
      const row = await states(id, 'error')
      assert.equal(row.recoverable, false)
      assert.equal(row.runnerId, runner.id)
      await delay(11_000)
      assertSentOnce(id, runner)
      await remove(id)
      await states(id, 'destroyed')
    },
    async 'lock expires while the create request is in flight'(runner) {
      onCreate(runner, (real) => delay(48_000).then(real))
      const id = await runner.create()
      await until('POST in flight', () => runner.requests.POST === 1, 20_000)
      const key = `sandbox:${id}:state-change`
      const lock = await redis.get(key)
      assert.ok(lock)
      await until('lock expired', async () => (await redis.get(key)) !== lock, 35_000, 100)
      assert.deepEqual(runner.requests.statuses, []) // the first request is still open
      await states(id, 'started', 60_000)
      assertSentOnce(id, runner)
    },
    async 'offline runner: expiry, then recovery in place'(runner) {
      onCreate(runner, (real) => delay(3_000).then(real))
      const id = await runner.create()
      await until('504', () => runner.requests.statuses[0] === 504, 20_000)
      await runner.down()
      await runner.reaches('unresponsive')
      await assertUndecided(id, runner)
      await passDeadline(id)
      assertExpired(await states(id, 'error', 80_000), runner)
      const early = await call('POST', `/sandbox/${id}/recover`)
      assert.equal(early.status, 409, JSON.stringify(early.body))
      assertExpired(await readRow(id), runner)
      await runner.up()
      await runner.reaches('ready')
      const recovered = await call('POST', `/sandbox/${id}/recover`)
      assert.equal(recovered.status, 200, JSON.stringify(recovered.body))
      const row = await readRow(id)
      assert.equal(row.state, 'started')
      assert.equal(row.runnerId, runner.id)
      assert.equal((await readRecord(id)).status, 'COMPLETED')
      assertSentOnce(id, runner)
    },
    async 'offline runner: delete waits for its confirmation'(runner) {
      onCreate(runner, (real) => delay(3_000).then(real))
      const id = await runner.create()
      await until('504', () => runner.requests.statuses[0] === 504, 20_000)
      await runner.down()
      await runner.reaches('unresponsive')
      await passDeadline(id)
      assertExpired(await states(id, 'error', 80_000), runner)
      await remove(id)
      await delay(11_000)
      const row = await readRow(id)
      assert.equal(row.state, 'destroying')
      assert.equal(row.runnerId, runner.id)
      await runner.up()
      await states(id, 'destroyed', 60_000)
      assertSentOnce(id, runner)
    },
    async 'stop and start: 504, then a late success'(runner) {
      const id = await runner.create()
      await states(id, 'started')
      for (const [op, during, after] of [
        ['stop', 'stopping', 'stopped'],
        ['start', 'starting', 'started'],
      ]) {
        const worker = onWorker(runner, op, (real) => delay(15_000).then(real))
        await request(id, op)
        await until(`${op} on the host`, () => worker.runs === 1)
        await staysUndecided(id, runner, during, 13_000)
        await assertSettled(id, runner, after)
        assert.equal(worker.runs, 1)
      }
    },
    async 'stop and start: refused connections'(runner) {
      const id = await runner.create()
      await states(id, 'started')
      for (const [op, during, after] of [
        ['stop', 'stopping', 'stopped'],
        ['start', 'starting', 'started'],
      ]) {
        await runner.reaches('ready')
        await runner.down()
        await request(id, op)
        await staysUndecided(id, runner, during, 12_000)
        await runner.up()
        await assertSettled(id, runner, after)
      }
    },
    async 'stop: lasting 503, expiry, then recovery to the real state'(runner) {
      const id = await runner.create()
      await states(id, 'started')
      let broken = true
      const worker = onWorker(runner, 'stop', (real) =>
        broken ? Promise.reject(workerError('HOST_WORKER_UNAVAILABLE', 503)) : real(),
      )
      await request(id, 'stop')
      await staysUndecided(id, runner, 'stopping', 21_000) // two cron rounds
      await passDeadline(id)
      assertExpired(await states(id, 'error'), runner)
      const { runs } = worker
      await delay(11_000)
      assert.equal(worker.runs, runs) // no automatic work after the deadline
      await recover(id, 200)
      await assertSettled(id, runner, 'started')
      broken = false
      await request(id, 'stop')
      await assertSettled(id, runner, 'stopped')
    },
    async 'stop: offline runner, expiry, then recovery in place'(runner) {
      const id = await runner.create()
      await states(id, 'started')
      const { promise, resolve: release } = Promise.withResolvers()
      const worker = onWorker(runner, 'stop', (real) => promise.then(real))
      await request(id, 'stop')
      await until('stop on the host', () => worker.runs === 1)
      await runner.down()
      await runner.reaches('unresponsive')
      await staysUndecided(id, runner, 'stopping', 1_000)
      await passDeadline(id)
      assertExpired(await states(id, 'error', 80_000), runner)
      await recover(id, 409)
      await runner.up()
      await runner.reaches('ready')
      await recover(id, 409) // the Provider shows `started`, but the stop still runs
      assertExpired(await readRow(id), runner)
      release()
      await delay(500)
      await recover(id, 200)
      await assertSettled(id, runner, 'stopped')
      await request(id, 'start')
      await assertSettled(id, runner, 'started')
      await remove(id)
      await states(id, 'destroyed')
    },
    'failed stop: a delete during recover wins': deleteDuringRecover('stop', 'started', 'STOP_INCOMPLETE'),
    'failed start: a delete during recover wins': deleteDuringRecover('start', 'stopped', 'QEMU_START_FAILED'),
  }
  const timeouts = {
    'stop and start: 504, then a late success': 1_000,
    'stop: offline runner, expiry, then recovery in place': 1_000,
    '504, then a late success': 1_000,
    '504, then a late failure, expiry and delete': 1_000,
    '504, then refused connections while the VM starts': 1_000,
    'lock expires while the create request is in flight': 60_000,
    'offline runner: expiry, then recovery in place': 1_000,
    'offline runner: delete waits for its confirmation': 1_000,
  }

  const crash = await prepare('crash', 60_000)
  const names = Object.keys(scenarios)
  const runners = await Promise.all(names.map((name, i) => prepare(`kvm-${i}`, timeouts[name])))
  await Promise.all([crash, ...runners].map((runner) => runner.reaches('ready')))
  log(`${runners.length + 1} kvm-v1 runners READY through the health cron`)

  // `api` is read when the scenario starts: an API that dies under it fails the scenario at once.
  const report = async (name, run, dies = false) => {
    const crashed = api.exited.then((reason) => Promise.reject(new Error(`API exited on its own: ${reason}`)))
    crashed.catch(() => undefined)
    try {
      await (dies ? run() : Promise.race([run(), crashed]))
      log(`PASS ${name}`)
    } catch (error) {
      failed = true
      log(`FAIL ${name}\n${error.stack}`)
    }
  }

  await report(
    'API killed while the create request is in flight, then restarted',
    async () => {
      onCreate(crash, (real) => delay(5_000).then(real))
      const id = await crash.create()
      await until('POST in flight', () => crash.requests.POST === 1, 20_000)
      api.kill('SIGKILL')
      assert.equal(await api.exited, 'SIGKILL')
      const [record, row] = [await readRecord(id), await readRow(id)]
      const locks = await redis.keys('*')
      log(
        '  locks left by the killed API:',
        locks.filter((key) => /state-change|sync-states/.test(key)).join(', ') || 'none',
      )
      await startApi()
      crash.check = report('  sandbox of the killed API converges with one POST', async () => {
        await states(id, 'started', 330_000)
        assertSentOnce(id, crash)
      })
      assert.notEqual(row.state, 'started')
      assert.ok(record?.startedAt, 'no durable create record') // written before the request was sent
    },
    true,
  )
  await Promise.all([crash.check, ...names.map((name, i) => report(name, () => scenarios[name](runners[i])))])

  api.kill('SIGTERM')
  log('API exit after SIGTERM:', await Promise.race([api.exited, delay(20_000, 'still running, will be killed')]))
} catch (error) {
  failed = true
  log(error.stack)
} finally {
  if (api && api.exitCode === null && api.signalCode === null) {
    api.kill('SIGKILL')
    await api.exited
  }
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup()
    } catch (error) {
      failed = true
      log(`Cleanup failed: ${error.message}`)
    }
  }
}
log(failed ? 'RESULT: FAIL' : 'RESULT: PASS')
process.exit(failed ? 1 : 0)
