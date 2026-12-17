import { fetchAuthSession } from 'aws-amplify/auth';

/**
 * Adds the signed-in user's Cognito ID token to every request sent to the Navon API, so protected
 * routes know who is asking. Requests from visitors who are not signed in go out unchanged, so the
 * public site (job application, Team Gear form) keeps working. Calls that already set an
 * Authorization header are left alone. Requests to any other site are never touched.
 */
const API_PREFIXES = [...new Set([
    import.meta.env.VITE_API_BASE_URL,
    'https://js6xgi3x7e.execute-api.us-east-1.amazonaws.com/dev/api'
].filter(Boolean))];

const isApiUrl = (url) => API_PREFIXES.some(p => url === p || url.startsWith(p.endsWith('/') ? p : p + '/'));

if (typeof window !== 'undefined' && !window.__navonAuthFetchInstalled) {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
        try {
            const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : null);
            if (url && isApiUrl(url)) {
                const headers = new Headers(init.headers || {});
                if (!headers.has('Authorization')) {
                    const session = await fetchAuthSession().catch(() => null);
                    const token = session?.tokens?.idToken?.toString();
                    if (token) {
                        headers.set('Authorization', token);
                        init = { ...init, headers };
                    }
                }
            }
        } catch (e) {
            // Never block a request because of token lookup problems.
        }
        return originalFetch(input, init);
    };
    window.__navonAuthFetchInstalled = true;
}
