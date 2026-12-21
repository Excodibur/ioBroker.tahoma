'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { expect } = require('chai');
const { createClient, CookieJar } = require('../lib/httpClient');

describe('lib/httpClient', () => {
    let server;
    let baseUrl;
    let received;
    let respond;

    before(done => {
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => (body += chunk));
            req.on('end', () => {
                received.push({ method: req.method, url: req.url, headers: req.headers, body, socket: req.socket });
                respond(req, res, body);
            });
        });
        server.listen(0, '127.0.0.1', () => {
            baseUrl = `http://127.0.0.1:${server.address().port}/`;
            done();
        });
    });

    after(done => {
        server.closeAllConnections();
        server.close(() => done());
    });

    beforeEach(() => {
        received = [];
        respond = (req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: true }));
        };
    });

    function call(client, method, params) {
        return new Promise(resolve =>
            client[method](params, (error, response, body) => resolve({ error, response, body })),
        );
    }

    it('sends JSON and parses the JSON response', async () => {
        const client = createClient({ headers: { 'User-Agent': 'test' } });
        const { error, response, body } = await call(client, 'post', { url: `${baseUrl}exec/apply`, json: { a: 1 } });

        expect(error).to.equal(null);
        expect(response.statusCode).to.equal(200);
        expect(body).to.deep.equal({ ok: true });
        expect(received[0].method).to.equal('POST');
        expect(received[0].headers['content-type']).to.equal('application/json');
        expect(received[0].headers['user-agent']).to.equal('test');
        expect(JSON.parse(received[0].body)).to.deep.equal({ a: 1 });
    });

    it('sends form data and returns the response as string', async () => {
        const client = createClient();
        const { body } = await call(client, 'post', {
            url: `${baseUrl}login`,
            form: { userId: 'a@b.c', userPassword: 'p&w' },
        });

        expect(body).to.equal('{"ok":true}');
        expect(received[0].headers['content-type']).to.equal('application/x-www-form-urlencoded');
        expect(received[0].body).to.equal('userId=a%40b.c&userPassword=p%26w');
    });

    it('returns the body of a GET request without JSON payload as string', async () => {
        const client = createClient();
        const { body } = await call(client, 'get', { url: `${baseUrl}setup/gateways` });

        expect(body).to.equal('{"ok":true}');
    });

    it('returns no body for an empty JSON response', async () => {
        respond = (req, res) => {
            res.statusCode = 204;
            res.end();
        };
        const client = createClient();
        const { response, body } = await call(client, 'post', { url: `${baseUrl}events/register`, json: {} });

        expect(response.statusCode).to.equal(204);
        expect(body).to.equal(undefined);
    });

    it('keeps the login session cookie and drops it when the server deletes it', async () => {
        const jar = new CookieJar();
        const client = createClient({ jar });

        respond = (req, res) => {
            res.setHeader('Set-Cookie', ['JSESSIONID=abc123; Path=/enduser-mobile-web; Secure; HttpOnly']);
            res.end('{"success":true}');
        };
        await call(client, 'post', { url: `${baseUrl}login`, form: {} });

        respond = (req, res) => {
            res.setHeader('Set-Cookie', ['JSESSIONID=; Max-Age=0; Path=/enduser-mobile-web']);
            res.end('{}');
        };
        await call(client, 'post', { url: `${baseUrl}logout`, json: {} });
        await call(client, 'get', { url: `${baseUrl}setup` });

        expect(received[1].headers.cookie).to.equal('JSESSIONID=abc123');
        expect(received[2].headers.cookie).to.equal(undefined);
    });

    it('reuses the connection for consecutive requests (#399)', async () => {
        const client = createClient();
        await call(client, 'get', { url: `${baseUrl}setup` });
        await call(client, 'get', { url: `${baseUrl}setup` });

        expect(received[0].socket).to.equal(received[1].socket);
    });

    describe('connection closed by the server when reused (#504)', () => {
        it('sends the request again on a new connection', async () => {
            const client = createClient();
            await call(client, 'get', { url: `${baseUrl}setup` });

            // close the reused connection without answering, like the box closing it at the same moment
            respond = (req, res) => {
                if (req.socket === received[0].socket) {
                    req.socket.destroy();
                    return;
                }
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ ok: true }));
            };
            const { error, body } = await call(client, 'post', { url: `${baseUrl}events/1/fetch`, json: {} });

            expect(error).to.equal(null);
            expect(body).to.deep.equal({ ok: true });
            expect(received).to.have.length(3);
            expect(received[1].socket).to.equal(received[0].socket);
            expect(received[2].socket).to.not.equal(received[0].socket);
            expect(received[2].body).to.equal('{}');
        });

        it('does not send the request again on a new connection', async () => {
            const client = createClient();
            respond = req => req.socket.destroy();
            const { error, response } = await call(client, 'get', { url: `${baseUrl}setup` });

            expect(error).to.be.an('error');
            expect(error.code).to.equal('ECONNRESET');
            expect(response).to.equal(undefined);
            expect(received).to.have.length(1);
        });

        it('gives up when the server keeps closing reused connections', async () => {
            const client = createClient();
            // fill the pool with five idle connections
            await Promise.all([1, 2, 3, 4, 5].map(() => call(client, 'get', { url: `${baseUrl}setup` })));
            const pooled = new Set(received.map(request => request.socket));
            expect(pooled.size).to.equal(5);
            received = [];

            respond = req => req.socket.destroy();
            const { error } = await call(client, 'get', { url: `${baseUrl}setup` });

            // first attempt and three resends, each on another pooled connection
            expect(error).to.be.an('error');
            expect(error.code).to.equal('ECONNRESET');
            expect(received).to.have.length(4);
            expect(received.every(request => pooled.has(request.socket))).to.equal(true);
        });

        it('closes idle connections after a few seconds', () => {
            const client = createClient({ rejectUnauthorized: false });

            expect(client.agents['http:'].options.timeout).to.equal(5000);
            expect(client.agents['https:'].options.timeout).to.equal(5000);
        });
    });

    it('follows redirects of GET requests', async () => {
        respond = (req, res) => {
            if (req.url === '/old/setup') {
                res.statusCode = 302;
                res.setHeader('Location', '/new/setup');
                res.end();
            } else {
                res.end('{"moved":true}');
            }
        };
        const client = createClient();
        const { response, body } = await call(client, 'get', { url: `${baseUrl}old/setup` });

        expect(response.statusCode).to.equal(200);
        expect(body).to.equal('{"moved":true}');
        expect(received.map(r => r.url)).to.deep.equal(['/old/setup', '/new/setup']);
    });

    it('does not send the bearer token to another host after a redirect', async () => {
        const otherHost = baseUrl.replace('127.0.0.1', 'localhost');
        respond = (req, res) => {
            if (req.url === '/old/setup') {
                res.statusCode = 302;
                res.setHeader('Location', `${otherHost}new/setup`);
                res.end();
            } else {
                res.end('{}');
            }
        };
        const client = createClient({ headers: { Authorization: 'Bearer token' } });
        await call(client, 'get', { url: `${baseUrl}old/setup` });

        expect(received[0].headers.authorization).to.equal('Bearer token');
        expect(received[1].headers.authorization).to.equal(undefined);
    });

    describe('self-signed certificate of the box', () => {
        let httpsServer;
        let httpsUrl;

        before(done => {
            httpsServer = https.createServer(
                {
                    key: fs.readFileSync(path.join(__dirname, 'fixtures', 'selfsigned.key')),
                    cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'selfsigned.crt')),
                },
                (req, res) => res.end('[]'),
            );
            httpsServer.listen(0, '127.0.0.1', () => {
                httpsUrl = `https://127.0.0.1:${httpsServer.address().port}/`;
                done();
            });
        });

        after(done => {
            httpsServer.closeAllConnections();
            httpsServer.close(() => done());
        });

        it('is accepted for the local API', async () => {
            const client = createClient({ rejectUnauthorized: false });
            const { error, response } = await call(client, 'get', { url: `${httpsUrl}setup/gateways` });

            expect(error).to.equal(null);
            expect(response.statusCode).to.equal(200);
        });

        it('is rejected for the cloud API', async () => {
            const client = createClient({ rejectUnauthorized: true });
            const { error } = await call(client, 'get', { url: `${httpsUrl}setup/gateways` });

            expect(error).to.be.an('error');
        });
    });

    it('returns network errors without response', async () => {
        const client = createClient();
        const { error, response } = await call(client, 'get', { url: 'http://127.0.0.1:1/setup' });

        expect(error).to.be.an('error');
        expect(error.code).to.equal('ECONNREFUSED');
        expect(response).to.equal(undefined);
    });
});
