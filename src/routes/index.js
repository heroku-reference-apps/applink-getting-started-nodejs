import { getAuthorization } from '@heroku/applink';
import { createConnection } from '../lib/salesforce.js';

export default async function (fastify, _opts) {
  /**
   * Queries for and then returns all Accounts in the invoking org.
   *
   * If the SALESFORCE_ORG_NAME config var is set to a connected org
   * reference, this API will obtain the org's connection from the
   * Heroku AppLink add-on and query Accounts in the target org.
   *
   * @param request
   * @param reply
   * @returns {Promise<void>}
   */
  fastify.get('/accounts', async function (request, _reply) {
    const { context, salesforce, logger } = request.sdk;

    logger.info(
      `GET /accounts invoked by ${context.user.username} in org ${context.org.id}`
    );

    const query = 'SELECT Id, Name FROM Account';

    if (process.env.SALESFORCE_ORG_NAME) {
      // If an org reference is set, query Accounts in that org
      const orgName = process.env.SALESFORCE_ORG_NAME;

      logger.info(
        `Getting org '${orgName}' authorization from Heroku AppLink add-on...`
      );
      const authorization = await getAuthorization(orgName);
      const anotherOrg = createConnection(authorization);

      logger.info(
        `Querying org '${orgName}' (${authorization.org.id}) Accounts...`
      );

      try {
        const result = await anotherOrg.query(query);
        const accounts = result.records.map(toAccount);
        logger.info(
          `For org '${orgName}' (${authorization.org.id}), found ${accounts.length} Accounts`
        );
        return accounts;
      } catch (err) {
        logger.error(err.message);
      }
    }

    // Query invoking org's Accounts
    if (!salesforce) {
      throw new Error('Invocation context does not include an access token');
    }
    logger.info(`Querying invoking org (${context.org.id}) Accounts...`);
    const result = await salesforce.query(query);
    const accounts = result.records.map(toAccount);
    logger.info(
      `For invoking org (${context.org.id}), found the following Accounts: ${JSON.stringify(accounts || {})}`
    );
    return accounts;
  });

  // Custom handler for async /unitofwork API to synchronously respond to
  // request signal that the request was received.
  const unitOfWorkResponseHandler = async (request, reply) => {
    reply.code(201);
  };

  /**
   * Asynchronous API that interacts with invoking org via External Service
   * callbacks defined in the OpenAPI spec.
   *
   * The API receives a payload containing Account, Contact, and Case
   * details and uses the unit of work pattern to assign the corresponding
   * values to its Record while maintaining the relationships. It then
   * commits the Unit of Work and returns the Record Id's for each object.
   *
   * Records are created in a single transaction with Salesforce's Composite
   * Graph API, which supports large, complex, related record manipulation.
   * Later records reference earlier ones via @{referenceId.id}.
   * For more information on Composite Graph API, see:
   * https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_graph_introduction.htm
   *
   * The unitofworkResponseHandler function provides custom handling to synchronously respond to the request.
   */
  fastify.post(
    '/unitofwork',
    {
      config: { salesforce: { async: unitOfWorkResponseHandler } },
      schema: {
        body: {
          type: 'object',
          properties: {
            accountName: {
              type: 'string',
              minLength: 1,
            },
            lastName: {
              type: 'string',
              minLength: 1,
            },
            subject: {
              type: 'string',
              minLength: 1,
            },
            firstName: { type: 'string' },
            description: { type: 'string' },
            callbackUrl: { type: 'string' },
          },
          required: ['accountName', 'lastName', 'subject'],
          additionalProperties: true,
        },
      },
    },
    async (request, reply) => {
      const { context, salesforce, logger } = request.sdk;
      const data = request.body;

      logger.info(`POST /unitofwork ${JSON.stringify(data || {})}`);

      // Validation is handled by Fastify schema validation
      const sobjectsUrl = `/services/data/v${context.org.apiVersion}/sobjects`;
      const compositeRequest = [
        {
          // Create a new Account
          method: 'POST',
          url: `${sobjectsUrl}/Account`,
          referenceId: 'account',
          body: { Name: data.accountName },
        },
        {
          // Create a new Contact related to the Account
          method: 'POST',
          url: `${sobjectsUrl}/Contact`,
          referenceId: 'contact',
          body: {
            FirstName: data.firstName,
            LastName: data.lastName,
            AccountId: '@{account.id}',
          },
        },
        {
          // Create a new Case related to the Account and Contact
          method: 'POST',
          url: `${sobjectsUrl}/Case`,
          referenceId: 'serviceCase',
          body: {
            Subject: data.subject,
            Description: data.description,
            Origin: 'Web',
            Status: 'New',
            AccountId: '@{account.id}',
            ContactId: '@{contact.id}',
          },
        },
        {
          // Create a follow-up Case whose parent is the service Case
          method: 'POST',
          url: `${sobjectsUrl}/Case`,
          referenceId: 'followupCase',
          body: {
            ParentId: '@{serviceCase.id}',
            Subject: 'Follow Up',
            Description: 'Follow up with Customer',
            Origin: 'Web',
            Status: 'New',
            AccountId: '@{account.id}',
            ContactId: '@{contact.id}',
          },
        },
      ];

      try {
        if (!salesforce) {
          throw new Error(
            'Invocation context does not include an access token'
          );
        }

        // Commit all records in a single Composite Graph transaction
        const response = await salesforce.requestPost(
          `/services/data/v${context.org.apiVersion}/composite/graph`,
          { graphs: [{ graphId: 'graph0', compositeRequest }] }
        );

        const graph = response.graphs[0];
        const results = Object.fromEntries(
          graph.graphResponse.compositeResponse.map(r => [r.referenceId, r])
        );
        if (!graph.isSuccessful) {
          const errors = Object.values(results)
            .flatMap(r => (Array.isArray(r.body) ? r.body : []))
            .map(e => e.message)
            .filter(Boolean);
          throw new Error(
            errors.join('; ') || 'Composite Graph request failed'
          );
        }

        // Construct the result by getting the Id from the successful inserts
        const callbackResponseBody = {
          accountId: results.account.body.id,
          contactId: results.contact.body.id,
          cases: {
            serviceCaseId: results.serviceCase.body.id,
            followupCaseId: results.followupCase.body.id,
          },
        };

        // Respond to the invoking org via the External Service callback.
        // Salesforce supplies callbackUrl when invoked from Apex; direct
        // callers may omit it.
        if (data.callbackUrl) {
          const callbackResponse = await salesforce.request({
            method: 'POST',
            url: data.callbackUrl,
            body: JSON.stringify(callbackResponseBody),
            headers: { 'Content-Type': 'application/json' },
          });
          logger.info(JSON.stringify(callbackResponse));
        } else {
          logger.info(
            `No callbackUrl provided; created ${JSON.stringify(callbackResponseBody)}`
          );
        }
      } catch (err) {
        const errorMessage = `Failed to insert record. Root Cause : ${err.message}`;
        logger.error(errorMessage);
        throw new Error(errorMessage);
      }

      reply.send({ success: true });
    }
  );

  /**
   * Handle Data Cloud Data Action events.  Data Actions trigger configured
   * Data Action Target webhooks.
   *
   * If the DATA_CLOUD_ORG config var is set to a connected Data Cloud org
   * reference and the DATA_CLOUD_QUERY config var is set to a Data Cloud query,
   * this API will obtain DATA_CLOUD_ORG's connection from the Heroku AppLink
   * add-on and query the target org.
   *
   * This API not is defined in api-spec.yaml API specification as it will not
   * be invoked by an External Service.
   *
   * For more information on Data Action Targets in Data Cloud, see:
   * https://help.salesforce.com/s/articleView?id=sf.c360_a_data_action_target_in_customer_data_platform.htm&type=5
   */
  fastify.post(
    '/handleDataCloudDataChangeEvent',
    {
      // parseRequest:false to disable AppLink request context parsing - the
      // x-client-context header is not sent with Data Action Target webhook
      // requests.
      config: { salesforce: { parseRequest: false } },
      schema: {
        body: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: {
                  ActionDeveloperName: { type: 'string' },
                  EventType: { type: 'string' },
                  EventPrompt: { type: 'string' },
                  SourceObjectDeveloperName: { type: 'string' },
                  EventPublishDateTime: { type: 'string' },
                  PayloadCurrentValue: { type: 'object' },
                },
                required: [
                  'ActionDeveloperName',
                  'EventType',
                  'SourceObjectDeveloperName',
                ],
                additionalProperties: true,
              },
            },
            schemas: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  schemaId: { type: 'string' },
                },
                additionalProperties: true,
              },
            },
          },
          required: ['events'],
          additionalProperties: true,
        },
      },
    },
    async function (request, reply) {
      const logger = request.log;

      // Validation is handled by Fastify schema validation
      const actionEvent = request.body;
      logger.info(
        `POST /dataCloudDataChangeEvent: ${actionEvent.events.length} events for schemas ${Array.isArray(actionEvent.schemas) && actionEvent.schemas.length > 0 ? actionEvent.schemas.map(s => s.schemaId).join() : 'n/a'}`
      );

      // Loop thru event data
      actionEvent.events.forEach(evt => {
        logger.info(
          `Got action '${evt.ActionDeveloperName}', event type '${evt.EventType}' triggered by ${evt.EventPrompt} on object '${evt.SourceObjectDeveloperName}' published on ${evt.EventPublishDateTime}`
        );
        // Handle changed object values via evt.PayloadCurrentValue
      });

      // If config vars are set, query Data Cloud org
      if (process.env.DATA_CLOUD_ORG && process.env.DATA_CLOUD_QUERY) {
        const orgName = process.env.DATA_CLOUD_ORG;
        const query = process.env.DATA_CLOUD_QUERY;

        // Get DataCloud org authorization from add-on
        logger.info(
          `Getting '${orgName}' org authorization from Heroku AppLink add-on...`
        );
        const authorization = await getAuthorization(orgName);
        const dataCloudOrg = createConnection(authorization);

        // Query DataCloud org via the Data Cloud Query API
        logger.info(
          `Querying org '${orgName}' (${authorization.org.id}): ${query}`
        );
        const response = await dataCloudOrg.requestPost(
          `${authorization.org.domainUrl}/api/v2/query`,
          { sql: query }
        );
        logger.info(`Query response: ${JSON.stringify(response.data || {})}`);
      }

      reply.code(201).send();
    }
  );
}

/**
 * Maps a jsforce Account record to the shape declared in api-spec.yaml
 * (lowercase `id` and `name`), which the External Service maps into Apex.
 */
function toAccount(record) {
  return { id: record.Id, name: record.Name };
}
