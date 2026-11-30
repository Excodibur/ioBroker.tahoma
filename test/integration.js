/* eslint-disable no-async-promise-executor */
const path = require("path");
const { tests } = require("@iobroker/testing");
const { startMockServer } = require("./tahoma-mock/server");

function delay (t, val) {
    return new Promise(function (resolve) {
        setTimeout(function () {
            resolve(val);
        }, t);
    });
}

function readMockData () {
    const fs = require("fs");
    try {
        const fileData = fs.readFileSync("test/tahoma-mock/data.json", "utf8");
        const arr = JSON.parse(fileData);
        return arr;
    } catch (error) {
        console.error("Could not read mock service file");
    }
}

function findStateByDeviceName (mockData, deviceName, stateName) {
    let result = null;
    mockData.forEach(testdata => {
        if (!(testdata.endpoint.path === "setup"))
            return;

        testdata.response.devices.forEach(device => {
            if (device.label === deviceName) {
                device.states.forEach(state => {
                    if (state.name === stateName)
                        result = state;
                });
            }
        });
    });

    return result;
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, ".."), {
    defineAdditionalTests ({ suite }) {
        suite("Adapter core tests", (getHarness) => {
            describe("Adapter core functions", () => {
                let mockServer;

                before(async () => {
                    mockServer = await startMockServer();
                });

                after(async () => {
                    await mockServer.close();
                });

                it("should read correct values from Ventcube mock", () => {
                    return new Promise(async (resolve, reject) => {
                        const harness = getHarness();
                        harness.objects.getObjects(["system.adapter.tahoma.0", "system.config"], async (err, objs) => {
                            if (err)
                                reject(new Error("Can't modify adapter configuration to prepare testcase. Error: " + err));

                            objs[0].native.tahomalinkurl = "http://localhost:3000/";
                            objs[0].native.username = "some@mail.com";
                            // changeAdapterConfig encrypts the encryptedNative properties (e.g. password) itself
                            objs[0].native.password = "testpw";
                            // harness._objects.setObject(objs[0]._id, objs[0]);
                            await harness.changeAdapterConfig("tahoma", objs[0]);

                            harness.objects.getObject("system.adapter.tahoma.0", async (err, obj) => {
                                if (err) console.error(err);
                                console.log("### ADAPTER SETTINGS ", JSON.stringify(obj));
                                await harness.startAdapterAndWait();

                                // check if states shown correlate to mock server
                                // read data from mock logs
                                const mockValues = readMockData();

                                // get state from adapter, adapter need some time to load first values from mock
                                await delay(5000);

                                const state = findStateByDeviceName(mockValues, "Blind 1 Somfy RS 100 IO Smoove Uno", "core:TargetClosureState");
                                const mockValue = state.value;

                                harness.states.getState("tahoma.0.devices.Blind_1_Somfy_RS_100_IO_Smoove_Uno.states.core:TargetClosureState", function (error, state) {
                                    if (error)
                                        reject(new Error("Can't get state from adapter for validation. Error: " + error));

                                    if (state.val === mockValue)
                                        resolve();
                                    else
                                        reject(new Error("Value Missmatch. State: tahoma.0.devices.Blind_1_Somfy_RS_100_IO_Smoove_Uno.states.core:TargetClosureState, Adapter value: " + state.val + ", Mock value:" + mockValue));
                                });
                            });
                        });
                    });
                }).timeout(30000);

                it("should update device state correctly", () => {
                    return new Promise(async (resolve, reject) => {
                        const harness = getHarness();

                        harness.objects.getObjects(["system.adapter.tahoma.0", "system.config"], async (err, objs) => {
                            if (err)
                                reject(new Error("Can't modify adapter configuration to prepare testcase. Error: " + err));

                            objs[0].native.tahomalinkurl = "http://localhost:3000/";
                            objs[0].native.username = "some@mail.com";
                            // changeAdapterConfig encrypts the encryptedNative properties (e.g. password) itself
                            objs[0].native.password = "testpw";
                            // harness._objects.setObject(objs[0]._id, objs[0]);
                            await harness.changeAdapterConfig("tahoma", objs[0]);

                            harness.objects.getObject("system.adapter.tahoma.0", async (err, obj) => {
                                if (err) console.error(err);
                                console.log("### ADAPTER SETTINGS ", JSON.stringify(obj));
                                await harness.startAdapterAndWait();

                                await delay(5000); // Give adapter time to fully start

                                mockServer.on("request", line => {
                                    if ((line.includes("Blind_1_Somfy_RS_100_IO_Smoove_Uno.states.core:TargetClosureState")) && (line.includes("/exec/apply/highPriority"))) resolve();
                                });

                                await harness.states.setStateAsync("tahoma.0.devices.Blind_1_Somfy_RS_100_IO_Smoove_Uno.states.core:TargetClosureState", 100);
                            });
                        });
                    });
                }).timeout(30000);
            });
        });
    }
});
