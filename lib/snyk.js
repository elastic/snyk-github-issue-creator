'use strict'

const defaultRequest = require('request-promise-native')
const { default: PQueue } = require('p-queue')
const { dressError } = require('./utils')

const baseV1Url = 'https://snyk.io/api/v1'
const baseRestUrl = 'https://api.snyk.io/rest'

// The Snyk API returns 429 when requests are bursty, so limit concurrency
// and retry transient errors with backoff.
const PROJECT_DETAILS_CONCURRENCY = 5
const MAX_RETRIES = 5
const MAX_BACKOFF_MS = 60 * 1000
const RETRYABLE_ERROR_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN']

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isRetryable (err) {
  const status = err.statusCode
  if (status === 429 || (status >= 500 && status < 600)) return true
  const code = err.cause && err.cause.code
  return RETRYABLE_ERROR_CODES.includes(code)
}

function retryDelayMs (err, attempt) {
  const retryAfter = err.response && err.response.headers && err.response.headers['retry-after']
  const seconds = Number(retryAfter)
  if (retryAfter !== undefined && Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_BACKOFF_MS)
  }
  // 2s, 4s, 8s, ... plus up to 1s of jitter
  return Math.min(2000 * 2 ** attempt + Math.floor(Math.random() * 1000), MAX_BACKOFF_MS)
}

module.exports = class Snyk {
  constructor ({ token, orgId, minimumSeverity, request = defaultRequest, sleep = defaultSleep }) {
    this._request = request
    this._sleep = sleep
    this._headers = {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: token
    }
    this._orgId = orgId
    this._minimumSeverity = minimumSeverity
  }

  async request (options) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._request(options)
      } catch (err) {
        if (attempt >= MAX_RETRIES || !isRetryable(err)) throw err
        const delay = retryDelayMs(err, attempt)
        const reason = err.statusCode || (err.cause && err.cause.code) || err.message
        console.error(`Snyk API ${options.method || 'get'} ${options.url} failed (${reason}); retrying in ${Math.round(delay / 1000)}s (${attempt + 1}/${MAX_RETRIES})`)
        await this._sleep(delay)
      }
    }
  }

  setOrg (id) {
    this._orgId = id
  }

  async orgs () {
    return (
      await this.request({
        url: `${baseV1Url}/orgs`,
        headers: this._headers,
        json: true
      })
    ).orgs
  }

  async queryProjectDetails (organizationId, projectId) {
    try {
      return await this.request({
        method: 'get',
        url: `${baseV1Url}/org/${organizationId}/project/${projectId}`,
        headers: this._headers,
        json: true
      })
    } catch (err) {
      throw new Error(dressError(err, `Failed to query snyk project details. Organization ID: ${organizationId}, Project ID: ${projectId}`))
    }
  }

  // When `onlyIds` is given, only those projects are returned and only their
  // details are queried. Without it, every project in the org is returned
  // (used by the interactive project selection).
  async projects (orgId, selectedProjects = [], { onlyIds } = {}) {
    const organizationId = orgId || this._orgId

    let responseData = await this.paginateRestResponseData(
      `${baseRestUrl}/orgs/${organizationId}/projects?version=2023-11-27&meta.latest_issue_counts=true&limit=100`
    )
    if (onlyIds) {
      responseData = responseData.filter((project) => onlyIds.includes(project.id))
    }

    const queue = new PQueue({ concurrency: PROJECT_DETAILS_CONCURRENCY })
    const projects = await Promise.all(
      responseData.map((project) => queue.add(async () => {
        const { critical, high, medium, low } = project.meta.latest_issue_counts
        const issueCountTotal = critical + high + medium + low

        const projectDetails = await this.queryProjectDetails(organizationId, project.id)

        return {
          id: project.id,
          name: project.attributes.name,
          isMonitored:
            project.attributes.status === 'active',
          issueCountTotal,
          browseUrl: projectDetails.browseUrl,
          imageTag: projectDetails.imageTag
        }
      }))
    )

    return projects.filter(({ id, isMonitored }) => {
      if (selectedProjects.includes(id)) {
        return true
      }
      return isMonitored
    })
  }

  async issues (projectId) {
    return (
      await this.request({
        method: 'post',
        url: `${baseV1Url}/org/${this._orgId}/project/${projectId}/aggregated-issues`,
        headers: this._headers,
        body: {
          includeDescription: true,
          filters: {
            severities: getSeverities(this._minimumSeverity),
            types: ['vuln'],
            ignored: false,
            patched: false
          }
        },
        json: true
      })
    ).issues
  }

  async getLink (url) {
    return (
      await this.request({
        method: 'get',
        url,
        headers: this._headers,
        json: true
      })
    )
  }

  async paginateRestResponseData (url, method = 'get') {
    try {
      const reponseData = []
      do {
        const response = await this.request({
          method,
          url,
          headers: this._headers,
          json: true
        })
        reponseData.push(...response.data)
        if (response.links.next) url = baseRestUrl + response.links.next.replace('/rest', '')
        else url = undefined
      } while (url)

      return reponseData
    } catch (err) {
      throw new Error(dressError(err, `Failed to paginate request for ${method} ${url}`))
    }
  }
}

function getSeverities (minimumSeverity) {
  if (minimumSeverity && minimumSeverity.toLowerCase() === 'critical') {
    return ['critical']
  } else if (minimumSeverity && minimumSeverity.toLowerCase() === 'high') {
    return ['critical', 'high']
  } else if (!minimumSeverity || minimumSeverity.toLowerCase() === 'medium') {
    return ['critical', 'high', 'medium']
  }
  return ['critical', 'high', 'medium', 'low']
}
