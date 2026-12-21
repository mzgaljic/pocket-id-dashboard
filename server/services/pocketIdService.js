// server/services/pocketIdService.js
const {URL} = require('url');
const logger = require('../utils/logger');
const { findClientMetadata, clearMetadataCache } = require('../utils/metadataLoader');



// Base URL for the Pocket-ID API
const POCKET_ID_BASE_URL = process.env.POCKET_ID_BASE_URL;
const API_KEY = process.env.POCKET_ID_API_KEY;

const cache = {
    clients: {
        data: null,
        timestamp: null
    },
    userGroups: {}
};

// Client records include access rules. Refresh them as often as the app list.
const CACHE_EXPIRY = 30000;
const USER_GROUPS_CACHE_EXPIRY = 10000;

/**
 * Check if cache is valid
 * @param {Object} cacheEntry - Cache entry with data and timestamp
 * @returns {boolean} - Whether the cache is valid
 */
function isCacheValid(cacheEntry) {
    return (
        cacheEntry &&
        cacheEntry.data &&
        cacheEntry.timestamp &&
        Date.now() - cacheEntry.timestamp < CACHE_EXPIRY
    );
}

/**
 * Make an API request to the Pocket-ID API using native fetch.
 * @param {string} path - API path (without base URL)
 * @param {Object} options - Request options
 * @returns {Promise<any>} - Response data
 */
async function makeApiRequest(path, options = {}) {
    // Build the full URL
    const url = new URL(`${POCKET_ID_BASE_URL}/api${path}`);

    // Add query parameters if provided
    if (options.params) {
        Object.entries(options.params).forEach(([key, value]) => {
            if (value !== undefined) {
                url.searchParams.append(key, value);
            }
        });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

    const fetchOptions = {
        method: options.method || 'GET',
        headers: {
            Accept: 'application/json',
            ...(path.startsWith('/admin/') ? { 'X-API-KEY': API_KEY } : {}),
            ...(options.headers || {})
        },
        signal: controller.signal
    };

    if (options.body) {
        fetchOptions.body = options.body;
    }

    logger.debug(`Making ${fetchOptions.method} request to ${url.pathname}${url.search}`);

    try {
        const response = await fetch(url, fetchOptions);
        clearTimeout(timeoutId);

        if (!response.ok) {
            const responseText = await response.text();
            let errorMessage;
            try {
                const errorJson = JSON.parse(responseText || '{}');
                errorMessage = `Request failed with status code ${response.status}: ${errorJson.detail || errorJson.title || response.statusText}`;
            } catch (e) {
                errorMessage = `Request failed with status code ${response.status}: ${responseText}`;
            }

            logger.error(`API request failed with status ${response.status}`, {
                path,
                statusCode: response.status,
                statusMessage: response.statusText,
                response: responseText
            });

            throw new Error(errorMessage);
        }

        const contentType = response.headers.get('content-type') || '';

        // Explicit binary response
        if (options.responseType === 'arraybuffer') {
            const buffer = Buffer.from(await response.arrayBuffer());
            return {
                data: buffer,
                headers: Object.fromEntries(response.headers.entries())
            };
        }

        if (contentType.includes('application/json')) {
            return await response.json();
        }

        // Fallback for binary/other content types
        return Buffer.from(await response.arrayBuffer());
    } catch (error) {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError') {
            logger.error(`API request timeout for ${path}`);
            throw new Error('Request timeout');
        }
        logger.error(`API request error for ${path}:`, error);
        throw error;
    }
}

/**
 * Get a list of all OIDC clients
 * @param {Object} options - Query parameters
 * @returns {Promise<Object>} - List of clients and pagination info
 */
async function listOIDCClients(options = {}) {
    try {
        // Check cache first
        if (!Object.keys(options).length && isCacheValid(cache.clients)) {
            logger.debug('Using cached clients list');
            return cache.clients.data;
        }

        const params = {
            'pagination[page]': options.page || 1,
            'pagination[limit]': options.limit || 100, // Get more items per page
            'sort[column]': options.sortColumn || 'name',
            'sort[direction]': options.sortDirection || 'asc'
        };

        if (options.search) {
            params.search = options.search;
        }

        logger.info('Fetching fresh clients list from API');
        const response = await makeApiRequest('/admin/clients', { params });
        if (!Object.keys(options).length) {
            // The dashboard needs the whole catalog, even when the server caps page size.
            for (let page = 2; page <= response.pagination.totalPages; page++) {
                const next = await makeApiRequest('/admin/clients', { params: { ...params, 'pagination[page]': page } });
                response.data.push(...next.data);
            }
            cache.clients = { data: response, timestamp: Date.now() };
        }

        logger.debug(`Retrieved ${response.data.length} clients from API`);
        return response;
    } catch (error) {
        logger.error('Error fetching OIDC clients:', error);
        throw new Error(`Failed to fetch OIDC clients: ${error.message}`);
    }
}

/**
 * Get details for a specific OIDC client
 * @param {string} clientId - The client ID
 * @returns {Promise<Object>} - Client details
 */
async function getOIDCClient(clientId) {
    try {
        // Use a lower log level (verbose) for these frequent operations
        logger.verbose(`Fetching OIDC client details: ${clientId}`);
        const response = await makeApiRequest(`/admin/clients/${encodeURIComponent(clientId)}`);
        return response;
    } catch (error) {
        logger.error(`Error fetching OIDC client ${clientId}:`, error);
        throw new Error(`Failed to fetch OIDC client ${clientId}: ${error.message}`);
    }
}

/**
 * Get the logo for a specific OIDC client
 * @param {string} clientId - The client ID
 * @returns {Promise<object>} - Both the data and content type
 */
async function getOIDCClientLogo(clientId) {
    try {
        logger.debug('Fetching logo for OIDC client', {clientId});
        // For binary data, we'll get a Buffer back along with headers
        const response = await makeApiRequest(`/clients/${encodeURIComponent(clientId)}/logo`, {
            responseType: 'arraybuffer'
        });

        return {
            data: response.data,
            contentType: response.headers['content-type']
        };
    } catch (error) {
        logger.error(`Error fetching logo for OIDC client ${clientId}:`, error);
        throw new Error(`Failed to fetch logo for OIDC client ${clientId}: ${error.message}`);
    }
}

/**
 * Extract base URL from a callback URL
 * @param {string} url - Full callback URL
 * @returns {string} - Base URL
 */
function extractBaseUrl(url) {
    try {
        if (!url) return '#';
        const parsedUrl = new URL(url);
        return ['https:', 'http:'].includes(parsedUrl.protocol) ? parsedUrl.origin : '#';
    } catch (error) {
        logger.error('Error parsing URL:', error, {url});
        return '#';
    }
}

/**
 * Get all groups a user belongs to
 * @param {string} userId - The user ID
 * @returns {Promise<Array>} - Array of groups the user belongs to
 */
async function getUserGroups(userId) {
    try {
        // Check cache first
        if (cache.userGroups[userId] &&
            cache.userGroups[userId].timestamp > Date.now() - USER_GROUPS_CACHE_EXPIRY) {
            logger.debug(`Using cached groups for user ${userId}`);
            return cache.userGroups[userId].data;
        }

        logger.info('Fetching groups for user', { userId });
        const response = await makeApiRequest(`/admin/users/${encodeURIComponent(userId)}/groups`);
        logger.debug(`Retrieved ${response.length} groups for user`, { userId });

        // Cache the result
        cache.userGroups[userId] = {
            data: response,
            timestamp: Date.now()
        };

        return response;
    } catch (error) {
        // If we have cached data and hit an error (like 429), use the cached data
        if (cache.userGroups[userId]) {
            logger.warn(`Error fetching groups for user ${userId}, using cached data:`, error);
            return cache.userGroups[userId].data;
        }

        logger.error(`Error fetching groups for user ${userId}:`, error);
        throw new Error(`Failed to fetch groups for user ${userId}: ${error.message}`);
    }
}

/**
 * Update the groups a user belongs to
 * @param {string} userId - The user ID
 * @param {string[]} groupIds - Array of group IDs the user should belong to
 * @param {number} retryCount - number of times to retry
 * @returns {Promise<Object>} - Updated user object
 */
async function updateUserGroups(userId, groupIds, retryCount = 0) {
    try {
        logger.debug('Updating groups for user', { userId, groupCount: groupIds.length });

        // Validate input
        if (!Array.isArray(groupIds)) {
            logger.error('Invalid groupIds parameter, expected array', { groupIds });
            throw new Error('groupIds must be an array of strings');
        }

        // Ensure all group IDs are strings
        const cleanGroupIds = groupIds.map(id => {
            if (typeof id === 'object' && id.value) {
                logger.warn('Received object instead of string ID, extracting value', { id });
                return id.value;
            }
            return String(id);
        });

        logger.debug('Cleaned group IDs', { cleanGroupIds });

        // First get current user groups to avoid removing existing groups
        // The PUT replaces every membership. Never merge against cached or stale groups.
        const currentGroups = await makeApiRequest(`/admin/users/${encodeURIComponent(userId)}/groups`);
        const currentGroupIds = currentGroups.map(group => group.id);

        // Combine current groups with new groups (avoiding duplicates)
        const allGroupIds = [...new Set([...currentGroupIds, ...cleanGroupIds])];

        logger.debug('Updating user groups', {
            userId,
            currentGroups: currentGroupIds.length,
            newGroups: cleanGroupIds.length,
            totalGroups: allGroupIds.length,
            allGroupIds
        });

        // Make the API request to update user groups
        const requestBody = JSON.stringify({ userGroupIds: allGroupIds });

        // Log the request body for debugging
        logger.debug('Update user groups request body:', {
            userId,
            body: requestBody
        });

        const response = await makeApiRequest(`/admin/users/${encodeURIComponent(userId)}/user-groups`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json'
            },
            body: requestBody
        });

        // Clear cache for this user
        if (cache.userGroups[userId]) {
            delete cache.userGroups[userId];
        }

        logger.info('Successfully updated user groups', {
            userId,
            groupCount: allGroupIds.length
        });

        return response;
    } catch (error) {
        // Implement retry for certain errors
        if (retryCount < 2 && (
            error.message.includes('500') ||
            error.message.includes('timeout') ||
            error.message.includes('network')
        )) {
            logger.warn(`Retrying updateUserGroups (attempt ${retryCount + 1}/2)`, { userId });
            // Wait before retry (exponential backoff)
            await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
            return updateUserGroups(userId, groupIds, retryCount + 1);
        }

        logger.error('Error updating user groups:', error);
        throw new Error(`Failed to update user groups: ${error.message}`);
    }
}

/**
 * Get details for a specific user
 * @param {string} userId - The user ID
 * @returns {Promise<Object>} - User details
 */
async function getUserDetails(userId) {
    try {
        logger.debug(`Fetching user details: ${userId}`);
        const response = await makeApiRequest(`/admin/users/${encodeURIComponent(userId)}`);
        return response;
    } catch (error) {
        logger.error(`Error fetching user ${userId}:`, error);
        throw new Error(`Failed to fetch user ${userId}: ${error.message}`);
    }
}

// A restricted client with no assigned groups is unavailable to everyone.
function clientAccess(client, userGroups) {
    const allowedGroups = (client.allowedUserGroups ?? []).map(group => group.name);
    const isPublic = client.isGroupRestricted === false;
    const hasAccess = !client.disabled && (isPublic || allowedGroups.some(name => userGroups.includes(name)));
    return { allowedGroups, isPublic, hasAccess };
}

function launchUrl(client) {
    if (client.launchURL) {
        try {
            const url = new URL(client.launchURL);
            if (['https:', 'http:'].includes(url.protocol)) return url.href;
        } catch {
            // Fall back to the callback origin for invalid launch URLs.
        }
    }
    return extractBaseUrl(client.callbackURLs?.[0]);
}

async function getAllOIDCClientsWithAccessInfo(userGroups) {
    // v3 supplies allowedUserGroups on the list, so individual detail requests are unnecessary.
    const { data } = await listOIDCClients();
    return data
        .filter(client => client.id !== process.env.OIDC_CLIENT_ID && !client.disabled)
        .map(client => {
            const metadata = findClientMetadata(client);
            return {
                id: client.id,
                name: client.name,
                hiddenInUi: !!metadata?.hidden,
                description: metadata?.description || client.description || undefined,
                logo: client.hasLogo ? `/api/proxy/client-logo/${encodeURIComponent(client.id)}` : null,
                redirectUri: launchUrl(client),
                ...clientAccess(client, userGroups)
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
}

async function getAccessibleOIDCClients(userGroups) {
    const apps = await getAllOIDCClientsWithAccessInfo(userGroups);
    return apps.filter(app => app.hasAccess && !app.hiddenInUi);
}

/**
 * Clear the cache
 */
function clearCache() {
    cache.clients = {
        data: null,
        timestamp: null
    };
    cache.userGroups = {};
    clearMetadataCache();
    logger.info('Cache cleared');
}
module.exports = {
    clientAccess,
    listOIDCClients,
    getOIDCClient,
    getOIDCClientLogo,
    getAccessibleOIDCClients,
    getAllOIDCClientsWithAccessInfo,
    getUserDetails,
    getUserGroups,
    updateUserGroups,
    clearCache
};