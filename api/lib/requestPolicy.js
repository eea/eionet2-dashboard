const GRAPH_ORIGIN = "https://graph.microsoft.com";
const GRAPH_VERSION_PREFIX = "/v1.0/";

const CREDENTIAL_USER = "user";
const CREDENTIAL_APP = "app";

const READABLE_LIST_KEYS = [
  "ConsultationListId",
  "CountryCodeMappingListId",
  "MappingListId",
  "MeetingListId",
  "MeetingParticipantsListId",
  "MeetingRatingListId",
  "ObligationsListId",
  "OrganisationListId",
  "PublicationListId",
  "ReportnetFlowsListId",
  "UserListId",
];
const USER_INFORMATION_LIST = "User Information List";

const AD_USER_PATCH_FIELDS = ["givenName", "surname", "displayName", "department"];
const USER_LIST_PATCH_FIELDS = ["Phone", "Title", "Gender", "JobTitle", "Department"];
const PARTICIPANT_POST_FIELDS = [
  "MeetingtitleLookupId",
  "Participantname",
  "EMail",
  "Countries",
  "Registered",
  "Participated",
  "RegistrationDate",
  "PhysicalParticipation",
  "EEAReimbursementRequested",
  "CustomMeetingRequest",
  "NFPApproved",
  "IsInvitedByNFP",
];
const PARTICIPANT_PATCH_FIELDS = [
  "Registered",
  "Participated",
  "PhysicalParticipation",
  "EEAReimbursementRequested",
  "CustomMeetingRequest",
  "NFPApproved",
  "Voted",
];
const RATING_POST_FIELDS = ["EventLookupId", "Responses", "Rating"];
const RATING_PATCH_FIELDS = ["Responses", "Rating"];
const SEND_MAIL_FIELDS = ["message", "saveToSentItems"];
const LOGGING_POST_FIELDS = [
  "ApplicationName",
  "ApiPath",
  "ApiData",
  "Title",
  "UserMail",
  "Timestamp",
  "Logtype",
  "Action",
  "AffectedUser",
];

// Configuration values can carry stray whitespace, such as a trailing line break, which the URL
// parser drops from the path, so both sides are trimmed before comparing.
function equalsIgnoreCase(left, right) {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    left.trim() !== "" &&
    left.trim().toLowerCase() === right.trim().toLowerCase()
  );
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value, allowedKeys) {
  return isPlainObject(value) && Object.keys(value).every((key) => allowedKeys.includes(key));
}

function hasOnlyListFields(data, allowedFields) {
  return hasOnlyKeys(data, ["fields"]) && hasOnlyKeys(data.fields, allowedFields);
}

function isListItemId(segment) {
  return /^\d+$/.test(segment);
}

function isDirectoryObjectId(segment) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment);
}

function hasOnlyQueryOptions(url, allowedOptions) {
  return [...url.searchParams.keys()].every((option) => allowedOptions.includes(option));
}

// A single quote inside an OData string literal is doubled, so the value cannot close the
// literal early and append further conditions.
const MAIL_FILTER = /^mail eq '(?:[^']|'')+'$/;
const JOIN_MEETING_ID_FILTER = /^joinMeetingIdSettings\/JoinMeetingId eq '\d+'$/;
const NAME_MAX_LENGTH = 64;

function isName(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= NAME_MAX_LENGTH;
}

// The Graph client re-parses the returned href with its own splitting: it treats everything after
// the first "?" as query, "#" included, and keeps the last of duplicated options. A fragment or a
// repeated key would let the request carry options the policy never saw, so both are refused.
function parseGraphUrl(rawPath) {
  if (typeof rawPath !== "string" || rawPath === "" || rawPath.includes("#")) {
    return undefined;
  }

  let url;
  try {
    url = /^https:\/\//i.test(rawPath)
      ? new URL(rawPath)
      : new URL(rawPath.replace(/^\/+/, ""), GRAPH_ORIGIN + GRAPH_VERSION_PREFIX);
  } catch (e) {
    return undefined;
  }

  if (
    url.origin !== GRAPH_ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.startsWith(GRAPH_VERSION_PREFIX) ||
    /%2f|%5c/i.test(url.pathname)
  ) {
    return undefined;
  }

  const queryKeys = [...url.searchParams.keys()];
  if (new Set(queryKeys).size !== queryKeys.length) {
    return undefined;
  }

  let segments;
  try {
    segments = url.pathname
      .slice(GRAPH_VERSION_PREFIX.length)
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch (e) {
    return undefined;
  }

  return { url, segments };
}

function evaluateMeRequest(method, segments) {
  if (method !== "get") {
    return undefined;
  }
  if (segments.length === 1 || (segments.length === 2 && equalsIgnoreCase(segments[1], "memberOf"))) {
    return { credential: CREDENTIAL_USER };
  }
  return undefined;
}

function evaluateUsersRequest(method, segments, url, data, callerId, configuration) {
  const filter = url.searchParams.get("$filter") || "";

  if (method === "get") {
    if (segments.length === 1 && hasOnlyQueryOptions(url, ["$filter"]) && MAIL_FILTER.test(filter)) {
      return { credential: CREDENTIAL_APP };
    }
    if (
      segments.length === 3 &&
      isDirectoryObjectId(segments[1]) &&
      equalsIgnoreCase(segments[2], "onlineMeetings") &&
      hasOnlyQueryOptions(url, ["$filter"]) &&
      JOIN_MEETING_ID_FILTER.test(filter)
    ) {
      return { credential: CREDENTIAL_APP };
    }
    if (
      segments.length === 5 &&
      isDirectoryObjectId(segments[1]) &&
      equalsIgnoreCase(segments[2], "photos") &&
      segments[3] === "48x48" &&
      segments[4] === "$value" &&
      hasOnlyQueryOptions(url, [])
    ) {
      return { credential: CREDENTIAL_APP };
    }
    return undefined;
  }

  if (
    method === "post" &&
    segments.length === 3 &&
    equalsIgnoreCase(segments[1], configuration.values.FromEmailAddress) &&
    equalsIgnoreCase(segments[2], "sendMail") &&
    hasOnlyQueryOptions(url, []) &&
    hasOnlyKeys(data, SEND_MAIL_FIELDS)
  ) {
    return { credential: CREDENTIAL_APP };
  }

  // Only the names come from the client; the display name and department are rebuilt on the
  // server (see ownDirectoryProfile in getGraphData).
  if (
    method === "patch" &&
    segments.length === 2 &&
    equalsIgnoreCase(segments[1], callerId) &&
    hasOnlyQueryOptions(url, []) &&
    hasOnlyKeys(data, AD_USER_PATCH_FIELDS) &&
    isName(data.givenName) &&
    isName(data.surname)
  ) {
    return { credential: CREDENTIAL_APP, ownDirectoryProfile: true };
  }

  return undefined;
}

function evaluateListRequest(method, segments, data, configuration) {
  const values = configuration.values;
  const listId = segments[3];
  const rest = segments.slice(4);
  const isList = (key) => equalsIgnoreCase(listId, values[key]);
  const targetsItems = rest.length === 1 && equalsIgnoreCase(rest[0], "items");
  const targetsItem = rest.length === 2 && equalsIgnoreCase(rest[0], "items") && isListItemId(rest[1]);

  if (method === "get") {
    const readable =
      READABLE_LIST_KEYS.some(isList) ||
      equalsIgnoreCase(listId, configuration.configurationListId) ||
      equalsIgnoreCase(listId, USER_INFORMATION_LIST);
    if (readable && (targetsItems || targetsItem)) {
      return { credential: CREDENTIAL_APP };
    }
    if (isList("UserListId") && rest.length === 1 && equalsIgnoreCase(rest[0], "columns")) {
      return { credential: CREDENTIAL_APP };
    }
    return undefined;
  }

  // Registration, approval and rating still run in the client, so it writes the participants
  // and ratings lists itself.
  if (method === "post" && targetsItems) {
    if (isList("LoggingListId") && hasOnlyListFields(data, LOGGING_POST_FIELDS)) {
      return { credential: CREDENTIAL_APP, stampCallerMail: true };
    }
    if (
      (isList("MeetingParticipantsListId") && hasOnlyListFields(data, PARTICIPANT_POST_FIELDS)) ||
      (isList("MeetingRatingListId") && hasOnlyListFields(data, RATING_POST_FIELDS))
    ) {
      return { credential: CREDENTIAL_APP };
    }
    return undefined;
  }

  if (method === "patch" && targetsItem) {
    if (isList("UserListId") && hasOnlyListFields(data, USER_LIST_PATCH_FIELDS)) {
      return { credential: CREDENTIAL_APP, requiresOwnUserListItem: true };
    }
    if (
      (isList("MeetingParticipantsListId") && hasOnlyListFields(data, PARTICIPANT_PATCH_FIELDS)) ||
      (isList("MeetingRatingListId") && hasOnlyListFields(data, RATING_PATCH_FIELDS))
    ) {
      return { credential: CREDENTIAL_APP };
    }
    return undefined;
  }

  if (method === "delete" && targetsItem && isList("MeetingParticipantsListId")) {
    return { credential: CREDENTIAL_APP };
  }

  return undefined;
}

// The publications list lives on the communication site, which is otherwise off limits.
function evaluateCommunicationSiteRequest(method, segments, configuration) {
  const rest = segments.slice(4);
  const targetsItems = rest.length === 1 && equalsIgnoreCase(rest[0], "items");
  const targetsItem = rest.length === 2 && equalsIgnoreCase(rest[0], "items") && isListItemId(rest[1]);
  if (
    method === "get" &&
    equalsIgnoreCase(segments[3], configuration.values.PublicationListId) &&
    (targetsItems || targetsItem)
  ) {
    return { credential: CREDENTIAL_APP };
  }
  return undefined;
}

// Returns undefined when the request is not one the dashboard makes; otherwise the credential
// to call Graph with and the normalised URL to call.
function evaluateRequest({ method, path, data, callerId, configuration }) {
  const parsed = parseGraphUrl(path);
  if (!parsed) {
    return undefined;
  }

  const { url, segments } = parsed;
  let decision;
  if (equalsIgnoreCase(segments[0], "me")) {
    decision = evaluateMeRequest(method, segments);
  } else if (equalsIgnoreCase(segments[0], "users")) {
    decision = evaluateUsersRequest(method, segments, url, data, callerId, configuration);
  } else if (
    equalsIgnoreCase(segments[0], "sites") &&
    segments.length >= 4 &&
    equalsIgnoreCase(segments[2], "lists")
  ) {
    if (equalsIgnoreCase(segments[1], configuration.siteId)) {
      decision = evaluateListRequest(method, segments, data, configuration);
    } else if (equalsIgnoreCase(segments[1], configuration.values.CommunicationSiteId)) {
      decision = evaluateCommunicationSiteRequest(method, segments, configuration);
    }
  }

  return decision && { ...decision, url: url.href };
}

module.exports = { evaluateRequest, CREDENTIAL_USER, CREDENTIAL_APP };
