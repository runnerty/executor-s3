import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecutorProcess } from '@runnerty/module-core';
import S3Executor = require('../src/index');
import { FakeS3 } from './fake-s3';

const s3 = new FakeS3();
let tmpDir = '';

before(async () => {
  await s3.start();
  // Nothing of the machine where the tests run: no credentials nor config of AWS.
  for (const name of Object.keys(process.env).filter(n => n.startsWith('AWS_'))) delete process.env[name];
  process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(os.tmpdir(), 'runnerty-s3-test-none');
  process.env.AWS_CONFIG_FILE = path.join(os.tmpdir(), 'runnerty-s3-test-none');
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
});

after(() => s3.stop());

beforeEach(() => {
  s3.buckets.clear();
  s3.bucket('my-bucket');
  s3.requests = [];
  s3.denied.clear();
  s3.deniedPuts.clear();
  s3.info.clear();
  s3.failNext = 0;
  s3.slowObjects = [];
  s3.delays = [];
  s3.received = 0;
  s3.maxInFlight = 0;
  s3.maxKeys = 1000;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-s3-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
});

const config = (): Record<string, unknown> => ({
  id: 's3_default',
  type: '@runnerty-executor-s3',
  apiVersion: '2006-03-01',
  accessKeyId: 'CONFIGKEY',
  secretAccessKey: 'config-secret',
  region: 'eu-west-1',
  bucket: 'my-bucket',
  endpoint: s3.endpoint,
  forcePathStyle: true
});

// Drives the executor the way runnerty does: execMain(resolve, reject), and a retry after an error.
function run(
  exec: Record<string, unknown>,
  over: Partial<ExecutorProcess> = {},
  executorConfig: Record<string, unknown> = config()
) {
  const state = { ended: 0, errored: 0, retried: 0 };
  const proc: ExecutorProcess = {
    id: 'P',
    name: 'P',
    uId: 'P_uid',
    exec: { id: 's3_default', ...exec },
    values: () => ({}),
    loadExecutorConfig: () => Promise.resolve(executorConfig),
    end: async () => {
      state.ended++;
    },
    error: async () => {
      state.errored++;
    },
    retry: () => {
      state.retried++;
    },
    time_out: () => {},
    ...over
  };
  const executor = new S3Executor({
    logger: { log: () => {} },
    checkExecutorParams: () => {},
    runtime: {},
    process: proc
  });
  const settled = new Promise<string>(resolve => {
    executor.execMain(
      () => resolve('resolved'),
      () => resolve('rejected')
    );
  });
  return { executor, process: proc as any, state, settled };
}

const localFile = (name: string, content?: string | Buffer): string => {
  const file = path.join(tmpDir, name);
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
};

const put = (...keys: string[]): void => {
  for (const key of keys) s3.bucket('my-bucket').set(key, Buffer.from(`content of ${key}`));
};

const remaining = (): string[] => [...s3.bucket('my-bucket').keys()].sort();

describe('upload', () => {
  test('the file is uploaded, and its location is the data of the process', async () => {
    const { settled, state, process } = run({
      method: 'upload',
      local_file: localFile('up.txt', 'hello'),
      remote_file: 'dir_one/dir_two/test_up.txt'
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.equal(s3.bucket('my-bucket').get('dir_one/dir_two/test_up.txt')?.toString(), 'hello');
    const output = JSON.parse(process.data_output);
    assert.equal(output.Location, `${s3.endpoint}/my-bucket/dir_one/dir_two/test_up.txt`);
    assert.equal(output.Bucket, 'my-bucket');
    assert.equal(output.Key, 'dir_one/dir_two/test_up.txt');
    assert.equal(output.key, 'dir_one/dir_two/test_up.txt');
    assert.equal(output.ETag, '"5d41402abc4b2a76b9719d911017c592"');
    assert.equal(output.$metadata, undefined);
  });

  test('the acl of the schema and the ContentType are sent', async () => {
    // (3.x read `ACL`, not the `acl` of its schema: it was not sent)
    const { settled } = run({
      method: 'upload',
      local_file: localFile('up.csv', 'a;b'),
      remote_file: 'up.csv',
      acl: 'public-read',
      ContentType: 'text/csv'
    });
    assert.equal(await settled, 'resolved');
    const putRequest = s3.requests.find(r => r.method === 'PUT');
    assert.equal(putRequest?.headers['x-amz-acl'], 'public-read');
    assert.equal(putRequest?.headers['content-type'], 'text/csv');
  });

  test('`ACL`, as 3.x read it, is sent too', async () => {
    const { settled } = run({
      method: 'upload',
      local_file: localFile('up.txt', 'x'),
      remote_file: 'up.txt',
      ACL: 'private'
    });
    assert.equal(await settled, 'resolved');
    assert.equal(s3.requests.find(r => r.method === 'PUT')?.headers['x-amz-acl'], 'private');
  });

  test('a big file is uploaded in parts', async () => {
    const content = Buffer.alloc(12 * 1024 * 1024, 'abcdefghij');
    const { settled, process } = run({
      method: 'upload',
      local_file: localFile('big.bin', content),
      remote_file: 'big.bin'
    });
    assert.equal(await settled, 'resolved');
    assert.ok(s3.bucket('my-bucket').get('big.bin')?.equals(content));
    assert.equal(s3.requests.filter(r => r.method === 'PUT' && r.query.has('partNumber')).length, 3);
    assert.equal(JSON.parse(process.data_output).Key, 'big.bin');
  });

  test('a local file that does not exist fails the process, once', async () => {
    const { settled, state, process } = run({
      method: 'upload',
      local_file: localFile('missing.txt'),
      remote_file: 'up.txt'
    });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^S3 upload file Error: .*ENOENT/);
    assert.deepEqual(remaining(), []);
  });
});

// A folder: its files, under a prefix, with the type of their extension. Only what is not in S3 as it is.
describe('upload of a folder', () => {
  /** A folder of the test, with these files (by their path from it). */
  const folder = (files: Record<string, string | Buffer>, name = 'site'): string => {
    const root = path.join(tmpDir, name);
    for (const [relative, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      fs.writeFileSync(path.join(root, relative), content);
    }
    fs.mkdirSync(root, { recursive: true });
    return root;
  };
  const info = (key: string) => s3.info.get(`my-bucket/${key}`);
  const puts = (): string[] =>
    s3.requests
      .filter(r => r.method === 'PUT' && !r.query.has('partNumber'))
      .map(r => decodeURIComponent(r.path.replace('/my-bucket/', '')))
      .sort();
  const md5 = (content: string | Buffer, encoding: 'hex' | 'base64') =>
    crypto.createHash('md5').update(content).digest(encoding);

  test('its files and the ones of its subfolders, under the prefix, with the type of their extension', async () => {
    const local_path = folder({
      'index.html': '<html></html>',
      'sitemaps/news.xml': '<urlset/>',
      'fonts/body.woff2': 'woff2',
      'notes.unknown-extension': 'x'
    });
    const { settled, state, process } = run({
      method: 'upload',
      local_path,
      remote_path: 'portal',
      CacheControl: 'max-age=180'
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.deepEqual(remaining(), [
      'portal/fonts/body.woff2',
      'portal/index.html',
      'portal/notes.unknown-extension',
      'portal/sitemaps/news.xml'
    ]);
    assert.equal(info('portal/index.html')?.contentType, 'text/html; charset=utf-8');
    assert.equal(info('portal/sitemaps/news.xml')?.contentType, 'application/xml');
    assert.equal(info('portal/fonts/body.woff2')?.contentType, 'font/woff2');
    for (const key of remaining()) assert.equal(info(key)?.cacheControl, 'max-age=180');
    // (its MD5, as rclone keeps it)
    assert.equal(info('portal/index.html')?.metadata.md5chksum, md5('<html></html>', 'base64'));
    const bytes = 13 + 9 + 5 + 1;
    assert.deepEqual(JSON.parse(process.data_output), {
      bucket: 'my-bucket',
      prefix: 'portal/',
      files: 4,
      uploaded: 4,
      skipped: 0,
      bytes
    });
    assert.deepEqual(process.extra_output, {
      PROCESS_EXEC_FILES: 4,
      PROCESS_EXEC_UPLOADED: 4,
      PROCESS_EXEC_SKIPPED: 0,
      PROCESS_EXEC_BYTES: bytes
    });
  });

  test('without remote_path, at the root of the bucket; a prefix with its slashes is the same', async () => {
    const local_path = folder({ 'a.txt': 'a' });
    assert.equal(await run({ method: 'upload', local_path }).settled, 'resolved');
    assert.equal(await run({ method: 'upload', local_path, remote_path: '/in/' }).settled, 'resolved');
    assert.deepEqual(remaining(), ['a.txt', 'in/a.txt']);
  });

  test('include and exclude: a pattern without / is of the name, in any folder; with /, of the path', async () => {
    const local_path = folder({
      'sitemap.xml': 'x',
      'posts/2026.xml': 'x',
      'google-news.xml': 'x',
      'msn-feed.xml': 'x',
      'robots.txt': 'x'
    });
    const { settled } = run({
      method: 'upload',
      local_path,
      remote_path: 'sitemaps/',
      include: ['*.xml'],
      exclude: ['google-news.xml', 'msn-feed.xml']
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['sitemaps/posts/2026.xml', 'sitemaps/sitemap.xml']);

    s3.bucket('my-bucket').clear();
    const other = folder(
      {
        'assets/img/a.png': 'x',
        'assets/b.png': 'x',
        'main.css': 'x',
        'lib/app.js': 'x',
        'lib/app.js.map': 'x',
        'fonts/a.woff2': 'x',
        'old/fonts/b.woff2': 'x',
        'a?b.txt': 'x'
      },
      'other'
    );
    const second = run({
      method: 'upload',
      local_path: other,
      include: ['assets/**', '*.{css,js}', 'fonts/*.woff2', 'a?b.txt'],
      exclude: 'assets/img/**'
    });
    assert.equal(await second.settled, 'resolved');
    assert.deepEqual(remaining(), ['a?b.txt', 'assets/b.png', 'fonts/a.woff2', 'lib/app.js', 'main.css']);
  });

  // The fonts with other headers, in the same upload: two uploads of the same folder, the second with
  // --size-only, leave the fonts as the first one uploaded them (they are already there, with the same size).
  test('rules: the headers of the files that match the first rule that matches', async () => {
    const local_path = folder({ 'index.html': 'x', 'fonts/a.woff2': 'x', 'fonts/b.ttf': 'x' });
    const { settled } = run({
      method: 'upload',
      local_path,
      CacheControl: 'max-age=180',
      rules: [
        { match: 'fonts/*.woff2', CacheControl: 'max-age=31536000', ContentType: 'font/woff2' },
        { match: ['fonts/*'], CacheControl: 'max-age=86400' }
      ]
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(
      remaining().map(key => [key, info(key)?.cacheControl, info(key)?.contentType]),
      [
        ['fonts/a.woff2', 'max-age=31536000', 'font/woff2'],
        ['fonts/b.ttf', 'max-age=86400', 'font/ttf'],
        ['index.html', 'max-age=180', 'text/html; charset=utf-8']
      ]
    );
  });

  test('what is already in S3 as it is is not uploaded again: only what changed', async () => {
    const local_path = folder({ 'a.html': 'first', 'b.html': 'same', 'c.html': 'same too' });
    assert.equal(await run({ method: 'upload', local_path }).settled, 'resolved');
    fs.writeFileSync(path.join(local_path, 'a.html'), 'second');
    fs.writeFileSync(path.join(local_path, 'd.html'), 'new');
    s3.requests = [];
    const { settled, process } = run({ method: 'upload', local_path });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(puts(), ['a.html', 'd.html']);
    assert.equal(s3.bucket('my-bucket').get('a.html')?.toString(), 'second');
    assert.deepEqual(process.extra_output, {
      PROCESS_EXEC_FILES: 4,
      PROCESS_EXEC_UPLOADED: 2,
      PROCESS_EXEC_SKIPPED: 2,
      PROCESS_EXEC_BYTES: 9
    });
  });

  test('a file of S3 is the same by its ETag, or by the MD5 that rclone keeps when it is of parts', async () => {
    const local_path = folder({ 'put.html': 'put whole', 'parts.html': 'put in parts', 'other.html': 'local' });
    s3.bucket('my-bucket').set('put.html', Buffer.from('put whole'));
    s3.bucket('my-bucket').set('parts.html', Buffer.from('put in parts'));
    s3.info.set('my-bucket/parts.html', {
      metadata: { md5chksum: md5('put in parts', 'base64') },
      etag: '"0123456789abcdef0123456789abcdef-2"'
    });
    // (the same size, another content)
    s3.bucket('my-bucket').set('other.html', Buffer.from('LOCAL'));
    const { settled, process } = run({ method: 'upload', local_path });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(puts(), ['other.html']);
    assert.equal(process.extra_output.PROCESS_EXEC_SKIPPED, 2);
  });

  test('compare: size takes a file of the same size as the same one, and none uploads everything', async () => {
    const local_path = folder({ 'a.txt': 'local', 'b.txt': 'longer here' });
    s3.bucket('my-bucket').set('a.txt', Buffer.from('LOCAL'));
    s3.bucket('my-bucket').set('b.txt', Buffer.from('short'));
    assert.equal(await run({ method: 'upload', local_path, compare: 'size' }).settled, 'resolved');
    assert.deepEqual(puts(), ['b.txt']);
    assert.equal(s3.bucket('my-bucket').get('a.txt')?.toString(), 'LOCAL');

    s3.requests = [];
    assert.equal(await run({ method: 'upload', local_path, compare: 'none' }).settled, 'resolved');
    assert.deepEqual(puts(), ['a.txt', 'b.txt']);
    assert.equal(s3.requests.filter(r => r.method === 'HEAD').length, 0);
  });

  test('a big file goes in parts, with its MD5, and the next upload knows it', async () => {
    const content = Buffer.alloc(12 * 1024 * 1024, 'abcdefghij');
    const local_path = folder({ 'big.bin': content });
    assert.equal(await run({ method: 'upload', local_path }).settled, 'resolved');
    assert.ok(s3.bucket('my-bucket').get('big.bin')?.equals(content));
    assert.equal(info('big.bin')?.metadata.md5chksum, md5(content, 'base64'));
    s3.requests = [];
    const { settled, process } = run({ method: 'upload', local_path });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(process.extra_output, {
      PROCESS_EXEC_FILES: 1,
      PROCESS_EXEC_UPLOADED: 0,
      PROCESS_EXEC_SKIPPED: 1,
      PROCESS_EXEC_BYTES: 0
    });
    assert.equal(s3.requests.filter(r => r.method !== 'HEAD').length, 0);
  });

  test('a file that fails does not stop the others: the process fails with it, and a retry only sends it', async () => {
    const local_path = folder({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
    s3.deniedPuts.add('out/b.txt');
    const first = run({ method: 'upload', local_path, remote_path: 'out' });
    assert.equal(await first.settled, 'rejected');
    assert.deepEqual(first.state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(
      first.process.err_output,
      'S3 upload folder Error: 1 of 3 files could not be uploaded (2 uploaded, 0 already in S3): out/b.txt (Access Denied)'
    );
    assert.deepEqual(remaining(), ['out/a.txt', 'out/c.txt']);

    s3.deniedPuts.clear();
    s3.requests = [];
    const second = run({ method: 'upload', local_path, remote_path: 'out' });
    assert.equal(await second.settled, 'resolved');
    assert.deepEqual(puts(), ['out/b.txt']);
  });

  test('no more files at a time than concurrency', async () => {
    const local_path = folder(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.txt`, `${i}`])));
    s3.delays = Array(8).fill(40);
    const { settled } = run({ method: 'upload', local_path, compare: 'none', concurrency: '3' });
    assert.equal(await settled, 'resolved');
    assert.equal(remaining().length, 8);
    assert.equal(s3.maxInFlight, 3);
  });

  test('a folder with nothing to upload ends well, with no files', async () => {
    const local_path = folder({ 'a.txt': 'a' });
    const { settled, process } = run({ method: 'upload', local_path, include: '*.xml' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(process.extra_output, {
      PROCESS_EXEC_FILES: 0,
      PROCESS_EXEC_UPLOADED: 0,
      PROCESS_EXEC_SKIPPED: 0,
      PROCESS_EXEC_BYTES: 0
    });
  });

  test('a local_path that is not a folder, a concurrency or a compare that are not valid fail the process', async () => {
    const file = localFile('a.txt', 'a');
    const cases: [Record<string, unknown>, string][] = [
      [
        { local_path: path.join(tmpDir, 'missing') },
        `S3 upload folder Error: ${path.join(tmpDir, 'missing')} is not a folder.`
      ],
      [{ local_path: file }, `S3 upload folder Error: ${file} is not a folder.`],
      [
        { local_path: tmpDir, concurrency: 0 },
        'S3 upload folder Error: concurrency must be a whole number from 1 to 256: 0'
      ],
      [
        { local_path: tmpDir, concurrency: 'many' },
        'S3 upload folder Error: concurrency must be a whole number from 1 to 256: many'
      ],
      [{ local_path: tmpDir, compare: 'date' }, 'S3 upload folder Error: compare must be checksum, size or none: date']
    ];
    for (const [exec, message] of cases) {
      const { settled, process } = run({ method: 'upload', ...exec });
      assert.equal(await settled, 'rejected');
      assert.equal(process.err_output, message);
    }
    assert.deepEqual(remaining(), []);
  });

  test('patterns inside {a,b}, an empty local_path, and a prefix written in other ways', async () => {
    const local_path = folder({ 'main.css': 'x', 'lib/app.js': 'x', 'notes.txt': 'x' });
    assert.equal(
      await run({ method: 'upload', local_path, remote_path: './in//site/', include: '{*.css,*.js}' }).settled,
      'resolved'
    );
    assert.deepEqual(remaining(), ['in/site/lib/app.js', 'in/site/main.css']);

    const empty = run({ method: 'upload', local_path: '' });
    assert.equal(await empty.settled, 'rejected');
    assert.equal(empty.process.err_output, 'S3 upload folder Error: local_path is empty.');
    const list = run({ method: 'upload', local_path, remote_path: ['a', 'b'] });
    assert.equal(await list.settled, 'rejected');
    assert.equal(list.process.err_output, 'S3 upload folder Error: remote_path is the prefix of the keys: a text.');
  });

  test('one part of a big file at a time', async () => {
    const local_path = folder({ 'big.bin': Buffer.alloc(16 * 1024 * 1024, 'a') });
    const { settled } = run({ method: 'upload', local_path, compare: 'none' });
    assert.equal(await settled, 'resolved');
    assert.equal(s3.requests.filter(r => r.query.has('partNumber')).length, 4);
    assert.equal(s3.maxInFlight, 1);
  });

  test('a file that changes while it is uploaded fails, and is not left in S3 with an MD5 that is not its one', async () => {
    const local_path = folder({ 'page.html': 'version one' });
    // (the HEAD at once, the PutObject later: the file changes meanwhile, with the same size)
    s3.delays = [0, 300];
    const { settled, process } = run({ method: 'upload', local_path });
    await sleep(120);
    fs.writeFileSync(path.join(local_path, 'page.html'), 'version two');
    assert.equal(await settled, 'rejected');
    assert.equal(
      process.err_output,
      'S3 upload folder Error: 1 of 1 files could not be uploaded (0 uploaded, 0 already in S3): ' +
        'page.html (it changed while it was uploaded: upload it again)'
    );
    assert.deepEqual(remaining(), []);
    assert.deepEqual(process.extra_output, {
      PROCESS_EXEC_FILES: 1,
      PROCESS_EXEC_UPLOADED: 0,
      PROCESS_EXEC_SKIPPED: 0,
      PROCESS_EXEC_BYTES: 0
    });
  });

  test('a bucket that does not exist stops the upload at the first file', async () => {
    const local_path = folder(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, `${i}`])));
    const { settled, process } = run({ method: 'upload', local_path, bucket: 'no-bucket', concurrency: 1 });
    assert.equal(await settled, 'rejected');
    assert.equal(
      process.err_output,
      'S3 upload folder Error: stopped: f0.txt (The specified bucket does not exist) ' +
        '(0 uploaded, 0 already in S3, 1 failed, 4 not tried of 5 files)'
    );
    assert.equal(s3.requests.filter(r => r.method === 'PUT').length, 1);
  });

  test('ten failures in a row stop the upload; a HEAD that is refused says why', async () => {
    const local_path = folder(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.txt`, `${i}`])));
    s3.failNext = 100;
    const { settled, process } = run({ method: 'upload', local_path, concurrency: 1 });
    assert.equal(await settled, 'rejected');
    assert.equal(
      process.err_output,
      // (in the order of their paths: f0, f1, f10, f11, f2... the tenth is f7)
      'S3 upload folder Error: stopped: 10 files failed in a row, the last f7.txt (HEAD answered 403 Forbidden: ' +
        'the credentials are not valid, or cannot read the object (s3:GetObject). With "compare": "none" no HEAD ' +
        'is sent) (0 uploaded, 0 already in S3, 10 failed, 2 not tried of 12 files)'
    );
  });

  test('the files that fail for the same reason are said with it once', async () => {
    const local_path = folder(Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`f${i}.txt`, `${i}`])));
    s3.failNext = 3;
    const { settled, process } = run({ method: 'upload', local_path });
    assert.equal(await settled, 'rejected');
    assert.match(
      process.err_output,
      /^S3 upload folder Error: 3 of 3 files could not be uploaded \(0 uploaded, 0 already in S3\): f\d.txt, f\d.txt, f\d.txt \(HEAD answered 403 Forbidden: [^()]*\(s3:GetObject\)\. With "compare": "none" no HEAD is sent\)$/
    );
  });

  test('a killed upload of a folder sends no more files', async () => {
    const local_path = folder(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, `${i}`])));
    s3.delays = Array(6).fill(300);
    const { executor, state, settled } = run({ method: 'upload', local_path, compare: 'none', concurrency: 2 });
    for (let i = 0; i < 100 && s3.received < 2; i++) await sleep(20);
    assert.equal(s3.received, 2);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(500);
    assert.equal(s3.received, 2);
    assert.deepEqual(remaining(), []);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

describe('download', () => {
  test('the object is written to the local file', async () => {
    put('test.txt');
    const target = localFile('down.txt');
    const { settled, state } = run({ method: 'download', remote_file: 'test.txt', local_file: target });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.equal(fs.readFileSync(target, 'utf8'), 'content of test.txt');
  });

  test('an object that does not exist fails the process, and no local file is left', async () => {
    // (3.x created the local file before asking for the object: an empty file stayed)
    const target = localFile('down.txt');
    const { settled, state, process } = run({ method: 'download', remote_file: 'nope.txt', local_file: target });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^S3 download file Error: NoSuchKey/);
    assert.equal(fs.existsSync(target), false);
  });

  test('a local folder that does not exist fails the process', async () => {
    put('test.txt');
    const target = path.join(tmpDir, 'no', 'down.txt');
    const { settled, process } = run({ method: 'download', remote_file: 'test.txt', local_file: target });
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /^S3 download file Error: .*ENOENT/);
  });
});

describe('delete', () => {
  test('one key', async () => {
    put('folder_test/foo.txt', 'folder_test/bar.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/foo.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['folder_test/bar.txt']);
    assert.deepEqual(JSON.parse(process.data_output), { Deleted: [{ Key: 'folder_test/foo.txt' }], Errors: [] });
  });

  test('a list of keys', async () => {
    put('folder_test/sample.txt', 'folder_test/sample.zip', 'folder_test/other.txt');
    const { settled } = run({
      method: 'delete',
      remote_path: ['folder_test/sample.txt', 'folder_test/sample.zip']
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['folder_test/other.txt']);
  });

  test('a pattern deletes the files of its folder that match, and nothing else', async () => {
    // (3.x listed every key that started by "folder_test" and tested the pattern on the whole key: it also
    // deleted the .txt files of folder_test/sub/ and of folder_test_backup/)
    put(
      'folder_test/a.txt',
      'folder_test/b.txt',
      'folder_test/c.zip',
      'folder_test/sub/d.txt',
      'folder_test_backup/e.txt',
      'f.txt'
    );
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['f.txt', 'folder_test/c.zip', 'folder_test/sub/d.txt', 'folder_test_backup/e.txt']);
    assert.deepEqual(JSON.parse(process.data_output).Deleted, [
      { Key: 'folder_test/a.txt' },
      { Key: 'folder_test/b.txt' }
    ]);
  });

  test('a pattern that does not start with *', async () => {
    // (3.x tested "report-*.txt" on "folder_test/report-1.txt": nothing matched)
    put('folder_test/report-1.txt', 'folder_test/report-2.txt', 'folder_test/summary-1.txt');
    const { settled } = run({ method: 'delete', remote_path: 'folder_test/report-*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['folder_test/summary-1.txt']);
  });

  test('a pattern at the root of the bucket', async () => {
    // (3.x listed the keys that started by ".", the folder of "*.txt": none)
    put('a.txt', 'b.zip', 'folder/c.txt');
    const { settled } = run({ method: 'delete', remote_path: '*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['b.zip', 'folder/c.txt']);
  });

  test('only * is a wildcard: the rest of the pattern is itself, as in 3.x', async () => {
    put('f/file(1).txt', 'f/file(1)b.txt', 'f/file1.txt', 'f/[x]-1.txt', 'f/x-1.txt', 'f/a?.txt', 'f/ab.txt');
    const { settled } = run({ method: 'delete', remote_path: 'f/file(1)*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['f/[x]-1.txt', 'f/a?.txt', 'f/ab.txt', 'f/file1.txt', 'f/x-1.txt']);
    const second = run({ method: 'delete', remote_path: 'f/[x]-*.txt' });
    assert.equal(await second.settled, 'resolved');
    const third = run({ method: 'delete', remote_path: 'f/a?*' });
    assert.equal(await third.settled, 'resolved');
    assert.deepEqual(remaining(), ['f/ab.txt', 'f/file1.txt', 'f/x-1.txt']);
  });

  test('a pattern with more files than a page of the list and than a request to delete', async () => {
    // (3.x read only the first page of the list, and sent every key in one request: S3 takes up to 1000)
    s3.maxKeys = 400;
    const keys = Array.from({ length: 1500 }, (_, i) => `many/file-${String(i).padStart(4, '0')}.log`);
    put(...keys, 'many/keep.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'many/*.log' });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.deepEqual(remaining(), ['many/keep.txt']);
    assert.equal(JSON.parse(process.data_output).Deleted.length, 1500);
    assert.equal(s3.requests.filter(r => r.query.has('delete')).length, 2);
  });

  test('a pattern that matches nothing ends well, without data', async () => {
    put('folder_test/a.zip');
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/*.txt' });
    assert.equal(await settled, 'resolved');
    assert.equal(process.data_output, '');
    assert.deepEqual(remaining(), ['folder_test/a.zip']);
  });

  test('a pattern in the folder is not accepted', async () => {
    put('a/b.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'a*/b.txt' });
    assert.equal(await settled, 'rejected');
    assert.equal(process.err_output, 'Glob only applicable to filenames.');
    assert.deepEqual(remaining(), ['a/b.txt']);
  });

  test('files that S3 does not delete fail the process', async () => {
    // (3.x ended well: S3 answers 200 and says, inside, which keys it could not delete)
    put('folder_test/a.txt', 'folder_test/b.txt');
    s3.denied.add('folder_test/b.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/*.txt' });
    assert.equal(await settled, 'rejected');
    assert.equal(
      process.err_output,
      'S3 delete Error: 1 of 2 files could not be deleted: folder_test/b.txt (AccessDenied: Access Denied)'
    );
    assert.deepEqual(remaining(), ['folder_test/b.txt']);
  });
});

describe('config and errors', () => {
  test('without a bucket the process fails', async () => {
    const { settled, process } = run({ method: 'upload' }, {}, { ...config(), bucket: undefined });
    assert.equal(await settled, 'rejected');
    assert.equal(process.err_output, 'S3 bucket is not defined.');
    assert.equal(s3.requests.length, 0);
  });

  test('the bucket of the process wins over the one of the config', async () => {
    s3.bucket('other-bucket').set('x.txt', Buffer.from('x'));
    const { settled } = run({ method: 'delete', remote_path: 'x.txt', bucket: 'other-bucket' });
    assert.equal(await settled, 'resolved');
    assert.equal(s3.bucket('other-bucket').size, 0);
  });

  test('a method that does not exist fails the process', async () => {
    const { settled, process } = run({ method: 'move' });
    assert.equal(await settled, 'rejected');
    assert.equal(process.err_output, 'S3 method not accepted: move');
  });

  test('a bucket that does not exist fails the process', async () => {
    const { settled, process } = run({ method: 'delete', remote_path: 'a.txt', bucket: 'nope' });
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /^S3 delete Error: NoSuchBucket/);
  });

  test('the keys and the region of the config sign the requests', async () => {
    put('a.txt');
    const { settled } = run({ method: 'delete', remote_path: 'a.txt' });
    assert.equal(await settled, 'resolved');
    assert.match(String(s3.requests[0].headers.authorization), /Credential=CONFIGKEY\/\d{8}\/eu-west-1\/s3\//);
  });

  test('without keys in the config, the ones of the environment are used', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'ENVKEY';
    process.env.AWS_SECRET_ACCESS_KEY = 'env-secret';
    put('a.txt');
    const { settled } = run(
      { method: 'delete', remote_path: 'a.txt' },
      {},
      { ...config(), accessKeyId: undefined, secretAccessKey: undefined }
    );
    assert.equal(await settled, 'resolved');
    assert.match(String(s3.requests[0].headers.authorization), /Credential=ENVKEY\//);
  });

  test('forcePathStyle can be given as a text', () => {
    const { executor } = run({ method: 'none' });
    for (const [value, expected] of [
      [true, true],
      ['true', true],
      [false, false],
      ['false', false]
    ]) {
      const client = executor.createClient({ ...config(), forcePathStyle: value as boolean | string });
      assert.equal(client.config.forcePathStyle, expected);
      client.destroy();
    }
  });
});

describe('retries', () => {
  test('a retry runs the method again, and can end well', async () => {
    s3.failNext = 1;
    const { settled, state, process } = run(
      { method: 'upload', local_file: localFile('up.txt', 'retried'), remote_file: 'up.txt' },
      { retries: 2, retry_delay: '20ms' } as Partial<ExecutorProcess>
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(process.retries_count, 1);
    assert.equal(s3.bucket('my-bucket').get('up.txt')?.toString(), 'retried');
  });

  test('when every attempt fails, the process fails after the last one', async () => {
    s3.failNext = 100;
    const { settled, state, process } = run({ method: 'download', remote_file: 'a.txt', local_file: localFile('a') }, {
      retries: 2,
      retry_delay: '20ms'
    } as Partial<ExecutorProcess>);
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 3, retried: 2 });
    assert.match(process.err_output, /^S3 download file Error: AccessDenied/);
  });
});

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('kill', () => {
  // A timeout with action "error" and a retry: the download of the killed attempt must not end the retry, nor
  // write the file that the retry is writing.
  test('a killed download is aborted, and does not end the retry', async () => {
    s3.bucket('my-bucket').set('big.bin', Buffer.alloc(4000, 'a'));
    // The first attempt would end in the middle of the retry:
    s3.slowObjects = [250, 400];
    const file = localFile('big.bin');
    const { executor, state, settled } = run(
      { method: 'download', remote_file: 'big.bin', local_file: file },
      { retries: 1, retry_delay: '150ms' }
    );
    await sleep(80);
    await executor.killMain('timeout', { end: 'error' });
    await sleep(40);
    // (nothing of the killed attempt is left)
    assert.equal(fs.existsSync(file), false);
    assert.equal(await settled, 'resolved');
    await sleep(100);
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(file).length, 4000);
  });

  // The PutObject of a small file (one request) had no abort signal: the kill cut its connection, the SDK took
  // that as an error of the network and sent it again, and the object was uploaded after the process was killed.
  test('a killed upload is not uploaded: the request in flight is cut and not sent again', async () => {
    const file = localFile('up.txt', 'content');
    s3.delays = [300];
    const { executor, state, settled } = run({ method: 'upload', local_file: file, remote_file: 'up.txt' });
    await sleep(150);
    // (the PutObject is with S3, which has not answered yet)
    assert.equal(s3.received, 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(500);
    assert.equal(s3.bucket('my-bucket').has('up.txt'), false);
    assert.equal(s3.received, 1);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });

  test('a killed multipart upload is not completed, and its parts are removed from S3', async () => {
    // (more than the 5 MB of a part: two parts)
    const file = localFile('big.bin', Buffer.alloc(6 * 1024 * 1024, 'a'));
    s3.delays = [0, 300, 300];
    const { executor, state, settled } = run({ method: 'upload', local_file: file, remote_file: 'big.bin' });
    // (the upload is created and its parts are with S3, which has not answered them yet)
    for (let i = 0; i < 100 && s3.received < 3; i++) await sleep(20);
    assert.equal(s3.received, 3);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(600);
    assert.equal(s3.bucket('my-bucket').has('big.bin'), false);
    const multipart = s3.requests.filter(r => r.query.has('uploadId')).map(r => r.method);
    assert.deepEqual(multipart, ['DELETE']);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

describe('downloads that are cut', () => {
  test('no partial file is left', async () => {
    s3.bucket('my-bucket').set('cut.bin', Buffer.alloc(4000, 'a'));
    s3.slowObjects = ['cut'];
    const file = localFile('cut.bin');
    const { state, settled } = run({ method: 'download', remote_file: 'cut.bin', local_file: file });
    assert.equal(await settled, 'rejected');
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

// The object is written to a temporary file next to the local file, which takes its place when it is complete.
// An isolated executor (Runnerty's executorIsolation) is in a process that exits as soon as the engine has its
// result: the temporary file was removed after the kill had ended the process, and it was left next to the file.
describe('kill of an executor whose process exits when it ends (isolated)', () => {
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !done(); i++) await sleep(10);
    assert.ok(done(), 'it did not happen in 2 s');
  };

  test('a killed download leaves the local file as it was, and no temporary file', async () => {
    s3.bucket('my-bucket').set('big.bin', Buffer.alloc(64 * 1024, 'a'));
    for (let round = 0; round < 3; round++) {
      // (half of the object, and the rest a while later)
      s3.slowObjects = [1500];
      const dir = fs.mkdtempSync(path.join(tmpDir, 'isolated-'));
      const file = path.join(dir, 'big.bin');
      fs.writeFileSync(file, 'the last good download');
      const exec = { id: 's3_default', method: 'download', remote_file: 'big.bin', local_file: file };
      const child = fork(path.join(__dirname, 'exit-on-end.js'), [JSON.stringify({ exec, config: config() })], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
      });
      const exited = once(child, 'exit');
      // (it is writing the temporary file)
      await until(() =>
        fs.readdirSync(dir).some(name => name.endsWith('.tmp') && fs.statSync(path.join(dir, name)).size)
      );
      child.send('kill');
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(fs.readdirSync(dir), ['big.bin']);
      assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    }
  });

  // The temporary file could not take the place of the local file (another file system, a file mounted alone in a
  // container, a file of another user): it is copied over it. A kill in the middle of that copy ended the process
  // at once: the file was left cut, and the temporary file, with the complete one, with nothing naming it.
  test('a kill while the local file is written over waits for the copy: it is complete, and no temporary file', async () => {
    const body = Buffer.alloc(2 * 1024 * 1024, 'n');
    s3.bucket('my-bucket').set('copied.bin', body);
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'isolated-')));
    const file = path.join(dir, 'copied.bin');
    fs.writeFileSync(file, 'the last good download');
    const exec = { id: 's3_default', method: 'download', remote_file: 'copied.bin', local_file: file };
    const child = fork(path.join(__dirname, 'exit-on-end.js'), [JSON.stringify({ exec, config: config() })], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      execArgv: ['--require', path.join(__dirname, 'copy-slowly.js')],
      env: { ...process.env, COPY_SLOWLY: file }
    });
    const exited = once(child, 'exit');
    // (the copy has started)
    let killed = false;
    child.once('message', () => {
      killed = true;
      child.send('kill');
    });
    assert.deepEqual(await exited, [0, null]);
    assert.ok(killed, 'the kill came while the file was written over');
    assert.deepEqual(fs.readdirSync(dir), ['copied.bin']);
    assert.ok(fs.readFileSync(file).equals(body), 'the file is complete');
  });
});

describe('download: the local file that was there', () => {
  const lastGood = (name: string): { file: string; dir: string } => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'last-good-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'the last good download');
    return { file, dir };
  };

  test('a download that is cut leaves it as it was, and no temporary file', async () => {
    s3.bucket('my-bucket').set('cut.bin', Buffer.alloc(4000, 'a'));
    s3.slowObjects = ['cut'];
    const { file, dir } = lastGood('cut.bin');
    const { state, settled } = run({ method: 'download', remote_file: 'cut.bin', local_file: file });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    assert.deepEqual(fs.readdirSync(dir), ['cut.bin']);
  });

  test('a killed download leaves it as it was until its retry replaces it', async () => {
    s3.bucket('my-bucket').set('big.bin', Buffer.alloc(4000, 'a'));
    s3.slowObjects = [250, 400];
    const { file, dir } = lastGood('big.bin');
    const { executor, state, settled } = run(
      { method: 'download', remote_file: 'big.bin', local_file: file },
      { retries: 1, retry_delay: '150ms' }
    );
    await sleep(80);
    await executor.killMain('timeout', { end: 'error' });
    await sleep(40);
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    assert.deepEqual(fs.readdirSync(dir), ['big.bin']);
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(file).length, 4000);
    assert.deepEqual(fs.readdirSync(dir), ['big.bin']);
  });

  test('an object that does not exist leaves it as it was', async () => {
    const { file, dir } = lastGood('nope.txt');
    const { settled } = run({ method: 'download', remote_file: 'nope.txt', local_file: file });
    assert.equal(await settled, 'rejected');
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good download');
    assert.deepEqual(fs.readdirSync(dir), ['nope.txt']);
  });

  test('a new download replaces it, with its permissions', async () => {
    put('test.txt');
    const { file, dir } = lastGood('down.txt');
    fs.chmodSync(file, 0o640);
    const { settled } = run({ method: 'download', remote_file: 'test.txt', local_file: file });
    assert.equal(await settled, 'resolved');
    assert.equal(fs.readFileSync(file, 'utf8'), 'content of test.txt');
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(dir), ['down.txt']);
  });
});

describe('schema', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'schema.json'), 'utf8'));

  // The config of the README for MinIO has no apiVersion, and a role of AWS has no keys: Runnerty refused both.
  test('only id and type are required in the config', () => {
    assert.deepEqual(schema.definitions.config.required, ['id', 'type']);
  });
});

describe('the sample of runnerty add', () => {
  // Its plan deleted folder_test/foo.txt, folder_test/sample.txt, folder_test/sample.zip and folder_test/*.txt in
  // the bucket of s3_default, which is the one of the project when it has that id already: running the sample
  // deleted objects that were not its own.
  test('its plan deletes only the key that it uploaded, after it has uploaded it', () => {
    const scaffold = path.join(__dirname, '..', '..', 'scaffold');
    const plan = JSON.parse(fs.readFileSync(path.join(scaffold, 'plan.json'), 'utf8'));
    type Sample = { id: string; depends_process?: string[]; exec: Record<string, unknown> };
    const processes: Sample[] = plan.chains.flatMap((chain: { processes: Sample[] }) => chain.processes);
    const byId = new Map(processes.map(one => [one.id, one]));
    // (the processes that have ended when one starts)
    const before = (one: Sample): Sample[] =>
      (one.depends_process ?? []).flatMap(id => {
        const dependency = byId.get(id) as Sample;
        return [dependency, ...before(dependency)];
      });
    const deletions = processes.filter(one => one.exec.method === 'delete');
    assert.equal(deletions.length, 1);
    for (const deletion of deletions) {
      const key = deletion.exec.remote_path;
      assert.equal(typeof key, 'string');
      assert.doesNotMatch(key as string, /[*?[\]{}]/);
      const uploads = before(deletion).filter(one => one.exec.method === 'upload' && one.exec.remote_file === key);
      assert.equal(uploads.length, 1, `${deletion.id} deletes ${key}, which no process before it uploaded`);
      // (a file of the sample, which `add` copies to the project)
      const uploaded = path.join(scaffold, 'assets', uploads[0].exec.local_file as string);
      assert.ok(fs.existsSync(uploaded), uploaded);
    }
  });

  test('its chain runs against a bucket with other objects, and leaves them', async () => {
    const scaffold = path.join(__dirname, '..', '..', 'scaffold');
    const plan = JSON.parse(fs.readFileSync(path.join(scaffold, 'plan.json'), 'utf8'));
    // (what the project had, with the keys that the sample of before deleted)
    const theirs = ['folder_test/foo.txt', 'folder_test/sample.txt', 'folder_test/sample.zip', 'test.txt'];
    put(...theirs);
    // (in the folder of the project, where `add` copies the files of the sample)
    const cwd = process.cwd();
    fs.cpSync(path.join(scaffold, 'assets'), tmpDir, { recursive: true });
    process.chdir(tmpDir);
    try {
      for (const one of plan.chains[0].processes) {
        const { settled, process: proc } = run(one.exec);
        assert.equal(await settled, 'resolved', `${one.id}: ${proc.err_output}`);
        if (one.exec.method === 'upload') assert.deepEqual(remaining(), [...theirs, one.exec.remote_file].sort());
      }
      assert.deepEqual(remaining(), [...theirs].sort());
      assert.equal(
        fs.readFileSync(path.join(tmpDir, 's3_sample_downloaded.txt'), 'utf8'),
        fs.readFileSync(path.join(scaffold, 'assets', 's3_sample.txt'), 'utf8')
      );
    } finally {
      process.chdir(cwd);
    }
  });
});
