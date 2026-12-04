const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadModule, root, clone } = require('../helpers/sandbox');

test('Kaleidescape discovery preserves legacy handles and encoded metadata independently of parsing enrichment', async () => {
  const html = fs.readFileSync(path.join(root, 'test/fixtures/kaleidescape-library.html'), 'utf8');
  const requests = [];
  const Client = loadModule('collector/adapters/kaleidescape.js', { axios: { get: async (url, options) => {
    requests.push({ url, options });
    return { data: html };
  } } }, { process: { env: {} } });
  const client = new Client('player.example.test');
  const movies = await client.loadMovieLibrary('library.example.test');
  assert.deepEqual(clone(movies), [{
    handle: 'fixture-handle-1', title: 'A Workshop &amp; Friends', genre: 'Comedy',
    rating: 'PG', director: 'Fixture Director', year: '2020', source: 'kaleidescape'
  }]);
  assert.deepEqual(clone(client.getLibrary()), clone(movies));
  assert.equal(requests[0].url, 'http://library.example.test/movies');
  assert.equal(requests[0].options.timeout, 10000);
});

test('Plex discovery keeps the existing catalog field names and local artwork behavior', async () => {
  const requests = [];
  const Client = loadModule('collector/adapters/plex.js', { axios: { create: () => ({ get: async route => {
    requests.push(route);
    if (route === '/library/sections') return { data: { MediaContainer: { Directory: [{ type: 'movie', key: 'fixture-library' }] } } };
    assert.equal(route, '/library/sections/fixture-library/all');
    return { data: { MediaContainer: { Metadata: [{ title: 'The Lantern', year: 2001,
      thumb: '/fixture/poster', art: '/fixture/backdrop', rating: 7.5, summary: 'Fixture summary' }] } } };
  } }) } });
  const client = new Client('http://plex.example.test/', 'fixture-token');
  assert.deepEqual(clone(await client.getMovieLibrary()), [{
    editionTitle: null, title: 'The Lantern', year: 2001, thumb: 'http://plex.example.test/fixture/poster?X-Plex-Token=fixture-token',
    art: 'http://plex.example.test/fixture/backdrop?X-Plex-Token=fixture-token', rating: 7.5,
    summary: 'Fixture summary', source: 'plex'
  }]);
  assert.equal(requests.length, 2);
});

test('Jellyfin discovery keeps content rating separate from its numeric vote score', async () => {
  const Client = loadModule('collector/adapters/jellyfin.js', { axios: { create: () => ({ get: async (route, options) => {
    if (route === '/Library/MediaFolders') return { data: { Items: [{ CollectionType: 'movies', Id: 'fixture-library' }] } };
    assert.equal(route, '/Items');
    assert.equal(options.params.ParentId, 'fixture-library');
    assert.equal(options.params.Recursive, true);
    return { data: { Items: [{ Id: 'fixture-film', Name: 'The Lantern', ProductionYear: 2001,
      CommunityRating: 7.5, OfficialRating: 'PG', Overview: 'Fixture summary' }] } };
  } }) } });
  const client = new Client('http://jellyfin.example.test/', 'fixture-key');
  assert.deepEqual(clone(await client.getMovieLibrary()), [{
    nativeItemId: 'fixture-film', title: 'The Lantern', year: 2001,
    thumb: 'http://jellyfin.example.test/Items/fixture-film/Images/Primary?api_key=fixture-key',
    backdrop: 'http://jellyfin.example.test/Items/fixture-film/Images/Backdrop?api_key=fixture-key',
    rating: 7.5, officialRating: 'PG', summary: 'Fixture summary', source: 'jellyfin'
  }]);
});

test('source adapters retain native keys and explicit Plex cuts without guessing editions from filenames', async () => {
  const fields = require('../../collector/adapters/identity-fields');
  assert.deepEqual(fields.plex({ ratingKey: 42, editionTitle: "Director's Cut", Guid: [{ id: 'tmdb://123' }, { id: 'imdb://tt1234' }, { id: 'https://private.example.test/token' }] }), {
    nativeItemId: '42', editionTitle: "Director's Cut", providerIds: { tmdb: '123', imdb: 'tt1234' }
  });
  assert.deepEqual(fields.jellyfin({ Id: 'fixture-native', Name: 'Film (4K Extended).mkv', ProviderIds: { Tmdb: '123', Imdb: 'tt1234', PrivateProvider: 'secret' } }), {
    nativeItemId: 'fixture-native', providerIds: { tmdb: '123', imdb: 'tt1234' }
  });
  assert.deepEqual(fields.jellyfin({ ProviderIds: null }), {});
});

test('Plex and Jellyfin discovery preserve valid runtimes in minutes',async()=>{
 const Plex=loadModule('collector/adapters/plex.js',{axios:{create:()=>({get:async route=>route==='/library/sections'?{data:{MediaContainer:{Directory:[{type:'movie',key:'1'}]}}}:{data:{MediaContainer:{Metadata:[{title:'Fixture',duration:6301000},{title:'No runtime',duration:-1}]}}}})}});
 const plex=await new Plex('http://fixture.test','fixture').getMovieLibrary();assert.equal(plex[0].runtimeMinutes,106);assert.equal(plex[1].runtimeMinutes,undefined);
 const Jellyfin=loadModule('collector/adapters/jellyfin.js',{axios:{create:()=>({get:async route=>route==='/Library/MediaFolders'?{data:{Items:[{CollectionType:'movies',Id:'1'}]}}:{data:{Items:[{Name:'Fixture',RunTimeTicks:63010000000},{Name:'No runtime',RunTimeTicks:0}]}}})}});
 const jellyfin=await new Jellyfin('http://fixture.test','fixture').getMovieLibrary();assert.equal(jellyfin[0].runtimeMinutes,106);assert.equal(jellyfin[1].runtimeMinutes,undefined);
});

test('TMDB enrichment keeps the matched movie runtime when available',async()=>{
 const TMDB=require('../../collector/lib/tmdb');const client=new TMDB('fixture','fixture');
 client.searchMovie=async()=>({id:123,title:'Fixture'});client.getMovieDetails=async()=>({id:123,runtime:121});
 const film=await client.enrichMovie({title:'Fixture',year:2001});assert.equal(film.runtimeMinutes,121);
 client.getMovieDetails=async()=>({id:123,runtime:0});const unknown=await client.enrichMovie({title:'Fixture',year:2001});assert.equal(unknown.runtimeMinutes,undefined);
});
