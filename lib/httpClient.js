'use strict';

// Minimal HTTP client replacing the deprecated "request" package.
// It keeps the interface used by lib/tahoma.js: client.get/post/delete({ url, json, form }, callback),
// with callback(error, response, body) like request did.
// Node's own http/https modules are used instead of fetch, as fetch cannot accept the self-signed
// certificate of the Tahoma box (local API) without an additional dependency.

const http = require('node:http');
const https = require('node:https');

/**
 * Stores cookies per host, e.g. the session cookie of the Tahoma cloud login.
 * Path, domain and expiry dates are ignored, as all requests of a host share the same session.
 */
class CookieJar {
    constructor() {
        this.cookiesByHost = new Map();
    }

    store(url, setCookieHeaders) {
        if (!setCookieHeaders) {
            return;
        }
        const host = new URL(url).host;
        const cookies = this.cookiesByHost.get(host) || new Map();
        for (const header of [].concat(setCookieHeaders)) {
            const [pair, ...attributes] = header.split(';');
            const separator = pair.indexOf('=');
            if (separator <= 0) {
                continue;
            }
            const name = pair.slice(0, separator).trim();
            const value = pair.slice(separator + 1).trim();
            const expired = attributes.some(attribute => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(attribute));
            if (expired || value === '') {
                cookies.delete(name);
            } else {
                cookies.set(name, value);
            }
        }
        this.cookiesByHost.set(host, cookies);
    }

    header(url) {
        const cookies = this.cookiesByHost.get(new URL(url).host);
        if (!cookies || cookies.size === 0) {
            return undefined;
        }
        return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }
}

/**
 * Creates a client with fixed defaults.
 *
 * @param {object} defaults options used for every request of this client
 * @param {Record<string, string>} [defaults.headers] headers sent with every request
 * @param {boolean} [defaults.rejectUnauthorized] false to accept self-signed certificates
 * @param {CookieJar} [defaults.jar] cookie jar shared between clients
 */
const redirectCodes = [301, 302, 303, 307, 308];

// Idle connections are closed after this time, before the box or the cloud closes them on its own (#504).
// Same value as the default of Node's global agent.
const IDLE_TIMEOUT = 5000;
// Limit for resending a request whose reused connection was closed by the server, see send()
const MAX_RESETS = 3;

function createClient(defaults = {}) {
    const defaultHeaders = { ...(defaults.headers || {}) };
    const jar = defaults.jar;
    // reuse connections instead of opening a new one (incl. DNS lookup and TLS handshake) for every request (#399)
    const agents = {
        'http:': new http.Agent({ keepAlive: true, timeout: IDLE_TIMEOUT }),
        'https:': new https.Agent({
            keepAlive: true,
            timeout: IDLE_TIMEOUT,
            rejectUnauthorized: defaults.rejectUnauthorized !== false,
        }),
    };

    function send(method, params, callback, redirects = 0, resets = 0) {
        let url;
        try {
            url = new URL(params.url);
        } catch (error) {
            callback(error);
            return;
        }

        const headers = { ...defaultHeaders };
        if (params.dropAuthorization) {
            delete headers.Authorization;
        }
        let body;
        if (params.json !== undefined && params.json !== null) {
            body = JSON.stringify(params.json);
            headers['Content-Type'] = headers['Content-Type'] || headers['Content-type'] || 'application/json';
            delete headers['Content-type'];
            headers.Accept = headers.Accept || 'application/json';
        } else if (params.form !== undefined && params.form !== null) {
            body = new URLSearchParams(params.form).toString();
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
            delete headers['Content-type'];
        }
        if (body !== undefined) {
            headers['Content-Length'] = Buffer.byteLength(body);
        }
        const cookie = jar && jar.header(url.href);
        if (cookie) {
            headers.Cookie = cookie;
        }

        const transport = url.protocol === 'https:' ? https : http;
        let done = false;
        const finish = (error, response, responseBody) => {
            if (!done) {
                done = true;
                callback(error, response, responseBody);
            }
        };

        const req = transport.request(url, { method, headers, agent: agents[url.protocol] }, res => {
            jar && jar.store(url.href, res.headers['set-cookie']);

            // like request: follow redirects of GET requests
            if (method === 'GET' && redirectCodes.includes(res.statusCode) && res.headers.location && redirects < 10) {
                res.resume();
                done = true;
                const target = new URL(res.headers.location, url);
                send(
                    'GET',
                    {
                        ...params,
                        url: target.href,
                        // don't send the bearer token to another host
                        dropAuthorization: params.dropAuthorization || target.host !== url.host,
                    },
                    callback,
                    redirects + 1,
                );
                return;
            }

            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('error', error => finish(error));
            res.on('end', () => {
                let responseBody = Buffer.concat(chunks).toString('utf8');
                // like request: parse the response as JSON if the request was sent as JSON
                if (params.json !== undefined && params.json !== null) {
                    if (responseBody === '') {
                        responseBody = undefined;
                    } else {
                        try {
                            responseBody = JSON.parse(responseBody);
                        } catch {
                            // keep the body as string
                        }
                    }
                }
                const response = {
                    statusCode: res.statusCode,
                    statusMessage: res.statusMessage,
                    headers: res.headers,
                    body: responseBody,
                };
                finish(null, response, responseBody);
            });
        });
        req.on('error', error => {
            // The server may close an idle connection just when it is reused for the next request ("socket hang up").
            // Without any response, the request is sent again on another connection, as recommended by the Node.js docs (#504).
            if (!done && req.reusedSocket && error.code === 'ECONNRESET' && resets < MAX_RESETS) {
                done = true;
                send(method, params, callback, redirects, resets + 1);
                return;
            }
            finish(error);
        });
        if (body !== undefined) {
            req.write(body);
        }
        req.end();
    }

    return {
        get: (params, callback) => send('GET', params, callback),
        post: (params, callback) => send('POST', params, callback),
        delete: (params, callback) => send('DELETE', params, callback),
        agents,
    };
}

module.exports = { createClient, CookieJar };
