function listItemsPath(configuration, listKey) {
  return `/sites/${configuration.siteId}/lists/${configuration.values[listKey]}/items`;
}

function odataString(value) {
  return `'${encodeURIComponent(value.replaceAll("'", "''"))}'`;
}

async function getAllItemFields(appGraphClient, path) {
  const items = [];
  while (path) {
    const response = await appGraphClient.api(path).get();
    response.value.forEach((item) => items.push(item.fields));
    path = response["@odata.nextLink"];
  }
  return items;
}

async function findUserListEntry(appGraphClient, configuration, email) {
  const users = await getAllItemFields(
    appGraphClient,
    `${listItemsPath(configuration, "UserListId")}?$expand=fields&$filter=fields/Email eq ${odataString(email)}`,
  );
  return users[0];
}

module.exports = { findUserListEntry };
