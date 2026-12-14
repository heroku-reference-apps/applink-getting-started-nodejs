import jsforce from 'jsforce';

/**
 * Creates a jsforce Connection from a Heroku AppLink context.
 *
 * Works with both the invocation context returned by `parseInvocationContext`
 * and the authorization context returned by `getAuthorization`.
 *
 * @param {import('@heroku/applink').AppLinkContext & {credentials?: import('@heroku/applink').Credentials}} context
 * @returns {jsforce.Connection}
 */
export function createConnection(context) {
  if (!context.credentials) {
    throw new Error(
      `No access token available for org ${context.org.id}; cannot call Salesforce APIs`
    );
  }

  return new jsforce.Connection({
    instanceUrl: context.org.domainUrl,
    accessToken: context.credentials.accessToken,
    version: context.org.apiVersion,
  });
}
