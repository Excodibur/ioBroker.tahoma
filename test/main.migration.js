'use strict';

const sinon = require('sinon');
const sinonChai = require('sinon-chai').default;
const proxyquire = require('proxyquire').noCallThru();
const { expect, use } = require('chai');

use(sinonChai);

const encrypted = value => `$/aes-192-cbc:00:${Buffer.from(value).toString('hex')}`;

function startWith(native) {
    const handlers = {};
    const instanceObject = { _id: 'system.adapter.tahoma.0', native };
    const adapter = {
        namespace: 'tahoma.0',
        // no username, so the adapter does not start polling after the migration check
        config: {},
        log: { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
        on: (event, handler) => (handlers[event] = handler),
        encrypt: sinon.stub().callsFake(encrypted),
        getForeignObjectAsync: sinon.stub().resolves(instanceObject),
        setForeignObjectAsync: sinon.stub().resolves(),
        restart: sinon.stub(),
    };

    const startAdapter = proxyquire('../main', {
        '@iobroker/adapter-core': {
            Adapter: function () {
                return adapter;
            },
        },
        '@strathcole/iob-lib': { ioBLib: { init: sinon.stub() } },
    });
    startAdapter();

    return { adapter, ready: handlers.ready };
}

describe('main - encryptedNative migration', () => {
    it('encrypts a plain text token and gateway PIN once and restarts', async () => {
        const { adapter, ready } = startWith({ bearer_token: '0123456789abcdef0123', gatewaypin: '1234-5678-9012' });

        await ready();

        expect(adapter.setForeignObjectAsync).to.have.been.calledOnce;
        const native = adapter.setForeignObjectAsync.firstCall.args[1].native;
        expect(native.bearer_token).to.equal(encrypted('0123456789abcdef0123'));
        expect(native.gatewaypin).to.equal(encrypted('1234-5678-9012'));
        expect(adapter.restart).to.have.been.calledOnce;
    });

    it('leaves already encrypted values alone', async () => {
        const { adapter, ready } = startWith({
            bearer_token: encrypted('0123456789abcdef0123'),
            gatewaypin: encrypted('1234-5678-9012'),
        });

        await ready();

        expect(adapter.setForeignObjectAsync).not.to.have.been.called;
        expect(adapter.restart).not.to.have.been.called;
    });

    it('does nothing for a cloud API setup without token and PIN', async () => {
        const { adapter, ready } = startWith({ bearer_token: '', gatewaypin: '' });

        await ready();

        expect(adapter.setForeignObjectAsync).not.to.have.been.called;
        expect(adapter.restart).not.to.have.been.called;
    });

    it('still starts when the migration fails', async () => {
        const { adapter, ready } = startWith({ bearer_token: '0123456789abcdef0123' });
        adapter.setForeignObjectAsync.rejects(new Error('no permission'));

        await ready();

        expect(adapter.restart).not.to.have.been.called;
        expect(adapter.log.warn).to.have.been.calledWithMatch('Could not encrypt');
        expect(adapter.log.warn).to.have.been.calledWithMatch('Username not set');
    });
});
