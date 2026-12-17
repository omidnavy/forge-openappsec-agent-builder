import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { getJob, listJobs, requestJobCancellation } from './job-store.js';

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,512}$/;
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function tokenDigest(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new Error('Forge API token must be 32 to 512 URL-safe characters');
  }
  return createHash('sha256').update(token, 'utf8').digest();
}

function authorized(request, expectedDigest) {
  const header = typeof request.headers.authorization === 'string'
    ? request.headers.authorization
    : '';
  const match = /^Bearer ([A-Za-z0-9._~-]{32,512})$/.exec(header);
  const candidate = match ? match[1] : '';
  const actualDigest = createHash('sha256').update(candidate, 'utf8').digest();
  const matches = timingSafeEqual(actualDigest, expectedDigest);
  return Boolean(match && matches);
}

function sendJson(response, status, value, extraHeaders = {}) {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(body);
}

function readIntegerParameter(url, name, fallback, minimum, maximum) {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw new Error('duplicate');
  if (values.length === 0) return fallback;
  const raw = values[0];
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error('invalid');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('invalid');
  return value;
}

async function handleRequest(request, response, storeDirectory, expectedDigest) {
  request.resume();
  if (!authorized(request, expectedDigest)) {
    sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' } });
    return;
  }

  const hasBody = request.headers['transfer-encoding'] !== undefined ||
    (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0');
  if (hasBody) {
    sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Request bodies are not supported.' } });
    return;
  }

  if (!['GET', 'POST'].includes(request.method)) {
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only GET and the defined cancellation POST are supported.' } }, { Allow: 'GET, POST' });
    return;
  }

  let url;
  try {
    url = new URL(request.url || '/', 'http://127.0.0.1');
  } catch {
    sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid request URL.' } });
    return;
  }



  const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
  if (cancelMatch) {
    if (request.method !== 'POST') {
      sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST to request cancellation.' } }, { Allow: 'POST' });
      return;
    }
    if (url.search !== '') {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Cancellation does not accept query parameters.' } });
      return;
    }
    let jobId;
    try {
      jobId = decodeURIComponent(cancelMatch[1]).toLowerCase();
    } catch {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    if (!JOB_ID_PATTERN.test(jobId)) {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    try {
      const cancellation = await requestJobCancellation({ storeDirectory, jobId });
      sendJson(response, cancellation.status === 'requested' ? 202 : 200, { cancellation });
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
        return;
      }
      if (error && error.code === 'FORGE_JOB_CONFLICT') {
        sendJson(response, 409, { error: { code: 'CONFLICT', message: 'The job cannot accept a cancellation request in its current state or process scope.' } });
        return;
      }
      throw error;
    }
    return;
  }

  if (request.method !== 'GET') {
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only GET is supported for this route.' } }, { Allow: 'GET' });
    return;
  }

  if (url.pathname === '/v1/jobs') {
    let limit;
    let offset;
    try {
      for (const key of url.searchParams.keys()) {
        if (!['limit', 'offset'].includes(key)) throw new Error('unknown');
      }
      limit = readIntegerParameter(url, 'limit', 50, 1, 100);
      offset = readIntegerParameter(url, 'offset', 0, 0, 1000000);
    } catch {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Use only one valid limit (1–100) and offset (0–1000000).' } });
      return;
    }
    const jobs = await listJobs({ storeDirectory });
    sendJson(response, 200, {
      jobs: jobs.slice(offset, offset + limit),
      pagination: { limit, offset, total: jobs.length },
    });
    return;
  }

  const match = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname);
  if (match) {
    let jobId;
    try {
      jobId = decodeURIComponent(match[1]).toLowerCase();
    } catch {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    if (!JOB_ID_PATTERN.test(jobId)) {
      sendJson(response, 400, { error: { code: 'BAD_REQUEST', message: 'Invalid job ID.' } });
      return;
    }
    try {
      const job = await getJob({ storeDirectory, jobId });
      sendJson(response, 200, { job });
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
        return;
      }
      throw error;
    }
    return;
  }

  sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
}

export async function startForgeApiServer({ storeDirectory, token, port = 8765 }) {
  if (typeof storeDirectory !== 'string' || storeDirectory.trim().length === 0) {
    throw new Error('Forge API requires a job store directory');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Forge API port must be an integer from 0 to 65535');
  }
  const expectedDigest = tokenDigest(token);
  const server = createServer((request, response) => {
    void handleRequest(request, response, storeDirectory, expectedDigest).catch(() => {
      sendJson(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } });
    });
  });
  server.maxHeadersCount = 32;
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;

  await new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      server.off('listening', onListening);
      rejectPromise(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  return server;
}
