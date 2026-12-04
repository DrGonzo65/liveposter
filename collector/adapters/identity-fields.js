function providerIds(values = {}) {
  const result = {};
  for (const [key, value] of Object.entries(values || {})) {
    if (key.toLowerCase() === 'tmdb' && /^[1-9]\d*$/.test(String(value))) result.tmdb = String(value);
    if (key.toLowerCase() === 'imdb' && /^tt\d+$/.test(String(value))) result.imdb = String(value);
  }
  return result;
}
function plex(record) {
  const values = {};
  for (const guid of [...(Array.isArray(record.Guid) ? record.Guid.map(g => g?.id) : []), record.guid]) {
    const match = /^(tmdb|imdb):\/\/([a-z0-9]+)$/.exec(String(guid || ''));
    if (match) values[match[1]] = match[2];
  }
  const providers = providerIds(values);
  return { ...(record.ratingKey != null ? { nativeItemId: String(record.ratingKey) } : {}),
    ...(Object.keys(providers).length ? { providerIds: providers } : {}),
    editionTitle: typeof record.editionTitle === 'string' && record.editionTitle.trim() ? record.editionTitle.trim() : null };
}
function jellyfin(record) {
  const providers = providerIds(record.ProviderIds);
  return { ...(record.Id ? { nativeItemId: String(record.Id) } : {}),
    ...(Object.keys(providers).length ? { providerIds: providers } : {}) };
}
module.exports = { plex, jellyfin };
