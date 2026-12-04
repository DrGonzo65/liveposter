const Catalog = require('../../collector/lib/catalog');
const Publisher = require('../../collector/lib/publisher');
const { receipt, digest } = require('../../collector/lib/publication-protocol');
const engine = new Catalog({ dataDir: process.argv[2], sources: {}, tmdb: {}, omdb: {} }, { adapters:{} });
engine.cache.checkpoint = stage => {
  if (stage === 'before-publisher-commit' && engine.cache.getMeta('sevenSeatsPublisher').acknowledged) {
    process.send({stage:'before-ack-commit'});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
  }
};
const p = new Publisher(engine, {
  url:'https://movies.sevenseats.org/api/catalog',token:'fixture_publish_secret_0123456789abcdef',random:()=>1,
  transport:async request => {
    process.send({stage:'delivered',body:request.body,headers:request.headers});
    return {status:201,body:JSON.stringify(receipt(JSON.parse(request.body),digest(request.body)))};
  }
});
p.tick().then(()=>process.exit(2));
