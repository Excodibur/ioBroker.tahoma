"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const express = require("express");

const defaultPort = 3000;

/**
 * Starts the Tahoma mock server.
 * Every received request is emitted as "request" event with a log line, e.g. for tests waiting on a request.
 *
 * @param {number} [port] port to listen on
 * @returns {Promise<EventEmitter & {close: () => Promise<void>}>} resolves once the server is listening
 */
function startMockServer(port = defaultPort) {
    const events = new EventEmitter();
    const log = line => {
        console.log(line);
        events.emit("request", line);
    };

    const server = express();
    server.use(express.json());
    server.use(express.urlencoded());

    const mockData = JSON.parse(fs.readFileSync(path.join(__dirname, "data.json"), "utf8"));

    mockData.forEach(api => {
        const apiPath = api.endpoint.path;
        const method = api.endpoint.type;
        const response = api.response;

        switch (method) {
            case "GET":
                server.get("/" + apiPath, (req, res) => {
                    log("Received GET REQUEST: " + req.path + " Body: " + JSON.stringify(req.body));
                    res.status(200).json(response);
                });
                break;
            case "POST":
                server.post("/" + apiPath, (req, res) => {
                    log("Received POST REQUEST: " + req.path + " Body: " + JSON.stringify(req.body));
                    // Validate request, if needed
                    try {
                        if ((api.request) && (api.request.expected)) {
                            for (const [field, value] of Object.entries(api.request.expected)) {
                                if ((req.body[field] === undefined) || (req.body[field] !== value)) {
                                    const error = new Error(api.request.elseError.message);
                                    error.name = api.request.elseError.code;
                                    throw error;
                                }
                            }
                        }
                        res.status(200).json(response);
                    } catch (error) {
                        res.status(error.name).send(error.message);
                    }
                });
                break;
        }
    });

    return new Promise((resolve, reject) => {
        const listener = server.listen(port, () => {
            console.log("Tahomalink mock server running on port " + port);
            events.close = () =>
                new Promise(done => {
                    listener.close(() => done());
                    // the adapter uses keep-alive connections, which would keep the server open
                    listener.closeAllConnections();
                });
            resolve(events);
        });
        listener.on("error", reject);
    });
}

module.exports = { startMockServer };

// started directly, e.g. with "npm run mockserver"
if (require.main === module) {
    startMockServer();
}
