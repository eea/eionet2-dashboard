require("isomorphic-fetch");
const { createRequestContext } = require("../lib/auth");
const { evaluateRequest, CREDENTIAL_USER } = require("../lib/requestPolicy");
const { findUserListEntry } = require("../lib/sharePointStore");

async function isOwnUserListItem(appGraphClient, itemUrl, callerId) {
  const item = await appGraphClient.api(itemUrl).expand("fields").get();
  return item?.fields?.ADUserId?.toLowerCase() === callerId.toLowerCase();
}

async function getCallerMail(delegatedGraphClient) {
  const me = await delegatedGraphClient.api("/me").select("mail").get();
  return me.mail;
}

// Mirrors the self-service form: the country and NFP tag come from the caller's own Eionet
// user list entry, never from the request.
async function buildOwnDirectoryProfile({ caller, appGraphClient, delegatedGraphClient, configuration }, data) {
  const mail = await getCallerMail(delegatedGraphClient);
  const entry = mail && (await findUserListEntry(appGraphClient, configuration, mail));
  if (!entry || entry.ADUserId?.toLowerCase() !== caller.id.toLowerCase()) {
    return undefined;
  }
  return {
    givenName: data.givenName,
    surname: data.surname,
    displayName: `${data.givenName} ${data.surname} (${entry.NFP ? "NFP-" : ""}${entry.Country})`,
    department: "Eionet",
  };
}

// Only the event rating entry stays anonymous, on purpose; every other entry names its author.
function isAnonymousRatingEntry(fields) {
  return fields.Action === "Rating" && fields.Logtype === "Info" && !fields.UserMail && !fields.AffectedUser;
}

// The author and the time of a log entry are set here, never taken from the client. A caller
// without a mail is recorded by object id so the entry is still attributable.
async function stampLogEntry({ caller, delegatedGraphClient }, fields) {
  const UserMail = isAnonymousRatingEntry(fields)
    ? ""
    : (await getCallerMail(delegatedGraphClient)) || caller.id;
  return { ...fields, UserMail, Timestamp: new Date().toISOString() };
}

// Returns { body } to send to Graph, or undefined when the request must be refused.
async function prepareRequest(requestContext, decision, data) {
  const { caller, appGraphClient } = requestContext;
  if (decision.requiresOwnUserListItem) {
    return (await isOwnUserListItem(appGraphClient, decision.url, caller.id)) ? { body: data } : undefined;
  }
  if (decision.ownDirectoryProfile) {
    const profile = await buildOwnDirectoryProfile(requestContext, data);
    return profile && { body: profile };
  }
  if (decision.stampCallerMail) {
    return { body: { fields: await stampLogEntry(requestContext, data.fields) } };
  }
  return { body: data };
}

/**
 * This function handles requests from the Teams tab client.
 * The HTTP request must include a Teams SSO token in the Authorization header.
 * Every request is authenticated through OBO (on-behalf-of) and must match a request the
 * dashboard makes (see lib/requestPolicy.js); the policy, not the client, decides whether
 * Microsoft Graph is called with the delegated or the app-only token.
 *
 * @param {Context} context - The Azure Functions context object.
 * @param {HttpRequest} req - The HTTP request.
 */
module.exports = async function (context, req) {
  context.log("HTTP trigger function processed a request.");

  // Initialize response.
  const res = {
    status: 200,
    body: {},
  };

  const method = req.method.toLowerCase();
  const path = method === "get" ? req.query.path : req.body?.path;
  const data = method === "get" ? undefined : req.body?.data;
  const eTag = method === "patch" ? req.body?.eTag : undefined;

  try {
    const requestContext = await createRequestContext(req);
    if (requestContext.error) {
      return requestContext.error;
    }
    const { caller, appGraphClient, delegatedGraphClient, configuration } = requestContext;

    const decision = evaluateRequest({ method, path, data, callerId: caller.id, configuration });
    const prepared = decision && (await prepareRequest(requestContext, decision, data));
    if (!prepared) {
      context.log.warn(`Rejected Graph request: caller=${caller.id} method=${method} path=${path}`);
      return {
        status: 403,
        body: {
          error: "This request is not allowed.",
        },
      };
    }

    const graphClient = decision.credential === CREDENTIAL_USER ? delegatedGraphClient : appGraphClient;

    let result;

    let headers = {
      'Content-Type': 'application/json'
    }

    switch (method) {
      case "get":
        result = await graphClient.api(decision.url).get();
        break;
      case "patch":
        eTag && (headers['If-Match'] = eTag);
        result = await graphClient.api(decision.url)
          .headers(headers)
          .patch(prepared.body);
        break;
      case "post":
        result = await graphClient.api(decision.url)
          .headers(headers)
          .post(prepared.body);
        break;
      case "delete":
        result = await graphClient.api(decision.url)
          .headers(headers)
          .delete();
        break;
    }

    if (result?.type == 'image/jpeg') {
      res.headers = {
        'Content-Type': 'image/jpeg',
      }

      const buffer = await result.arrayBuffer();
      res.body.graphClientMessage = Buffer.from(buffer).toString('base64');
    } else {
      res.body.graphClientMessage = result;
    }

  } catch (e) {
    return {
      status: e.statusCode || e.status || 500,
      body: e.body || { error: e.message },
    };
  }

  return res;
};
