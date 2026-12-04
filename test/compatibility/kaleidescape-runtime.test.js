const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { lookupRuntimes } = require('../../collector/lib/kaleidescape-runtime');

test('read-only movie detail lookup parses fragmented and interleaved replies', async () => {
  const movies=[{handle:'0-S_first'},{handle:'0-S_second'},{handle:'invalid'}];
  let commands='';
  const connect=()=>{const socket=new EventEmitter();socket.write=data=>{commands+=data;};socket.destroy=()=>{};process.nextTick(()=>{socket.emit('connect');socket.emit('data',Buffer.from('01/1/000:CONTENT_DETAILS_OVERVIEW:2:1.0-S_first:movies:/00\r\n01/2/000:CONTENT_DETAILS_OVERVIEW:1:1.0-S_second:movies:/00\r\n01/1/000:CONTENT_DETAILS:1:Running_'));socket.emit('data',Buffer.from('time:101:/00\r\n01/2/000:CONTENT_DETAILS:1:Running_time:120:/00\r\n01/1/000:CONTENT_DETAILS:2:Title:Fixture:/00\r\n'));});return socket;};
  await lookupRuntimes('fixture',movies,{connect,timeout:100});
  assert.equal(movies[0].runtimeMinutes,101);assert.equal(movies[1].runtimeMinutes,120);assert.equal(movies[2].runtimeMinutes,undefined);
  assert.match(commands,/GET_CONTENT_DETAILS:1\.0-S_first::/);assert.doesNotMatch(commands,/PLAY|GO_|DOWN/);
});

test('a failed lookup leaves existing inventory unchanged', async () => {
  const movie={handle:'0-S_first'};const connect=()=>{const s=new EventEmitter();s.write=()=>{};s.destroy=()=>{};process.nextTick(()=>s.emit('error',new Error('offline')));return s;};
  await lookupRuntimes('fixture',[movie],{connect,timeout:100});assert.equal(movie.runtimeMinutes,undefined);
});
