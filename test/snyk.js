'use strict'

const test = require('tape')
const Snyk = require('../lib/snyk')

function project (id, status = 'active') {
  return {
    id,
    attributes: { name: `name-${id}`, status },
    meta: { latest_issue_counts: { critical: 0, high: 1, medium: 0, low: 0 } }
  }
}

function httpError (statusCode, headers = {}) {
  const err = new Error(`${statusCode}`)
  err.statusCode = statusCode
  err.response = { headers }
  return err
}

function makeFakeRequest ({ pages, failDetails = {} }) {
  const calls = []
  let inFlight = 0
  let maxInFlight = 0
  const request = async (options) => {
    calls.push(options.url)
    if (options.url.includes('/rest/orgs/')) {
      const page = pages.shift()
      return { data: page.data, links: { next: page.next } }
    }
    const id = options.url.split('/project/')[1]
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((resolve) => setImmediate(resolve))
    inFlight--
    if (failDetails[id] && failDetails[id].length) throw failDetails[id].shift()
    return { browseUrl: `https://app.snyk.io/p/${id}` }
  }
  return { request, calls, maxInFlight: () => maxInFlight }
}

test('projects() with onlyIds queries details only for the selected projects', async (t) => {
  const all = Array.from({ length: 30 }, (_, i) => project(`p${i}`))
  const fake = makeFakeRequest({
    pages: [
      { data: all.slice(0, 20), next: '/rest/orgs/o/projects?starting_after=x' },
      { data: all.slice(20) }
    ]
  })
  const snyk = new Snyk({ token: 't', orgId: 'o', request: fake.request, sleep: async () => {} })
  const projects = await snyk.projects(undefined, [], { onlyIds: ['p3', 'p25'] })

  t.deepEqual(projects.map((p) => p.id), ['p3', 'p25'])
  t.equal(fake.calls.filter((u) => u.includes('/project/')).length, 2, 'only 2 detail queries')
  t.ok(fake.calls[0].includes('limit=100'), 'pages of 100')
  t.end()
})

test('projects() without onlyIds keeps returning every monitored project, with limited concurrency', async (t) => {
  const all = Array.from({ length: 30 }, (_, i) => project(`p${i}`, i === 0 ? 'inactive' : 'active'))
  const fake = makeFakeRequest({ pages: [{ data: all }] })
  const snyk = new Snyk({ token: 't', orgId: 'o', request: fake.request, sleep: async () => {} })
  const projects = await snyk.projects()

  t.equal(projects.length, 29, 'inactive project is filtered out')
  t.ok(fake.maxInFlight() <= 5, `max concurrency was ${fake.maxInFlight()}`)
  t.end()
})

test('request() retries 429 and 5xx, honouring Retry-After', async (t) => {
  const fake = makeFakeRequest({
    pages: [{ data: [project('p1')] }],
    failDetails: { p1: [httpError(429, { 'retry-after': '7' }), httpError(503)] }
  })
  const sleeps = []
  const snyk = new Snyk({ token: 't', orgId: 'o', request: fake.request, sleep: async (ms) => { sleeps.push(ms) } })
  const projects = await snyk.projects(undefined, [], { onlyIds: ['p1'] })

  t.equal(projects.length, 1)
  t.equal(sleeps.length, 2)
  t.equal(sleeps[0], 7000, 'uses Retry-After')
  t.ok(sleeps[1] >= 4000 && sleeps[1] < 5000, 'exponential backoff on 2nd attempt')
  t.end()
})

test('request() does not retry other client errors and gives up after max retries', async (t) => {
  const sleeps = []
  const sleep = async (ms) => { sleeps.push(ms) }

  const notFound = new Snyk({ token: 't', request: async () => { throw httpError(404) }, sleep })
  await notFound.getLink('https://example.invalid/x').then(
    () => t.fail('should throw'),
    (err) => t.equal(err.statusCode, 404)
  )
  t.equal(sleeps.length, 0, '404 is not retried')

  let attempts = 0
  const alwaysLimited = new Snyk({ token: 't', request: async () => { attempts++; throw httpError(429) }, sleep })
  await alwaysLimited.getLink('https://example.invalid/x').then(
    () => t.fail('should throw'),
    (err) => t.equal(err.statusCode, 429)
  )
  t.equal(attempts, 6, '1 try + 5 retries')
  t.ok(sleeps.every((ms) => ms <= 60000), 'backoff is capped')
  t.end()
})
