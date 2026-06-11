/**
 * httpClient.js — lightweight HTTP client using Node's built-in https
 * Drop-in replacement for axios in this project
 */
const https = require('https');
const http = require('http');

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;

    const body = options.data ? JSON.stringify(options.data) : null;

    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
        ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        ...(options.auth ? {
          'Authorization': 'Basic ' + Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')
        } : {}),
      },
    };

    const req = lib.request(reqOptions, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 400) {
          const err = new Error(`HTTP ${res.statusCode}`);
          err.response = { status: res.statusCode, data: tryParse(data) };
          reject(err);
        } else {
          resolve({ status: res.statusCode, data: tryParse(data) });
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(options.timeout || 8000, () => { req.destroy(); reject(new Error('Request timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

function tryParse(s) { try { return JSON.parse(s); } catch { return s; } }

module.exports = {
  post: (url, data, opts) => request(url, { ...opts, method: 'POST', data }),
  put: (url, data, opts) => request(url, { ...opts, method: 'PUT', data }),
  get: (url, opts) => request(url, { ...opts, method: 'GET' }),
};
