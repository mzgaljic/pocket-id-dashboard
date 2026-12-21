const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');

process.env.POCKET_ID_BASE_URL = 'https://id.example.test';
process.env.POCKET_ID_API_KEY = 'test-only';
process.env.OIDC_CLIENT_ID = 'dashboard';
process.env.LOG_LEVEL = 'error';
delete process.env.CUSTOMIZE_METADATA_FILE;
const api = require('../server/services/pocketIdService');

beforeEach(() => api.clearCache());

function mockApi(t, handler) {
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url.origin, 'https://id.example.test');
        assert.equal(options.headers['X-API-KEY'], url.pathname.startsWith('/api/admin/') ? 'test-only' : undefined);
        return handler(url, options);
    });
}

test('v3 catalog uses all pages, respects restrictions, and skips disabled clients and itself', async t => {
    const pages = [];
    const client = { id: 'app', name: 'Example', isGroupRestricted: true, allowedUserGroups: [{ name: 'staff' }],
        launchURL: 'https://example.test/start', hasLogo: true };
    mockApi(t, ({ pathname, searchParams }) => {
        assert.equal(pathname, '/api/admin/clients');
        assert.equal(searchParams.get('pagination[limit]'), '100');
        assert.equal(searchParams.get('sort[column]'), 'name');
        const page = searchParams.get('pagination[page]');
        pages.push(page);
        const data = page === '1' ? [client, { ...client, id: 'dashboard' }, { ...client, id: 'off', disabled: true }] : [
            { id: 'open', name: 'Open', isGroupRestricted: false, callbackURLs: ['https://open.test/auth'] },
            { id: 'empty', name: 'Empty', isGroupRestricted: true, allowedUserGroups: [] }
        ];
        return Response.json({ data, pagination: { totalPages: 2 } });
    });
    const apps = await api.getAccessibleOIDCClients(['staff']);
    assert.deepEqual(apps.map(a => a.id), ['app', 'open']);
    assert.equal(apps[0].redirectUri, client.launchURL);
    assert.equal(apps[0].logo, '/api/proxy/client-logo/app');
    assert.equal(apps[1].redirectUri, 'https://open.test');
    const all = await api.getAllOIDCClientsWithAccessInfo([]);
    assert.deepEqual(all.map(a => [a.id, a.hasAccess]), [['empty', false], ['app', false], ['open', true]]);
    assert.deepEqual(pages, ['1', '2']);
});

test('v3 admin lookups and public logo use distinct paths and credentials', async t => {
    mockApi(t, ({ pathname }) => {
        if (pathname === '/api/admin/clients/app') return Response.json({ name: 'Example' });
        if (pathname === '/api/admin/users/person') return Response.json({ firstName: 'Example' });
        assert.equal(pathname, '/api/clients/app/logo');
        return new Response('image', { headers: { 'Content-Type': 'image/png' } });
    });
    assert.equal((await api.getOIDCClient('app')).name, 'Example');
    assert.equal((await api.getUserDetails('person')).firstName, 'Example');
    const logo = await api.getOIDCClientLogo('app');
    assert.equal(logo.contentType, 'image/png');
    assert.equal(logo.data.toString(), 'image');
});

test('approval reads fresh groups, preserves new memberships and invalidates cache', async t => {
    let ids = ['first'];
    let updates = 0;
    mockApi(t, ({ pathname }, options) => {
        if (options.method === 'GET') {
            assert.equal(pathname, '/api/admin/users/person/groups');
            return Response.json(ids.map(id => ({ id })));
        }
        assert.equal(options.method, 'PUT');
        assert.equal(pathname, '/api/admin/users/person/user-groups');
        const body = JSON.parse(options.body);
        assert.deepEqual(body, { userGroupIds: ['first', 'second', 'third'] });
        ids = body.userGroupIds;
        updates++;
        return Response.json({ id: 'person' });
    });
    await api.getUserGroups('person');
    ids.push('second');
    await api.updateUserGroups('person', ['first', 'third']);
    assert.equal(updates, 1);
    assert.deepEqual((await api.getUserGroups('person')).map(g => g.id), ids);
});
