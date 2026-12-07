const { ConfidentialClientApplication, InteractionRequiredAuthError, ServerError } = require("@azure/msal-node");
const { Client } = require("@microsoft/microsoft-graph-client");

const CONFIGURATION_CACHE_DURATION_MS = 10 * 60 * 1000;

// Kept for the lifetime of the worker so MSAL can serve OBO and app-only tokens from its cache.
let msalClient;
let cachedConfiguration;

function getMsalClient() {
  if (!msalClient) {
    const tenantId = process.env.M365_TENANT_ID;
    const clientId = process.env.M365_CLIENT_ID;
    const clientSecret = process.env.M365_CLIENT_SECRET;
    const authorityHost = process.env.M365_AUTHORITY_HOST || "https://login.microsoftonline.com";

    if (!tenantId || !clientId || !clientSecret) {
      return undefined;
    }

    msalClient = new ConfidentialClientApplication({
      auth: {
        clientId,
        clientSecret,
        authority: `${authorityHost}/${tenantId}`,
      },
    });
  }
  return msalClient;
}

function getGraphScopes() {
  return (process.env.GRAPH_SCOPES || "https://graph.microsoft.com/.default")
    .split(/[,\s]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function createGraphClient(accessToken) {
  return Client.init({
    authProvider: (done) => done(null, accessToken),
  });
}

function decodeTokenClaims(accessToken) {
  try {
    const payload = accessToken.split(".")[1];
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (e) {
    return undefined;
  }
}

// Entra answers invalid_grant when it refuses the assertion itself; other errors, such as a
// wrong client secret or Entra being unreachable, are failures of the service, not of the caller.
function isRejectedAssertion(error) {
  return error instanceof InteractionRequiredAuthError || (error instanceof ServerError && error.errorCode === "invalid_grant");
}

// The OBO exchange is what proves the token genuine: Entra rejects a forged or expired
// assertion, or one issued for another app or tenant. The claims are trusted only after that,
// and the expiry is checked here because MSAL can answer a repeated assertion from its cache
// without asking Entra again.
async function getCallerIdentity(accessToken) {
  const claims = decodeTokenClaims(accessToken);
  if (!claims?.oid || !claims.exp || claims.exp * 1000 <= Date.now()) {
    return undefined;
  }

  let result;
  try {
    result = await getMsalClient().acquireTokenOnBehalfOf({
      oboAssertion: accessToken,
      scopes: getGraphScopes(),
    });
  } catch (e) {
    if (isRejectedAssertion(e)) {
      return undefined;
    }
    throw e;
  }
  if (!result?.accessToken) {
    return undefined;
  }

  return {
    id: claims.oid,
    delegatedToken: result.accessToken,
  };
}

async function loadAppConfiguration(appGraphClient) {
  const siteId = process.env.SHAREPOINT_SITE_ID;
  const configurationListId = process.env.CONFIGURATION_LIST_ID;
  if (!siteId || !configurationListId) {
    return undefined;
  }

  if (!cachedConfiguration || Date.now() - cachedConfiguration.loadedAt > CONFIGURATION_CACHE_DURATION_MS) {
    const values = {};
    let path = `/sites/${siteId}/lists/${configurationListId}/items?$expand=fields`;
    while (path) {
      const response = await appGraphClient.api(path).get();
      response.value.forEach((item) => {
        values[item.fields.Title] = item.fields.Value;
      });
      path = response["@odata.nextLink"];
    }

    cachedConfiguration = {
      siteId,
      configurationListId,
      values,
      loadedAt: Date.now(),
    };
  }
  return cachedConfiguration;
}

function failure(status, error) {
  return { error: { status, body: { error } } };
}

// Authenticates the caller and prepares what every operation needs. Returns either
// { error: <http response> } or { caller, appGraphClient, delegatedGraphClient, configuration }.
async function createRequestContext(req) {
  const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
  const accessToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length)
    : null;
  if (!accessToken) {
    return failure(400, "No access token was found in request header. Expected Authorization: Bearer <token>.");
  }

  if (!getMsalClient()) {
    return failure(500, "Missing required M365_* configuration for OBO.");
  }

  const caller = await getCallerIdentity(accessToken);
  if (!caller) {
    return failure(401, "The access token is invalid or expired.");
  }

  const appTokenResult = await getMsalClient().acquireTokenByClientCredential({
    scopes: getGraphScopes(),
  });
  if (!appTokenResult?.accessToken) {
    return failure(500, "Failed to obtain Graph access token via client credentials.");
  }
  const appGraphClient = createGraphClient(appTokenResult.accessToken);

  const configuration = await loadAppConfiguration(appGraphClient);
  if (!configuration) {
    return failure(500, "Missing required SHAREPOINT_SITE_ID / CONFIGURATION_LIST_ID configuration.");
  }

  return {
    caller,
    appGraphClient,
    delegatedGraphClient: createGraphClient(caller.delegatedToken),
    configuration,
  };
}

module.exports = { createRequestContext };
