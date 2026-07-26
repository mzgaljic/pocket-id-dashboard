const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const Module = require('node:module');

const authorizationCodeGrantCalls = [];
const servicePath = require.resolve('../server/services/oidcService');
const originalModuleLoad = Module._load;

const logger = {
    debug() {},
    error() {},
    info() {},
    warn() {}
};

const openidClient = {
    async discovery() {
        return {
            serverMetadata() {
                return {
                    authorization_endpoint: 'https://idp.example.test/authorize',
                    token_endpoint: 'https://idp.example.test/token',
                    userinfo_endpoint: 'https://idp.example.test/userinfo',
                    end_session_endpoint: 'https://idp.example.test/logout'
                };
            }
        };
    },
    async authorizationCodeGrant(...args) {
        authorizationCodeGrantCalls.push(args);
        return {
            access_token: 'test-access-token',
            expires_in: 300
        };
    }
};

Module._load = function loadWithOIDCStub(request, parent, isMain) {
    if (parent?.filename === servicePath && request === 'openid-client') {
        return openidClient;
    }
    if (parent?.filename === servicePath && request === '../utils/logger') {
        return logger;
    }
    return originalModuleLoad.call(this, request, parent, isMain);
};

delete require.cache[servicePath];
const oidcService = require(servicePath);
Module._load = originalModuleLoad;

before(async () => {
    process.env.POCKET_ID_BASE_URL = 'https://idp.example.test';
    process.env.OIDC_CLIENT_ID = 'dashboard-client';
    await oidcService.initializeOIDCClient();
});

after(() => {
    delete process.env.POCKET_ID_BASE_URL;
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_REDIRECT_URI;
});

function createRequest(originalUrl, query) {
    return {
        originalUrl,
        protocol: 'http',
        headers: {
            host: 'untrusted-internal-host:3000',
            'x-forwarded-host': 'also-untrusted.example.test',
            'x-forwarded-proto': 'http'
        },
        query,
        session: {
            codeVerifier: 'test-code-verifier',
            state: query.state
        }
    };
}

test('uses the configured HTTPS redirect URI for a callback received over internal HTTP', async () => {
    process.env.OIDC_REDIRECT_URI = 'https://zgaljic.net/auth/callback';
    authorizationCodeGrantCalls.length = 0;

    const originalUrl = '/auth/callback?code=authorization-code&state=expected-state&iss=https%3A%2F%2Fpocket-id.example.test';
    await oidcService.handleCallback(createRequest(originalUrl, {
        code: 'authorization-code',
        state: 'expected-state',
        iss: 'https://pocket-id.example.test'
    }));

    assert.equal(authorizationCodeGrantCalls.length, 1);
    const [, callbackUrl, checks] = authorizationCodeGrantCalls[0];
    const tokenRequestRedirectUri = new URL(callbackUrl);
    tokenRequestRedirectUri.search = '';

    assert.equal(tokenRequestRedirectUri.href, process.env.OIDC_REDIRECT_URI);
    assert.equal(callbackUrl.search, originalUrl.slice(originalUrl.indexOf('?')));
    assert.equal(callbackUrl.searchParams.get('code'), 'authorization-code');
    assert.equal(callbackUrl.searchParams.get('state'), 'expected-state');
    assert.equal(callbackUrl.searchParams.get('iss'), 'https://pocket-id.example.test');
    assert.equal(checks.pkceCodeVerifier, 'test-code-verifier');
    assert.equal(checks.expectedState, 'expected-state');
});

test('preserves error parameters with a configured non-default port and non-root path', async () => {
    process.env.OIDC_REDIRECT_URI = 'https://dashboard.example.test:8443/pocket-id/auth/callback';
    authorizationCodeGrantCalls.length = 0;

    const originalUrl = '/internal/callback?error=access_denied&error_description=Login%20cancelled&state=expected-state&iss=https%3A%2F%2Fpocket-id.example.test';
    await oidcService.handleCallback(createRequest(originalUrl, {
        error: 'access_denied',
        error_description: 'Login cancelled',
        state: 'expected-state',
        iss: 'https://pocket-id.example.test'
    }));

    assert.equal(authorizationCodeGrantCalls.length, 1);
    const [, callbackUrl] = authorizationCodeGrantCalls[0];
    const tokenRequestRedirectUri = new URL(callbackUrl);
    tokenRequestRedirectUri.search = '';

    assert.equal(tokenRequestRedirectUri.href, process.env.OIDC_REDIRECT_URI);
    assert.equal(callbackUrl.search, originalUrl.slice(originalUrl.indexOf('?')));
    assert.equal(callbackUrl.searchParams.get('error'), 'access_denied');
    assert.equal(callbackUrl.searchParams.get('error_description'), 'Login cancelled');
    assert.equal(callbackUrl.searchParams.get('state'), 'expected-state');
    assert.equal(callbackUrl.searchParams.get('iss'), 'https://pocket-id.example.test');
});
