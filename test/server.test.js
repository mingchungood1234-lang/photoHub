const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { createApp } = require('../src/server');

// Isolate automated tests from host `.env` external gateway routing so tests never call real production servers
delete process.env.GATEWAY_URL;
delete process.env.AUTH_GATEWAY_URL;

async function startTestServer(extraOverrides = {}) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-test-'));
  const storageDir = path.join(tmpRoot, 'uploads');
  const dataDir = path.join(tmpRoot, 'data');

  const app = await createApp({
    port: 0,
    storageDir,
    dataDir,
    apiKey: '',
    userKeys: '',
    googleClientId: '',
    googleClientSecret: '',
    requireAuth: false,
    nodeId: '',
    publicUrl: '',
    publicWebUrl: '',
    gatewayUrl: '',
    storageNodes: '',
    userNodeMap: '',
    s3SsdBufferEnabled: false,
    ...extraOverrides,
  });

  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\photohub-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
      : path.join(tmpRoot, 'server.sock');

  const server = await new Promise((resolve) => {
    const s = app.listen(socketPath, () => resolve(s));
  });

  async function request(urlPath, { method = 'GET', headers = {}, body = null } = {}) {
    let payload = body;
    const reqHeaders = { ...headers };

    if (body instanceof FormData) {
      const res = new Response(body);
      reqHeaders['Content-Type'] = res.headers.get('content-type');
      payload = Buffer.from(await res.arrayBuffer());
    } else if (typeof body === 'string') {
      payload = Buffer.from(body);
    }

    if (Buffer.isBuffer(payload)) {
      reqHeaders['Content-Length'] = payload.length;
    }

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: urlPath,
          method,
          headers: reqHeaders,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const raw = buffer.toString('utf8');
            resolve({
              status: res.statusCode,
              headers: res.headers,
              buffer,
              async json() {
                return JSON.parse(raw);
              },
            });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    app,
    request,
    storageDir,
    dataDir,
    async cleanup() {
      if (typeof app.locals.stopBackgroundWorkers === 'function') {
        await app.locals.stopBackgroundWorkers(3000);
      }
      if (app.locals.proxyQueue) {
        await app.locals.proxyQueue.waitForIdle(3000);
      }
      if (typeof app.locals.flushAllIndexes === 'function') {
        await app.locals.flushAllIndexes({ close: true });
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    },
  };
}

test('PhotoHub upload, SHA-256 verification, duplicate check, and Apple Shortcut flow', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.cleanup());

  const sampleBytes = Buffer.from('fake-heic-photo-binary-content-001');
  const expectedSha256 = crypto.createHash('sha256').update(sampleBytes).digest('hex');

  await t.test('1. Upload via multipart Form saves to YYYY/YYYY-MM-DD and returns canDelete: true', async () => {
    const form = new FormData();
    form.append('photo', new Blob([sampleBytes], { type: 'image/heic' }), 'IMG_1001.HEIC');
    form.append('createdAt', '2026-10-22T10:15:00Z');
    form.append('hash', expectedSha256);

    const res = await ctx.request('/api/upload', {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.canDelete, true);
    assert.equal(body.isDuplicate, false);
    assert.equal(body.status, 'stored_verified');
    assert.equal(body.hash, expectedSha256);
    assert.equal(body.savedPath, '2026/2026-10-22/IMG_1001.HEIC');

    const diskBytes = await fsp.readFile(path.join(ctx.storageDir, body.savedPath));
    assert.deepEqual(diskBytes, sampleBytes);
  });

  await t.test('2. Duplicate upload is detected by SHA-256 and confirms canDelete: true without duplicating file', async () => {
    const form = new FormData();
    form.append('photo', new Blob([sampleBytes], { type: 'image/heic' }), 'IMG_1001_COPY.HEIC');

    const res = await ctx.request('/api/upload', {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.canDelete, true);
    assert.equal(body.isDuplicate, true);
    assert.equal(body.status, 'duplicate_verified');
    assert.equal(body.savedPath, '2026/2026-10-22/IMG_1001.HEIC');
  });

  await t.test('3. Upload still backs up photo even if iOS transcodes file (different client hash) or no delete/hash step is used', async () => {
    const form = new FormData();
    const transcodedBytes = Buffer.from('ios-transcoded-jpeg-bytes-003');
    const clientPreTranscodeHash = '1111111111111111111111111111111111111111111111111111111111111111';
    form.append('photo', new Blob([transcodedBytes], { type: 'image/jpeg' }), 'IMG_1002.JPG');
    form.append('hash', clientPreTranscodeHash);

    const res = await ctx.request('/api/upload', {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.backedUp, true);
    assert.equal(body.canDelete, true);

    // Verify /api/check recognizes the client's pre-transcode hash on the next Shortcut run
    const checkRes = await ctx.request(`/api/check/${clientPreTranscodeHash}`);
    const checkBody = await checkRes.json();
    assert.equal(checkBody.exists, true);
  });

  await t.test('4. Upload via Raw File body (Apple Shortcut Request Body = File) works', async () => {
    const rawBytes = Buffer.from('raw-binary-photo-from-shortcut-002');
    const rawSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');

    const res = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-File-Name': 'IMG_2002.JPG',
        'X-Photo-Date': '2026-09-15',
        'X-File-Sha256': rawSha256,
      },
      body: rawBytes,
    });
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.canDelete, true);
    assert.equal(body.isDuplicate, false);
    assert.equal(body.savedPath, '2026/2026-09-15/IMG_2002.JPG');
  });

  await t.test('5. Pre-upload check endpoint (/api/check) verifies disk presence', async () => {
    const res = await ctx.request(`/api/check/${expectedSha256}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.exists, true);
    assert.equal(body.canDelete, true);
  });
});

test('Multi-User API keys (USER_KEYS) save photos to separate user folders', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'mingchun:mingchun,alice_secret:alice',
  });
  t.after(() => ctx.cleanup());

  const photoBytes = Buffer.from('shared-family-photo-bytes');

  await t.test('1. User mingchun uploads to /mingchun/YYYY/YYYY-MM-DD/', async () => {
    const form = new FormData();
    form.append('photo', new Blob([photoBytes], { type: 'image/jpeg' }), 'IMG_5001.JPG');
    form.append('createdAt', '2026-10-23T08:00:00Z');

    const res = await ctx.request('/api/upload?apiKey=mingchun', {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.userFolder, 'mingchun');
    assert.equal(body.isDuplicate, false);

    const diskPath = path.join(ctx.storageDir, 'mingchun', body.savedPath);
    const diskBytes = await fsp.readFile(diskPath);
    assert.deepEqual(diskBytes, photoBytes);
  });

  await t.test('2. User alice uploads the same photo into her own /alice/YYYY/YYYY-MM-DD/ folder', async () => {
    const form = new FormData();
    form.append('photo', new Blob([photoBytes], { type: 'image/jpeg' }), 'IMG_5001.JPG');
    form.append('createdAt', '2026-10-23T08:00:00Z');

    const res = await ctx.request('/api/upload?apiKey=alice_secret', {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.userFolder, 'alice');
    assert.equal(body.isDuplicate, false);

    const diskPath = path.join(ctx.storageDir, 'alice', body.savedPath);
    const diskBytes = await fsp.readFile(diskPath);
    assert.deepEqual(diskBytes, photoBytes);
  });

  await t.test('3. Invalid API key is rejected with 401 and canDelete: false', async () => {
    const res = await ctx.request('/api/check/abc12345?apiKey=wrong_key');
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.canDelete, false);
  });

  await t.test('4. GET /api/whoami reports the resolved userFolder for the provided key', async () => {
    const res = await ctx.request('/api/whoami', {
      headers: { 'X-API-Key': 'alice_secret' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.userFolder, 'alice');
    assert.equal(body.indexedPhotos, 1);
  });
});

test('iOS Proxy-Replacement Workflow: strict checksum, proxy registration, batch check, restore, and S3 presign/confirm', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.cleanup());

  const masterBytes = Buffer.from('full-resolution-48mp-heic-master-bytes-xyz');
  const masterHash = crypto.createHash('sha256').update(masterBytes).digest('hex');
  const proxyBytes = Buffer.from('lightweight-proxy-bytes');
  const proxyHash = crypto.createHash('sha256').update(proxyBytes).digest('hex');

  await t.test('1. Strict checksum rejects mismatched upload with 422 and canReplaceWithProxy: false', async () => {
    const wrongHash = '0'.repeat(64);
    const res = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/heic',
        'X-File-Name': 'IMG_3001.HEIC',
        'X-File-Sha256': wrongHash,
        'X-Verify-Checksum': 'strict',
      },
      body: masterBytes,
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.checksumVerified, false);
    assert.equal(body.canReplaceWithProxy, false);
    assert.equal(body.canDelete, false);
  });

  await t.test('2. Strict checksum accepts matching master upload and confirms checksumVerified: true', async () => {
    const res = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/heic',
        'X-File-Name': 'IMG_3001.HEIC',
        'X-Photo-Date': '2026-11-16T08:00:00Z',
        'X-File-Sha256': masterHash,
        'X-Verify-Checksum': 'strict',
      },
      body: masterBytes,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.checksumVerified, true);
    assert.equal(body.canReplaceWithProxy, true);
    assert.equal(body.serverSha256, masterHash);
  });

  await t.test('3. Register proxy hash and verify batch check distinguishes master vs proxy vs missing', async () => {
    const sampleVideoProxy = Buffer.from('FAKE_MP4_PROXY_STREAM');
    const regRes = await ctx.request('/api/proxy/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        masterHash,
        proxyHash,
        assetId: 'LOCAL-ASSET-123',
        videoProxyBase64: sampleVideoProxy.toString('base64'),
      }),
    });
    assert.equal(regRes.status, 200);
    const regBody = await regRes.json();
    assert.equal(regBody.success, true);
    assert.equal(regBody.masterHash, masterHash);
    assert.equal(regBody.proxyHash, proxyHash);
    assert.equal(regBody.videoProxySize, sampleVideoProxy.length);

    const missingHash = 'f'.repeat(64);
    const batchRes = await ctx.request('/api/check/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: [masterHash, proxyHash, missingHash] }),
    });
    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.success, true);

    assert.equal(batchBody.results[masterHash].exists, true);
    assert.equal(batchBody.results[masterHash].isMaster, true);
    assert.equal(batchBody.results[masterHash].isProxy, false);
    assert.equal(batchBody.results[masterHash].hasProxy, true);
    assert.equal(batchBody.results[masterHash].proxySize, sampleVideoProxy.length);
    assert.equal(batchBody.results[masterHash].canReplaceWithProxy, true);

    assert.equal(batchBody.results[proxyHash].exists, true);
    assert.equal(batchBody.results[proxyHash].isMaster, false);
    assert.equal(batchBody.results[proxyHash].isProxy, true);
    assert.equal(batchBody.results[proxyHash].canReplaceWithProxy, false);
    assert.equal(batchBody.results[proxyHash].masterHash, masterHash);
    assert.equal(batchBody.results[proxyHash].originalName, 'IMG_3001.HEIC');
    assert.equal(batchBody.results[proxyHash].size, masterBytes.length);

    assert.equal(batchBody.results[missingHash].exists, false);
    assert.equal(batchBody.results[missingHash].originalName, null);
    assert.equal(batchBody.results[missingHash].size, null);
  });

  await t.test('4. List backed-up photos via GET /api/photos, stream video proxy, and check 404 on unknown GET /api/photo/:hash', async () => {
    const listRes = await ctx.request('/api/photos');
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.success, true);
    assert.equal(listBody.total, 1);
    assert.equal(listBody.hasMore, false);
    assert.equal(listBody.photos[0].hash, masterHash);
    assert.equal(listBody.photos[0].hasProxy, true);
    assert.equal(listBody.photos[0].hasPreview, false);
    assert.equal(listBody.photos[0].proxyHash, proxyHash);
    assert.equal(listBody.photos[0].hasVideoProxy, true);
    assert.equal(listBody.photos[0].videoProxySize, Buffer.from('FAKE_MP4_PROXY_STREAM').length);

    const vpRes = await ctx.request(`/api/photo/${masterHash}/video-proxy`);
    assert.equal(vpRes.status, 200);
    assert.equal(vpRes.headers['x-photo-variant'], 'video-proxy');
    assert.equal(vpRes.buffer.toString('utf8'), 'FAKE_MP4_PROXY_STREAM');

    // Original download supports Accept-Ranges, Content-Length, immutable cache headers, and 206 Partial Content
    const fullMasterRes = await ctx.request(`/api/photo/${masterHash}`);
    assert.equal(fullMasterRes.status, 200);
    assert.equal(fullMasterRes.headers['accept-ranges'], 'bytes');
    assert.equal(Number(fullMasterRes.headers['content-length']), masterBytes.length);
    assert.match(String(fullMasterRes.headers['cache-control'] || ''), /immutable/);

    const rangeMasterRes = await ctx.request(`/api/photo/${masterHash}`, {
      headers: { Range: 'bytes=5-10' },
    });
    assert.equal(rangeMasterRes.status, 206);
    assert.deepEqual(rangeMasterRes.buffer, masterBytes.subarray(5, 11));

    const missingVp = await ctx.request(`/api/photo/${'a'.repeat(64)}/video-proxy`);
    assert.equal(missingVp.status, 404);

    const notFound = await ctx.request(`/api/photo/${'a'.repeat(64)}`);
    assert.equal(notFound.status, 404);
  });

  await t.test('5. S3/MinIO presign & confirm flow verifies checksum via mock S3 server', async () => {
    const s3Objects = new Map();
    const mockS3 = http.createServer((req, res) => {
      const key = req.url.split('?')[0];
      if (req.method === 'PUT') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          s3Objects.set(key, Buffer.concat(chunks));
          res.writeHead(200);
          res.end();
        });
      } else if (req.method === 'HEAD') {
        const obj = s3Objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Length': String(obj.length) });
        res.end();
      } else if (req.method === 'GET') {
        const obj = s3Objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Length': obj.length });
        res.end(obj);
      } else {
        res.writeHead(405);
        res.end();
      }
    });

    await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
    const s3Port = mockS3.address().port;

    const s3Ctx = await startTestServer({
      s3Endpoint: `http://127.0.0.1:${s3Port}`,
      s3Bucket: 'photohub-bucket',
      s3AccessKeyId: 'minioadmin',
      s3SecretAccessKey: 'minioadmin',
    });

    try {
      const s3PhotoBytes = Buffer.from('s3-master-photo-bytes-999');
      const s3PhotoHash = crypto.createHash('sha256').update(s3PhotoBytes).digest('hex');

      const presignRes = await s3Ctx.request('/api/upload/presign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'IMG_9001.HEIC',
          mimeType: 'image/heic',
          createdAt: '2026-11-16T09:00:00Z',
          expectedHash: s3PhotoHash,
          fileSize: s3PhotoBytes.length,
        }),
      });
      assert.equal(presignRes.status, 200);
      const presignBody = await presignRes.json();
      assert.equal(presignBody.success, true);
      assert.ok(presignBody.uploadUrl.includes('X-Amz-Signature='));

      // Client uploads directly to S3 pre-signed URL
      const putRes = await fetch(presignBody.uploadUrl, {
        method: 'PUT',
        body: s3PhotoBytes,
      });
      assert.equal(putRes.status, 200);

      // Client asks backend to confirm checksum
      const confirmRes = await s3Ctx.request('/api/upload/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          objectKey: presignBody.objectKey,
          expectedHash: s3PhotoHash,
          fileName: 'IMG_9001.HEIC',
          createdAt: '2026-11-16T09:00:00Z',
        }),
      });
      assert.equal(confirmRes.status, 200);
      const confirmBody = await confirmRes.json();
      assert.equal(confirmBody.success, true);
      assert.equal(confirmBody.checksumVerified, true);
      assert.equal(confirmBody.canReplaceWithProxy, true);
      assert.equal(confirmBody.serverSha256, s3PhotoHash);
    } finally {
      await s3Ctx.cleanup();
      await new Promise((resolve) => mockS3.close(resolve));
    }
  });

  await t.test('6. GET /api/photos?sync=1 discovers all server disk files, paginates cleanly, and guards un-proxied video /preview', async () => {
    const manualPhotoDir = path.join(ctx.storageDir, '2026', '2026-11-18');
    await fsp.mkdir(manualPhotoDir, { recursive: true });
    const rawPhotoBytes = Buffer.from('MANUAL_SERVER_JPG_BYTES');
    const rawVideoBytes = Buffer.from('MANUAL_SERVER_MOV_BYTES_RAW_STREAM');
    await fsp.writeFile(path.join(manualPhotoDir, 'MANUAL_001.JPG'), rawPhotoBytes);
    await fsp.writeFile(path.join(manualPhotoDir, 'MANUAL_002.MOV'), rawVideoBytes);
    await fsp.writeFile(path.join(manualPhotoDir, '.DS_Store'), Buffer.from('junk'));

    const page1Res = await ctx.request('/api/photos?sync=1&limit=2&offset=0');
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.equal(page1.success, true);
    assert.equal(page1.total, 3);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.photos.length, 2);

    const page2Res = await ctx.request('/api/photos?limit=2&offset=2');
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.equal(page2.hasMore, false);
    assert.equal(page2.photos.length, 1);

    const allItems = [...page1.photos, ...page2.photos];
    const manualPhoto = allItems.find((p) => p.originalName === 'MANUAL_001.JPG');
    const manualVideo = allItems.find((p) => p.originalName === 'MANUAL_002.MOV');
    assert.ok(manualPhoto, 'Manual JPG on disk should be discovered');
    assert.ok(manualVideo, 'Manual MOV on disk should be discovered');
    assert.equal(allItems.some((p) => p.originalName === '.DS_Store'), false);
    assert.equal(manualPhoto.hasProxy, false);
    assert.equal(manualPhoto.hasPreview, false);
    assert.equal(manualVideo.hasProxy, false);
    assert.equal(manualVideo.hasPreview, false);

    // Un-proxied image falls back to master bytes on /preview; un-proxied video refuses raw stream with 404 needsProxy
    const imgPrevRes = await ctx.request(`/api/photo/${manualPhoto.hash}/preview`);
    assert.equal(imgPrevRes.status, 200);
    assert.equal(imgPrevRes.headers['x-photo-variant'], 'master');
    assert.equal(imgPrevRes.buffer.toString('utf8'), 'MANUAL_SERVER_JPG_BYTES');

    const vidPrevRes = await ctx.request(`/api/photo/${manualVideo.hash}/preview`);
    assert.equal(vidPrevRes.status, 404);
    const vidPrevJson = await vidPrevRes.json();
    assert.equal(vidPrevJson.needsProxy, true);

    // Register a proxy afterwards and confirm /photos + /preview reflect proxied state
    const manualProxyHash = crypto.createHash('sha256').update('SMALL_JPG_PROXY').digest('hex');
    const regManual = await ctx.request('/api/proxy/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        masterHash: manualPhoto.hash,
        proxyHash: manualProxyHash,
        proxyFormat: 'jpeg',
        proxyBase64: Buffer.from('SMALL_JPG_PROXY').toString('base64'),
      }),
    });
    assert.equal(regManual.status, 200);

    const afterRes = await ctx.request('/api/photos');
    const afterBody = await afterRes.json();
    const updatedManualPhoto = afterBody.photos.find((p) => p.hash === manualPhoto.hash);
    assert.equal(updatedManualPhoto.hasProxy, true);
    assert.equal(updatedManualPhoto.hasPreview, true);

    const cachedPrevRes = await ctx.request(`/api/photo/${manualPhoto.hash}/preview`);
    assert.equal(cachedPrevRes.status, 200);
    assert.equal(cachedPrevRes.headers['x-photo-variant'], 'proxy');
    assert.equal(cachedPrevRes.buffer.toString('utf8'), 'SMALL_JPG_PROXY');
  });

  await t.test('7. Raw binary video proxy streaming upload & server-side sharp proxy generation', async () => {
    const manualPhotoDir = path.join(ctx.storageDir, '2026', '2026-11-18');
    await fsp.mkdir(manualPhotoDir, { recursive: true });

    // Create a valid PNG image on server disk using sharp (32x32 red square)
    let sharpLib = null;
    try {
      sharpLib = require('sharp');
    } catch {
      sharpLib = null;
    }

    const listBefore = await ctx.request('/api/photos?sync=1');
    const beforeBody = await listBefore.json();
    const videoItem = beforeBody.photos.find((p) => p.originalName === 'MANUAL_002.MOV');
    assert.ok(videoItem);

    // Stream compressed binary MP4 proxy without base64 bloat
    const rawMp4 = Buffer.from('RAW_BINARY_MP4_PROXY_STREAM_DATA_XYZ');
    const mp4Sha = crypto.createHash('sha256').update(rawMp4).digest('hex');
    const binUpRes = await ctx.request(`/api/proxy/${videoItem.hash}/video`, {
      method: 'POST',
      headers: {
        'Content-Type': 'video/mp4',
        'X-Proxy-Hash': mp4Sha,
      },
      body: rawMp4,
    });
    assert.equal(binUpRes.status, 200);
    const binUpBody = await binUpRes.json();
    assert.equal(binUpBody.success, true);
    assert.equal(binUpBody.videoProxySize, rawMp4.length);

    const streamRes = await ctx.request(`/api/photo/${videoItem.hash}/video-proxy`);
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.buffer.toString('utf8'), 'RAW_BINARY_MP4_PROXY_STREAM_DATA_XYZ');

    if (sharpLib) {
      const realPng = await sharpLib({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: { r: 220, g: 40, b: 40 },
        },
      })
        .png()
        .toBuffer();
      const pngPath = path.join(manualPhotoDir, 'REAL_IMG_003.PNG');
      await fsp.writeFile(pngPath, realPng);

      const syncRes = await ctx.request('/api/photos?sync=1');
      const syncBody = await syncRes.json();
      const realPhoto = syncBody.photos.find((p) => p.originalName === 'REAL_IMG_003.PNG');
      assert.ok(realPhoto);
      assert.equal(realPhoto.hasProxy, false);

      const genRes = await ctx.request('/api/proxy/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          masterHash: realPhoto.hash,
          maxPixelSize: 32,
          quality: 0.7,
        }),
      });
      assert.equal(genRes.status, 200);
      const genBody = await genRes.json();
      assert.equal(genBody.success, true);
      assert.equal(genBody.photo.hasProxy, true);
      assert.equal(genBody.photo.hasPreview, true);
      assert.ok(genBody.photo.proxySize > 0);

      const genPrevRes = await ctx.request(`/api/photo/${realPhoto.hash}/preview`);
      assert.equal(genPrevRes.status, 200);
      assert.equal(genPrevRes.headers['x-photo-variant'], 'proxy');
      assert.equal(genPrevRes.buffer.length, genBody.photo.proxySize);
    }
  });

  await t.test('8. Chronological timeline ordering by date, takenAt, path/filename/EXIF inference, and /api/photos year filter', async () => {
    const timelineCtx = await startTestServer();
    try {
      // Upload morning photo BEFORE afternoon photo on same day; API must still list afternoon photo FIRST
      const morningBytes = Buffer.from('same-day-morning-photo');
      const afternoonBytes = Buffer.from('same-day-afternoon-video');
      const morningForm = new FormData();
      morningForm.append('photo', new Blob([morningBytes], { type: 'image/jpeg' }), 'MORNING.JPG');
      morningForm.append('createdAt', '2025-07-04T12:15:00Z');
      await timelineCtx.request('/api/upload', { method: 'POST', body: morningForm });

      // Slight delay / upload order reverse check: upload an older-date photo AFTER
      const olderUploadForm = new FormData();
      olderUploadForm.append('photo', new Blob([Buffer.from('older-day-uploaded-later')], { type: 'image/jpeg' }), 'EARLIER_DATE.JPG');
      olderUploadForm.append('createdAt', '2024-02-20T12:00:00Z');
      await timelineCtx.request('/api/upload', { method: 'POST', body: olderUploadForm });

      const afternoonForm = new FormData();
      afternoonForm.append('photo', new Blob([afternoonBytes], { type: 'video/mp4' }), 'AFTERNOON.MP4');
      afternoonForm.append('createdAt', '2025-07-04T14:45:00Z');
      await timelineCtx.request('/api/upload', { method: 'POST', body: afternoonForm });

      // Drop disk files into historical path, filename date, and EXIF JPEG (with current mtime = today)
      const histDir = path.join(timelineCtx.storageDir, '2022', '2022-05-03');
      await fsp.mkdir(histDir, { recursive: true });
      await fsp.writeFile(path.join(histDir, 'VACATION_CLIP.MOV'), Buffer.from('fake-historical-mov'));

      const unorganizedDir = path.join(timelineCtx.storageDir, 'imports');
      await fsp.mkdir(unorganizedDir, { recursive: true });
      await fsp.writeFile(path.join(unorganizedDir, 'VID_20231102_091530.mp4'), Buffer.from('filename-dated-mp4'));

      // Build minimal valid JPEG with APP1 EXIF DateTimeOriginal = "2021:03:14 15:09:26"
      const tiff = Buffer.alloc(64);
      tiff.write('II', 0, 'ascii');
      tiff.writeUInt16LE(0x002a, 2);
      tiff.writeUInt32LE(8, 4);
      // IFD0 at offset 8
      tiff.writeUInt16LE(1, 8);
      tiff.writeUInt16LE(0x8769, 10);
      tiff.writeUInt16LE(4, 12);
      tiff.writeUInt32LE(1, 14);
      tiff.writeUInt32LE(26, 18);
      tiff.writeUInt32LE(0, 22);
      // ExifIFD at offset 26
      tiff.writeUInt16LE(1, 26);
      tiff.writeUInt16LE(0x9003, 28);
      tiff.writeUInt16LE(2, 30);
      tiff.writeUInt32LE(20, 32);
      tiff.writeUInt32LE(44, 36);
      tiff.writeUInt32LE(0, 40);
      tiff.write('2021:03:14 15:09:26\0', 44, 'ascii');

      const exifHeader = Buffer.from('Exif\0\0', 'ascii');
      const segLen = 2 + exifHeader.length + tiff.length;
      const app1 = Buffer.alloc(4);
      app1[0] = 0xff;
      app1[1] = 0xe1;
      app1.writeUInt16BE(segLen, 2);
      const exifJpg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        app1,
        exifHeader,
        tiff,
        Buffer.from([0xff, 0xd9]),
      ]);
      await fsp.writeFile(path.join(unorganizedDir, 'IMG_UNORGANIZED.JPG'), exifJpg);

      const syncRes = await timelineCtx.request('/api/photos?sync=1');
      assert.equal(syncRes.status, 200);
      const syncBody = await syncRes.json();
      assert.equal(syncBody.total, 6);

      // Should be strictly ordered newest -> oldest across years & intra-day takenAt!
      const orderedNames = syncBody.photos.map((p) => p.originalName);
      assert.deepEqual(orderedNames, [
        'AFTERNOON.MP4',
        'MORNING.JPG',
        'EARLIER_DATE.JPG',
        'VID_20231102_091530.mp4',
        'VACATION_CLIP.MOV',
        'IMG_UNORGANIZED.JPG',
      ]);

      const exifEntry = syncBody.photos.find((p) => p.originalName === 'IMG_UNORGANIZED.JPG');
      assert.equal(exifEntry.photoDate, '2021-03-14');
      assert.equal(exifEntry.year, 2021);
      assert.ok(exifEntry.takenAt);

      const histEntry = syncBody.photos.find((p) => p.originalName === 'VACATION_CLIP.MOV');
      assert.equal(histEntry.photoDate, '2022-05-03');
      assert.equal(histEntry.year, 2022);

      const fnEntry = syncBody.photos.find((p) => p.originalName === 'VID_20231102_091530.mp4');
      assert.equal(fnEntry.photoDate, '2023-11-02');
      assert.equal(fnEntry.year, 2023);

      // Years summary array sorted newest first
      assert.deepEqual(
        syncBody.years.map((y) => [y.year, y.count]),
        [
          [2025, 2],
          [2024, 1],
          [2023, 1],
          [2022, 1],
          [2021, 1],
        ]
      );

      // Optional year & mediaType query filters
      const videosOnly = await (await timelineCtx.request('/api/photos?mediaType=video')).json();
      assert.deepEqual(
        videosOnly.photos.map((p) => p.originalName),
        ['AFTERNOON.MP4', 'VID_20231102_091530.mp4', 'VACATION_CLIP.MOV']
      );

      const y2025 = await (await timelineCtx.request('/api/photos?year=2025&order=asc')).json();
      assert.deepEqual(
        y2025.photos.map((p) => p.originalName),
        ['MORNING.JPG', 'AFTERNOON.MP4']
      );

      // Optional hash prefix filter (cross-device proxy -> master lookup)
      const firstHash = videosOnly.photos[0].hash;
      const prefixMatches = await (
        await timelineCtx.request(`/api/photos?prefix=${firstHash.slice(0, 16)}`)
      ).json();
      assert.equal(prefixMatches.photos.length, 1);
      assert.equal(prefixMatches.photos[0].hash, firstHash);

      // Gzip compression for /api/photos JSON when client advertises Accept-Encoding: gzip
      const gzRes = await timelineCtx.request('/api/photos', {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers['content-encoding'], 'gzip');
      const unzipped = JSON.parse(zlib.gunzipSync(gzRes.buffer).toString('utf8'));
      assert.equal(unzipped.total, 6);
    } finally {
      await timelineCtx.cleanup();
    }
  });
});

test('Storage Quota Reporting & Upload Enforcement', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_key:alice,bob_key:bob',
    userQuotaBytes: { alice: 60, bob: 200 },
  });
  t.after(() => ctx.cleanup());

  await t.test('1. Reports per-user quota and usage in /api/whoami and /api/storage', async () => {
    const fileA = Buffer.alloc(40, 0x41);
    const up = new FormData();
    up.append('photo', new Blob([fileA], { type: 'image/jpeg' }), 'FIRST.JPG');
    const upRes = await ctx.request('/api/upload?apiKey=alice_key', {
      method: 'POST',
      body: up,
    });
    assert.equal(upRes.status, 200);

    const whoRes = await ctx.request('/api/whoami', {
      headers: { 'X-API-Key': 'alice_key' },
    });
    assert.equal(whoRes.status, 200);
    const who = await whoRes.json();
    assert.equal(who.storage.usedBytes, 40);
    assert.equal(who.storage.quotaBytes, 60);
    assert.equal(who.storage.remainingBytes, 20);
    assert.equal(who.storage.itemCount, 1);

    const stRes = await ctx.request('/api/storage', {
      headers: { 'X-API-Key': 'alice_key' },
    });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.usedBytes, 40);
    assert.equal(st.quotaBytes, 60);
    assert.equal(st.remainingBytes, 20);
  });

  await t.test('2. Blocks new uploads exceeding quota with HTTP 507 while allowing duplicates', async () => {
    const tooBig = Buffer.alloc(25, 0x42);
    const failForm = new FormData();
    failForm.append('photo', new Blob([tooBig], { type: 'image/jpeg' }), 'OVER_QUOTA.JPG');
    const failRes = await ctx.request('/api/upload?apiKey=alice_key', {
      method: 'POST',
      body: failForm,
    });
    assert.equal(failRes.status, 507);
    const failBody = await failRes.json();
    assert.equal(failBody.success, false);
    assert.equal(failBody.canDelete, false);
    assert.ok(failBody.storage);

    // Duplicate of FIRST.JPG still succeeds without increasing used space
    const dupForm = new FormData();
    dupForm.append('photo', new Blob([Buffer.alloc(40, 0x41)], { type: 'image/jpeg' }), 'FIRST_DUP.JPG');
    const dupRes = await ctx.request('/api/upload?apiKey=alice_key', {
      method: 'POST',
      body: dupForm,
    });
    assert.equal(dupRes.status, 200);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.isDuplicate, true);
  });

  await t.test('3. DEFAULT_QUOTA_GB=5000 resolves to exact 5 TB (5e12 bytes) matching iOS .file display', async () => {
    const { getConfig } = require('../src/config/env');
    const cfg = getConfig({ defaultQuotaGb: 5000, userQuotas: 'tester:50' });
    assert.equal(cfg.defaultQuotaBytes, 5_000_000_000_000);
    assert.equal(cfg.userQuotaMap.get('tester'), 50_000_000_000);
  });
});

test('Google OAuth PKCE Login, Gateway Node Routing, and Cross-Node Session Verification', async (t) => {
  const sharedSecret = 'test-shared-hmac-secret-between-gateway-and-nodes-1234567890';
  const gatewayCtx = await startTestServer({
    publicUrl: 'https://gateway.photohub.test',
    googleClientId: 'google-client-id.apps.googleusercontent.com',
    googleClientSecret: 'google-client-secret-only-on-server',
    authSessionSecret: sharedSecret,
    defaultQuotaBytes: 1024 * 1024,
    storageNodes: 'node1=https://s1.photohub.test,node2=https://s2.photohub.test',
    userNodeMap: 'alice@gmail.com=node2',
    exchangeGoogleCodeForProfile: async ({ code }) => {
      assert.equal(code, 'mock_google_auth_code');
      return {
        sub: 'google-sub-alice-001',
        email: 'alice@gmail.com',
        name: 'Alice Photo',
      };
    },
  });
  t.after(() => gatewayCtx.cleanup());

  // Second pure storage node sharing ONLY AUTH_SESSION_SECRET (no Google OAuth keys needed on worker!)
  const node2Ctx = await startTestServer({
    requireAuth: true,
    authSessionSecret: sharedSecret,
    defaultQuotaBytes: 1024 * 1024,
  });
  t.after(() => node2Ctx.cleanup());

  await t.test('1. Public /api/auth/config advertises Google login without exposing secrets', async () => {
    const cfgRes = await gatewayCtx.request('/api/auth/config');
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.googleEnabled, true);
    assert.equal(cfg.hasStorageNodes, true);
    assert.equal(cfg.nodeCount, 2);
    assert.equal(JSON.stringify(cfg).includes('google-client-secret'), false);

    // Unauthenticated API requests must fail closed with 401 on both gateway and worker node
    const unauthGw = await gatewayCtx.request('/api/photos');
    assert.equal(unauthGw.status, 401);
    const unauthNode2 = await node2Ctx.request('/api/whoami');
    assert.equal(unauthNode2.status, 401);
  });

  await t.test('2. Full PKCE start -> Google callback -> exchange mints JWT routed to node2 & rejected on wrong verifier', async () => {
    const codeVerifier = 'pkce_verifier_secret_random_string_at_least_32_chars_long';
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier, 'utf8')
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    const startRes = await gatewayCtx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(codeChallenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
    );
    assert.equal(startRes.status, 302);
    const googleRedirect = new URL(startRes.headers.location);
    assert.equal(googleRedirect.hostname, 'accounts.google.com');
    assert.equal(
      googleRedirect.searchParams.get('redirect_uri'),
      'https://gateway.photohub.test/api/auth/google/callback'
    );
    const signedState = googleRedirect.searchParams.get('state');
    assert.ok(signedState);

    const cbRes = await gatewayCtx.request(
      `/api/auth/google/callback?code=mock_google_auth_code&state=${encodeURIComponent(signedState)}`
    );
    assert.equal(cbRes.status, 302);
    const appRedirect = new URL(cbRes.headers.location);
    assert.equal(appRedirect.protocol, 'photohub:');
    assert.equal(appRedirect.hostname, 'auth');
    const oneTimeCode = appRedirect.searchParams.get('code');
    assert.ok(oneTimeCode);

    // Wrong PKCE verifier is rejected (and single-use code is consumed)
    const badExRes = await gatewayCtx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: oneTimeCode,
        codeVerifier: 'wrong_verifier_string_32_chars_plus_000000000',
      }),
    });
    assert.equal(badExRes.status, 401);

    // Fresh OAuth start + callback -> valid PKCE exchange -> cross-node authentication on node2
    const startRes2 = await gatewayCtx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(codeChallenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
    );
    const state2 = new URL(startRes2.headers.location).searchParams.get('state');
    const cbRes2 = await gatewayCtx.request(
      `/api/auth/google/callback?code=mock_google_auth_code&state=${encodeURIComponent(state2)}`
    );
    const oneTimeCode2 = new URL(cbRes2.headers.location).searchParams.get('code');

    const exRes = await gatewayCtx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: oneTimeCode2, codeVerifier }),
    });
    assert.equal(exRes.status, 200);
    const session = await exRes.json();
    assert.equal(session.success, true);
    assert.equal(session.serverUrl, 'https://s2.photohub.test');
    assert.equal(session.nodeId, 'node2');
    assert.equal(session.user.email, 'alice@gmail.com');
    assert.ok(session.token);

    // Replay of the same one-time code must fail
    const replayRes = await gatewayCtx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: oneTimeCode2, codeVerifier }),
    });
    assert.equal(replayRes.status, 401);

    // Storage node 2 accepts gateway-minted Bearer JWT, auto-creates user's folder, & enforces quota
    const nodeWho = await (
      await node2Ctx.request('/api/whoami', {
        headers: { Authorization: `Bearer ${session.token}` },
      })
    ).json();
    assert.equal(nodeWho.success, true);
    assert.equal(nodeWho.email, 'alice@gmail.com');
    assert.ok(nodeWho.userFolder.startsWith('google_alice_'));
    assert.equal(nodeWho.storage.quotaBytes, 1024 * 1024);

    // Upload directly to node2 using Bearer JWT
    const upForm = new FormData();
    upForm.append('photo', new Blob([Buffer.from('google-node2-photo-bytes')], { type: 'image/jpeg' }), 'G_IMG.JPG');
    const upRes = await node2Ctx.request('/api/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
      body: upForm,
    });
    assert.equal(upRes.status, 200);
    const upBody = await upRes.json();
    assert.equal(upBody.userFolder, nodeWho.userFolder);
  });

  await t.test('3. USER_FOLDERS maps Google login to pre-existing root "/" or named folder on disk', async () => {
    const rootCtx = await startTestServer({
      publicUrl: 'https://photohub.test',
      googleClientId: 'cid',
      googleClientSecret: 'csec',
      authSessionSecret: sharedSecret,
      userFolders: 'owner@gmail.com=/,alice@gmail.com=legacy_alice',
      exchangeGoogleCodeForProfile: async ({ code }) =>
        code === 'owner_code'
          ? { sub: 'sub-owner', email: 'owner@gmail.com', name: 'Owner' }
          : { sub: 'sub-legacy-alice', email: 'alice@gmail.com', name: 'Alice' },
    });
    try {
      // Pre-existing photos placed directly inside HOST_STORAGE_DIR root & legacy_alice subfolder
      const rootPhotoDir = path.join(rootCtx.storageDir, '2025', '2025-11-10');
      const aliceLegacyDir = path.join(rootCtx.storageDir, 'legacy_alice', '2024', '2024-08-01');
      await fsp.mkdir(rootPhotoDir, { recursive: true });
      await fsp.mkdir(aliceLegacyDir, { recursive: true });
      await fsp.writeFile(path.join(rootPhotoDir, 'EXISTING_ROOT.JPG'), Buffer.from('root-existing-photo'));
      await fsp.writeFile(path.join(aliceLegacyDir, 'EXISTING_ALICE.JPG'), Buffer.from('alice-legacy-photo'));

      const codeVerifier = 'pkce_verifier_secret_random_string_at_least_32_chars_long';
      const challenge = crypto
        .createHash('sha256')
        .update(codeVerifier, 'utf8')
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');

      async function loginWith(code) {
        const start = await rootCtx.request(
          `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
        );
        const state = new URL(start.headers.location).searchParams.get('state');
        const cb = await rootCtx.request(
          `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
        );
        const oneTimeCode = new URL(cb.headers.location).searchParams.get('code');
        const ex = await rootCtx.request('/api/auth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: oneTimeCode, codeVerifier }),
        });
        return ex.json();
      }

      const ownerSession = await loginWith('owner_code');
      assert.equal(ownerSession.user.folderName, '');
      const ownerPhotos = await (
        await rootCtx.request('/api/photos?sync=1', {
          headers: { Authorization: `Bearer ${ownerSession.token}` },
        })
      ).json();
      assert.ok(ownerPhotos.photos.some((p) => p.originalName === 'EXISTING_ROOT.JPG'));

      const aliceSession = await loginWith('alice_code');
      assert.equal(aliceSession.user.folderName, 'legacy_alice');
      const alicePhotos = await (
        await rootCtx.request('/api/photos?sync=1', {
          headers: { Authorization: `Bearer ${aliceSession.token}` },
        })
      ).json();
      assert.deepEqual(
        alicePhotos.photos.map((p) => p.originalName),
        ['EXISTING_ALICE.JPG']
      );
    } finally {
      await rootCtx.cleanup();
    }
  });
});

test('Multi-device proxy dedupe (proxyHashes) & Restored Original protection', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.cleanup());

  const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  const masterBytes = Buffer.from('FAKE-MASTER-ORIGINAL-HEIC-BYTES-2026-001');
  const proxy1Bytes = Buffer.from('FAKE-PROXY-IPHONE-A-BYTES-001');
  const proxy2Bytes = Buffer.from('FAKE-PROXY-IPHONE-B-REENCODED-002');
  const masterHash = sha256(masterBytes);
  const proxy1Hash = sha256(proxy1Bytes);
  const proxy2Hash = sha256(proxy2Bytes);

  // 1. Upload original master from iPhone A
  const form = new FormData();
  form.append('expectedHash', masterHash);
  form.append('strictChecksum', 'true');
  form.append('photo', new Blob([masterBytes], { type: 'image/jpeg' }), 'IMG_4200.JPG');
  const upRes = await ctx.request('/api/upload', { method: 'POST', body: form });
  assert.equal(upRes.status, 200);

  // 2. Register proxy from iPhone A and a second proxy hash (e.g. iCloud re-encode) from iPhone B
  const reg1 = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash,
      proxyHash: proxy1Hash,
      previewBase64: proxy1Bytes.toString('base64'),
    }),
  });
  assert.equal(reg1.status, 200);

  const reg2 = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash,
      proxyHash: proxy2Hash,
    }),
  });
  assert.equal(reg2.status, 200);

  // Both proxy hashes remain mapped to the same master and cannot be re-proxied or deleted
  const checkBoth = await (
    await ctx.request('/api/check/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: [masterHash, proxy1Hash, proxy2Hash] }),
    })
  ).json();

  assert.equal(checkBoth.results[proxy1Hash].exists, true);
  assert.equal(checkBoth.results[proxy1Hash].isProxy, true);
  assert.equal(checkBoth.results[proxy1Hash].masterHash, masterHash);
  assert.equal(checkBoth.results[proxy1Hash].canReplaceWithProxy, false);
  assert.equal(checkBoth.results[proxy1Hash].canDelete, false);

  assert.equal(checkBoth.results[proxy2Hash].exists, true);
  assert.equal(checkBoth.results[proxy2Hash].isProxy, true);
  assert.equal(checkBoth.results[proxy2Hash].masterHash, masterHash);
  assert.equal(checkBoth.results[proxy2Hash].canReplaceWithProxy, false);

  // Uploading proxy1Bytes directly must NOT store a duplicate master file on server
  const dupForm = new FormData();
  dupForm.append('photo', new Blob([proxy1Bytes], { type: 'image/jpeg' }), 'PHOTOHUB_PROXY.jpg');
  const dupUpRes = await ctx.request('/api/upload', { method: 'POST', body: dupForm });
  assert.equal(dupUpRes.status, 200);
  const dupUpBody = await dupUpRes.json();
  assert.equal(dupUpBody.isProxy, true);
  assert.equal(dupUpBody.status, 'existing_proxy');
  assert.equal(dupUpBody.canReplaceWithProxy, false);

  const photosBefore = await (await ctx.request('/api/photos')).json();
  assert.equal(photosBefore.total, 1);

  // 3. Protect original (triggered when user taps Restore)
  const protRes = await ctx.request(`/api/photo/${masterHash}/protect-original`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepOriginalOnDevice: true }),
  });
  assert.equal(protRes.status, 200);
  const protBody = await protRes.json();
  assert.equal(protBody.keepOriginalOnDevice, true);
  assert.equal(protBody.photo.keepOriginalOnDevice, true);

  // Check endpoint & GET /api/photos reflect protection across all devices
  const checkProtected = await (await ctx.request(`/api/check/${masterHash}`)).json();
  assert.equal(checkProtected.isMaster, true);
  assert.equal(checkProtected.isProtectedOriginal, true);
  assert.equal(checkProtected.keepOriginalOnDevice, true);
  assert.equal(checkProtected.canReplaceWithProxy, false);
  assert.equal(checkProtected.canDelete, false);

  const listProtected = await (await ctx.request('/api/photos')).json();
  assert.equal(listProtected.photos[0].keepOriginalOnDevice, true);

  // 4. Clearing protection restores ability to compress/proxy again if user unlocks manually
  const unlockRes = await ctx.request(`/api/photo/${masterHash}/protect-original`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepOriginalOnDevice: false }),
  });
  assert.equal(unlockRes.status, 200);
  const checkUnlocked = await (await ctx.request(`/api/check/${masterHash}`)).json();
  assert.equal(checkUnlocked.isProtectedOriginal, false);
  assert.equal(checkUnlocked.canReplaceWithProxy, true);
  assert.equal(checkUnlocked.canDelete, true);
});

test('Server Capacity Gate blocks new sign-ins when full while existing users & Admin Dashboard work', async (t) => {
  let activeProfile = {
    sub: 'sub-alice-cap-001',
    email: 'alice@gmail.com',
    name: 'Alice Existing',
  };

  const ctx = await startTestServer({
    publicUrl: 'https://cap.photohub.test',
    googleClientId: 'cap-client-id',
    googleClientSecret: 'cap-client-secret',
    authSessionSecret: 'cap-session-secret-0123456789abcdef',
    defaultQuotaGb: 0.00006, // 60,000 bytes per user
    serverCapacityGb: 0.0001, // 100,000 bytes server pool (room for 1 user @ 60 KB, not 2 @ 120 KB)
    adminKey: 'super_admin_secret_key',
    exchangeGoogleCodeForProfile: async () => activeProfile,
  });
  t.after(() => ctx.cleanup());

  async function runOAuthLogin() {
    const codeVerifier = 'cap_pkce_verifier_secret_string_at_least_32_chars';
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier, 'utf8')
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    const startRes = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(codeChallenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
    );
    const state = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await ctx.request(
      `/api/auth/google/callback?code=mock_code&state=${encodeURIComponent(state)}`
    );
    const redirectUrl = new URL(cbRes.headers.location);
    return { redirectUrl, codeVerifier };
  }

  // 1. User 1 (alice@gmail.com) fits inside the 100 KB assigned pool -> login succeeds
  const login1 = await runOAuthLogin();
  const code1 = login1.redirectUrl.searchParams.get('code');
  assert.ok(code1);
  const ex1 = await (
    await ctx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code1, codeVerifier: login1.codeVerifier }),
    })
  ).json();
  assert.equal(ex1.success, true);

  // Alice uploads a 40-byte photo -> initializes her folder cleanly
  const sampleBuf = Buffer.alloc(40, 0x55);
  const upForm = new FormData();
  upForm.append('photo', new Blob([sampleBuf], { type: 'image/jpeg' }), 'ALICE_CAP.JPG');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ex1.token}` },
    body: upForm,
  });
  assert.equal(upRes.status, 200);

  // 2. Brand-new user people1@gmail.com exceeds 100 KB pool -> sign-in is rejected & NO folder is created
  activeProfile = {
    sub: 'sub-people1-cap-002',
    email: 'people1@gmail.com',
    name: 'People One',
  };
  const login2 = await runOAuthLogin();
  assert.equal(login2.redirectUrl.searchParams.get('code'), null);
  assert.match(String(login2.redirectUrl.searchParams.get('error') || ''), /full/i);

  const diskDirs = await fsp.readdir(ctx.storageDir);
  assert.equal(diskDirs.some((d) => d.startsWith('google_people1_')), false);

  // 3. Existing user alice@gmail.com can STILL sign in anytime even though server pool cannot admit new users
  activeProfile = {
    sub: 'sub-alice-cap-001',
    email: 'alice@gmail.com',
    name: 'Alice Existing',
  };
  const loginAliceAgain = await runOAuthLogin();
  assert.ok(loginAliceAgain.redirectUrl.searchParams.get('code'));
  assert.equal(loginAliceAgain.redirectUrl.searchParams.get('error'), null);

  // 4. Admin Dashboard HTML + Admin Overview API (stealth 404 when unauth; 200 with ADMIN_KEY)
  const unauthAdminPage = await ctx.request('/admin');
  assert.equal(unauthAdminPage.status, 404);

  const adminPageRes = await ctx.request('/admin', {
    headers: { 'X-Admin-Key': 'super_admin_secret_key' },
  });
  assert.equal(adminPageRes.status, 200);
  assert.match(adminPageRes.buffer.toString('utf8'), /photoHub Admin Console/);

  const unauthAdmin = await ctx.request('/api/admin/overview');
  assert.equal(unauthAdmin.status, 404);

  const overviewRes = await ctx.request('/api/admin/overview', {
    headers: { 'X-Admin-Key': 'super_admin_secret_key' },
  });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.success, true);
  assert.equal(overview.capacity.isFullForNewUsers, true);
  assert.equal(overview.capacity.totalItems, 1);
  assert.equal(overview.capacity.totalUsedBytes, 40);

  const aliceRow = overview.capacity.users.find((u) => u.email === 'alice@gmail.com');
  assert.ok(aliceRow);
  assert.equal(aliceRow.itemCount, 1);
  assert.equal(aliceRow.usedBytes, 40);
  assert.equal(aliceRow.quotaBytes, 60_000);

  // 5. Admin live quota override updates Alice's quota immediately in /api/whoami
  const quotaRes = await ctx.request('/api/admin/user-quota', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': 'super_admin_secret_key',
    },
    body: JSON.stringify({ email: 'alice@gmail.com', quotaGb: 0.00008 }),
  });
  assert.equal(quotaRes.status, 200);

  const whoUpdated = await (
    await ctx.request('/api/whoami', {
      headers: { Authorization: `Bearer ${ex1.token}` },
    })
  ).json();
  assert.equal(whoUpdated.storage.quotaBytes, 80_000);
});

test('Admin refresh and rescan do not create phantom root user slot in multi-user or Google mode', async (t) => {
  const ctx = await startTestServer({
    publicUrl: 'https://noroot.photohub.test',
    googleClientId: 'noroot-client-id',
    googleClientSecret: 'noroot-client-secret',
    authSessionSecret: 'noroot-session-secret-0123456789abcdef',
    userKeys: 'mingchun:mingchun,leeping:leeping',
    defaultQuotaGb: 0.00005, // 50,000 bytes per user
    serverCapacityGb: 0.00012, // 120,000 bytes pool: room for mingchun + leeping (100 KB), NOT +1 phantom root (150 KB)
    adminKey: 'noroot_admin_secret',
    scanStorageOnStartup: true,
    exchangeGoogleCodeForProfile: async () => ({
      sub: 'sub-bob-noroot',
      email: 'bob@gmail.com',
      name: 'Bob',
    }),
  });
  t.after(() => ctx.cleanup());

  // Upload one photo to mingchun and put an untracked photo inside leeping & an orphaned google_* folder
  const mingBuf = Buffer.alloc(120, 0x33);
  const mingForm = new FormData();
  mingForm.append('photo', new Blob([mingBuf], { type: 'image/jpeg' }), 'MING_01.JPG');
  const upMing = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { 'X-Api-Key': 'mingchun' },
    body: mingForm,
  });
  assert.equal(upMing.status, 200);

  const orphanGoogleDir = path.join(ctx.storageDir, 'google_orphan_deadbeef', '2026', '01');
  await fsp.mkdir(orphanGoogleDir, { recursive: true });
  await fsp.writeFile(path.join(orphanGoogleDir, 'ORPHAN.JPG'), Buffer.alloc(200, 0x44));

  // Trigger a full Rescan Storage Disks then load Overview twice (simulating Admin "Rescan" + "Refresh")
  const rescanRes = await ctx.request('/api/admin/rescan', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': 'noroot_admin_secret',
    },
    body: JSON.stringify({}),
  });
  assert.equal(rescanRes.status, 200);
  const rescanBody = await rescanRes.json();
  assert.equal(rescanBody.rescanned.includes('/'), false);

  const ov1 = await (
    await ctx.request('/api/admin/overview', {
      headers: { 'X-Admin-Key': 'noroot_admin_secret' },
    })
  ).json();
  const ov2 = await (
    await ctx.request('/api/admin/overview', {
      headers: { 'X-Admin-Key': 'noroot_admin_secret' },
    })
  ).json();

  for (const ov of [ov1, ov2]) {
    assert.equal(ov.success, true);
    assert.equal(ov.capacity.users.some((u) => u.id === 'root' || u.folderKey === '__ROOT__'), false);
    assert.equal(ov.capacity.registeredUserCount, 2);
    assert.equal(ov.capacity.totalItems, 1);
    assert.equal(ov.capacity.totalUsedBytes, 120);
    assert.equal(ov.capacity.totalAllocatedQuotaBytes, 100_000);
    assert.equal(ov.capacity.isFullForNewUsers, true); // 100 KB + 50 KB > 120 KB
  }

  // Also test Google-only mode (`userKeyMap` empty, `API_KEY` empty) with background startup scan enabled:
  // even after rescan & refresh, root must never appear or occupy a quota slot.
  const ctxGoogleOnly = await startTestServer({
    publicUrl: 'https://gonly.photohub.test',
    googleClientId: 'gonly-client-id',
    googleClientSecret: 'gonly-client-secret',
    authSessionSecret: 'gonly-session-secret-0123456789abcdef',
    defaultQuotaGb: 0.00005,
    serverCapacityGb: 0.00008, // room for 1 user (Alice 50 KB), blocked if phantom root added (100 KB > 80 KB)
    adminKey: 'gonly_admin_secret',
    scanStorageOnStartup: true,
    exchangeGoogleCodeForProfile: async () => ({
      sub: 'sub-alice-gonly',
      email: 'alice@gmail.com',
      name: 'Alice Only',
    }),
  });
  t.after(() => ctxGoogleOnly.cleanup());

  const verifier = 'gonly_pkce_verifier_secret_string_at_least_32_chars';
  const challenge = crypto
    .createHash('sha256')
    .update(verifier, 'utf8')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  const startR = await ctxGoogleOnly.request(
    `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
  );
  const st = new URL(startR.headers.location).searchParams.get('state');
  const cbR = await ctxGoogleOnly.request(
    `/api/auth/google/callback?code=mock&state=${encodeURIComponent(st)}`
  );
  const authCode = new URL(cbR.headers.location).searchParams.get('code');
  const exR = await (
    await ctxGoogleOnly.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: authCode, codeVerifier: verifier }),
    })
  ).json();

  const aliceForm = new FormData();
  aliceForm.append('photo', new Blob([Buffer.alloc(75, 0x22)], { type: 'image/jpeg' }), 'ALICE_GO.JPG');
  const upAlice = await ctxGoogleOnly.request('/api/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${exR.token}` },
    body: aliceForm,
  });
  assert.equal(upAlice.status, 200);

  // Even if an old polluted data/hash-index.json existed referencing Alice's folder, overview + rescan stay clean
  await ctxGoogleOnly.request('/api/admin/rescan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'gonly_admin_secret' },
    body: JSON.stringify({}),
  });

  const gOverview = await (
    await ctxGoogleOnly.request('/api/admin/overview', {
      headers: { 'X-Admin-Key': 'gonly_admin_secret' },
    })
  ).json();
  assert.equal(gOverview.capacity.users.length, 1);
  assert.equal(gOverview.capacity.users[0].email, 'alice@gmail.com');
  assert.equal(gOverview.capacity.registeredUserCount, 1);
  assert.equal(gOverview.capacity.totalItems, 1);
  assert.equal(gOverview.capacity.totalUsedBytes, 75);
  assert.equal(gOverview.capacity.totalAllocatedQuotaBytes, 50_000);

  // Also test self-healing when an older server run already left polluted user-folder entries
  // inside data/hash-index.json and API_KEY is enabled alongside USER_KEYS.
  const preRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-prepolluted-'));
  const preStorage = path.join(preRoot, 'uploads');
  const preData = path.join(preRoot, 'data');
  await fsp.mkdir(path.join(preStorage, 'mingchun', '2026', '01'), { recursive: true });
  await fsp.mkdir(preData, { recursive: true });
  const fakePhotoBuf = Buffer.alloc(90, 0x77);
  const fakePhotoHash = crypto.createHash('sha256').update(fakePhotoBuf).digest('hex');
  await fsp.writeFile(
    path.join(preStorage, 'mingchun', '2026', '01', 'POLLUTED.JPG'),
    fakePhotoBuf
  );
  await fsp.writeFile(
    path.join(preData, 'hash-index.json'),
    JSON.stringify({
      [fakePhotoHash]: {
        hash: fakePhotoHash,
        relativePath: 'mingchun/2026/01/POLLUTED.JPG',
        originalName: 'POLLUTED.JPG',
        size: 90,
      },
    })
  );

  const ctxPolluted = await startTestServer({
    storageDir: preStorage,
    dataDir: preData,
    apiKey: 'shared_root_secret',
    userKeys: 'mingchun:mingchun',
    adminKey: 'heal_admin_secret',
    scanStorageOnStartup: true,
  });
  t.after(async () => {
    await ctxPolluted.cleanup();
    await fsp.rm(preRoot, { recursive: true, force: true });
  });

  await ctxPolluted.request('/api/admin/rescan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'heal_admin_secret' },
    body: JSON.stringify({}),
  });
  const healedOv = await (
    await ctxPolluted.request('/api/admin/overview', {
      headers: { 'X-Admin-Key': 'heal_admin_secret' },
    })
  ).json();

  const rootRow = healedOv.capacity.users.find((u) => u.id === 'root');
  const mingRow = healedOv.capacity.users.find((u) => u.folderName === 'mingchun');
  assert.ok(rootRow);
  assert.equal(rootRow.itemCount, 0);
  assert.equal(rootRow.usedBytes, 0);
  assert.ok(mingRow);
  assert.equal(mingRow.itemCount, 1);
  assert.equal(mingRow.usedBytes, 90);
  assert.equal(healedOv.capacity.totalItems, 1);
  assert.equal(healedOv.capacity.totalUsedBytes, 90);
});

test('Server-side single and batch photo deletion removes files, proxies, and quota usage while enforcing isolation', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_key:alice,bob_key:bob',
    adminKey: 'del_admin_secret',
  });
  t.after(() => ctx.cleanup());

  const uploadSample = async (apiKey, name, bytes, dateStr) => {
    const form = new FormData();
    form.append('photo', new Blob([bytes], { type: 'image/jpeg' }), name);
    form.append('createdAt', dateStr);
    const res = await ctx.request('/api/upload', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: form,
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  const a1Bytes = Buffer.from('alice-photo-1-master-payload-bytes');
  const a2Bytes = Buffer.from('alice-photo-2-master-payload-bytes');
  const b1Bytes = Buffer.from('bob-photo-1-master-payload-bytes');

  const upA1 = await uploadSample('alice_key', 'A1.JPG', a1Bytes, '2026-10-10T10:00:00Z');
  const upA2 = await uploadSample('alice_key', 'A2.JPG', a2Bytes, '2026-10-11T10:00:00Z');
  const upB1 = await uploadSample('bob_key', 'B1.JPG', b1Bytes, '2026-10-12T10:00:00Z');

  // Register a proxy + preview + video proxy for A1 so we verify proxy cleanup too
  const regA1 = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({
      masterHash: upA1.hash,
      proxyHash: crypto.createHash('sha256').update('proxy-a1').digest('hex'),
      proxyBase64: Buffer.from('tiny-jpeg-preview-a1').toString('base64'),
      videoProxyBase64: Buffer.from('tiny-mp4-proxy-a1').toString('base64'),
    }),
  });
  assert.equal(regA1.status, 200);

  const a1MasterPath = path.join(ctx.storageDir, 'alice', upA1.savedPath);
  const a1ProxyPath = path.join(ctx.storageDir, 'alice', '.proxies', `${upA1.hash}.jpg`);
  const a1VideoProxyPath = path.join(ctx.storageDir, 'alice', '.proxies', `${upA1.hash}.mp4`);
  assert.ok(await fsp.stat(a1MasterPath));
  assert.ok(await fsp.stat(a1ProxyPath));
  assert.ok(await fsp.stat(a1VideoProxyPath));

  // Cross-user isolation: Bob cannot delete Alice's photo
  const bobDeleteAlice = await ctx.request(`/api/photo/${upA1.hash}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'bob_key' },
  });
  assert.equal(bobDeleteAlice.status, 404);
  assert.ok(await fsp.stat(a1MasterPath));

  // Alice deletes A1 via single DELETE /api/photo/:hash
  const delA1 = await ctx.request(`/api/photo/${upA1.hash}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'alice_key' },
  });
  assert.equal(delA1.status, 200);
  const delA1Body = await delA1.json();
  assert.equal(delA1Body.success, true);
  assert.deepEqual(delA1Body.deleted, [upA1.hash]);
  assert.ok(delA1Body.freedBytes >= a1Bytes.length);

  await assert.rejects(() => fsp.stat(a1MasterPath));
  await assert.rejects(() => fsp.stat(a1ProxyPath));
  await assert.rejects(() => fsp.stat(a1VideoProxyPath));

  // Deleting again returns 404; check hash now reports missing
  const delA1Again = await ctx.request(`/api/photo/${upA1.hash}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'alice_key' },
  });
  assert.equal(delA1Again.status, 404);

  const chkA1 = await (
    await ctx.request(`/api/check/${upA1.hash}`, {
      headers: { 'X-API-Key': 'alice_key' },
    })
  ).json();
  assert.equal(chkA1.exists, false);

  // Batch delete removes A2 + ignores missing/other-user hashes safely
  const batchDel = await ctx.request('/api/photos/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({
      hashes: [upA2.hash, upB1.hash, '0'.repeat(64)],
    }),
  });
  assert.equal(batchDel.status, 200);
  const batchBody = await batchDel.json();
  assert.equal(batchBody.success, true);
  assert.deepEqual(batchBody.deleted, [upA2.hash]);
  assert.equal(batchBody.deletedCount, 1);
  assert.equal(batchBody.missing.length, 2);
  assert.equal(batchBody.storage.itemCount, 0);
  assert.equal(batchBody.storage.usedBytes, 0);

  // Alice gallery is now empty, Bob's B1 is untouched
  const aliceList = await (
    await ctx.request('/api/photos', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(aliceList.total, 0);

  const bobList = await (
    await ctx.request('/api/photos', { headers: { 'X-API-Key': 'bob_key' } })
  ).json();
  assert.equal(bobList.total, 1);
  assert.equal(bobList.photos[0].hash, upB1.hash);
});

test('Gateway stays HTTPS while storage nodes support explicit http:// and scheme-less HTTP defaults', async (t) => {
  const sharedSecret = 'http-storage-node-shared-secret-1234567890abcdef';
  const gwCtx = await startTestServer({
    publicUrl: 'https://photohub.mingchun.us.ci',
    googleClientId: 'google-client-id.apps.googleusercontent.com',
    googleClientSecret: 'google-client-secret',
    authSessionSecret: sharedSecret,
    storageNodes: 'node1=https://photohub.mingchun.us.ci,node2=http://192.168.1.50:3000,node3=100.64.0.12:3000',
    userNodeMap: 'lan@gmail.com=node2,tailscale@gmail.com=node3,custom@gmail.com=192.168.1.99:3000',
    exchangeGoogleCodeForProfile: async ({ code }) => ({
      sub: `sub-${code}`,
      email: `${code}@gmail.com`,
      name: code,
    }),
  });
  t.after(() => gwCtx.cleanup());

  const loginAs = async (name) => {
    const verifier = `verifier_${name}_0123456789abcdefghijklmnopqrstuvwxyz`;
    const challenge = crypto
      .createHash('sha256')
      .update(verifier, 'utf8')
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    const startRes = await gwCtx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
    );
    const signedState = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await gwCtx.request(
      `/api/auth/google/callback?code=${encodeURIComponent(name)}&state=${encodeURIComponent(signedState)}`
    );
    const code = new URL(cbRes.headers.location).searchParams.get('code');
    const exRes = await gwCtx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return exRes.json();
  };

  const lanSession = await loginAs('lan');
  assert.equal(lanSession.nodeId, 'node2');
  assert.equal(lanSession.serverUrl, 'http://192.168.1.50:3000');

  const tsSession = await loginAs('tailscale');
  assert.equal(tsSession.nodeId, 'node3');
  assert.equal(tsSession.serverUrl, 'http://100.64.0.12:3000');

  const customSession = await loginAs('custom');
  assert.equal(customSession.nodeId, 'custom');
  assert.equal(customSession.serverUrl, 'http://192.168.1.99:3000');

  // Verify /api/auth/resolve also returns http:// node2 URL while gateway stays HTTPS
  const resolveRes = await gwCtx.request('/api/auth/resolve', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lanSession.token}` },
  });
  assert.equal(resolveRes.status, 200);
  const resolved = await resolveRes.json();
  assert.equal(resolved.nodeId, 'node2');
  assert.equal(resolved.serverUrl, 'http://192.168.1.50:3000');
});

test('Ordered node allocation prefers node1 and spills new users to node2 when node1 is full', async (t) => {
  const sharedSecret = 'ordered-failover-shared-secret-0123456789abcdef';

  async function startTcpNode(extraOverrides = {}) {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-tcp-node-'));
    const storageDir = path.join(tmpRoot, 'uploads');
    const dataDir = path.join(tmpRoot, 'data');
    const app = await createApp({
      port: 0,
      storageDir,
      dataDir,
      apiKey: '',
      userKeys: '',
      userNodeMap: '',
      userFolders: '',
      userQuotas: '',
      defaultQuotaGb: 0,
      serverCapacityGb: 0,
      minFreeDiskGb: 0,
      maxUsers: 0,
      requireAuth: true,
      authSessionSecret: sharedSecret,
      ...extraOverrides,
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    return {
      app,
      baseUrl,
      storageDir,
      dataDir,
      async cleanup() {
        if (typeof app.locals.flushAllIndexes === 'function') {
          await app.locals.flushAllIndexes({ close: true });
        }
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(tmpRoot, { recursive: true, force: true });
      },
    };
  }

  // Start node2 first so we know its live HTTP port
  const node2 = await startTcpNode({
    nodeId: 'node2',
    googleClientId: '',
    googleClientSecret: '',
    maxUsers: 1,
    adminKey: 'node2_admin_key',
  });
  t.after(() => node2.cleanup());

  let activeProfile = {
    sub: 'sub-order-1',
    email: 'u1@gmail.com',
    name: 'User One',
  };

  // Start gateway + node1 with maxUsers=1 so User 2 spills cleanly to node2
  const gwTmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-tcp-gw-'));
  const gwStorageDir = path.join(gwTmpRoot, 'uploads');
  const gwDataDir = path.join(gwTmpRoot, 'data');

  let gwPort = 0;
  // Allocate a free ephemeral port cleanly or bind first and set publicUrl via NODE_ID=node1
  const gwApp = await createApp({
    port: 0,
    nodeId: 'node1',
    storageDir: gwStorageDir,
    dataDir: gwDataDir,
    apiKey: '',
    userKeys: '',
    userNodeMap: '',
    userFolders: '',
    userQuotas: '',
    defaultQuotaGb: 0,
    serverCapacityGb: 0,
    minFreeDiskGb: 0,
    maxUsers: 1,
    requireAuth: true,
    googleClientId: 'ordered-google-client-id',
    googleClientSecret: 'ordered-google-client-secret',
    authSessionSecret: sharedSecret,
    adminKey: 'gw_admin_key',
    nodeAllocationMode: 'ordered',
    storageNodes: `node1=http://127.0.0.1:1,node2=${node2.baseUrl}`,
    exchangeGoogleCodeForProfile: async () => activeProfile,
  });
  const gwServer = await new Promise((resolve) => {
    const s = gwApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  gwPort = gwServer.address().port;
  const gwBaseUrl = `http://127.0.0.1:${gwPort}`;
  // Point gateway config's node1 URL & publicUrl to its real listening address cleanly
  gwApp.locals.config.publicUrl = gwBaseUrl;
  gwApp.locals.config.storageNodes[0].url = gwBaseUrl;

  t.after(async () => {
    if (typeof gwApp.locals.flushAllIndexes === 'function') {
      await gwApp.locals.flushAllIndexes({ close: true });
    }
    await new Promise((resolve) => gwServer.close(resolve));
    await fsp.rm(gwTmpRoot, { recursive: true, force: true });
  });

  async function oauthSignInViaGateway(profile) {
    activeProfile = profile;
    const verifier = `ordered_verifier_${profile.sub}_0123456789abcdefghijklmnopqrstuvwxyz`;
    const challenge = crypto
      .createHash('sha256')
      .update(verifier, 'utf8')
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    const startRes = await fetch(
      `${gwBaseUrl}/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
      { redirect: 'manual' }
    );
    assert.equal(startRes.status, 302);
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');

    const cbRes = await fetch(
      `${gwBaseUrl}/api/auth/google/callback?code=mock&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    assert.equal(cbRes.status, 302);
    const appRedirect = new URL(cbRes.headers.get('location'));
    const errorParam = appRedirect.searchParams.get('error');
    const code = appRedirect.searchParams.get('code');
    if (errorParam || !code) {
      return { error: errorParam, session: null };
    }

    const exRes = await fetch(`${gwBaseUrl}/api/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return { error: null, session: await exRes.json() };
  }

  // Unauthenticated capacity endpoint must reject cleanly with 401
  const unauthNodeCap = await fetch(`${node2.baseUrl}/api/node/capacity`);
  assert.equal(unauthNodeCap.status, 401);

  // 1. User 1 (unmapped) lands on preferred node1 first
  const res1 = await oauthSignInViaGateway({
    sub: 'sub-order-1',
    email: 'u1@gmail.com',
    name: 'User One',
  });
  assert.equal(res1.error, null);
  assert.equal(res1.session.nodeId, 'node1');
  assert.equal(res1.session.serverUrl, gwBaseUrl);

  // 2. node1 is now at maxUsers=1 -> User 2 automatically spills to node2
  const res2 = await oauthSignInViaGateway({
    sub: 'sub-order-2',
    email: 'u2@gmail.com',
    name: 'User Two',
  });
  assert.equal(res2.error, null);
  assert.equal(res2.session.nodeId, 'node2');
  assert.equal(res2.session.serverUrl, node2.baseUrl);

  // User 2 can upload directly to node2 using Gateway JWT
  const upForm = new FormData();
  upForm.append('photo', new Blob([Buffer.from('ordered-spillover-node2-bytes')], { type: 'image/jpeg' }), 'SPILL2.JPG');
  const upNode2Res = await fetch(`${node2.baseUrl}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${res2.session.token}` },
    body: upForm,
  });
  assert.equal(upNode2Res.status, 200);

  // Web gallery same-origin Gateway proxy (`/api/web-node/*`) works for BOTH local node1 and remote node2!
  assert.equal(res1.session.isLocalNode, true);
  assert.equal(res2.session.isLocalNode, false);

  const webWhoNode1 = await fetch(`${gwBaseUrl}/api/web-node/whoami`, {
    headers: { Authorization: `Bearer ${res1.session.token}` },
  });
  assert.equal(webWhoNode1.status, 200);
  const webWhoNode1Json = await webWhoNode1.json();
  assert.equal(webWhoNode1Json.email, 'u1@gmail.com');

  const webWhoNode2 = await fetch(`${gwBaseUrl}/api/web-node/whoami`, {
    headers: { Authorization: `Bearer ${res2.session.token}` },
  });
  assert.equal(webWhoNode2.status, 200);
  const webWhoNode2Json = await webWhoNode2.json();
  assert.equal(webWhoNode2Json.email, 'u2@gmail.com');

  const webPhotosNode2 = await fetch(`${gwBaseUrl}/api/web-node/photos`, {
    headers: { Authorization: `Bearer ${res2.session.token}` },
  });
  assert.equal(webPhotosNode2.status, 200);
  const webPhotosNode2Json = await webPhotosNode2.json();
  assert.equal(webPhotosNode2Json.photos.length, 1);
  assert.equal(webPhotosNode2Json.photos[0].originalName, 'SPILL2.JPG');

  // Streaming original download via `/api/web-node/photo/:hash?apiKey=<jwt>` (as used by browser <video> / download)
  const webFileNode2 = await fetch(
    `${gwBaseUrl}/api/web-node/photo/${encodeURIComponent(webPhotosNode2Json.photos[0].hash)}?apiKey=${encodeURIComponent(res2.session.token)}`
  );
  assert.equal(webFileNode2.status, 200);
  assert.equal(await webFileNode2.text(), 'ordered-spillover-node2-bytes');

  // Invisible webpage drag-and-drop streaming upload via `/api/web-node/upload` -> remote HTTP node2 & `/api/web-node/check/:hash`
  const droppedBytes = Buffer.from('web-drag-drop-photo-bytes-to-node2');
  const droppedSha = crypto.createHash('sha256').update(droppedBytes).digest('hex');
  const webUpNode2 = await fetch(`${gwBaseUrl}/api/web-node/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${res2.session.token}`,
      'Content-Type': 'image/jpeg',
      'X-File-Name': encodeURIComponent('WEB_DROP_NODE2.JPG'),
      'X-File-Sha256': droppedSha,
      'X-Created-At': '2026-11-27T10:00:00.000Z',
    },
    body: droppedBytes,
  });
  assert.equal(webUpNode2.status, 200);
  const webUpNode2Json = await webUpNode2.json();
  assert.equal(webUpNode2Json.success, true);
  assert.equal(webUpNode2Json.hash, droppedSha);

  const webCheckNode2 = await fetch(`${gwBaseUrl}/api/web-node/check/${droppedSha}`, {
    headers: { Authorization: `Bearer ${res2.session.token}` },
  });
  assert.equal(webCheckNode2.status, 200);
  const webCheckNode2Json = await webCheckNode2.json();
  assert.equal(webCheckNode2Json.exists, true);
  assert.equal(webCheckNode2Json.isMaster, true);

  // 3. User 3 exceeds both node1 (1/1) and node2 (1/1) -> signup blocked with clear reason
  const res3 = await oauthSignInViaGateway({
    sub: 'sub-order-3',
    email: 'u3@gmail.com',
    name: 'User Three',
  });
  assert.equal(res3.session, null);
  assert.match(String(res3.error || ''), /node1.*node2/i);

  // 4. Existing User 1 and User 2 still sign in and stay pinned to node1 and node2 respectively
  const res1Again = await oauthSignInViaGateway({
    sub: 'sub-order-1',
    email: 'u1@gmail.com',
    name: 'User One',
  });
  assert.equal(res1Again.error, null);
  assert.equal(res1Again.session.nodeId, 'node1');

  const res2Again = await oauthSignInViaGateway({
    sub: 'sub-order-2',
    email: 'u2@gmail.com',
    name: 'User Two',
  });
  assert.equal(res2Again.error, null);
  assert.equal(res2Again.session.nodeId, 'node2');

  // 5. Admin overview reports node telemetry cleanly
  const overviewRes = await fetch(`${gwBaseUrl}/api/admin/overview`, {
    headers: { 'X-Admin-Key': 'gw_admin_key' },
  });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.server.nodeAllocationMode, 'ordered');
  assert.equal(overview.nodes.length, 2);
  assert.equal(overview.nodes[0].id, 'node1');
  assert.equal(overview.nodes[0].isFullForNewUsers, true);
  assert.equal(overview.nodes[1].id, 'node2');
  assert.equal(overview.nodes[1].isFullForNewUsers, true);
});

test('Streaming raw upload handles duplicate check, strict checksum rejection, and leaves no stray temp files', async () => {
  const ctx = await startTestServer();
  try {
    const rawVideo = Buffer.alloc(512 * 1024, 0x7a); // 512 KB raw binary video payload
    const sha = crypto.createHash('sha256').update(rawVideo).digest('hex');

    // 1. Mismatched strict checksum fails with 422 & cleans up staging file
    const badRes = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'video/mp4',
        'X-File-Name': 'STREAM_BAD.MP4',
        'X-File-Sha256': '0'.repeat(64),
        'X-Verify-Checksum': 'strict',
      },
      body: rawVideo,
    });
    assert.equal(badRes.status, 422);
    const badJson = await badRes.json();
    assert.equal(badJson.canDelete, false);

    // 2. Valid streaming upload stores & SHA-256 verifies
    const okRes = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'video/mp4',
        'X-File-Name': 'STREAM_OK.MP4',
        'X-Photo-Date': '2026-11-24',
        'X-File-Sha256': sha,
        'X-Verify-Checksum': 'strict',
      },
      body: rawVideo,
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.status, 'stored_verified');
    assert.equal(okJson.checksumVerified, true);
    assert.equal(okJson.canDelete, true);

    // 3. Re-uploading identical binary returns duplicate_verified & leaves no leftover .tmp files in storageDir
    const dupRes = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'video/mp4',
        'X-File-Name': 'STREAM_DUP.MP4',
        'X-File-Sha256': sha,
        'X-Verify-Checksum': 'strict',
      },
      body: rawVideo,
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.status, 'duplicate_verified');

    const rootEntries = await fsp.readdir(ctx.storageDir);
    assert.equal(rootEntries.some((n) => n.includes('.tmp')), false);
  } finally {
    await ctx.cleanup();
  }
});

test('GET /api/photos returns ETag, serves 304 Not Modified when unchanged, and invalidates after mutation', async () => {
  const ctx = await startTestServer();
  try {
    const first = await ctx.request('/api/photos?limit=50&offset=0');
    assert.equal(first.status, 200);
    const etag1 = first.headers.etag;
    assert.ok(etag1 && etag1.startsWith('W/"v'), `Expected weak ETag, got ${etag1}`);

    const notModified = await ctx.request('/api/photos?limit=50&offset=0', {
      headers: { 'If-None-Match': etag1 },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.buffer.length, 0);

    // Upload a new photo and confirm ETag changes and 200 is returned with updated total
    const payload = Buffer.from('etag-invalidation-test-photo-bytes');
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const up = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-File-Name': 'ETAG_1.JPG',
        'X-File-Sha256': sha,
      },
      body: payload,
    });
    assert.equal(up.status, 200);

    const second = await ctx.request('/api/photos?limit=50&offset=0', {
      headers: { 'If-None-Match': etag1 },
    });
    assert.equal(second.status, 200);
    const etag2 = second.headers.etag;
    assert.notEqual(etag2, etag1);
    const body2 = await second.json();
    assert.equal(body2.total, 1);

    // Confirm index is persisted cleanly on disk (SQLite WAL by default, or compact JSON when opted out)
    if (ctx.app.locals.hashIndex.storageEngine === 'sqlite') {
      const stat = await fsp.stat(path.join(ctx.dataDir, 'hash-index.sqlite'));
      assert.ok(stat.size > 0);
    } else {
      const rawIndex = await fsp.readFile(path.join(ctx.dataDir, 'hash-index.json'), 'utf8');
      assert.equal(rawIndex.includes('\n  '), false);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('Web frontend assets serve cleanly and Google PKCE allows same-origin web callback while blocking open redirects', async () => {
  const ctx = await startTestServer({
    googleClientId: 'web-test-client-id',
    googleClientSecret: 'web-test-secret',
    publicUrl: 'https://photohub.example.com',
    exchangeGoogleCodeForProfile: async () => ({
      sub: 'web-google-sub-1',
      email: 'webuser@example.com',
      name: 'Sunny Web',
    }),
  });
  try {
    const home = await ctx.request('/');
    assert.equal(home.status, 200);
    assert.ok(home.buffer.toString('utf8').includes('id="splashLoader"'));

    const css = await ctx.request('/web/styles.css');
    assert.equal(css.status, 200);
    assert.ok(String(css.headers['content-type'] || '').includes('text/css'));
    const cssText = css.buffer.toString('utf8');
    const modalZMatch = cssText.match(/\.modal-backdrop\s*\{[^}]*z-index:\s*(\d+)/);
    const lightboxZMatch = cssText.match(/\.lightbox\s*\{[^}]*z-index:\s*(\d+)/);
    const toastZMatch = cssText.match(/\.toast-stack\s*\{[^}]*z-index:\s*(\d+)/);
    assert.ok(modalZMatch && lightboxZMatch && toastZMatch, 'Expected modal, lightbox, and toast z-index rules');
    assert.ok(
      Number(modalZMatch[1]) > Number(lightboxZMatch[1]),
      `Expected .modal-backdrop z-index (${modalZMatch[1]}) > .lightbox z-index (${lightboxZMatch[1]})`
    );
    assert.ok(
      Number(toastZMatch[1]) > Number(modalZMatch[1]),
      `Expected .toast-stack z-index (${toastZMatch[1]}) > .modal-backdrop z-index (${modalZMatch[1]})`
    );

    const js = await ctx.request('/web/app.js');
    assert.equal(js.status, 200);
    assert.ok(String(js.headers['content-type'] || '').includes('javascript'));

    const icon = await ctx.request('/web/icon.png');
    assert.equal(icon.status, 200);
    assert.ok(icon.buffer.length > 1000);

    const cfgRes = await ctx.request('/api/auth/config');
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.googleEnabled, true);
    assert.equal(cfg.authRequired, true);

    const verifier = 'web-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz';
    const challenge = crypto
      .createHash('sha256')
      .update(verifier)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    // Reject cross-origin redirect URI
    const evilRes = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('https://evil.attacker.com/auth/callback')}`
    );
    assert.equal(evilRes.status, 400);

    // Accept webpage on dedicated WEB_PORT (4000) redirect URI & complete PKCE exchange
    const startRes = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('https://photohub.example.com:4000/auth/callback')}`
    );
    assert.equal(startRes.status, 302);
    const googleUrl = new URL(startRes.headers.location);
    const state = googleUrl.searchParams.get('state');
    assert.ok(state);

    const cbRes = await ctx.request(
      `/api/auth/google/callback?code=mock_web_code&state=${encodeURIComponent(state)}`
    );
    assert.equal(cbRes.status, 302);
    const webRedirect = new URL(cbRes.headers.location);
    assert.equal(webRedirect.origin, 'https://photohub.example.com:4000');
    assert.equal(webRedirect.pathname, '/auth/callback');
    const oneTimeCode = webRedirect.searchParams.get('code');
    assert.ok(oneTimeCode);

    const exRes = await ctx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: oneTimeCode, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    const exBody = await exRes.json();
    assert.equal(exBody.success, true);
    assert.ok(exBody.token);
    assert.equal(exBody.user.email, 'webuser@example.com');

    // Regression: webpage accessed via LAN IP / localhost on port 4000 while PUBLIC_URL is a domain
    const lanStart = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('http://192.168.1.50:4000/auth/callback')}`,
      { headers: { Host: '192.168.1.50:4000' } }
    );
    assert.equal(lanStart.status, 302);
    const lanState = new URL(lanStart.headers.location).searchParams.get('state');
    assert.ok(lanState);

    // Google calls back on PUBLIC_URL host (photohub.example.com), NOT 192.168.1.50:4000
    const lanCb = await ctx.request(
      `/api/auth/google/callback?code=mock_web_code&state=${encodeURIComponent(lanState)}`,
      { headers: { Host: 'photohub.example.com' } }
    );
    assert.equal(lanCb.status, 302);
    const lanRedirect = new URL(lanCb.headers.location);
    assert.equal(lanRedirect.origin, 'http://192.168.1.50:4000');
    assert.equal(lanRedirect.pathname, '/auth/callback');
    assert.ok(lanRedirect.searchParams.get('code'));

    // CORS preflight from WEB_PORT=4000 and localhost:4000 must succeed with 204
    const corsWebPort = await ctx.request('/api/whoami', {
      method: 'OPTIONS',
      headers: { Origin: 'https://photohub.example.com:4000' },
    });
    assert.equal(corsWebPort.status, 204);
    assert.equal(corsWebPort.headers['access-control-allow-origin'], 'https://photohub.example.com:4000');

    const corsLocalhost = await ctx.request('/api/whoami', {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:4000' },
    });
    assert.equal(corsLocalhost.status, 204);
    assert.equal(corsLocalhost.headers['access-control-allow-origin'], 'http://localhost:4000');
  } finally {
    await ctx.cleanup();
  }
});

test('Favorites, smart search, 30-day Trash lifecycle, Bulk ZIP download, Public Share links, and PWA endpoints work end-to-end', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_key:alice,bob_key:bob',
  });
  t.after(() => ctx.cleanup());

  // 1. PWA endpoints serve manifest & service worker cleanly
  const manifestRes = await ctx.request('/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  const manifestJson = await manifestRes.json();
  assert.ok(manifestJson.name && manifestJson.short_name === 'PhotoHub');

  const swRes = await ctx.request('/sw.js');
  assert.equal(swRes.status, 200);
  const swText = swRes.buffer.toString('utf8');
  assert.ok(swText.includes('photohub-shell'));

  // 2. Upload two photos + one video for Alice
  const img1Bytes = Buffer.from('jpeg-favorite-beach-photo-payload-2026-11');
  const img2Bytes = Buffer.from('jpeg-second-mountain-photo-payload-2026-11');
  const vidBytes = Buffer.from('mp4-vacation-clip-payload-2026-11');

  const up1 = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'X-API-Key': 'alice_key',
        'X-File-Name': 'IMG_BEACH.jpg',
        'X-Photo-Date': '2026-11-15T10:30:00Z',
        'Content-Type': 'image/jpeg',
      },
      body: img1Bytes,
    })
  ).json();
  const up2 = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'X-API-Key': 'alice_key',
        'X-File-Name': 'IMG_MOUNTAIN.jpg',
        'X-Photo-Date': '2026-08-03T12:00:00Z',
        'Content-Type': 'image/jpeg',
      },
      body: img2Bytes,
    })
  ).json();
  const upVid = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'X-API-Key': 'alice_key',
        'X-File-Name': 'CLIP_TRIP.mp4',
        'X-Photo-Date': '2026-11-18T18:00:00Z',
        'Content-Type': 'video/mp4',
      },
      body: vidBytes,
    })
  ).json();
  assert.equal(up1.success, true);
  assert.equal(up2.success, true);
  assert.equal(upVid.success, true);

  // 3. Favorites toggle & filter + smart multi-token search (month name + media keyword)
  const favRes = await ctx.request(`/api/photo/${up1.hash}/favorite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({ isFavorite: true }),
  });
  assert.equal(favRes.status, 200);
  const favBody = await favRes.json();
  assert.equal(favBody.isFavorite, true);
  assert.equal(favBody.photo.isFavorite, true);

  const favList = await (
    await ctx.request('/api/photos?favorite=1', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(favList.total, 1);
  assert.equal(favList.photos[0].hash, up1.hash);

  const smartMonthSearch = await (
    await ctx.request('/api/photos?q=nov%202026', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(smartMonthSearch.total, 2);

  const smartVideoSearch = await (
    await ctx.request('/api/photos?q=nov%20video', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(smartVideoSearch.total, 1);
  assert.equal(smartVideoSearch.photos[0].hash, upVid.hash);

  // 4. Bulk streaming ZIP download (STORE archive with valid PKZIP headers & payload)
  const zipRes = await ctx.request('/api/photos/download-zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({ hashes: [up1.hash, up2.hash], filename: 'trip-photos.zip' }),
  });
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers['content-type'], 'application/zip');
  const zipBuf = zipRes.buffer;
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50); // Local File Header PK\x03\x04
  assert.ok(zipBuf.includes(Buffer.from('IMG_BEACH.jpg')));
  assert.ok(zipBuf.includes(Buffer.from('IMG_MOUNTAIN.jpg')));
  assert.ok(zipBuf.includes(img1Bytes));
  assert.ok(zipBuf.includes(img2Bytes));
  assert.ok(zipBuf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))); // EOCD signature

  // 5. Public Share Link with Passcode + Expiry + Revocation (submitted oldest-first -> returned newest-first)
  const shareCreate = await ctx.request('/api/shares', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({
      hashes: [up2.hash, up1.hash],
      title: 'Beach Weekend',
      expiresInHours: 24,
      passcode: 'sunny2026',
    }),
  });
  assert.equal(shareCreate.status, 201);
  const shareCreateBody = await shareCreate.json();
  assert.equal(shareCreateBody.success, true);
  assert.equal(shareCreateBody.share.hasPasscode, true);
  assert.equal(shareCreateBody.share.itemCount, 2);
  assert.ok(shareCreateBody.share.shareUrl);
  assert.equal(shareCreateBody.share.url, shareCreateBody.share.shareUrl);
  const shareToken = shareCreateBody.share.token;

  // Public share page HTML loads cleanly
  const shareHtmlRes = await ctx.request(`/s/${shareToken}`);
  assert.equal(shareHtmlRes.status, 200);
  assert.ok(shareHtmlRes.buffer.toString('utf8').includes('PhotoHub'));

  // Without passcode -> 401 requiresPasscode
  const lockedMeta = await ctx.request(`/api/public/share/${shareToken}`);
  assert.equal(lockedMeta.status, 401);
  const lockedBody = await lockedMeta.json();
  assert.equal(lockedBody.requiresPasscode, true);

  // Wrong passcode -> 401
  const wrongPassMeta = await ctx.request(`/api/public/share/${shareToken}`, {
    headers: { 'X-Share-Passcode': 'wrongpass' },
  });
  assert.equal(wrongPassMeta.status, 401);

  // Correct passcode -> 200 with both items + original download works
  const unlockedMeta = await ctx.request(`/api/public/share/${shareToken}`, {
    headers: { 'X-Share-Passcode': 'sunny2026' },
  });
  assert.equal(unlockedMeta.status, 200);
  const unlockedBody = await unlockedMeta.json();
  assert.equal(unlockedBody.share.title, 'Beach Weekend');
  assert.equal(unlockedBody.photos.length, 2);
  // Newest photo (2026-11-15 up1) must be shown before older photo (2026-08-03 up2)
  assert.equal(unlockedBody.photos[0].hash, up1.hash);
  assert.equal(unlockedBody.photos[1].hash, up2.hash);

  const sharePrev = await ctx.request(`/api/public/share/${shareToken}/preview/${up1.hash}`, {
    headers: { 'X-Share-Passcode': 'sunny2026' },
  });
  assert.equal(sharePrev.status, 200);

  const shareDl = await ctx.request(`/api/public/share/${shareToken}/download/${up1.hash}`, {
    headers: { 'X-Share-Passcode': 'sunny2026' },
  });
  assert.equal(shareDl.status, 200);
  assert.deepEqual(shareDl.buffer, img1Bytes);

  // Revoke share link -> 404 thereafter
  const revokeRes = await ctx.request(`/api/shares/${shareToken}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'alice_key' },
  });
  assert.equal(revokeRes.status, 200);
  const revokedFetch = await ctx.request(`/api/public/share/${shareToken}`, {
    headers: { 'X-Share-Passcode': 'sunny2026' },
  });
  assert.equal(revokedFetch.status, 404);

  // 6. 30-Day Server Trash: soft-delete, list, preview still served, restore, soft-delete via mode=trash, empty permanently
  const trashRes = await ctx.request('/api/photos/trash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({ hashes: [up2.hash] }),
  });
  assert.equal(trashRes.status, 200);
  const trashBody = await trashRes.json();
  assert.deepEqual(trashBody.deleted, [up2.hash]);

  // Active gallery excludes trashed item and reports trashCount=1; /api/check reports exists=false
  const activeAfterTrash = await (
    await ctx.request('/api/photos', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(activeAfterTrash.total, 2);
  assert.equal(activeAfterTrash.trashCount, 1);

  const checkTrashed = await (
    await ctx.request(`/api/check/${up2.hash}`, { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(checkTrashed.exists, false);

  // Trash endpoint lists item with daysRemaining (~30) & preview still works
  const listTrash = await (
    await ctx.request('/api/photos/trash', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(listTrash.total, 1);
  assert.equal(listTrash.photos[0].hash, up2.hash);
  assert.ok(listTrash.photos[0].daysRemaining >= 29);

  const trashedPreview = await ctx.request(`/api/photo/${up2.hash}/preview`, {
    headers: { 'X-API-Key': 'alice_key' },
  });
  assert.equal(trashedPreview.status, 200);

  // Restore from Trash brings it right back into active gallery
  const restoreRes = await ctx.request('/api/photos/trash/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({ hashes: [up2.hash] }),
  });
  assert.equal(restoreRes.status, 200);
  const restoreBody = await restoreRes.json();
  assert.deepEqual(restoreBody.restored, [up2.hash]);

  const activeAfterRestore = await (
    await ctx.request('/api/photos', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(activeAfterRestore.total, 3);
  assert.equal(activeAfterRestore.trashCount, 0);

  // Soft-delete via /api/photos/delete with mode: 'trash', then permanently empty trash
  const softDelRes = await ctx.request('/api/photos/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({ hashes: [up2.hash], mode: 'trash' }),
  });
  assert.equal(softDelRes.status, 200);
  const up2MasterPath = path.join(ctx.storageDir, 'alice', up2.savedPath);
  assert.ok(await fsp.stat(up2MasterPath)); // Still safely on disk while in Trash

  const emptyRes = await ctx.request('/api/photos/trash/empty', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'alice_key' },
    body: JSON.stringify({}),
  });
  assert.equal(emptyRes.status, 200);
  const emptyBody = await emptyRes.json();
  assert.deepEqual(emptyBody.deleted, [up2.hash]);
  assert.ok(emptyBody.freedBytes >= img2Bytes.length);
  await assert.rejects(() => fsp.stat(up2MasterPath)); // Permanently removed from disk
});

test('Duplicate prevention blocks tagged proxy re-uploads (filename & EXIF marker) and serializes concurrent identical uploads', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_key:alice',
  });
  t.after(() => ctx.cleanup());

  // 1. Concurrent identical uploads serialize cleanly -> 1 stored_verified, 1 duplicate_verified, 1 indexed item
  const racePayload = Buffer.from('concurrent-identical-upload-photo-bytes-2026');
  const [r1, r2] = await Promise.all([
    ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'X-API-Key': 'alice_key',
        'X-File-Name': 'IMG_RACE.jpg',
        'X-Photo-Date': '2026-11-20T09:00:00Z',
        'Content-Type': 'image/jpeg',
      },
      body: racePayload,
    }),
    ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        'X-API-Key': 'alice_key',
        'X-File-Name': 'IMG_RACE.jpg',
        'X-Photo-Date': '2026-11-20T09:00:00Z',
        'Content-Type': 'image/jpeg',
      },
      body: racePayload,
    }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const b1 = await r1.json();
  const b2 = await r2.json();
  const statuses = [b1.status, b2.status].sort();
  assert.deepEqual(statuses, ['duplicate_verified', 'stored_verified']);
  const masterHash = b1.hash;

  // 2. Re-uploading a compressed proxy identified by PHOTOHUB_PROXY_<prefix16> filename is blocked as existing_proxy
  const proxyPrefix = masterHash.slice(0, 16);
  const proxyByNameRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_key',
      'X-File-Name': `PHOTOHUB_PROXY_${proxyPrefix}.jpg`,
      'Content-Type': 'image/jpeg',
    },
    body: Buffer.from('re-encoded-compressed-proxy-bytes-different-sha'),
  });
  assert.equal(proxyByNameRes.status, 200);
  const proxyByNameBody = await proxyByNameRes.json();
  assert.equal(proxyByNameBody.isProxy, true);
  assert.equal(proxyByNameBody.isDuplicate, true);
  assert.equal(proxyByNameBody.canDelete, false);
  assert.equal(proxyByNameBody.masterHash, masterHash);

  // 3. Re-uploading a renamed proxy carrying embedded PhotoHubProxy:<masterHash> metadata is also blocked
  const renamedProxyBytes = Buffer.from(`fake-jpeg-header-PhotoHubProxy:${masterHash}-tiny-payload`);
  const proxyByMarkerRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_key',
      'X-File-Name': 'Renamed_Copy_01.jpg',
      'Content-Type': 'image/jpeg',
    },
    body: renamedProxyBytes,
  });
  assert.equal(proxyByMarkerRes.status, 200);
  const proxyByMarkerBody = await proxyByMarkerRes.json();
  assert.equal(proxyByMarkerBody.isProxy, true);
  assert.equal(proxyByMarkerBody.isDuplicate, true);
  assert.equal(proxyByMarkerBody.canDelete, false);
  assert.equal(proxyByMarkerBody.masterHash, masterHash);

  // Verify gallery still has ONLY the single original master (zero duplicates stored!)
  const listAfter = await (
    await ctx.request('/api/photos', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(listAfter.total, 1);
  assert.equal(listAfter.photos[0].hash, masterHash);
});

test('Auto-proxy queue, EXIF GPS map & search, Memories, Custom Albums, Share upgrades, Chunked 4K upload, Cleanup, and Admin upgrades', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_key:alice,bob_key:bob',
    adminKey: 'super_admin_secret_test',
  });
  t.after(() => ctx.cleanup());

  const sharp = require('sharp');

  // Helper: build a high-contrast sharp JPEG buffer (crisp edges -> high Laplacian variance)
  async function makeSharpCheckerJpeg(offset = 0, width = 240, height = 240) {
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const cell = ((Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0) ? 235 : 25;
        const v = Math.max(0, Math.min(255, cell + offset));
        const idx = (y * width + x) * 3;
        raw[idx] = v;
        raw[idx + 1] = Math.max(0, v - 15);
        raw[idx + 2] = Math.min(255, v + 10);
      }
    }
    return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
  }

  // Helper: build a blurry/flat JPEG buffer (near-zero Laplacian variance -> flagged as blurry)
  async function makeBlurryJpeg(width = 240, height = 240) {
    const raw = Buffer.alloc(width * height * 3, 128);
    return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
  }

  // Helper: inject a minimal valid EXIF APP1 block with GPS (Tokyo: 35°40'34"N, 139°39'01"E) into a JPEG
  function injectTokyoGpsExif(jpegBuf) {
    // Little-endian TIFF header + IFD0 (1 entry: GPSInfoIFDPointer 0x8825 -> offset 26)
    // GPS IFD at offset 26 (4 entries: LatRef 'N', Lat 3 rationals, LngRef 'E', Lng 3 rationals)
    // Rational data at offset 80 (48 bytes)
    const tiff = Buffer.alloc(128, 0);
    tiff.write('II', 0, 'ascii');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4); // IFD0 offset = 8
    // IFD0 at 8
    tiff.writeUInt16LE(1, 8); // 1 entry
    tiff.writeUInt16LE(0x8825, 10); // GPS IFD pointer tag
    tiff.writeUInt16LE(4, 12); // LONG
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt32LE(26, 18); // GPS IFD offset = 26
    tiff.writeUInt32LE(0, 22); // next IFD = 0

    // GPS IFD at 26: 4 entries (4*12 + 6 = 54 bytes -> ends at 80)
    tiff.writeUInt16LE(4, 26);
    // Entry 0: GPSLatitudeRef (0x0001), ASCII, count 2, inline 'N\0'
    tiff.writeUInt16LE(0x0001, 28);
    tiff.writeUInt16LE(2, 30);
    tiff.writeUInt32LE(2, 32);
    tiff.write('N\0', 36, 'ascii');
    // Entry 1: GPSLatitude (0x0002), RATIONAL (5), count 3, offset 80
    tiff.writeUInt16LE(0x0002, 40);
    tiff.writeUInt16LE(5, 42);
    tiff.writeUInt32LE(3, 44);
    tiff.writeUInt32LE(80, 48);
    // Entry 2: GPSLongitudeRef (0x0003), ASCII, count 2, inline 'E\0'
    tiff.writeUInt16LE(0x0003, 52);
    tiff.writeUInt16LE(2, 54);
    tiff.writeUInt32LE(2, 56);
    tiff.write('E\0', 60, 'ascii');
    // Entry 3: GPSLongitude (0x0004), RATIONAL (5), count 3, offset 104
    tiff.writeUInt16LE(0x0004, 64);
    tiff.writeUInt16LE(5, 66);
    tiff.writeUInt32LE(3, 68);
    tiff.writeUInt32LE(104, 72);
    tiff.writeUInt32LE(0, 76);

    // Lat rationals at 80: 35 deg, 40 min, 34 sec = 35.676111
    tiff.writeUInt32LE(35, 80); tiff.writeUInt32LE(1, 84);
    tiff.writeUInt32LE(40, 88); tiff.writeUInt32LE(1, 92);
    tiff.writeUInt32LE(34, 96); tiff.writeUInt32LE(1, 100);
    // Lng rationals at 104: 139 deg, 39 min, 1 sec = 139.650278
    tiff.writeUInt32LE(139, 104); tiff.writeUInt32LE(1, 108);
    tiff.writeUInt32LE(39, 112); tiff.writeUInt32LE(1, 116);
    tiff.writeUInt32LE(1, 120); tiff.writeUInt32LE(1, 124);

    const exifHeader = Buffer.from('Exif\0\0', 'ascii');
    const app1Len = 2 + exifHeader.length + tiff.length;
    const app1 = Buffer.alloc(4);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(app1Len, 2);
    return Buffer.concat([jpegBuf.subarray(0, 2), app1, exifHeader, tiff, jpegBuf.subarray(2)]);
  }

  // 1. Auto-Generate Proxy + EXIF GPS Extraction after Web Upload
  const tokyoJpeg = injectTokyoGpsExif(await makeSharpCheckerJpeg(0));
  const up1 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_key',
      'X-File-Name': 'IMG_TOKYO_1.jpg',
      'X-Photo-Date': '2025-11-27T10:00:00Z',
      'X-Upload-Source': 'web',
      'Content-Type': 'image/jpeg',
    },
    body: tokyoJpeg,
  });
  assert.equal(up1.status, 200);
  const up1Body = await up1.json();
  assert.equal(up1Body.proxyQueued, true);
  assert.equal(up1Body.locationLabel, 'Tokyo, Japan');
  const h1 = up1Body.hash;

  // Upload a near-identical burst shot 5 seconds later + a blurry photo in London 2 years ago
  const tokyoBurstJpeg = injectTokyoGpsExif(await makeSharpCheckerJpeg(3));
  const up2 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_key',
      'X-File-Name': 'IMG_TOKYO_2.jpg',
      'X-Photo-Date': '2025-11-27T10:00:05Z',
      'X-Upload-Source': 'web',
      'Content-Type': 'image/jpeg',
    },
    body: tokyoBurstJpeg,
  });
  const h2 = (await up2.json()).hash;

  const londonBlurryJpeg = await makeBlurryJpeg();
  const up3 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_key',
      'X-File-Name': 'IMG_LONDON_BLUR.jpg',
      'X-Photo-Date': '2024-11-27T14:20:00Z',
      'X-Gps-Lat': '51.5072',
      'X-Gps-Lng': '-0.1276',
      'X-Upload-Source': 'web',
      'Content-Type': 'image/jpeg',
    },
    body: londonBlurryJpeg,
  });
  const up3Body = await up3.json();
  assert.equal(up3Body.locationLabel, 'London, UK');
  const h3 = up3Body.hash;

  // Wait for background auto-proxy & visual analysis queue to finish cleanly (via live Admin telemetry)
  for (let i = 0; i < 40; i++) {
    const ov = await (
      await ctx.request('/api/admin/overview', { headers: { 'X-Admin-Key': 'super_admin_secret_test' } })
    ).json();
    if (ov.proxyQueue && ov.proxyQueue.active === 0 && ov.proxyQueue.queued === 0 && ov.proxyQueue.completed >= 3) {
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  const prevRes = await ctx.request(`/api/photo/${h1}/preview`, { headers: { 'X-API-Key': 'alice_key' } });
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.headers['x-photo-variant'], 'proxy');

  // 2. Photo Map & Location Search
  const mapRes = await ctx.request('/api/photos/map', { headers: { 'X-API-Key': 'alice_key' } });
  assert.equal(mapRes.status, 200);
  const mapData = await mapRes.json();
  assert.equal(mapData.geoTaggedCount, 3);
  assert.equal(mapData.clusters.length, 2);
  assert.ok(mapData.clusters.some((c) => c.label === 'Tokyo, Japan' && c.count === 2));
  assert.ok(mapData.clusters.some((c) => c.label === 'London, UK' && c.count === 1));

  const searchTokyo = await (
    await ctx.request('/api/photos?q=tokyo', { headers: { 'X-API-Key': 'alice_key' } })
  ).json();
  assert.equal(searchTokyo.total, 2);

  // 3. Memories ("On This Day" + Trip)
  const memRes = await ctx.request('/api/photos/memories?date=2026-11-27', {
    headers: { 'X-API-Key': 'alice_key' },
  });
  assert.equal(memRes.status, 200);
  const memData = await memRes.json();
  assert.ok(memData.memories.some((m) => m.type === 'on_this_day' && m.title === '1 Year Ago'));
  assert.ok(memData.memories.some((m) => m.type === 'on_this_day' && m.title === '2 Years Ago'));
  assert.ok(memData.memories.some((m) => m.type === 'trip' && m.title === 'Tokyo'));

  // 4. Custom Albums CRUD & Tenant Isolation
  const createAlbRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Japan Trip', category: 'trip', description: 'Autumn memories', hashes: [h1] }),
  });
  assert.equal(createAlbRes.status, 201);
  const alb = (await createAlbRes.json()).album;
  assert.equal(alb.category, 'trip');
  assert.equal(alb.itemCount, 1);

  const addAlbRes = await ctx.request(`/api/albums/${alb.id}/photos`, {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [h2, h3] }),
  });
  assert.equal((await addAlbRes.json()).album.itemCount, 3);

  // Bob cannot access Alice's album
  const bobAlbRes = await ctx.request(`/api/albums/${alb.id}`, { headers: { 'X-API-Key': 'bob_key' } });
  assert.equal(bobAlbRes.status, 404);

  // Remove h3 from album
  const remAlbRes = await ctx.request(`/api/albums/${alb.id}/photos/remove`, {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [h3] }),
  });
  assert.equal((await remAlbRes.json()).album.itemCount, 2);

  // User-defined custom category album (e.g. "Pets" -> updated to "Food & Cafes")
  const customCatRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Mochi the Cat', category: '  Pets  ', hashes: [h1] }),
  });
  assert.equal(customCatRes.status, 201);
  const customAlb = (await customCatRes.json()).album;
  assert.equal(customAlb.category, 'Pets');

  const updateCatRes = await ctx.request(`/api/albums/${customAlb.id}`, {
    method: 'PUT',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'Food & Cafes' }),
  });
  assert.equal(updateCatRes.status, 200);
  assert.equal((await updateCatRes.json()).album.category, 'Food & Cafes');

  await ctx.request(`/api/albums/${customAlb.id}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'alice_key' },
  });

  // 5. Public Share Link Upgrades (Album Share, View-Only, ZIP download, View Count & Max Views)
  const shareRes = await ctx.request('/api/shares', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ albumId: alb.id, allowDownload: false, maxViews: 2 }),
  });
  assert.equal(shareRes.status, 201);
  const share = (await shareRes.json()).share;
  assert.equal(share.allowDownload, false);
  assert.equal(share.itemCount, 2);

  const pubView1 = await ctx.request(`/api/public/share/${share.token}`);
  assert.equal(pubView1.status, 200);
  const pubView1Body = await pubView1.json();
  assert.equal(pubView1Body.share.viewCount, 1);
  assert.equal(pubView1Body.share.allowDownload, false);

  // View-only blocks downloads & ZIP
  const blockedDl = await ctx.request(`/api/public/share/${share.token}/download/${h1}`);
  assert.equal(blockedDl.status, 403);
  const blockedZip = await ctx.request(`/api/public/share/${share.token}/download-zip`);
  assert.equal(blockedZip.status, 403);

  // Enable downloads via PATCH and verify Public ZIP download works
  const patchShare = await ctx.request(`/api/shares/${share.token}`, {
    method: 'PATCH',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowDownload: true }),
  });
  assert.equal(patchShare.status, 200);
  assert.equal((await patchShare.json()).share.allowDownload, true);

  const zipRes = await ctx.request(`/api/public/share/${share.token}/download-zip`);
  assert.equal(zipRes.status, 200);
  assert.ok(String(zipRes.headers['content-type'] || '').includes('application/zip'));
  assert.equal(zipRes.buffer.subarray(0, 4).toString('hex'), '504b0304'); // PKZIP local file header

  // Second public view succeeds; third hits maxViews=2 -> 410 Gone
  assert.equal((await ctx.request(`/api/public/share/${share.token}`)).status, 200);
  assert.equal((await ctx.request(`/api/public/share/${share.token}`)).status, 410);

  // 6. Resumable Chunked Upload for Large 4K Videos (out-of-order + resume + SHA-256 verification)
  const chunkSize = 256 * 1024;
  const fullVideoBuf = crypto.randomBytes(600 * 1024); // 600 KB -> 3 chunks (256K, 256K, 88K)
  const fullVideoSha = crypto.createHash('sha256').update(fullVideoBuf).digest('hex');

  const initRes = await ctx.request('/api/upload/chunked/init', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: 'VACATION_4K.MP4',
      mimeType: 'video/mp4',
      fileSize: fullVideoBuf.length,
      chunkSize,
      expectedHash: fullVideoSha,
      strictChecksum: true,
    }),
  });
  assert.equal(initRes.status, 201);
  const initBody = await initRes.json();
  assert.equal(initBody.totalChunks, 3);
  const uploadId = initBody.uploadId;

  // Upload chunk 0 and chunk 2 out of order
  const p0 = fullVideoBuf.subarray(0, chunkSize);
  const p1 = fullVideoBuf.subarray(chunkSize, chunkSize * 2);
  const p2 = fullVideoBuf.subarray(chunkSize * 2);

  assert.equal(
    (await ctx.request(`/api/upload/chunked/${uploadId}/part/0`, {
      method: 'PUT',
      headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/octet-stream' },
      body: p0,
    })).status,
    200
  );
  assert.equal(
    (await ctx.request(`/api/upload/chunked/${uploadId}/part/2`, {
      method: 'PUT',
      headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/octet-stream' },
      body: p2,
    })).status,
    200
  );

  // Simulate reconnect & resume query
  const resumeRes = await ctx.request('/api/upload/chunked/init', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: 'VACATION_4K.MP4',
      mimeType: 'video/mp4',
      fileSize: fullVideoBuf.length,
      chunkSize,
      expectedHash: fullVideoSha,
      resumeUploadId: uploadId,
    }),
  });
  const resumeBody = await resumeRes.json();
  assert.equal(resumeBody.resumed, true);
  assert.deepEqual(resumeBody.uploadedChunks, [0, 2]);

  // Upload final missing chunk 1 with per-chunk SHA-256 verification
  const p1Sha = crypto.createHash('sha256').update(p1).digest('hex');
  assert.equal(
    (await ctx.request(`/api/upload/chunked/${uploadId}/part/1`, {
      method: 'PUT',
      headers: {
        'X-API-Key': 'alice_key',
        'Content-Type': 'application/octet-stream',
        'X-Chunk-Sha256': p1Sha,
      },
      body: p1,
    })).status,
    200
  );

  // Complete chunked upload & verify assembled file bytes match 100%
  const compRes = await ctx.request(`/api/upload/chunked/${uploadId}/complete`, {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedHash: fullVideoSha, strictChecksum: true }),
  });
  assert.equal(compRes.status, 200);
  const compBody = await compRes.json();
  assert.equal(compBody.hash, fullVideoSha);
  assert.equal(compBody.size, fullVideoBuf.length);

  const dlVid = await ctx.request(`/api/photo/${fullVideoSha}`, { headers: { 'X-API-Key': 'alice_key' } });
  assert.equal(dlVid.status, 200);
  assert.equal(Buffer.compare(dlVid.buffer, fullVideoBuf), 0);

  // 7. Similar / Burst Photo & Blurry Shot Cleanup
  const cleanRes = await ctx.request('/api/photos/cleanup-suggestions?scan=1', {
    headers: { 'X-API-Key': 'alice_key' },
  });
  assert.equal(cleanRes.status, 200);
  const cleanData = await cleanRes.json();
  assert.equal(cleanData.sharpAvailable, true);
  assert.ok(cleanData.similarGroups.length >= 1, 'Expected burst/similar group for the two Tokyo shots');
  assert.ok(cleanData.similarGroups[0].photos.some((p) => p.hash === h1));
  assert.ok(cleanData.similarGroups[0].photos.some((p) => p.hash === h2));
  assert.ok(cleanData.blurryPhotos.some((p) => p.hash === h3), 'Expected flat London shot flagged as blurry');

  // 8. Admin Dashboard Upgrades (System diagnostics, Analytics, Proxy Queue, Active Shares & Admin Revoke)
  const adminRes = await ctx.request('/api/admin/overview', {
    headers: { 'X-Admin-Key': 'super_admin_secret_test' },
  });
  assert.equal(adminRes.status, 200);
  const adminData = await adminRes.json();
  assert.ok(adminData.system && adminData.system.nodeVersion);
  assert.equal(adminData.system.capabilities.sharp, true);
  assert.equal(adminData.analytics.totalPhotosCount, 3);
  assert.equal(adminData.analytics.totalVideosCount, 1);
  assert.equal(adminData.analytics.totalGeoTagged, 3);
  assert.equal(adminData.analytics.totalAlbums, 1);
  assert.equal(adminData.activeShares.length, 1);
  assert.ok(adminData.proxyQueue.completed >= 3);

  const adminRevoke = await ctx.request(`/api/admin/shares/${share.token}`, {
    method: 'DELETE',
    headers: { 'X-Admin-Key': 'super_admin_secret_test' },
  });
  assert.equal(adminRevoke.status, 200);

  const adminBackfill = await ctx.request('/api/admin/generate-missing-proxies', {
    method: 'POST',
    headers: { 'X-Admin-Key': 'super_admin_secret_test', 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(adminBackfill.status, 200);
});

test('High-throughput GET /api/photo/:hash Range streaming and POST /api/photos/protect-original batch API work accurately', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'restore_key:restore_user',
  });
  t.after(() => ctx.cleanup());

  const headers = { 'X-API-Key': 'restore_key' };

  // Upload a 1.5 MB payload + two small photos to test parallel multi-range reassembly & batch protect
  const bigBuf = crypto.randomBytes(1536 * 1024); // 1.5 MB
  const bigSha = crypto.createHash('sha256').update(bigBuf).digest('hex');
  const small1 = Buffer.from('small-restore-photo-one-payload');
  const small2 = Buffer.from('small-restore-photo-two-payload');

  const upBig = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'video/mp4',
        'X-File-Name': 'BIG_4K_RESTORE.MP4',
        'X-File-Sha256': bigSha,
        'X-Verify-Checksum': 'strict',
      },
      body: bigBuf,
    })
  ).json();
  assert.equal(upBig.success, true);

  const up1 = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'R1.JPG' },
      body: small1,
    })
  ).json();
  const up2 = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'R2.JPG' },
      body: small2,
    })
  ).json();

  // 1. HEAD returns exact Content-Length, Accept-Ranges, ETag, and empty body
  const headRes = await ctx.request(`/api/photo/${bigSha}`, {
    method: 'HEAD',
    headers,
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['accept-ranges'], 'bytes');
  assert.equal(Number(headRes.headers['content-length']), bigBuf.length);
  assert.equal(headRes.buffer.length, 0);
  const etag = headRes.headers.etag;
  assert.ok(etag, 'Expected ETag header on downloadMaster');

  // 2. Conditional GET with If-None-Match returns 304 Not Modified
  const notMod = await ctx.request(`/api/photo/${bigSha}`, {
    headers: { ...headers, 'If-None-Match': etag },
  });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.buffer.length, 0);

  // 3. Parallel multi-range HTTP 206 fetch reassembles byte-for-byte identical payload
  const segSize = 384 * 1024; // 4 segments of 384 KB = 1536 KB
  const segRanges = [
    [0, segSize - 1],
    [segSize, segSize * 2 - 1],
    [segSize * 2, segSize * 3 - 1],
    [segSize * 3, bigBuf.length - 1],
  ];
  const segResponses = await Promise.all(
    segRanges.map(([start, end]) =>
      ctx.request(`/api/photo/${bigSha}`, {
        headers: { ...headers, Range: `bytes=${start}-${end}` },
      })
    )
  );
  for (let i = 0; i < segResponses.length; i += 1) {
    const r = segResponses[i];
    const [start, end] = segRanges[i];
    assert.equal(r.status, 206);
    assert.equal(r.headers['content-range'], `bytes ${start}-${end}/${bigBuf.length}`);
    assert.equal(r.buffer.length, end - start + 1);
  }
  const reassembled = Buffer.concat(segResponses.map((r) => r.buffer));
  assert.equal(Buffer.compare(reassembled, bigBuf), 0);

  // 4. Out-of-bounds Range returns 416 Range Not Satisfiable
  const badRange = await ctx.request(`/api/photo/${bigSha}`, {
    headers: { ...headers, Range: `bytes=${bigBuf.length + 100}-` },
  });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers['content-range'], `bytes */${bigBuf.length}`);

  // 5. Batch protect-original updates multiple items in one call & reports missing hashes
  const missingHash = 'f'.repeat(64);
  const batchProtect = await ctx.request('/api/photos/protect-original', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hashes: [bigSha, up1.hash, up2.hash, up1.hash, missingHash],
      keepOriginalOnDevice: true,
    }),
  });
  assert.equal(batchProtect.status, 200);
  const protectBody = await batchProtect.json();
  assert.equal(protectBody.success, true);
  assert.equal(protectBody.keepOriginalOnDevice, true);
  assert.equal(protectBody.updatedCount, 3);
  assert.equal(protectBody.protectedCount, 3);
  assert.equal(protectBody.photos.length, 3);
  assert.ok(protectBody.photos.every((p) => p.keepOriginalOnDevice === true));
  assert.deepEqual(protectBody.missing, [missingHash]);

  // Verify persisted state via /api/photos + protected=1 filter + protectedCount + ETag
  const listAfterRes = await ctx.request('/api/photos', { headers });
  const etagBeforeUnlock = listAfterRes.headers.etag;
  assert.ok(etagBeforeUnlock, 'Expected ETag on /api/photos');
  const listAfter = await listAfterRes.json();
  assert.equal(listAfter.photos.length, 3);
  assert.equal(listAfter.protectedCount, 3);
  assert.ok(listAfter.photos.every((p) => p.keepOriginalOnDevice === true));

  const protectedOnly = await (await ctx.request('/api/photos?protected=1', { headers })).json();
  assert.equal(protectedOnly.total, 3);
  assert.equal(protectedOnly.protectedCount, 3);

  // 6. Batch Allow Re-Proxy (keepOriginalOnDevice: false) unlocks multiple selected photos at once
  // and returns authoritative category counts + invalidates /api/photos ETag for instant cross-client sync
  const batchUnlock = await ctx.request('/api/photos/protect-original', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hashes: [up1.hash, up2.hash],
      keepOriginalOnDevice: false,
    }),
  });
  assert.equal(batchUnlock.status, 200);
  const unlockBody = await batchUnlock.json();
  assert.equal(unlockBody.success, true);
  assert.equal(unlockBody.keepOriginalOnDevice, false);
  assert.equal(unlockBody.updatedCount, 2);
  assert.equal(unlockBody.protectedCount, 1);
  assert.ok(unlockBody.photos.every((p) => p.keepOriginalOnDevice === false));

  // ETag MUST change after Allow Re-Proxy so phone & webpage tabs sync immediately instead of hitting 304
  const afterUnlockRes = await ctx.request('/api/photos', {
    headers: { ...headers, 'If-None-Match': etagBeforeUnlock },
  });
  assert.equal(afterUnlockRes.status, 200);
  assert.notEqual(afterUnlockRes.headers.etag, etagBeforeUnlock);

  const protectedAfterUnlock = await (await ctx.request('/api/photos?protected=1', { headers })).json();
  assert.equal(protectedAfterUnlock.total, 1);
  assert.equal(protectedAfterUnlock.protectedCount, 1);
  assert.equal(protectedAfterUnlock.photos[0].hash, bigSha);

  // 6b. Favorite & Trash mutations return authoritative cross-category counts and ?favorite=1 works
  const favRes = await ctx.request(`/api/photo/${up1.hash}/favorite`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ isFavorite: true }),
  });
  assert.equal(favRes.status, 200);
  const favBody = await favRes.json();
  assert.equal(favBody.favoriteCount, 1);
  assert.equal(favBody.protectedCount, 1);

  const favOnly = await (await ctx.request('/api/photos?favorite=1', { headers })).json();
  assert.equal(favOnly.total, 1);
  assert.equal(favOnly.favoriteCount, 1);
  assert.equal(favOnly.photos[0].hash, up1.hash);

  const trashRes = await ctx.request('/api/photos/trash', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [bigSha] }),
  });
  assert.equal(trashRes.status, 200);
  const trashBody = await trashRes.json();
  assert.equal(trashBody.trashCount, 1);
  assert.equal(trashBody.protectedCount, 0);
  assert.equal(trashBody.favoriteCount, 1);

  const restoreTrashRes = await ctx.request('/api/photos/trash/restore', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [bigSha] }),
  });
  assert.equal(restoreTrashRes.status, 200);
  const restoreTrashBody = await restoreTrashRes.json();
  assert.equal(restoreTrashBody.trashCount, 0);
  assert.equal(restoreTrashBody.protectedCount, 1);
  assert.equal(restoreTrashBody.favoriteCount, 1);

  // 7. Webpage exposes Protected banner, Favorites badge & multi-select Allow Re-Proxy controls
  const webHtml = (await ctx.request('/')).buffer.toString('utf8');
  assert.ok(webHtml.includes('id="protectedBanner"'));
  assert.ok(webHtml.includes('id="allowReproxySelectedBtn"'));
  assert.ok(webHtml.includes('id="protectedCountBadge"'));
  assert.ok(webHtml.includes('id="favoriteCountBadge"'));
});

test('Multi-format GPS extraction (HEIC, MOV, MP4, PNG, WebP), automatic GPS backfill, and Map provider config work end-to-end', async (t) => {
  const { parseMediaExifFromBuffer } = require('../src/services/exifGeoService');

  // Helper: build a valid little-endian TIFF EXIF block with GPS + camera + DateTimeOriginal
  const buildTiffExif = (lat, lng, modelStr = 'iPhone 16 Pro', dateStr = '2026:05:12 14:30:00') => {
    const buf = Buffer.alloc(512, 0);
    buf.write('II', 0, 'ascii');
    buf.writeUInt16LE(0x002a, 2);
    buf.writeUInt32LE(8, 4); // IFD0 at offset 8

    // IFD0: 3 entries (0x0110 Model, 0x8769 ExifIFD, 0x8825 GPSIFD)
    const ifd0 = 8;
    buf.writeUInt16LE(3, ifd0);
    const modelOff = 120;
    const modelBytes = Buffer.from(`${modelStr}\0`, 'ascii');
    modelBytes.copy(buf, modelOff);

    const exifIfd = 180;
    const gpsIfd = 240;

    // Entry 0: Model (0x0110)
    buf.writeUInt16LE(0x0110, ifd0 + 2);
    buf.writeUInt16LE(2, ifd0 + 4);
    buf.writeUInt32LE(modelBytes.length, ifd0 + 6);
    buf.writeUInt32LE(modelOff, ifd0 + 10);

    // Entry 1: ExifIFD pointer (0x8769)
    buf.writeUInt16LE(0x8769, ifd0 + 14);
    buf.writeUInt16LE(4, ifd0 + 16);
    buf.writeUInt32LE(1, ifd0 + 18);
    buf.writeUInt32LE(exifIfd, ifd0 + 22);

    // Entry 2: GPSIFD pointer (0x8825)
    buf.writeUInt16LE(0x8825, ifd0 + 26);
    buf.writeUInt16LE(4, ifd0 + 28);
    buf.writeUInt32LE(1, ifd0 + 30);
    buf.writeUInt32LE(gpsIfd, ifd0 + 34);

    // ExifIFD: 1 entry (0x9003 DateTimeOriginal)
    const dateOff = 210;
    const dateBytes = Buffer.from(`${dateStr}\0`, 'ascii');
    dateBytes.copy(buf, dateOff);
    buf.writeUInt16LE(1, exifIfd);
    buf.writeUInt16LE(0x9003, exifIfd + 2);
    buf.writeUInt16LE(2, exifIfd + 4);
    buf.writeUInt32LE(dateBytes.length, exifIfd + 6);
    buf.writeUInt32LE(dateOff, exifIfd + 10);

    // GPS IFD: 4 entries (LatRef, Lat, LngRef, Lng)
    const absLat = Math.abs(lat);
    const absLng = Math.abs(lng);
    const latDeg = Math.floor(absLat);
    const latMin = Math.floor((absLat - latDeg) * 60);
    const latSecNum = Math.round(((absLat - latDeg) * 60 - latMin) * 60 * 1000);
    const lngDeg = Math.floor(absLng);
    const lngMin = Math.floor((absLng - lngDeg) * 60);
    const lngSecNum = Math.round(((absLng - lngDeg) * 60 - lngMin) * 60 * 1000);

    const latDataOff = 320;
    const lngDataOff = 352;
    buf.writeUInt32LE(latDeg, latDataOff);
    buf.writeUInt32LE(1, latDataOff + 4);
    buf.writeUInt32LE(latMin, latDataOff + 8);
    buf.writeUInt32LE(1, latDataOff + 12);
    buf.writeUInt32LE(latSecNum, latDataOff + 16);
    buf.writeUInt32LE(1000, latDataOff + 20);

    buf.writeUInt32LE(lngDeg, lngDataOff);
    buf.writeUInt32LE(1, lngDataOff + 4);
    buf.writeUInt32LE(lngMin, lngDataOff + 8);
    buf.writeUInt32LE(1, lngDataOff + 12);
    buf.writeUInt32LE(lngSecNum, lngDataOff + 16);
    buf.writeUInt32LE(1000, lngDataOff + 20);

    buf.writeUInt16LE(4, gpsIfd);
    // LatRef
    buf.writeUInt16LE(0x0001, gpsIfd + 2);
    buf.writeUInt16LE(2, gpsIfd + 4);
    buf.writeUInt32LE(2, gpsIfd + 6);
    buf.write(lat >= 0 ? 'N\0' : 'S\0', gpsIfd + 10, 'ascii');
    // Lat
    buf.writeUInt16LE(0x0002, gpsIfd + 14);
    buf.writeUInt16LE(5, gpsIfd + 16);
    buf.writeUInt32LE(3, gpsIfd + 18);
    buf.writeUInt32LE(latDataOff, gpsIfd + 22);
    // LngRef
    buf.writeUInt16LE(0x0003, gpsIfd + 26);
    buf.writeUInt16LE(2, gpsIfd + 28);
    buf.writeUInt32LE(2, gpsIfd + 30);
    buf.write(lng >= 0 ? 'E\0' : 'W\0', gpsIfd + 34, 'ascii');
    // Lng
    buf.writeUInt16LE(0x0004, gpsIfd + 38);
    buf.writeUInt16LE(5, gpsIfd + 40);
    buf.writeUInt32LE(3, gpsIfd + 42);
    buf.writeUInt32LE(lngDataOff, gpsIfd + 46);

    return buf;
  };

  const makeBox = (type, payload) => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    if (Buffer.isBuffer(type)) type.copy(hdr, 4, 0, 4);
    else hdr.write(type, 4, 4, 'ascii');
    return Buffer.concat([hdr, payload]);
  };

  // Build synthetic ISO BMFF HEIC with meta -> iinf/infe('Exif') + iloc pointing into mdat
  const buildHeicWithGps = (lat, lng, modelStr) => {
    const ftyp = makeBox('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'ascii'));
    const tiff = buildTiffExif(lat, lng, modelStr);
    const exifItemPayload = Buffer.concat([Buffer.from([0, 0, 0, 6]), Buffer.from('Exif\0\0', 'ascii'), tiff]);

    // infe v2: version=2(1)+flags(3)+item_ID=2(2)+prot=0(2)+item_type='Exif'(4)
    const infePayload = Buffer.alloc(12);
    infePayload[0] = 2;
    infePayload.writeUInt16BE(2, 4);
    infePayload.write('Exif', 8, 'ascii');
    const infe = makeBox('infe', infePayload);
    // iinf v0: version/flags(4) + entry_count(2) + infe
    const iinfHdr = Buffer.alloc(6);
    iinfHdr.writeUInt16BE(1, 4);
    const iinf = makeBox('iinf', Buffer.concat([iinfHdr, infe]));

    // Build iloc with placeholder offset, then compute exact file offset into mdat
    const buildIloc = (exifOffset) => {
      const p = Buffer.alloc(22);
      p[0] = 0; // version 0
      p[4] = 0x44; // offset_size=4, length_size=4
      p[5] = 0x00; // base_offset_size=0
      p.writeUInt16BE(1, 6); // item_count=1
      p.writeUInt16BE(2, 8); // item_ID=2
      p.writeUInt16BE(0, 10); // data_reference_index=0
      p.writeUInt16BE(1, 12); // extent_count=1
      p.writeUInt32BE(exifOffset, 14);
      p.writeUInt32BE(exifItemPayload.length, 18);
      return makeBox('iloc', p);
    };
    const metaDraft = makeBox('meta', Buffer.concat([Buffer.alloc(4), iinf, buildIloc(0)]));
    const mdatHeaderLen = 8;
    const exactExifFileOffset = ftyp.length + metaDraft.length + mdatHeaderLen;
    const meta = makeBox('meta', Buffer.concat([Buffer.alloc(4), iinf, buildIloc(exactExifFileOffset)]));
    const mdat = makeBox('mdat', Buffer.concat([exifItemPayload, Buffer.alloc(128, 0xaa)]));
    return Buffer.concat([ftyp, meta, mdat]);
  };

  // Build synthetic QuickTime MOV with trailing moov -> meta(keys/ilst ISO6709)
  const buildMovWithGps = (iso6709, modelStr = 'iPhone 16 Pro') => {
    const ftyp = makeBox('ftyp', Buffer.from('qt  \0\0\0\0qt  ', 'ascii'));
    const mdat = makeBox('mdat', Buffer.alloc(1024, 0x11));

    const makeKeyEntry = (name) => {
      const nb = Buffer.from(name, 'utf8');
      const b = Buffer.alloc(8 + nb.length);
      b.writeUInt32BE(8 + nb.length, 0);
      b.write('mdta', 4, 'ascii');
      nb.copy(b, 8);
      return b;
    };
    const k1 = makeKeyEntry('com.apple.quicktime.location.ISO6709');
    const k2 = makeKeyEntry('com.apple.quicktime.model');
    const keysHdr = Buffer.alloc(8);
    keysHdr.writeUInt32BE(2, 4);
    const keys = makeBox('keys', Buffer.concat([keysHdr, k1, k2]));

    const makeIlstItem = (index1Based, value) => {
      const vb = Buffer.from(value, 'utf8');
      const dataBox = makeBox('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), vb]));
      const idxBuf = Buffer.alloc(4);
      idxBuf.writeUInt32BE(index1Based, 0);
      return makeBox(idxBuf, dataBox);
    };
    const ilst = makeBox('ilst', Buffer.concat([makeIlstItem(1, iso6709), makeIlstItem(2, modelStr)]));
    const meta = makeBox('meta', Buffer.concat([Buffer.alloc(4), keys, ilst]));
    const moov = makeBox('moov', meta);
    return Buffer.concat([ftyp, mdat, moov]);
  };

  // Build synthetic Android MP4 with trailing moov -> udta -> ©xyz
  const buildMp4WithXyz = (iso6709) => {
    const ftyp = makeBox('ftyp', Buffer.from('isom\0\0\0\0isommp42', 'ascii'));
    const mdat = makeBox('mdat', Buffer.alloc(512, 0x22));
    const strBuf = Buffer.from(iso6709, 'utf8');
    const xyzPayload = Buffer.alloc(4 + strBuf.length);
    xyzPayload.writeUInt16BE(strBuf.length, 0);
    xyzPayload.writeUInt16BE(0x15c7, 2);
    strBuf.copy(xyzPayload, 4);
    const xyzBox = makeBox(Buffer.from([0xa9, 0x78, 0x79, 0x7a]), xyzPayload);
    const udta = makeBox('udta', xyzBox);
    const moov = makeBox('moov', udta);
    return Buffer.concat([ftyp, mdat, moov]);
  };

  // Build PNG with eXIf chunk and WebP with EXIF chunk
  const pngTiff = buildTiffExif(1.3521, 103.8198, 'Pixel 9 Pro');
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngExifHdr = Buffer.alloc(8);
  pngExifHdr.writeUInt32BE(pngTiff.length, 0);
  pngExifHdr.write('eXIf', 4, 'ascii');
  const pngBuf = Buffer.concat([pngSig, pngExifHdr, pngTiff, Buffer.alloc(4)]);

  const webpExifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), buildTiffExif(48.8566, 2.3522, 'Galaxy S25')]);
  const webpChunkHdr = Buffer.alloc(8);
  webpChunkHdr.write('EXIF', 0, 'ascii');
  webpChunkHdr.writeUInt32LE(webpExifPayload.length, 4);
  const riffHdr = Buffer.alloc(12);
  riffHdr.write('RIFF', 0, 'ascii');
  riffHdr.writeUInt32LE(4 + webpChunkHdr.length + webpExifPayload.length, 4);
  riffHdr.write('WEBP', 8, 'ascii');
  const webpBuf = Buffer.concat([riffHdr, webpChunkHdr, webpExifPayload]);

  // 1. Direct parser assertions across PNG and WebP
  const pngMeta = parseMediaExifFromBuffer(pngBuf);
  assert.ok(pngMeta && Math.abs(pngMeta.gpsLat - 1.3521) < 0.01);
  assert.equal(pngMeta.locationLabel, 'Singapore');

  const webpMeta = parseMediaExifFromBuffer(webpBuf);
  assert.ok(webpMeta && Math.abs(webpMeta.gpsLat - 48.8566) < 0.01);
  assert.equal(webpMeta.locationLabel, 'Paris, France');

  // 2. End-to-end streaming uploads (HEIC, MOV, MP4) + automatic backfill + optional Google Maps config
  const ctx = await startTestServer({
    userKeys: 'map_key:map_user',
    googleMapsApiKey: 'AIzaTestMapKey123',
  });
  t.after(() => ctx.cleanup());
  const headers = { 'X-API-Key': 'map_key' };

  const heicBuf = buildHeicWithGps(35.6762, 139.6503, 'iPhone 16 Pro');
  const heicSha = crypto.createHash('sha256').update(heicBuf).digest('hex');
  const upHeic = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/heic',
      'X-File-Name': 'IMG_TOKYO.HEIC',
      'X-File-Sha256': heicSha,
      'X-Verify-Checksum': 'true',
      'X-Skip-Auto-Proxy': '1',
    },
    body: heicBuf,
  });
  assert.equal(upHeic.status, 200);
  const heicJson = await upHeic.json();
  assert.equal(heicJson.locationLabel, 'Tokyo, Japan');
  assert.ok(Math.abs(heicJson.gpsLat - 35.6762) < 0.01);

  const movBuf = buildMovWithGps('+03.1390+101.6869+050.0/', 'iPhone 16 Pro');
  const movSha = crypto.createHash('sha256').update(movBuf).digest('hex');
  const upMov = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'video/quicktime',
      'X-File-Name': 'VID_KL.MOV',
      'X-File-Sha256': movSha,
      'X-Verify-Checksum': 'true',
      'X-Skip-Auto-Proxy': '1',
    },
    body: movBuf,
  });
  assert.equal(upMov.status, 200);
  const movJson = await upMov.json();
  assert.equal(movJson.locationLabel, 'Kuala Lumpur, Malaysia');

  const mp4Buf = buildMp4WithXyz('+05.4141+100.3288/');
  const mp4Sha = crypto.createHash('sha256').update(mp4Buf).digest('hex');
  const upMp4 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'video/mp4',
      'X-File-Name': 'VID_PENANG.MP4',
      'X-File-Sha256': mp4Sha,
      'X-Verify-Checksum': 'true',
      'X-Skip-Auto-Proxy': '1',
    },
    body: mp4Buf,
  });
  assert.equal(upMp4.status, 200);
  const mp4Json = await upMp4.json();
  assert.equal(mp4Json.locationLabel, 'Penang, Malaysia');

  // 3. Test real legacy-index upgrade: persist a v1 hash-index with gpsLat=null & _exifScanned=true (no _exifVersion),
  // boot a fresh server with scanStorageOnStartup: false (no googleMapsApiKey), and verify GET /api/photos/map auto-backfills HEIC GPS!
  const legacyStorageDir = path.join(ctx.storageDir, 'map_user');
  const legacyDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-legacy-map-'));
  const heicDiskRel = String(heicJson.savedPath || '').replace(/^map_user\//, '');
  await fsp.writeFile(
    path.join(legacyDataDir, 'hash-index.json'),
    JSON.stringify({
      [heicSha]: {
        hash: heicSha,
        diskHash: heicSha,
        relativePath: heicDiskRel,
        originalName: 'IMG_TOKYO.HEIC',
        size: heicBuf.length,
        photoDate: '2026-05-12',
        gpsLat: null,
        gpsLng: null,
        locationLabel: null,
        _exifScanned: true,
      },
    })
  );
  const legacyCtx = await startTestServer({
    storageDir: legacyStorageDir,
    dataDir: legacyDataDir,
    scanStorageOnStartup: false,
  });
  t.after(async () => {
    await legacyCtx.cleanup();
    await fsp.rm(legacyDataDir, { recursive: true, force: true });
  });

  const legacyMapRes = await legacyCtx.request('/api/photos/map');
  assert.equal(legacyMapRes.status, 200);
  const legacyMapBody = await legacyMapRes.json();
  assert.equal(legacyMapBody.geoTaggedCount, 1);
  assert.equal(legacyMapBody.scannedNow, 1);
  assert.equal(legacyMapBody.newlyFoundGps, 1);
  assert.equal(legacyMapBody.mapConfig.googleMapsApiKey, null);
  assert.equal(legacyMapBody.mapConfig.defaultProvider, 'leaflet');
  assert.equal(legacyMapBody.clusters[0].label, 'Tokyo, Japan');

  // 4. Verify primary server with Google Maps key returns all 3 multi-format locations + Google config
  const mapRes = await ctx.request('/api/photos/map', { headers });
  assert.equal(mapRes.status, 200);
  const mapBody = await mapRes.json();
  assert.equal(mapBody.geoTaggedCount, 3);
  assert.equal(mapBody.mapConfig.googleMapsApiKey, 'AIzaTestMapKey123');
  assert.equal(mapBody.mapConfig.defaultProvider, 'google');
  assert.ok(mapBody.clusters.some((c) => c.label === 'Tokyo, Japan'));
  assert.ok(mapBody.clusters.some((c) => c.label === 'Kuala Lumpur, Malaysia'));
  assert.ok(mapBody.clusters.some((c) => c.label === 'Penang, Malaysia'));

  // 5. Verify webpage uses the real interactive map (no fake SVG / no Memories section) & custom album category input
  const webHtml = (await ctx.request('/')).buffer.toString('utf8');
  assert.ok(webHtml.includes('id="leafletMapCanvas"'));
  assert.ok(webHtml.includes('id="googleMapCanvas"'));
  assert.ok(webHtml.includes('id="mapRescanBtn"'));
  assert.ok(webHtml.includes('id="mapOpenGoogleLink"'));
  assert.equal(webHtml.includes('world-map-svg'), false);
  assert.equal(webHtml.includes('id="memoriesStrip"'), false);
  assert.ok(webHtml.includes('id="albumCustomCategoryInput"'));
  assert.equal(webHtml.includes('data-alb-cat="custom"'), false);
});

test('GET /api/photo/:hash/preview?size=thumb serves fast cached WebP/JPEG micro-thumbnails with ETag 304 and cleans up on delete', async (t) => {
  let sharp = null;
  try {
    sharp = require('sharp');
  } catch {
    sharp = null;
  }

  const ctx = await startTestServer({ userKeys: 'thumb_key:thumb_user' });
  t.after(() => ctx.cleanup());
  const headers = { 'X-API-Key': 'thumb_key' };

  // Build a real 1200x900 photo if sharp is available so WebP/JPEG downscaling & size reduction are verified end-to-end
  let imgBuf;
  if (sharp) {
    imgBuf = await sharp({
      create: { width: 1200, height: 900, channels: 3, background: { r: 249, g: 115, b: 22 } },
    })
      .jpeg({ quality: 95 })
      .toBuffer();
  } else {
    imgBuf = Buffer.from('synthetic-photo-bytes-when-sharp-unavailable');
  }
  const sha = crypto.createHash('sha256').update(imgBuf).digest('hex');

  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'SUNSET_1200.JPG',
      'X-File-Sha256': sha,
      'X-Verify-Checksum': 'true',
      'X-Skip-Auto-Proxy': '1',
    },
    body: imgBuf,
  });
  assert.equal(upRes.status, 200);

  // 1. Request micro-thumbnail with Accept: image/webp
  const thumb1 = await ctx.request(`/api/photo/${sha}/preview?size=thumb`, {
    headers: { ...headers, Accept: 'image/webp,image/*,*/*;q=0.8' },
  });
  assert.equal(thumb1.status, 200);
  assert.ok(String(thumb1.headers['cache-control'] || '').includes('immutable'));
  assert.ok(thumb1.headers.etag);

  if (sharp) {
    assert.equal(thumb1.headers['content-type'], 'image/webp');
    assert.equal(thumb1.headers['x-photo-variant'], 'thumb-webp');
    assert.equal(thumb1.headers['x-thumb-cache'], 'generated');
    assert.equal(String(thumb1.headers.vary || '').toLowerCase(), 'accept');
    assert.ok(thumb1.buffer.length > 0 && thumb1.buffer.length < imgBuf.length);

    // Verify thumbnail cached on local dataDir SSD
    const cachedWebpPath = path.join(ctx.dataDir, 'thumb-cache', 'thumb_user', `${sha}.webp`);
    const cachedStat = await fsp.stat(cachedWebpPath);
    assert.ok(cachedStat.size > 0);

    // 2. Second request hits local SSD cache immediately
    const thumb2 = await ctx.request(`/api/photo/${sha}/preview?size=thumb`, {
      headers: { ...headers, Accept: 'image/webp' },
    });
    assert.equal(thumb2.status, 200);
    assert.equal(thumb2.headers['x-thumb-cache'], 'hit');
    assert.equal(thumb2.headers.etag, thumb1.headers.etag);

    // 3. Conditional ETag returns 304 Not Modified with zero body
    const thumb304 = await ctx.request(`/api/photo/${sha}/preview?size=thumb`, {
      headers: { ...headers, Accept: 'image/webp', 'If-None-Match': thumb2.headers.etag },
    });
    assert.equal(thumb304.status, 304);
    assert.equal(thumb304.buffer.length, 0);

    // 4. Non-WebP clients get cached JPEG micro-thumbnail
    const thumbJpg = await ctx.request(`/api/photo/${sha}/preview?size=thumb`, {
      headers: { ...headers, Accept: 'image/jpeg' },
    });
    assert.equal(thumbJpg.status, 200);
    assert.equal(thumbJpg.headers['content-type'], 'image/jpeg');
    assert.equal(thumbJpg.headers['x-photo-variant'], 'thumb-jpeg');

    // 5. Full preview (Lightbox, no ?size=thumb) still returns full master/proxy
    const fullPreview = await ctx.request(`/api/photo/${sha}/preview`, { headers });
    assert.equal(fullPreview.status, 200);
    assert.equal(fullPreview.headers['x-photo-variant'], 'master');
    assert.equal(fullPreview.buffer.length, imgBuf.length);

    // 6. Permanently deleting the photo removes cached local SSD thumbnails too
    const delRes = await ctx.request(`/api/photo/${sha}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);
    let thumbExists = true;
    try {
      await fsp.access(cachedWebpPath);
    } catch {
      thumbExists = false;
    }
    assert.equal(thumbExists, false);
  }
});

test('Backend security hardening blocks path traversal, S3 tenant spoofing, JSON/URL attacks, brute-force, and session floods', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_sec:alice,bob_sec:bob',
    adminKey: 'super-secret-admin-key',
    s3Endpoint: 'http://127.0.0.1:9',
    s3Bucket: 'test-bucket',
    s3AccessKeyId: 'test-ak',
    s3SecretAccessKey: 'test-sk',
    rateLimitAuthFailMax: 3,
    rateLimitShareFailMax: 3,
    rateLimitApiMaxPerMin: 120,
    rateLimitHeavyMaxPerMin: 25,
  });
  t.after(() => ctx.cleanup());

  const aliceHeaders = { 'X-API-Key': 'alice_sec' };

  // 1. Security headers present and X-Powered-By disabled
  const healthRes = await ctx.request('/api/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers['x-powered-by'], undefined);
  assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(healthRes.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(healthRes.headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.ok(healthRes.headers['permissions-policy']);

  // 2. Malformed URL encoding & null-byte URL injection cleanly rejected (400)
  const badUrlRes = await ctx.request('/api/photos/%E0%A4%A', { headers: aliceHeaders });
  assert.equal(badUrlRes.status, 400);
  const nullByteRes = await ctx.request('/api/photos/abc%00def', { headers: aliceHeaders });
  assert.equal(nullByteRes.status, 400);

  // 3. Path traversal in POST /api/proxy/register blocked BEFORE writing anything to disk
  const evilPayload = Buffer.from('pwned-file-contents').toString('base64');
  const traversalRes = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: '../../../escaped_pwn',
      proxyHash: 'a'.repeat(64),
      proxyBase64: evilPayload,
    }),
  });
  assert.equal(traversalRes.status, 400);
  const escapedPath = path.resolve(ctx.storageDir, 'alice', '.proxies', '../../../escaped_pwn.jpg');
  let escapedExists = true;
  try {
    await fsp.access(escapedPath);
  } catch {
    escapedExists = false;
  }
  assert.equal(escapedExists, false);

  // 4. S3 cross-tenant objectKey spoofing & traversal blocked on POST /api/upload/confirm
  const crossTenantS3 = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      objectKey: 'bob/2026/2026-11-28/secret.jpg',
      expectedHash: 'b'.repeat(64),
    }),
  });
  assert.equal(crossTenantS3.status, 403);

  const traversalS3 = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      objectKey: 'alice/../bob/secret.jpg',
      expectedHash: 'b'.repeat(64),
    }),
  });
  assert.equal(traversalS3.status, 400);

  // 5. Prototype pollution stripped, deep JSON nesting rejected (400), oversized >2MB JSON rejected (413), bad JSON -> 400
  const protoRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: '{"name":"Safe Album","__proto__":{"pollutedKey":"yes"}}',
  });
  assert.equal(protoRes.status, 201);
  assert.equal(({}).pollutedKey, undefined);

  let deepObj = { leaf: 1 };
  for (let i = 0; i < 25; i++) deepObj = { nested: deepObj };
  const deepRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(deepObj),
  });
  assert.equal(deepRes.status, 400);

  const hugeJsonRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Big', pad: 'x'.repeat(2.4 * 1024 * 1024) }),
  });
  assert.equal(hugeJsonRes.status, 413);

  const badJsonRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: '{broken-json',
  });
  assert.equal(badJsonRes.status, 400);

  // 6. Malformed percent-encoded X-File-Name header handled safely without URIError crash
  const safeBytes = Buffer.from('photo-with-percent-filename-100%-safe');
  const safeSha = crypto.createHash('sha256').update(safeBytes).digest('hex');
  const pctUploadRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...aliceHeaders,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'SALE_100%_IMG.JPG',
      'X-Location-Label': '100%Sunny',
      'X-File-Sha256': safeSha,
      'X-Skip-Auto-Proxy': '1',
    },
    body: safeBytes,
  });
  assert.equal(pctUploadRes.status, 200);

  // 7. Share passcode brute-force lockout (async scrypt + 429 after 3 wrong guesses)
  const shareCreate = await ctx.request('/api/shares', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [safeSha], passcode: 'CorrectPass99' }),
  });
  assert.equal(shareCreate.status, 201);
  const shareToken = (await shareCreate.json()).share.token;

  for (let i = 0; i < 3; i++) {
    const wrong = await ctx.request(`/api/public/share/${shareToken}`, {
      headers: { 'X-Share-Passcode': `wrong-${i}` },
    });
    assert.equal(wrong.status, 401);
  }
  const lockedShare = await ctx.request(`/api/public/share/${shareToken}`, {
    headers: { 'X-Share-Passcode': 'CorrectPass99' },
  });
  assert.equal(lockedShare.status, 429);
  assert.ok(lockedShare.headers['retry-after']);

  // 8. Chunked upload per-user active session cap blocks spam with 429
  for (let i = 0; i < 10; i++) {
    const initOk = await ctx.request('/api/upload/chunked/init', {
      method: 'POST',
      headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: `clip_${i}.mp4`, fileSize: 1024 * 1024 }),
    });
    assert.equal(initOk.status, 201);
  }
  const initCap = await ctx.request('/api/upload/chunked/init', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'clip_overflow.mp4', fileSize: 1024 * 1024 }),
  });
  assert.equal(initCap.status, 429);

  // 9. Admin brute-force lockout after 3 failed ADMIN_KEY guesses (stealth 404 -> 429 + Retry-After)
  for (let i = 0; i < 3; i++) {
    const badAdmin = await ctx.request('/api/admin/overview', {
      headers: { 'X-Admin-Key': `wrong-admin-${i}` },
    });
    assert.equal(badAdmin.status, 404);
  }
  const lockedAdmin = await ctx.request('/api/admin/overview', {
    headers: { 'X-Admin-Key': 'super-secret-admin-key' },
  });
  assert.equal(lockedAdmin.status, 429);
  assert.ok(lockedAdmin.headers['retry-after']);
});

test('45. STORAGE_BACKEND=s3 (MEGA S4 full media + proxies mode) stores originals & proxies in S3, supports multipart, Range, 360px thumbs, shares, cleanup, and deletes', async (t) => {
  const s3Objects = new Map(); // pathname -> { buf, contentType, etag }
  const multipartUploads = new Map(); // uploadId -> { key, contentType, parts: Map<num, Buffer> }
  const stats = {
    puts: 0,
    gets: 0,
    heads: 0,
    deletes: 0,
    multipartInits: 0,
    multipartParts: 0,
    multipartCompletes: 0,
  };

  const mockMegaS4 = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const key = parsedUrl.pathname;
    const query = parsedUrl.searchParams;

    if (req.method === 'POST' && query.has('uploads')) {
      stats.multipartInits += 1;
      const uploadId = `mpu_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      multipartUploads.set(uploadId, {
        key,
        contentType: req.headers['content-type'] || 'application/octet-stream',
        parts: new Map(),
      });
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }

    if (req.method === 'POST' && query.has('uploadId')) {
      const uploadId = query.get('uploadId');
      const mpu = multipartUploads.get(uploadId);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (!mpu) {
          res.writeHead(404);
          res.end();
          return;
        }
        stats.multipartCompletes += 1;
        const orderedNums = Array.from(mpu.parts.keys()).sort((a, b) => a - b);
        const fullBuf = Buffer.concat(orderedNums.map((n) => mpu.parts.get(n)));
        const etag = `"${crypto.createHash('md5').update(fullBuf).digest('hex')}-${orderedNums.length}"`;
        s3Objects.set(mpu.key, { buf: fullBuf, contentType: mpu.contentType, etag });
        multipartUploads.delete(uploadId);
        res.writeHead(200, { 'Content-Type': 'application/xml', ETag: etag });
        res.end(`<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
      });
      return;
    }

    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const uploadId = query.get('uploadId');
        const partNumber = Number(query.get('partNumber'));
        if (uploadId && Number.isInteger(partNumber) && partNumber >= 1) {
          const mpu = multipartUploads.get(uploadId);
          if (!mpu) {
            res.writeHead(404);
            res.end();
            return;
          }
          stats.multipartParts += 1;
          mpu.parts.set(partNumber, body);
          const partEtag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
          res.writeHead(200, { ETag: partEtag });
          res.end();
          return;
        }
        stats.puts += 1;
        const etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
        s3Objects.set(key, {
          buf: body,
          contentType: req.headers['content-type'] || 'application/octet-stream',
          etag,
        });
        res.writeHead(200, { ETag: etag });
        res.end();
      });
      return;
    }

    if (req.method === 'HEAD') {
      stats.heads += 1;
      const obj = s3Objects.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Length': String(obj.buf.length),
        'Content-Type': obj.contentType,
        ETag: obj.etag,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      stats.gets += 1;
      const obj = s3Objects.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers['if-none-match'] === obj.etag && !req.headers.range) {
        res.writeHead(304, { ETag: obj.etag });
        res.end();
        return;
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader && /^bytes=\d+-\d*$/i.test(rangeHeader)) {
        const [startStr, endStr] = rangeHeader.slice(6).split('-');
        const start = Number(startStr);
        const end = endStr ? Math.min(obj.buf.length - 1, Number(endStr)) : obj.buf.length - 1;
        const slice = obj.buf.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': obj.contentType,
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${obj.buf.length}`,
          'Accept-Ranges': 'bytes',
          ETag: obj.etag,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': obj.contentType,
        'Content-Length': String(obj.buf.length),
        'Accept-Ranges': 'bytes',
        ETag: obj.etag,
      });
      res.end(obj.buf);
      return;
    }

    if (req.method === 'DELETE') {
      const uploadId = query.get('uploadId');
      if (uploadId) {
        multipartUploads.delete(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }
      stats.deletes += 1;
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise((resolve) => mockMegaS4.listen(0, '127.0.0.1', resolve));
  const s3Port = mockMegaS4.address().port;

  const ctx = await startTestServer({
    storageBackend: 'mega-s4', // verifies alias normalization -> 's3'
    s3Endpoint: `http://127.0.0.1:${s3Port}`,
    s3Bucket: 'photohub-mega-s4',
    s3Prefix: 'vault',
    s3AccessKeyId: 'mega-access',
    s3SecretAccessKey: 'mega-secret',
    s3ForcePathStyle: true,
    s3StreamProxy: true,
    s3MultipartThresholdMb: 5,
    s3MultipartPartSizeMb: 5,
    userKeys: 'alicekey:alice',
    rateLimitEnabled: false,
  });

  t.after(async () => {
    await ctx.cleanup();
    await new Promise((resolve) => mockMegaS4.close(resolve));
  });

  const aliceHeaders = { 'X-API-Key': 'alicekey' };

  async function listLocalStorageFiles(dir) {
    const found = [];
    async function walk(d) {
      let entries = [];
      try {
        entries = await fsp.readdir(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else found.push(p);
      }
    }
    await walk(dir);
    return found;
  }

  // 1. Health, Auth Config & WhoAmI report storageBackend: 's3'
  const healthBody = await (await ctx.request('/api/health')).json();
  assert.equal(healthBody.storageBackend, 's3');
  assert.equal(healthBody.s3Enabled, true);
  const authCfgBody = await (await ctx.request('/api/auth/config')).json();
  assert.equal(authCfgBody.storageBackend, 's3');
  const whoamiBody = await (await ctx.request('/api/whoami', { headers: aliceHeaders })).json();
  assert.equal(whoamiBody.storageBackend, 's3');
  assert.equal(whoamiBody.s3Enabled, true);

  // 2. Upload real JPEG via raw binary stream -> stored in S3 (NOT on local storageDir), background proxyQueue generates S3 proxy + dHash
  const sharp = require('sharp');
  const realJpegA = await sharp({
    create: { width: 900, height: 600, channels: 3, background: { r: 220, g: 120, b: 60 } },
  })
    .jpeg({ quality: 88 })
    .toBuffer();
  const hashA = crypto.createHash('sha256').update(realJpegA).digest('hex');

  const upA = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...aliceHeaders,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'SUNSET_S4.JPG',
      'X-Created-At': '2026-11-28T10:00:00Z',
      'X-File-Sha256': hashA,
      'X-Verify-Checksum': 'strict',
      'X-Upload-Source': 'web',
    },
    body: realJpegA,
  });
  assert.equal(upA.status, 200);
  const upABody = await upA.json();
  assert.equal(upABody.success, true);
  assert.equal(upABody.storageType, 's3');
  assert.equal(upABody.checksumVerified, true);
  assert.ok(upABody.savedPath.startsWith('vault/alice/2026/2026-11-28/'));
  assert.equal(upABody.proxyQueued, true);

  // Wait for background proxyQueue to fetch from S3, transcode, upload proxy to S3, and analyze dHash/blurScore
  await ctx.app.locals.proxyQueue.waitForIdle(10000);

  const s3MasterKeyA = `/photohub-mega-s4/${upABody.savedPath}`;
  const s3ProxyKeyA = `/photohub-mega-s4/vault/alice/.proxies/${hashA}.jpg`;
  assert.ok(s3Objects.has(s3MasterKeyA), 'Master JPEG should be stored in MEGA S4');
  assert.equal(Buffer.compare(s3Objects.get(s3MasterKeyA).buf, realJpegA), 0);
  assert.ok(s3Objects.has(s3ProxyKeyA), 'Auto-generated image proxy should be stored in MEGA S4');
  assert.deepEqual(await listLocalStorageFiles(ctx.storageDir), [], 'Local STORAGE_DIR must remain empty in S3 mode');

  // 3. 360px grid thumbnail is pre-warmed by background ProxyQueue onto local SSD DATA_DIR/thumb-cache (0 S3 GETs!)
  //    AND also regenerates on-demand from the S3 proxy if cleared from local SSD cache
  const getsBeforeThumb = stats.gets;
  const thumbWarm = await ctx.request(`/api/photo/${hashA}/preview?size=thumb`, {
    headers: { ...aliceHeaders, Accept: 'image/webp,image/*,*/*' },
  });
  assert.equal(thumbWarm.status, 200);
  assert.equal(thumbWarm.headers['x-thumb-cache'], 'hit');
  assert.equal(thumbWarm.headers['x-photo-variant'], 'thumb-webp');
  assert.equal(thumbWarm.headers['content-type'], 'image/webp');
  assert.ok(thumbWarm.buffer.length > 50 && thumbWarm.buffer.length < realJpegA.length);
  assert.equal(stats.gets, getsBeforeThumb, 'Pre-warmed SSD thumb must serve with 0 S3 calls');

  // Clear local SSD thumb to verify on-demand S3 proxy -> SSD generation & subsequent cache hit
  await fsp.unlink(path.join(ctx.dataDir, 'thumb-cache', 'alice', `${hashA}.webp`));
  const thumb1 = await ctx.request(`/api/photo/${hashA}/preview?size=thumb`, {
    headers: { ...aliceHeaders, Accept: 'image/webp,image/*,*/*' },
  });
  assert.equal(thumb1.status, 200);
  assert.equal(thumb1.headers['x-thumb-cache'], 'generated');
  assert.equal(thumb1.headers['x-photo-variant'], 'thumb-webp');
  assert.equal(thumb1.headers['content-type'], 'image/webp');
  assert.ok(thumb1.buffer.length > 50 && thumb1.buffer.length < realJpegA.length);
  assert.equal(stats.gets, getsBeforeThumb + 1, 'Cold SSD thumb fetch should read S3 proxy once');

  const thumb2 = await ctx.request(`/api/photo/${hashA}/preview?size=thumb`, {
    headers: { ...aliceHeaders, Accept: 'image/webp,image/*,*/*' },
  });
  assert.equal(thumb2.status, 200);
  assert.equal(thumb2.headers['x-thumb-cache'], 'hit');
  assert.equal(stats.gets, getsBeforeThumb + 1, 'Second thumb fetch must hit local SSD cache with 0 S3 calls');

  // 4. Full preview streams S3 proxy (200, no 302 CORS redirect) & master download supports Range 206 + ETag 304
  const fullPreview = await ctx.request(`/api/photo/${hashA}/preview`, { headers: aliceHeaders });
  assert.equal(fullPreview.status, 200);
  assert.equal(fullPreview.headers['x-photo-variant'], 'proxy');
  assert.equal(Buffer.compare(fullPreview.buffer, s3Objects.get(s3ProxyKeyA).buf), 0);

  const masterFull = await ctx.request(`/api/photo/${hashA}`, { headers: aliceHeaders });
  assert.equal(masterFull.status, 200);
  assert.equal(Buffer.compare(masterFull.buffer, realJpegA), 0);
  assert.ok(masterFull.headers.etag);

  const master304 = await ctx.request(`/api/photo/${hashA}`, {
    headers: { ...aliceHeaders, 'If-None-Match': masterFull.headers.etag },
  });
  assert.equal(master304.status, 304);

  const masterRange = await ctx.request(`/api/photo/${hashA}`, {
    headers: { ...aliceHeaders, Range: 'bytes=0-63' },
  });
  assert.equal(masterRange.status, 206);
  assert.equal(masterRange.buffer.length, 64);
  assert.equal(Buffer.compare(masterRange.buffer, realJpegA.subarray(0, 64)), 0);

  // 5. Multipart upload + mobile proxy registration + streaming video proxy -> ALL stored in S3
  const realJpegB = await sharp({
    create: { width: 800, height: 600, channels: 3, background: { r: 215, g: 122, b: 64 } },
  })
    .jpeg({ quality: 86 })
    .toBuffer();
  const hashB = crypto.createHash('sha256').update(realJpegB).digest('hex');
  const boundary = '----PhotoHubS4Boundary';
  const mpBody = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="BEACH_S4.JPG"\r\nContent-Type: image/jpeg\r\n\r\n`
    ),
    realJpegB,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const upB = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...aliceHeaders,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'X-Skip-Auto-Proxy': '1',
    },
    body: mpBody,
  });
  assert.equal(upB.status, 200);
  const upBBody = await upB.json();
  assert.equal(upBBody.storageType, 's3');

  const mobileImgProxy = Buffer.from('MOBILE_PROXY_JPEG_BYTES_S4');
  const mobileVidProxy = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_VIDEO_PROXY_S4');
  const regRes = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: hashB,
      proxyHash: crypto.createHash('sha256').update(mobileImgProxy).digest('hex'),
      proxyBase64: mobileImgProxy.toString('base64'),
    }),
  });
  assert.equal(regRes.status, 200);
  const regBody = await regRes.json();
  assert.equal(regBody.proxyStorageType, 's3');
  assert.ok(s3Objects.has(`/photohub-mega-s4/vault/alice/.proxies/${hashB}.jpg`));

  const vidStreamRes = await ctx.request(`/api/proxy/${hashB}/video`, {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'video/mp4' },
    body: mobileVidProxy,
  });
  assert.equal(vidStreamRes.status, 200);
  const vidStreamBody = await vidStreamRes.json();
  assert.equal(vidStreamBody.videoProxyStorageType, 's3');
  assert.ok(s3Objects.has(`/photohub-mega-s4/vault/alice/.proxies/${hashB}.mp4`));

  const vidRangeRes = await ctx.request(`/api/photo/${hashB}/video-proxy`, {
    headers: { ...aliceHeaders, Range: 'bytes=0-15' },
  });
  assert.equal(vidRangeRes.status, 206);
  assert.equal(vidRangeRes.headers['x-photo-variant'], 'video-proxy');
  assert.equal(Buffer.compare(vidRangeRes.buffer, mobileVidProxy.subarray(0, 16)), 0);

  // Explicit server-side POST /api/proxy/generate on S3 master works & writes proxy to S3
  const genRes = await ctx.request('/api/proxy/generate', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ masterHash: hashB }),
  });
  assert.equal(genRes.status, 200);
  const genBody = await genRes.json();
  assert.equal(genBody.success, true);
  assert.equal(genBody.photo.hasPreview, true);

  // 6. Chunked upload > 5 MiB threshold triggers real S3 Multipart Upload & reassembles exact SHA-256
  const largeVideoBytes = Buffer.alloc(5 * 1024 * 1024 + 512 * 1024, 0x5a);
  largeVideoBytes.write('PHOTOHUB_4K_S4_HEAD', 0);
  largeVideoBytes.write('PHOTOHUB_4K_S4_TAIL', largeVideoBytes.length - 19);
  const largeVideoHash = crypto.createHash('sha256').update(largeVideoBytes).digest('hex');

  const initChunkRes = await ctx.request('/api/upload/chunked/init', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: 'CLIP_4K_S4.MP4',
      mimeType: 'video/mp4',
      fileSize: largeVideoBytes.length,
      chunkSize: 3 * 1024 * 1024,
      expectedHash: largeVideoHash,
      strictChecksum: true,
    }),
  });
  assert.equal(initChunkRes.status, 201);
  const { uploadId, totalChunks, chunkSize } = await initChunkRes.json();
  assert.equal(totalChunks, 2);

  for (let i = 0; i < totalChunks; i++) {
    const slice = largeVideoBytes.subarray(i * chunkSize, Math.min(largeVideoBytes.length, (i + 1) * chunkSize));
    const partRes = await ctx.request(`/api/upload/chunked/${uploadId}/part/${i}`, {
      method: 'PUT',
      headers: { ...aliceHeaders, 'Content-Type': 'application/octet-stream' },
      body: slice,
    });
    assert.equal(partRes.status, 200);
  }
  const completeChunkRes = await ctx.request(`/api/upload/chunked/${uploadId}/complete`, {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json', 'X-Skip-Auto-Proxy': '1' },
    body: JSON.stringify({ expectedHash: largeVideoHash, strictChecksum: true }),
  });
  assert.equal(completeChunkRes.status, 200);
  const completeBody = await completeChunkRes.json();
  assert.equal(completeBody.storageType, 's3');
  assert.equal(completeBody.serverSha256, largeVideoHash);
  assert.equal(stats.multipartInits, 1, 'Large file (>5 MiB threshold) must initiate S3 Multipart Upload');
  assert.equal(stats.multipartParts, 2, '5.5 MiB file with 5 MiB part size must upload 2 S3 parts');
  assert.equal(stats.multipartCompletes, 1, 'S3 Multipart Upload must complete cleanly');
  const storedVideo = s3Objects.get(`/photohub-mega-s4/${completeBody.savedPath}`);
  assert.ok(storedVideo);
  assert.equal(
    crypto.createHash('sha256').update(storedVideo.buf).digest('hex'),
    largeVideoHash
  );
  assert.deepEqual(await listLocalStorageFiles(ctx.storageDir), [], 'Local STORAGE_DIR must have 0 media files after chunked S3 upload');

  // 7. Smart Cleanup scans S3 photos cleanly
  const cleanupRes = await ctx.request('/api/photos/cleanup-suggestions?scan=1', { headers: aliceHeaders });
  assert.equal(cleanupRes.status, 200);
  const cleanupBody = await cleanupRes.json();
  assert.equal(cleanupBody.success, true);
  assert.ok(cleanupBody.summary.analyzedCount >= 2, 'Smart Cleanup should analyze S3 photos');

  // 8. Public Share streams S3 proxy preview, S3 download, and S3 ZIP without CORS redirects
  const shareRes = await ctx.request('/api/shares', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [hashA, hashB], title: 'MEGA S4 Trip' }),
  });
  assert.equal(shareRes.status, 201);
  const shareToken = (await shareRes.json()).share.token;

  const pubPreview = await ctx.request(`/api/public/share/${shareToken}/preview/${hashA}`);
  assert.equal(pubPreview.status, 200);
  assert.equal(Buffer.compare(pubPreview.buffer, s3Objects.get(s3ProxyKeyA).buf), 0);

  const pubDownload = await ctx.request(`/api/public/share/${shareToken}/download/${hashA}`);
  assert.equal(pubDownload.status, 200);
  assert.equal(Buffer.compare(pubDownload.buffer, realJpegA), 0);

  const pubZip = await ctx.request(`/api/public/share/${shareToken}/download-zip`);
  assert.equal(pubZip.status, 200);
  assert.equal(pubZip.buffer.subarray(0, 2).toString('ascii'), 'PK');

  // 9. DELETE /api/photo/:hash deletes master + image proxy + video proxy from S3 AND cleans local thumb-cache
  const delB = await ctx.request(`/api/photo/${hashB}`, {
    method: 'DELETE',
    headers: aliceHeaders,
  });
  assert.equal(delB.status, 200);
  assert.equal(s3Objects.has(`/photohub-mega-s4/${upBBody.savedPath}`), false, 'S3 master should be deleted');
  assert.equal(s3Objects.has(`/photohub-mega-s4/vault/alice/.proxies/${hashB}.jpg`), false, 'S3 image proxy should be deleted');
  assert.equal(s3Objects.has(`/photohub-mega-s4/vault/alice/.proxies/${hashB}.mp4`), false, 'S3 video proxy should be deleted');

  const pathExists = (p) => fsp.access(p).then(() => true, () => false);
  const cachedThumbPathA = path.join(ctx.dataDir, 'thumb-cache', 'alice', `${hashA}.webp`);
  assert.equal(await pathExists(cachedThumbPathA), true);
  const delA = await ctx.request(`/api/photo/${hashA}`, {
    method: 'DELETE',
    headers: aliceHeaders,
  });
  assert.equal(delA.status, 200);
  assert.equal(s3Objects.has(s3MasterKeyA), false);
  assert.equal(s3Objects.has(s3ProxyKeyA), false);
  assert.equal(await pathExists(cachedThumbPathA), false, 'Local SSD thumb-cache should be removed on delete');
});

test('46. STORAGE_BACKEND=disk (default) preserves direct-to-server local storage even when S3 credentials are configured', async (t) => {
  const pathExists = (p) => fsp.access(p).then(() => true, () => false);
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const key = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      });
    } else if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(buf.length) });
      res.end();
    } else if (req.method === 'GET') {
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(buf.length) });
      res.end(buf);
    } else {
      res.writeHead(405);
      res.end();
    }
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const s3Port = mockS3.address().port;

  // Notice storageBackend is NOT set -> defaults to 'disk'
  const ctx = await startTestServer({
    s3Endpoint: `http://127.0.0.1:${s3Port}`,
    s3Bucket: 'hybrid-bucket',
    s3AccessKeyId: 'key',
    s3SecretAccessKey: 'secret',
    rateLimitEnabled: false,
  });
  t.after(async () => {
    await ctx.cleanup();
    await new Promise((resolve) => mockS3.close(resolve));
  });

  const health = await (await ctx.request('/api/health')).json();
  assert.equal(health.storageBackend, 'disk');
  assert.equal(health.s3Enabled, true);

  // Direct upload goes to local STORAGE_DIR (NOT S3!)
  const diskPhoto = Buffer.from('DIRECT_TO_SERVER_DISK_BYTES_2026');
  const diskHash = crypto.createHash('sha256').update(diskPhoto).digest('hex');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'LOCAL_DISK.JPG',
      'X-File-Sha256': diskHash,
      'X-Skip-Auto-Proxy': '1',
    },
    body: diskPhoto,
  });
  assert.equal(upRes.status, 200);
  const upBody = await upRes.json();
  assert.equal(upBody.success, true);
  assert.equal(await pathExists(path.join(ctx.storageDir, upBody.savedPath)), true, 'Direct upload must stay on local disk');
  assert.equal(s3Objects.size, 0, 'S3 bucket must remain untouched by direct uploads in disk mode');

  // Proxy registration for a disk master also stays on local disk
  const diskProxy = Buffer.from('LOCAL_DISK_PROXY_BYTES');
  const regRes = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: diskHash,
      proxyHash: crypto.createHash('sha256').update(diskProxy).digest('hex'),
      proxyBase64: diskProxy.toString('base64'),
    }),
  });
  assert.equal(regRes.status, 200);
  assert.equal((await regRes.json()).proxyStorageType, 'disk');
  assert.equal(await pathExists(path.join(ctx.storageDir, '.proxies', `${diskHash}.jpg`)), true);
  assert.equal(s3Objects.size, 0);

  // Explicit presign + confirm S3 flow STILL works seamlessly alongside local disk photos
  const hybridS3Bytes = Buffer.from('HYBRID_S3_PRESIGN_BYTES');
  const hybridHash = crypto.createHash('sha256').update(hybridS3Bytes).digest('hex');
  const presign = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'HYBRID.JPG', expectedHash: hybridHash, fileSize: hybridS3Bytes.length }),
    })
  ).json();
  assert.equal(presign.success, true);
  assert.equal((await fetch(presign.uploadUrl, { method: 'PUT', body: hybridS3Bytes })).status, 200);
  const confirm = await (
    await ctx.request('/api/upload/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objectKey: presign.objectKey, expectedHash: hybridHash, fileName: 'HYBRID.JPG' }),
    })
  ).json();
  assert.equal(confirm.success, true);
  assert.equal(confirm.storageType, 's3');

  // Both local disk photo and S3 photo coexist cleanly in GET /api/photos & GET /api/photo/:hash
  const dlDisk = await ctx.request(`/api/photo/${diskHash}`);
  assert.equal(dlDisk.status, 200);
  assert.equal(Buffer.compare(dlDisk.buffer, diskPhoto), 0);

  const dlS3 = await ctx.request(`/api/photo/${hybridHash}`);
  assert.equal(dlS3.status, 200);
  assert.equal(Buffer.compare(dlS3.buffer, hybridS3Bytes), 0);
});

test('47. Bulk-upload rate limits isolate verified users on the same IP, allow rapid chunked init & queued proxy gen, while keeping heavy/unauth protections strict', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'alice_bulk:alice,bob_bulk:bob',
    rateLimitEnabled: true,
    rateLimitApiMaxPerMin: 30,
    rateLimitMediaMaxPerMin: 80,
    rateLimitHeavyMaxPerMin: 5,
    rateLimitAuthFailMax: 3,
  });
  t.after(() => ctx.cleanup());

  const aliceHeaders = { 'X-API-Key': 'alice_bulk' };
  const bobHeaders = { 'X-API-Key': 'bob_bulk' };

  // 1. Rapid chunked upload init+abort (12 consecutive videos > HEAVY_OP_MAX_PER_MIN=5) does NOT trigger 429
  for (let i = 0; i < 12; i++) {
    const initRes = await ctx.request('/api/upload/chunked/init', {
      method: 'POST',
      headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: `bulk_4k_${i}.mp4`, fileSize: 20 * 1024 * 1024 }),
    });
    assert.equal(initRes.status, 201, `Chunked init #${i} should succeed without hitting 5/min heavy limiter`);
    const { uploadId } = await initRes.json();
    const abortRes = await ctx.request(`/api/upload/chunked/${uploadId}`, {
      method: 'DELETE',
      headers: aliceHeaders,
    });
    assert.equal(abortRes.status, 200);
  }

  // 2. Per-user bucket isolation on the same IP: exhausting Alice's general /api/albums limit (30/min)
  //    never blocks Bob on the same IP, and never blocks Alice's dedicated media-transfer bucket!
  for (let i = 0; i < 30; i++) {
    const r = await ctx.request('/api/albums', { headers: aliceHeaders });
    assert.equal(r.status, 200);
  }
  const aliceLimited = await ctx.request('/api/albums', { headers: aliceHeaders });
  assert.equal(aliceLimited.status, 429);
  assert.ok(aliceLimited.headers['retry-after']);

  const bobUnaffected = await ctx.request('/api/albums', { headers: bobHeaders });
  assert.equal(bobUnaffected.status, 200, 'Bob on the same IP must have an independent per-user rate limit bucket');

  const aliceMediaStillFlows = await ctx.request(`/api/check/${'a'.repeat(64)}`, { headers: aliceHeaders });
  assert.equal(aliceMediaStillFlows.status, 200, 'Authenticated media bucket stays available during bulk uploads');

  // 3. POST /api/proxy/generate queues 4 concurrent requests cleanly without premature 2-concurrent 429
  const sharp = require('sharp');
  const uploadedHashes = [];
  for (let i = 0; i < 4; i++) {
    const jpg = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 40 * i + 20, g: 120, b: 200 } },
    })
      .jpeg({ quality: 82 })
      .toBuffer();
    const h = crypto.createHash('sha256').update(jpg).digest('hex');
    const up = await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        ...bobHeaders,
        'Content-Type': 'image/jpeg',
        'X-File-Name': `BULK_PROXY_${i}.JPG`,
        'X-File-Sha256': h,
        'X-Skip-Auto-Proxy': '1',
      },
      body: jpg,
    });
    assert.equal(up.status, 200);
    uploadedHashes.push(h);
  }
  const genResponses = await Promise.all(
    uploadedHashes.map((h) =>
      ctx.request('/api/proxy/generate', {
        method: 'POST',
        headers: { ...bobHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ masterHash: h }),
      })
    )
  );
  for (const r of genResponses) {
    assert.equal(r.status, 200, '4 concurrent proxy/generate requests should queue smoothly without 429');
  }

  // 4. Genuinely heavy endpoints (cleanup-suggestions) still strictly enforce heavyOpLimiter (5/min)
  for (let i = 0; i < 5; i++) {
    const c = await ctx.request('/api/photos/cleanup-suggestions?scan=0', { headers: bobHeaders });
    assert.equal(c.status, 200);
  }
  const heavyBlocked = await ctx.request('/api/photos/cleanup-suggestions?scan=0', { headers: bobHeaders });
  assert.equal(heavyBlocked.status, 429);

  // 5. Unauthenticated attacker varying fake API keys still hits IP-based brute-force lockout (429)
  for (let i = 0; i < 3; i++) {
    const bad = await ctx.request('/api/albums', { headers: { 'X-API-Key': `fake_key_${i}` } });
    assert.equal(bad.status, 401);
  }
  const lockedAttacker = await ctx.request('/api/albums', { headers: { 'X-API-Key': 'fake_key_999' } });
  assert.equal(lockedAttacker.status, 429);
});

test('48. NVIDIA NVENC transcode config, FFmpeg arg builder, capabilities telemetry, and Windows/WSL2 GPU Docker files are configured cleanly', async (t) => {
  const { getConfig } = require('../src/config/env');
  const {
    buildVideoEncodeArgs,
    configureProxyService,
    getCapabilities,
  } = require('../src/services/proxyService');

  // 1. Env normalization for VIDEO_HWACCEL, NVENC_PRESET, and concurrency
  const nvCfg = getConfig({ videoHwaccel: 'CUDA', nvencPreset: 'p5', ffmpegConcurrency: 3, proxyQueueConcurrency: 4 });
  assert.equal(nvCfg.videoTranscode.hwaccel, 'nvenc');
  assert.equal(nvCfg.videoTranscode.nvencPreset, 'p5');
  assert.equal(nvCfg.videoTranscode.ffmpegConcurrency, 3);
  assert.equal(nvCfg.videoTranscode.proxyQueueConcurrency, 4);

  const cpuCfg = getConfig({ videoHwaccel: 'software', nvencPreset: 'invalid' });
  assert.equal(cpuCfg.videoTranscode.hwaccel, 'cpu');
  assert.equal(cpuCfg.videoTranscode.nvencPreset, 'p4');

  // 2. FFmpeg argument builder produces valid Turing NVENC args and CPU libx264 fallback args
  const nvencArgs = buildVideoEncodeArgs({
    sourcePath: '/storage/in.mov',
    videoTmp: '/storage/.proxies/abc.tmp.mp4',
    targetHeight: 720,
    qualityNum: 0.72,
    normMaster: 'deadbeef',
    useNvenc: true,
    nvencPreset: 'p4',
  });
  assert.ok(nvencArgs.includes('h264_nvenc'));
  assert.ok(nvencArgs.includes('-rc') && nvencArgs.includes('vbr'));
  assert.ok(nvencArgs.includes('-cq') && nvencArgs.includes('28'));
  assert.ok(nvencArgs.includes('-b:v') && nvencArgs.includes('0'));
  assert.ok(nvencArgs.includes('-preset') && nvencArgs.includes('p4'));
  assert.ok(nvencArgs.includes('+faststart'));

  const cpuArgs = buildVideoEncodeArgs({
    sourcePath: '/storage/in.mov',
    videoTmp: '/storage/.proxies/abc.tmp.mp4',
    targetHeight: 720,
    qualityNum: 0.85,
    normMaster: 'deadbeef',
    useNvenc: false,
  });
  assert.ok(cpuArgs.includes('libx264'));
  assert.ok(cpuArgs.includes('-crf') && cpuArgs.includes('24'));
  assert.ok(!cpuArgs.includes('h264_nvenc'));

  // 3. Forced CPU mode disables NVENC cleanly and exposes telemetry on /api/health
  const ctx = await startTestServer({ videoHwaccel: 'cpu', ffmpegConcurrency: 2 });
  t.after(async () => {
    configureProxyService({ hwaccel: 'auto', nvencPreset: 'p4', ffmpegConcurrency: 0 });
    await ctx.cleanup();
  });

  const caps = await getCapabilities();
  assert.equal(caps.nvenc, false);
  assert.equal(caps.hwaccelMode, 'cpu');
  assert.equal(caps.ffmpegConcurrency, 2);

  const health = await (await ctx.request('/api/health')).json();
  assert.equal(health.success, true);
  assert.equal(health.nvencEnabled, false);
  assert.ok('videoEncoder' in health);

  // 4. Verify Windows/WSL2-ready Dockerfile.gpu and docker-gpu.yml (or docker-compose.gpu.yml) exist with NVIDIA glibc setup
  const dockerfileGpu = await fsp.readFile(path.resolve(__dirname, '..', 'Dockerfile.gpu'), 'utf8');
  assert.ok(dockerfileGpu.includes('node:22-bookworm-slim'), 'Dockerfile.gpu must use glibc Debian base for NVIDIA libraries');
  assert.ok(dockerfileGpu.includes('NVIDIA_DRIVER_CAPABILITIES=compute,video,utility'));
  assert.ok(dockerfileGpu.includes('ffmpeg'));

  const gpuComposePath = await fsp
    .access(path.resolve(__dirname, '..', 'docker-gpu.yml'))
    .then(() => path.resolve(__dirname, '..', 'docker-gpu.yml'))
    .catch(() => path.resolve(__dirname, '..', 'docker-compose.gpu.yml'));
  const composeGpu = await fsp.readFile(gpuComposePath, 'utf8');
  assert.ok(composeGpu.includes('dockerfile: Dockerfile.gpu'));
  assert.ok(composeGpu.includes('driver: nvidia'));
  assert.ok(composeGpu.includes('NVIDIA_DRIVER_CAPABILITIES=compute,video,utility'));
  assert.ok(composeGpu.includes('VIDEO_HWACCEL'));
});

test('49. Direct allocated storage-node media config, CORS preflight caching, and cross-origin thumbnail fetch work cleanly', async (t) => {
  const ctx = await startTestServer({
    publicUrl: 'https://gpu1.example.com',
    corsAllowedOrigins: 'https://web.example.com,https://photos.example.com',
    directNodeMedia: true,
    userKeys: 'alice_direct:alice',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  // 1. /api/auth/config advertises directNodeMedia: true (and supports opting out with false)
  const cfg = await (await ctx.request('/api/auth/config')).json();
  assert.equal(cfg.directNodeMedia, true);

  const ctxDisabled = await startTestServer({ directNodeMedia: false });
  t.after(() => ctxDisabled.cleanup());
  const cfgOff = await (await ctxDisabled.request('/api/auth/config')).json();
  assert.equal(cfgOff.directNodeMedia, false);

  // 2. Allowed webpage origin gets 204 preflight with 24h Access-Control-Max-Age & exposed headers
  const preflightOk = await ctx.request('/api/photo/abc/preview?size=thumb', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://web.example.com',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'Authorization,Accept',
    },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers['access-control-allow-origin'], 'https://web.example.com');
  assert.equal(preflightOk.headers['access-control-max-age'], '86400');
  assert.ok(String(preflightOk.headers['access-control-expose-headers'] || '').includes('X-Thumb-Cache'));
  assert.ok(String(preflightOk.headers['access-control-expose-headers'] || '').includes('Retry-After'));

  // Untrusted origin does NOT receive Access-Control-Allow-Origin
  const untrusted = await ctx.request('/api/auth/config', {
    headers: { Origin: 'https://evil.example.org' },
  });
  assert.equal(untrusted.headers['access-control-allow-origin'], undefined);

  // 3. Cross-origin thumbnail fetch directly from the storage node succeeds with CORS headers
  const sharp = require('sharp');
  const jpg = await sharp({
    create: { width: 640, height: 480, channels: 3, background: { r: 80, g: 160, b: 220 } },
  })
    .jpeg({ quality: 84 })
    .toBuffer();
  const sha = crypto.createHash('sha256').update(jpg).digest('hex');
  const up = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_direct',
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'DIRECT_NODE.JPG',
      'X-File-Sha256': sha,
      'X-Skip-Auto-Proxy': '1',
    },
    body: jpg,
  });
  assert.equal(up.status, 200);

  const directThumb = await ctx.request(`/api/photo/${sha}/preview?size=thumb`, {
    headers: {
      'X-API-Key': 'alice_direct',
      Origin: 'https://photos.example.com',
      Accept: 'image/webp,image/*,*/*',
    },
  });
  assert.equal(directThumb.status, 200);
  assert.equal(directThumb.headers['access-control-allow-origin'], 'https://photos.example.com');
  assert.equal(directThumb.headers['x-thumb-cache'], 'generated');

  // 4. Web app implements probe, Mixed Content guard, and live gateway fallback; FEATURES.md exists
  const webJs = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8');
  assert.ok(webJs.includes('probeDirectStorageNode'));
  assert.ok(webJs.includes('canUseDirectNodeUrl'));
  assert.ok(webJs.includes('forceGateway: true'));

  const featuresDoc = await fsp.readFile(path.resolve(__dirname, '..', 'FEATURES.md'), 'utf8');
  assert.ok(featuresDoc.includes('Direct Allocated Storage-Node Fetching'));
});

test('50. Changing a user storage node routes webpage & /api/web-node/* live to the newly allocated node instead of serving stale VPS local drive media', async (t) => {
  const { signToken, verifyToken } = require('../src/models/userModel');
  const sharedSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const tmpGpu = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-gpu-node-'));
  const tmpGw = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-vps-gw-'));
  const tmpCustomGw = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-custom-gw-'));

  const gpuApp = await createApp({
    port: 0,
    storageDir: path.join(tmpGpu, 'uploads'),
    dataDir: path.join(tmpGpu, 'data'),
    authSessionSecret: sharedSecret,
    requireAuth: true,
    nodeId: 'gpu1',
    rateLimitEnabled: false,
  });
  const gpuServer = await new Promise((resolve) => {
    const s = gpuApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const gpuBaseUrl = `http://127.0.0.1:${gpuServer.address().port}`;

  const gwApp = await createApp({
    port: 0,
    storageDir: path.join(tmpGw, 'uploads'),
    dataDir: path.join(tmpGw, 'data'),
    authSessionSecret: sharedSecret,
    requireAuth: true,
    nodeId: 'vps1',
    publicUrl: '',
    publicWebUrl: '',
    storageNodes: `gpu1=${gpuBaseUrl}`,
    userNodeMap: 'alice@example.com=gpu1',
    rateLimitEnabled: false,
  });
  const gwServer = await new Promise((resolve) => {
    const s = gwApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const gwBaseUrl = `http://127.0.0.1:${gwServer.address().port}`;

  // Second gateway using ONLY a custom URL in USER_NODE_MAP (STORAGE_NODES intentionally empty)
  const customGwApp = await createApp({
    port: 0,
    storageDir: path.join(tmpCustomGw, 'uploads'),
    dataDir: path.join(tmpCustomGw, 'data'),
    authSessionSecret: sharedSecret,
    requireAuth: true,
    nodeId: '',
    publicUrl: '',
    publicWebUrl: '',
    gatewayUrl: '',
    storageNodes: '',
    userNodeMap: `bob@example.com=${gpuBaseUrl}`,
    rateLimitEnabled: false,
  });
  const customGwServer = await new Promise((resolve) => {
    const s = customGwApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const customGwBaseUrl = `http://127.0.0.1:${customGwServer.address().port}`;

  t.after(async () => {
    await Promise.all([
      gpuApp.locals.flushAllIndexes?.({ close: true }),
      gwApp.locals.flushAllIndexes?.({ close: true }),
      customGwApp.locals.flushAllIndexes?.({ close: true }),
    ]);
    await new Promise((r) => gpuServer.close(r));
    await new Promise((r) => gwServer.close(r));
    await new Promise((r) => customGwServer.close(r));
    await fsp.rm(tmpGpu, { recursive: true, force: true });
    await fsp.rm(tmpGw, { recursive: true, force: true });
    await fsp.rm(tmpCustomGw, { recursive: true, force: true });
  });

  // Mint an OLD 30-day JWT with stale nodeId='primary' (logged in before switching to gpu1)
  const staleAliceJwt = signToken(
    {
      typ: 'session',
      sub: 'sub-alice-switch',
      email: 'alice@example.com',
      name: 'Alice',
      folderName: 'alice_folder',
      nodeId: 'primary',
    },
    sharedSecret,
    3600
  );

  // Put an OLD photo on VPS local drive and a NEW phone photo on the gpu1 storage node
  const sharp = require('sharp');
  const oldVpsPhoto = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 100, g: 100, b: 100 } },
  }).jpeg().toBuffer();
  const newGpuPhoto = await sharp({
    create: { width: 640, height: 480, channels: 3, background: { r: 240, g: 110, b: 40 } },
  }).jpeg().toBuffer();
  const newGpuSha = crypto.createHash('sha256').update(newGpuPhoto).digest('hex');

  const upOldOnVps = await fetch(`${gwBaseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staleAliceJwt}`,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'OLD_VPS_LOCAL.JPG',
      'X-Skip-Auto-Proxy': '1',
    },
    body: oldVpsPhoto,
  });
  assert.equal(upOldOnVps.status, 200);

  const upNewOnGpu = await fetch(`${gpuBaseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staleAliceJwt}`,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'NEW_PHONE_ON_GPU.JPG',
      'X-File-Sha256': newGpuSha,
      'X-Skip-Auto-Proxy': '1',
    },
    body: newGpuPhoto,
  });
  assert.equal(upNewOnGpu.status, 200);

  // 1. /api/auth/resolve discovers Alice's new gpu1 node, reports isLocalNode: false, and issues a refreshedToken
  const resolveRes = await fetch(`${gwBaseUrl}/api/auth/resolve`, {
    headers: { Authorization: `Bearer ${staleAliceJwt}` },
  });
  assert.equal(resolveRes.status, 200);
  const resolved = await resolveRes.json();
  assert.equal(resolved.nodeId, 'gpu1');
  assert.equal(resolved.serverUrl, gpuBaseUrl);
  assert.equal(resolved.isLocalNode, false);
  assert.ok(resolved.refreshedToken, 'Should return refreshedToken when nodeId changed');
  const refreshedPayload = verifyToken(resolved.refreshedToken, sharedSecret);
  assert.equal(refreshedPayload.nodeId, 'gpu1');

  // 2. Even with the OLD stale JWT (nodeId='primary'), Gateway /api/web-node/photos routes LIVE to gpu1 (NOT VPS local drive!)
  const webPhotosRes = await fetch(`${gwBaseUrl}/api/web-node/photos`, {
    headers: { Authorization: `Bearer ${staleAliceJwt}` },
  });
  assert.equal(webPhotosRes.status, 200);
  const webPhotos = await webPhotosRes.json();
  assert.equal(webPhotos.total, 1);
  assert.equal(webPhotos.photos[0].originalName, 'NEW_PHONE_ON_GPU.JPG');
  assert.equal(webPhotos.photos[0].hash, newGpuSha);

  // 3. Thumbnail fetch via /api/web-node/photo/:hash/preview?size=thumb streams cleanly from gpu1
  const webThumbRes = await fetch(`${gwBaseUrl}/api/web-node/photo/${newGpuSha}/preview?size=thumb`, {
    headers: { Authorization: `Bearer ${staleAliceJwt}`, Accept: 'image/webp,image/*,*/*' },
  });
  assert.equal(webThumbRes.status, 200);
  assert.ok((await webThumbRes.arrayBuffer()).byteLength > 50);

  // 4. Custom URL in USER_NODE_MAP (even with STORAGE_NODES empty) routes to the custom node, NOT VPS local drive
  const bobJwt = signToken(
    {
      typ: 'session',
      sub: 'sub-bob-custom',
      email: 'bob@example.com',
      name: 'Bob',
      folderName: 'bob_folder',
      nodeId: 'primary',
    },
    sharedSecret,
    3600
  );
  const bobPhoto = await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 20, g: 180, b: 120 } },
  }).jpeg().toBuffer();
  assert.equal(
    (
      await fetch(`${gpuBaseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bobJwt}`,
          'Content-Type': 'image/jpeg',
          'X-File-Name': 'BOB_CUSTOM_NODE.JPG',
          'X-Skip-Auto-Proxy': '1',
        },
        body: bobPhoto,
      })
    ).status,
    200
  );

  const bobResolve = await (
    await fetch(`${customGwBaseUrl}/api/auth/resolve`, {
      headers: { Authorization: `Bearer ${bobJwt}` },
    })
  ).json();
  assert.equal(bobResolve.isLocalNode, false);
  assert.equal(bobResolve.serverUrl, gpuBaseUrl);

  const bobPhotos = await (
    await fetch(`${customGwBaseUrl}/api/web-node/photos`, {
      headers: { Authorization: `Bearer ${bobJwt}` },
    })
  ).json();
  assert.equal(bobPhotos.total, 1);
  assert.equal(bobPhotos.photos[0].originalName, 'BOB_CUSTOM_NODE.JPG');
});

test('51) HEIC/HEIF conversion capability, Docker libheif packages, browser-safe preview fallback, and photohub-thumbs-v2 cache', async (t) => {
  const {
    isHeicFilename,
    isNonBrowserImageFilename,
    getCapabilities,
  } = require('../src/services/proxyService');

  assert.equal(isHeicFilename('IMG_0001.HEIC'), true);
  assert.equal(isHeicFilename('.proxies/abc.heif'), true);
  assert.equal(isHeicFilename('photo.jpg'), false);
  assert.equal(isNonBrowserImageFilename('IMG_7716.DNG'), true);
  assert.equal(isNonBrowserImageFilename('.proxies/abc.heic'), true);
  assert.equal(isNonBrowserImageFilename('IMG_7715.PNG'), false);

  const caps = await getCapabilities();
  assert.equal(typeof caps.heifConvert, 'boolean');
  assert.equal(typeof caps.heicSupported, 'boolean');

  // Verify Dockerfiles install libheif tools for HEIC/HEIF decoding on both GPU & Alpine images
  const gpuDockerfile = await fsp.readFile(path.join(__dirname, '..', 'Dockerfile.gpu'), 'utf8');
  const alpineDockerfile = await fsp.readFile(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  assert.ok(gpuDockerfile.includes('libheif-examples'), 'Dockerfile.gpu should install libheif-examples (heif-convert)');
  assert.ok(alpineDockerfile.includes('libheif-tools'), 'Dockerfile should install libheif-tools (heif-convert)');

  // Verify web gallery upgraded to photohub-thumbs-v2, purges legacy v1, and skips caching raw image/heic
  const webAppJs = await fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8');
  const webIndexHtml = await fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8');
  const webSwJs = await fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8');
  assert.ok(webAppJs.includes("THUMB_DISK_CACHE_NAME = 'photohub-thumbs-v3'"));
  assert.ok(webAppJs.includes("'photohub-thumbs-v1'") && webAppJs.includes("'photohub-thumbs-v2'"));
  assert.ok(webAppJs.includes('isNonBrowserImageContentType'));
  const appJsVer = /\/web\/app\.js\?v=(\d+)/.exec(webIndexHtml);
  const swVer = /photohub-shell-v(\d+)/.exec(webSwJs);
  assert.ok(appJsVer && Number(appJsVer[1]) >= 15, 'index.html should cache-bust app.js at v15+');
  assert.ok(swVer && Number(swVer[1]) >= 15, 'sw.js should use photohub-shell-v15+');

  // Start test server and verify /api/health + fallback from unreadable .heic proxy to valid PNG master
  const ctx = await startTestServer({
    apiKey: 'heic-test-key',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(async () => {
    await ctx.cleanup();
  });

  const healthRes = await ctx.request('/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.success, true);
  assert.equal(typeof health.heicSupported, 'boolean');

  // Upload a valid PNG master (like iOS IMG_7715.PNG)
  const sharp = require('sharp');
  const pngBuf = await sharp({
    create: { width: 480, height: 320, channels: 4, background: { r: 30, g: 144, b: 255, alpha: 1 } },
  }).png().toBuffer();
  const pngSha = crypto.createHash('sha256').update(pngBuf).digest('hex');

  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer heic-test-key',
      'Content-Type': 'image/png',
      'X-File-Name': 'IMG_7715.PNG',
      'X-File-Sha256': pngSha,
      'X-Skip-Auto-Proxy': '1',
    },
    body: pngBuf,
  });
  assert.equal(upRes.status, 200);

  // Register an undecodable `.heic` proxy (simulating iOS proxyFormat='heic' on a host without libheif)
  const fakeHeicProxy = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex');
  const fakeProxySha = crypto.createHash('sha256').update(fakeHeicProxy).digest('hex');
  const regRes = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer heic-test-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      masterHash: pngSha,
      proxyHash: fakeProxySha,
      proxyFormat: 'heic',
      proxyBase64: fakeHeicProxy.toString('base64'),
    }),
  });
  assert.equal(regRes.status, 200);

  // 1. Grid thumbnail (?size=thumb) MUST succeed with browser-native WebP by falling back to the valid PNG master
  const thumbRes = await ctx.request(`/api/photo/${pngSha}/preview?size=thumb`, {
    headers: {
      Authorization: 'Bearer heic-test-key',
      Accept: 'image/webp,image/*,*/*',
    },
  });
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers['content-type'], 'image/webp');
  assert.ok(thumbRes.buffer.length > 50);

  // 2. Full Lightbox preview MUST NOT serve unreadable image/heic when master is a browser-native PNG
  const fullRes = await ctx.request(`/api/photo/${pngSha}/preview`, {
    headers: { Authorization: 'Bearer heic-test-key' },
  });
  assert.equal(fullRes.status, 200);
  assert.notEqual(fullRes.headers['content-type'], 'image/heic');
  assert.equal(fullRes.headers['content-type'], 'image/png');
});

test('52) iOS zero-App-Group Share Extension, mixed-media activation rule, handoff parser, and large-file download fallback are configured cleanly', async () => {
  const projectYml = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'project.yml'),
    'utf8'
  );
  const extInfoPlist = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubShareExtension', 'Info.plist'),
    'utf8'
  );
  const shareVcSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubShareExtension', 'ShareViewController.swift'),
    'utf8'
  );
  const compatSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Views', 'CompatibilityViews.swift'),
    'utf8'
  );
  const libSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Services', 'PhotoLibraryService.swift'),
    'utf8'
  );
  const apiSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Services', 'PhotoHubAPIClient.swift'),
    'utf8'
  );
  const iosWorkflow = await fsp.readFile(
    path.join(__dirname, '..', '.github', 'workflows', 'ios-build.yml'),
    'utf8'
  );

  // 1. project.yml embeds PhotoHubShareExtension with zero App Groups entitlement & broad media types
  assert.ok(projectYml.includes('PhotoHubShareExtension:'), 'project.yml should define PhotoHubShareExtension target');
  assert.ok(projectYml.includes('type: app-extension'), 'PhotoHubShareExtension should be an app-extension');
  assert.ok(projectYml.includes('target: PhotoHubShareExtension'), 'Main app should embed PhotoHubShareExtension');
  assert.ok(projectYml.includes('LSSupportsOpeningDocumentsInPlace: true'), 'Main app should allow in-place large video opening');
  assert.ok(projectYml.includes('public.audiovisual-content'), 'Main app should declare audiovisual-content UTI');
  assert.ok(!projectYml.includes('application-groups'), 'Must stay zero-App-Group for Free Apple Dev Accounts');

  // 2. Share Extension Info.plist activates for photos, large videos, Live Photos, RAW/DNG, and mixed batches
  assert.ok(extInfoPlist.includes('com.apple.share-services'));
  assert.ok(extInfoPlist.includes('<string>ShareViewController</string>'));
  assert.ok(extInfoPlist.includes('UTI-CONFORMS-TO &quot;public.movie&quot;') || extInfoPlist.includes('UTI-CONFORMS-TO "public.movie"'));
  assert.ok(extInfoPlist.includes('public.image') && extInfoPlist.includes('com.apple.live-photo'));

  // 3. ShareViewController stays extension-API-safe (no direct UIApplication reference in code) and extracts true EXIF/QuickTime metadata + streaming SHA-256
  const shareVcCodeOnly = shareVcSwift.replace(/^\s*\/\/.*$/gm, '').replace(/"[^"\n]*"/g, '""');
  assert.ok(shareVcSwift.includes('@objc(ShareViewController)'));
  assert.ok(shareVcSwift.includes('openURL:options:completionHandler:'));
  assert.ok(shareVcSwift.includes('NSClassFromString("UIApplication")'));
  assert.ok(!/\bUIApplication\b/.test(shareVcCodeOnly), 'Must not directly reference UIApplication under APPLICATION_EXTENSION_API_ONLY=YES');
  assert.ok(!shareVcSwift.includes('UTType.livePhoto'), 'Must use string com.apple.live-photo instead of unavailable UTType.livePhoto');
  assert.ok(shareVcSwift.includes('inspectImageHeaderMetadata') && shareVcSwift.includes('inspectVideoHeaderMetadata'));
  assert.ok(shareVcSwift.includes('computeStreamingSHA256'));
  assert.ok(shareVcSwift.includes('scanEmbeddedProxyMarker'));

  // 4. Main app decodes v=2 fingerprint items, resolves proxyHash + capture fingerprint, syncs node/refreshedToken, avoids double-sheet drops, and provides Share Link
  const contentSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Views', 'ContentView.swift'),
    'utf8'
  );
  const proxyGenSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Services', 'ProxyGenerator.swift'),
    'utf8'
  );
  const authSwift = await fsp.readFile(
    path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Services', 'GoogleAuthService.swift'),
    'utf8'
  );
  assert.ok(compatSwift.includes('parseShareExtensionItemsParam'));
  assert.ok(compatSwift.includes('NativeActivityPresenter'));
  assert.ok(compatSwift.includes('OriginalFileActivityItemSource'));
  assert.ok(compatSwift.includes('shareResolvedAsLink'));
  assert.ok(contentSwift.includes('handleSheetDismissed'));
  assert.ok(proxyGenSwift.includes('baseName.range(of: proxyFilenamePrefix'));
  assert.ok(libSwift.includes('LocalProxyTracker.shared.masterHash(forProxySha256: hint)'));
  assert.ok(libSwift.includes('matchByCaptureFingerprint'));
  assert.ok(authSwift.includes('refreshGatewayRouteIfStale') && authSwift.includes('resolved.refreshedToken'));
  assert.ok(apiSwift.includes('catch let apiErr as APIClientError'));
  assert.ok(iosWorkflow.includes('PhotoHubShareExtension.appex'));
});

test('53) Backend HDR tone-mapping, HEIC proxy migration, storage hygiene, and Webpage v16 UX upgrades work end-to-end', async (t) => {
  const fs = require('fs');
  const {
    buildVideoEncodeArgs,
    getCapabilities,
    resolveThumbCacheDir,
  } = require('../src/services/proxyService');

  // 1. HDR tone-mapping ffmpeg filter chain + Rec.709 color tags for both NVENC and CPU libx264
  const nvencHdrArgs = buildVideoEncodeArgs({
    sourcePath: '/tmp/hdr_dolby.mov',
    videoTmp: '/tmp/out.tmp.mp4',
    targetHeight: 720,
    qualityNum: 0.72,
    normMaster: 'a'.repeat(64),
    useNvenc: true,
    nvencPreset: 'p4',
    hdrTonemap: true,
  });
  const vfNvencIdx = nvencHdrArgs.indexOf('-vf');
  assert.ok(vfNvencIdx > 0);
  assert.ok(nvencHdrArgs[vfNvencIdx + 1].includes('tonemap=tonemap=hable'));
  assert.ok(nvencHdrArgs[vfNvencIdx + 1].includes('zscale=t=bt709:m=bt709:r=tv'));
  assert.ok(nvencHdrArgs.includes('-colorspace') && nvencHdrArgs.includes('bt709'));
  assert.ok(nvencHdrArgs.includes('-color_trc') && nvencHdrArgs.includes('-color_primaries'));

  const cpuSdrArgs = buildVideoEncodeArgs({
    sourcePath: '/tmp/sdr.mp4',
    videoTmp: '/tmp/out.tmp.mp4',
    useNvenc: false,
    hdrTonemap: false,
  });
  assert.ok(!cpuSdrArgs.includes('-color_trc'), 'SDR clips should not add HDR tone-mapping overhead');

  const caps = await getCapabilities();
  assert.equal(typeof caps.hdrTonemap, 'boolean');

  // 2. Start live test server with Admin key to test HEIC migration endpoint, hygiene sweep, and overview analytics
  const ctx = await startTestServer({
    apiKey: 'hygiene-user-key',
    adminKey: 'hygiene-admin-key',
    requireAuth: true,
  });
  t.after(() => ctx.cleanup());

  // Health exposes hdrTonemap capability
  const healthRes = await ctx.request('/api/health');
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(typeof healthBody.hdrTonemap, 'boolean');

  // Upload a valid real PNG photo + register a legacy `.heic` proxy so overview counts it
  const sharp = require('sharp');
  const pngBuf = await sharp({
    create: { width: 120, height: 90, channels: 3, background: { r: 60, g: 140, b: 220 } },
  })
    .png()
    .toBuffer();
  const pngSha = crypto.createHash('sha256').update(pngBuf).digest('hex');

  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer hygiene-user-key',
      'Content-Type': 'image/png',
      'X-File-Name': 'IMG_HYGIENE_TEST.PNG',
      'X-File-Sha256': pngSha,
      'X-Skip-Auto-Proxy': '1',
    },
    body: pngBuf,
  });
  assert.equal(upRes.status, 200);

  const fakeHeicProxy = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex');
  const fakeProxySha = crypto.createHash('sha256').update(fakeHeicProxy).digest('hex');
  const regRes = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer hygiene-user-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      masterHash: pngSha,
      proxyHash: fakeProxySha,
      proxyFormat: 'heic',
      proxyBase64: fakeHeicProxy.toString('base64'),
    }),
  });
  assert.equal(regRes.status, 200);

  // Overview exposes analytics.legacyHeicProxyCount & system.capabilities.hdrTonemap
  const ovRes = await ctx.request('/api/admin/overview', {
    headers: { 'X-Admin-Key': 'hygiene-admin-key' },
  });
  assert.equal(ovRes.status, 200);
  const ovBody = await ovRes.json();
  assert.equal(ovBody.success, true);
  assert.equal(typeof ovBody.analytics.legacyHeicProxyCount, 'number');
  assert.equal(typeof ovBody.system.capabilities.hdrTonemap, 'boolean');

  // Migrate HEIC & warm thumbs endpoint queues cleanly
  const migRes = await ctx.request('/api/admin/migrate-heic-proxies', {
    method: 'POST',
    headers: {
      'X-Admin-Key': 'hygiene-admin-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ warmThumbs: true }),
  });
  assert.equal(migRes.status, 200);
  const migBody = await migRes.json();
  assert.equal(migBody.success, true);
  assert.equal(typeof migBody.queuedCount, 'number');
  assert.ok(migBody.queuedCount >= 1, 'Expected at least 1 queued migration/thumb-warm job');
  await ctx.app.locals.proxyQueue.waitForIdle(5000);

  // 3. Storage Hygiene: plant a stale `.tmp` file, an expired orphan chunk dir, an orphan thumb, AND a valid thumb
  const staleTmpPath = path.join(ctx.storageDir, 'abandoned_upload.tmp');
  await fsp.writeFile(staleTmpPath, Buffer.alloc(2048, 0x41));
  const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 hours ago
  await fsp.utimes(staleTmpPath, oldDate, oldDate);

  const orphanChunkDir = path.join(ctx.storageDir, '.chunked-uploads', 'chk_orphan_expired');
  await fsp.mkdir(orphanChunkDir, { recursive: true });
  await fsp.writeFile(
    path.join(orphanChunkDir, 'session.json'),
    JSON.stringify({ updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString() }),
    'utf8'
  );

  const thumbsDir = resolveThumbCacheDir({
    dataDir: ctx.dataDir,
    folderName: null,
    storageDir: ctx.storageDir,
  });
  await fsp.mkdir(thumbsDir, { recursive: true });
  const validThumbPath = path.join(thumbsDir, `${pngSha}.webp`);
  const orphanThumbPath = path.join(thumbsDir, `${'deadbeef'.repeat(8)}.webp`);
  await fsp.writeFile(validThumbPath, Buffer.from('RIFF0000WEBPvalid'));
  await fsp.writeFile(orphanThumbPath, Buffer.from('RIFF0000WEBPorphan'));

  const hygRes = await ctx.request('/api/admin/cleanup-hygiene', {
    method: 'POST',
    headers: {
      'X-Admin-Key': 'hygiene-admin-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(hygRes.status, 200);
  const hygBody = await hygRes.json();
  assert.equal(hygBody.success, true);
  assert.ok(hygBody.removedTempFiles >= 1, 'Expected stale .tmp file removed');
  assert.ok(hygBody.removedOrphanThumbs >= 1, 'Expected orphan thumb removed');
  assert.ok(hygBody.expiredChunkSessions >= 1, 'Expected expired chunk session removed');
  assert.ok(hygBody.freedBytes > 0, 'Expected positive freedBytes');

  // Verify stale/orphan artifacts gone while valid thumb & real master photo stay untouched!
  assert.equal(fs.existsSync(staleTmpPath), false);
  assert.equal(fs.existsSync(orphanThumbPath), false);
  assert.equal(fs.existsSync(orphanChunkDir), false);
  assert.equal(fs.existsSync(validThumbPath), true, 'Valid cached thumbnail must NEVER be deleted');
  const masterDownload = await ctx.request(`/api/photo/${pngSha}`, {
    headers: { Authorization: 'Bearer hygiene-user-key' },
  });
  assert.equal(masterDownload.status, 200);
  assert.equal(Buffer.compare(masterDownload.buffer, pngBuf), 0);

  // 4. Verify Webpage v16 + Admin Dashboard UI wiring
  const [webHtml, webSw, webCss, webJs, adminHtml] = await Promise.all([
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'styles.css'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'adminDashboard.html'), 'utf8'),
  ]);

  const cssVer = /styles\.css\?v=(\d+)/.exec(webHtml);
  const jsVer = /app\.js\?v=(\d+)/.exec(webHtml);
  const swVer53 = /photohub-shell-v(\d+)/.exec(webSw);
  assert.ok(cssVer && Number(cssVer[1]) >= 16);
  assert.ok(jsVer && Number(jsVer[1]) >= 16);
  assert.ok(swVer53 && Number(swVer53[1]) >= 16);
  assert.ok(webHtml.includes('id="timelineScrubber"') && webHtml.includes('id="scrubberPill"'));
  assert.ok(webHtml.includes('id="lbQualityBtn"') && webHtml.includes('id="lbSlideshowBtn"'));
  assert.ok(webHtml.includes('id="uploadRetryBtn"'));
  assert.ok(webCss.includes('.timeline-scrubber') && webCss.includes('.lb-pill-btn'));
  assert.ok(webJs.includes('async function runServerSearch') && webJs.includes('function renderTimelineScrubber'));
  assert.ok(webJs.includes('function toggleLightboxVideoQuality') && webJs.includes('function toggleSlideshow'));
  assert.ok(webJs.includes('function retryFailedWebUploads') && webJs.includes('function formatDurationShort'));
  assert.ok(adminHtml.includes('triggerHeicMigration') && adminHtml.includes('triggerHygieneCleanup'));
  assert.ok(adminHtml.includes('HDR ToneMap') && adminHtml.includes('NVENC GPU'));
});

test('54) Webpage with GATEWAY_URL fetches each user storage node from the existing user backend (worker node + zero-secret web host)', async (t) => {
  const { selectNodeForUser, signToken } = require('../src/models/userModel');
  const sharedSecret = 'shared-gateway-cluster-secret-54';
  const sharp = require('sharp');

  // 0. Unit check: selectNodeForUser preserves existingAssignedUrl from users.json even when STORAGE_NODES is empty
  const preserved = selectNodeForUser({
    sub: 'u-saved',
    email: 'saved@example.com',
    publicBaseUrl: 'https://vps.example.com',
    config: { storageNodes: [], userNodeMap: new Map() },
    existingNodeId: 'gpu1',
    existingAssignedUrl: 'https://gpu1.example.com',
  });
  assert.equal(preserved.nodeId, 'gpu1');
  assert.equal(preserved.serverUrl, 'https://gpu1.example.com');

  const tmpGpu = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-gw54-gpu-'));
  const tmpGw = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-gw54-vps-'));
  const tmpWeb = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-gw54-web-'));

  const gpuApp = await createApp({
    port: 0,
    storageDir: path.join(tmpGpu, 'uploads'),
    dataDir: path.join(tmpGpu, 'data'),
    nodeId: 'gpu2',
    publicUrl: '',
    publicWebUrl: '',
    gatewayUrl: '',
    storageNodes: '',
    userNodeMap: '',
    googleClientId: '',
    googleClientSecret: '',
    authSessionSecret: sharedSecret,
    requireAuth: true,
    rateLimitEnabled: false,
  });
  const gpuServer = await new Promise((resolve) => {
    const s = gpuApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const gpuBaseUrl = `http://127.0.0.1:${gpuServer.address().port}`;

  const gwApp = await createApp({
    port: 0,
    storageDir: path.join(tmpGw, 'uploads'),
    dataDir: path.join(tmpGw, 'data'),
    nodeId: 'vps1',
    publicUrl: '',
    publicWebUrl: '',
    gatewayUrl: '',
    storageNodes: '',
    userNodeMap: '',
    authSessionSecret: sharedSecret,
    googleClientId: 'gw-test-client-id',
    googleClientSecret: 'gw-test-client-secret',
    requireAuth: true,
    rateLimitEnabled: false,
    exchangeGoogleCodeForProfile: async ({ code }) => {
      if (code === 'alice-code') {
        return { sub: 'sub-alice-54', email: 'alice@example.com', name: 'Alice' };
      }
      return { sub: 'sub-bob-54', email: 'bob@example.com', name: 'Bob' };
    },
  });
  const gwServer = await new Promise((resolve) => {
    const s = gwApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const gwBaseUrl = `http://127.0.0.1:${gwServer.address().port}`;

  // Wire cluster topology: VPS Gateway owns users & maps Alice -> gpu2, Bob -> vps1; GPU node points GATEWAY_URL -> VPS
  gwApp.locals.config.storageNodes = [
    { id: 'vps1', url: gwBaseUrl },
    { id: 'gpu2', url: gpuBaseUrl },
  ];
  gwApp.locals.config.userNodeMap = new Map([
    ['alice@example.com', 'gpu2'],
    ['bob@example.com', 'vps1'],
  ]);
  gpuApp.locals.config.gatewayUrl = gwBaseUrl;

  // Standalone zero-secret webpage host (ONLY knows GATEWAY_URL — does NOT share AUTH_SESSION_SECRET or GOOGLE_CLIENT_ID!)
  const webOnlyApp = await createApp({
    port: 0,
    storageDir: path.join(tmpWeb, 'uploads'),
    dataDir: path.join(tmpWeb, 'data'),
    nodeId: '',
    publicUrl: '',
    publicWebUrl: '',
    gatewayUrl: gwBaseUrl,
    storageNodes: '',
    userNodeMap: '',
    googleClientId: '',
    googleClientSecret: '',
    authSessionSecret: 'different-unshared-secret-web-only',
    rateLimitEnabled: false,
  });
  const webOnlyServer = await new Promise((resolve) => {
    const s = webOnlyApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const webOnlyBaseUrl = `http://127.0.0.1:${webOnlyServer.address().port}`;

  t.after(async () => {
    await Promise.all([
      gpuApp.locals.flushAllIndexes?.({ close: true }),
      gwApp.locals.flushAllIndexes?.({ close: true }),
      webOnlyApp.locals.flushAllIndexes?.({ close: true }),
    ]);
    await new Promise((r) => gpuServer.close(r));
    await new Promise((r) => gwServer.close(r));
    await new Promise((r) => webOnlyServer.close(r));
    await fsp.rm(tmpGpu, { recursive: true, force: true });
    await fsp.rm(tmpGw, { recursive: true, force: true });
    await fsp.rm(tmpWeb, { recursive: true, force: true });
  });

  // 1. /api/auth/config on GPU node & zero-secret web host both advertise existing user backend's Google login & gatewayUrl
  const gpuCfg = await (await fetch(`${gpuBaseUrl}/api/auth/config`)).json();
  assert.equal(gpuCfg.success, true);
  assert.equal(gpuCfg.googleEnabled, true);
  assert.equal(gpuCfg.hasExternalGateway, true);
  assert.equal(gpuCfg.gatewayReachable, true);
  assert.equal(gpuCfg.gatewayUrl, gwBaseUrl);
  assert.equal(gpuCfg.localNodeId, 'gpu2');

  const webOnlyCfg = await (await fetch(`${webOnlyBaseUrl}/api/auth/config`)).json();
  assert.equal(webOnlyCfg.googleEnabled, true);
  assert.equal(webOnlyCfg.hasExternalGateway, true);
  assert.equal(webOnlyCfg.gatewayUrl, gwBaseUrl);

  // 2. Gateway blocks arbitrary external OAuth redirect_uri, while permitting RFC 8252 loopback (`127.0.0.1`) callback
  const verifier = 'v'.repeat(48);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const evilStart = await fetch(
    `${gwBaseUrl}/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('https://evil.attacker.com/auth/callback')}`,
    { redirect: 'manual' }
  );
  assert.equal(evilStart.status, 400);

  const webStart = await fetch(
    `${gwBaseUrl}/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent(`${webOnlyBaseUrl}/auth/callback`)}`,
    { redirect: 'manual' }
  );
  assert.equal(webStart.status, 302);
  const googleAuthLoc = new URL(webStart.headers.get('location'));
  const oauthState = googleAuthLoc.searchParams.get('state');
  assert.ok(oauthState);

  const cbRes = await fetch(
    `${gwBaseUrl}/api/auth/google/callback?code=alice-code&state=${encodeURIComponent(oauthState)}`,
    { redirect: 'manual' }
  );
  assert.equal(cbRes.status, 302);
  const backUrl = new URL(cbRes.headers.get('location'));
  assert.equal(backUrl.origin, webOnlyBaseUrl);
  const oneTimeCode = backUrl.searchParams.get('code');
  assert.ok(oneTimeCode);

  // 3. Zero-secret webpage host exchanges one-time PKCE code via GATEWAY_URL and gets Alice's gpu2 assignment
  const exRes = await fetch(`${webOnlyBaseUrl}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: oneTimeCode, codeVerifier: verifier }),
  });
  assert.equal(exRes.status, 200);
  const exBody = await exRes.json();
  assert.equal(exBody.success, true);
  assert.equal(exBody.nodeId, 'gpu2');
  assert.equal(exBody.serverUrl, gpuBaseUrl);
  assert.equal(exBody.isLocalNode, false);
  assert.equal(exBody.resolvedViaGateway, true);
  const aliceToken = exBody.token;

  // Upload Alice's photo directly to GPU node (gpu2) and Bob's photo directly to VPS (vps1)
  const aliceImg = await sharp({
    create: { width: 80, height: 80, channels: 3, background: { r: 240, g: 120, b: 40 } },
  })
    .png()
    .toBuffer();
  const aliceUp = await fetch(`${gpuBaseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Content-Type': 'image/png',
      'X-File-Name': 'ALICE_ON_GPU2.PNG',
      'X-Skip-Auto-Proxy': '1',
    },
    body: aliceImg,
  });
  assert.equal(aliceUp.status, 200);

  const bobToken = signToken(
    {
      typ: 'session',
      sub: 'sub-bob-54',
      email: 'bob@example.com',
      name: 'Bob',
      folderName: 'google_bob_54',
      nodeId: 'vps1',
    },
    sharedSecret,
    3600
  );
  const bobImg = await sharp({
    create: { width: 80, height: 80, channels: 3, background: { r: 40, g: 120, b: 240 } },
  })
    .png()
    .toBuffer();
  const bobUp = await fetch(`${gwBaseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bobToken}`,
      'Content-Type': 'image/png',
      'X-File-Name': 'BOB_ON_VPS1.PNG',
      'X-Skip-Auto-Proxy': '1',
    },
    body: bobImg,
  });
  assert.equal(bobUp.status, 200);

  // 4. On GPU node (nodeId=gpu2), /api/auth/resolve queries GATEWAY_URL and computes isLocalNode accurately per user:
  //    - Alice (assigned gpu2) -> isLocalNode: true
  //    - Bob (assigned vps1)   -> isLocalNode: false, and /api/web-node/photos proxies Bob's media from vps1!
  const aliceOnGpuResolve = await (
    await fetch(`${gpuBaseUrl}/api/auth/resolve`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
  ).json();
  assert.equal(aliceOnGpuResolve.success, true);
  assert.equal(aliceOnGpuResolve.nodeId, 'gpu2');
  assert.equal(aliceOnGpuResolve.serverUrl, gpuBaseUrl);
  assert.equal(aliceOnGpuResolve.isLocalNode, true);
  assert.equal(aliceOnGpuResolve.resolvedViaGateway, true);

  const bobOnGpuResolve = await (
    await fetch(`${gpuBaseUrl}/api/auth/resolve`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    })
  ).json();
  assert.equal(bobOnGpuResolve.success, true);
  assert.equal(bobOnGpuResolve.nodeId, 'vps1');
  assert.equal(bobOnGpuResolve.serverUrl, gwBaseUrl);
  assert.equal(bobOnGpuResolve.isLocalNode, false);
  assert.equal(bobOnGpuResolve.resolvedViaGateway, true);

  const bobPhotosViaGpu = await (
    await fetch(`${gpuBaseUrl}/api/web-node/photos`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    })
  ).json();
  assert.equal(bobPhotosViaGpu.success, true);
  assert.equal(bobPhotosViaGpu.photos.length, 1);
  assert.equal(bobPhotosViaGpu.photos[0].originalName, 'BOB_ON_VPS1.PNG');

  // 5. On zero-secret webpage host, Alice resolves gpu2 via GATEWAY_URL & fetches her photos through /api/web-node/photos
  const aliceOnWebOnlyResolve = await (
    await fetch(`${webOnlyBaseUrl}/api/auth/resolve`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
  ).json();
  assert.equal(aliceOnWebOnlyResolve.success, true);
  assert.equal(aliceOnWebOnlyResolve.nodeId, 'gpu2');
  assert.equal(aliceOnWebOnlyResolve.serverUrl, gpuBaseUrl);
  assert.equal(aliceOnWebOnlyResolve.isLocalNode, false);

  const alicePhotosViaWebOnly = await (
    await fetch(`${webOnlyBaseUrl}/api/web-node/photos`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
  ).json();
  assert.equal(alicePhotosViaWebOnly.success, true);
  assert.equal(alicePhotosViaWebOnly.photos.length, 1);
  assert.equal(alicePhotosViaWebOnly.photos[0].originalName, 'ALICE_ON_GPU2.PNG');

  // 5b. Regression check: large gzipped JSON (>1 KB) via `/api/web-node/photos/map` MUST NOT truncate!
  const aliceFolderCtx = gpuApp.locals.folderContexts.get('google_alice_fbee8c56');
  assert.ok(aliceFolderCtx, 'Expected Alice folder context on gpu2');
  for (let i = 0; i < 20; i += 1) {
    const fakeHash = crypto.createHash('sha256').update(`map-gzip-${i}`).digest('hex');
    aliceFolderCtx.hashIndex.records.set(fakeHash, {
      hash: fakeHash,
      diskHash: fakeHash,
      relativePath: `2026/2026-11-30/IMG_MAP_${i}.JPG`,
      originalName: `IMG_MAP_${i}_LONG_NAME_TO_TRIGGER_GZIP_COMPRESSION.JPG`,
      size: 12345,
      photoDate: '2026-11-30',
      takenAt: '2026-11-30T10:00:00.000Z',
      uploadedAt: '2026-11-30T10:00:00.000Z',
      gpsLat: 3.139 + i * 0.001,
      gpsLng: 101.6869 + i * 0.001,
      locationLabel: 'Kuala Lumpur, Malaysia',
    });
  }
  aliceFolderCtx.hashIndex._markDirty();
  const mapViaProxyRes = await fetch(`${webOnlyBaseUrl}/api/web-node/photos/map`, {
    headers: { Authorization: `Bearer ${aliceToken}`, 'Accept-Encoding': 'gzip' },
  });
  assert.equal(mapViaProxyRes.status, 200);
  const mapViaProxyBody = await mapViaProxyRes.json();
  assert.equal(mapViaProxyBody.success, true);
  assert.ok(mapViaProxyBody.geoTaggedCount >= 20, 'Gzipped /api/web-node/photos/map JSON must parse completely without truncation');

  // 6. Verify webpage v17+ uses gatewayUrl for Google OAuth start
  const [webHtml, webSw, webJs] = await Promise.all([
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8'),
  ]);
  const jsVer54 = /app\.js\?v=(\d+)/.exec(webHtml);
  const swVer54 = /photohub-shell-v(\d+)/.exec(webSw);
  assert.ok(jsVer54 && Number(jsVer54[1]) >= 17 && swVer54 && Number(swVer54[1]) >= 17);
  assert.ok(webJs.includes('const authBase = state.serverConfig.gatewayUrl || window.location.origin'));
});

test('55) Webpage Photo Map uses OpenFreeMap (MapLibre GL JS vector tiles) with Liberty/Bright/Minimal/Satellite styles and Leaflet fallback', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'ofm-test-key',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const mapRes = await ctx.request('/api/photos/map', {
    headers: { Authorization: 'Bearer ofm-test-key' },
  });
  assert.equal(mapRes.status, 200);
  const mapBody = await mapRes.json();
  assert.equal(mapBody.success, true);
  assert.equal(mapBody.mapConfig.openFreeMap, true);
  assert.equal(mapBody.mapConfig.openFreeMapStyles.street, 'https://tiles.openfreemap.org/styles/liberty');
  assert.equal(mapBody.mapConfig.openFreeMapStyles.bright, 'https://tiles.openfreemap.org/styles/bright');
  assert.equal(mapBody.mapConfig.openFreeMapStyles.positron, 'https://tiles.openfreemap.org/styles/positron');

  const [webHtml, webSw, webCss, webJs] = await Promise.all([
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'styles.css'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8'),
  ]);

  assert.ok(webHtml.includes('id="openFreeMapCanvas"'));
  assert.ok(webHtml.includes('id="leafletMapCanvas"'), 'Leaflet fallback canvas should remain present');
  assert.ok(webHtml.includes('id="mapOpenOsmLink"'));
  assert.ok(webHtml.includes('data-map-style="bright"') && webHtml.includes('data-map-style="positron"'));
  const cssVer55 = /styles\.css\?v=(\d+)/.exec(webHtml);
  const jsVer55 = /app\.js\?v=(\d+)/.exec(webHtml);
  const swVer55 = /photohub-shell-v(\d+)/.exec(webSw);
  assert.ok(cssVer55 && Number(cssVer55[1]) >= 18 && jsVer55 && Number(jsVer55[1]) >= 18);
  assert.ok(swVer55 && Number(swVer55[1]) >= 18);
  assert.ok(webCss.includes('.maplibregl-map') && webCss.includes('#openFreeMapCanvas.is-dark-vector'));
  assert.ok(webJs.includes('https://tiles.openfreemap.org/styles/liberty'));
  assert.ok(webJs.includes('async function ensureMapLibreLoaded'));
  assert.ok(webJs.includes('function applyOpenFreeMapStyle'));
  assert.ok(webJs.includes('function getOpenStreetMapLink'));
});

test('56) iOS and Android clients implement resumable 5 MB chunked uploads (>=16 MB) and fast 360px ?size=thumb Cloud Gallery thumbnails', async () => {
  const [iosApi, iosGallery, androidApi, androidGalleryVm] = await Promise.all([
    fsp.readFile(
      path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Services', 'PhotoHubAPIClient.swift'),
      'utf8'
    ),
    fsp.readFile(
      path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Views', 'ServerGalleryView.swift'),
      'utf8'
    ),
    fsp.readFile(
      path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'network', 'PhotoHubApiClient.kt'),
      'utf8'
    ),
    fsp.readFile(
      path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'viewmodel', 'ServerGalleryViewModel.kt'),
      'utf8'
    ),
  ]);

  // iOS chunked upload + 360px thumb
  assert.ok(iosApi.includes('func uploadMasterChunked('));
  assert.ok(iosApi.includes('/api/upload/chunked/init'));
  assert.ok(iosApi.includes('X-Chunk-Sha256') && iosApi.includes('chunked-ios'));
  assert.ok(iosApi.includes('resumeUploadId') && iosApi.includes('Retry-After'));
  assert.ok(iosApi.includes('func downloadPhotoPreviewData(hash: String, size: String? = nil)'));
  assert.ok(
    (iosApi.includes('URLQueryItem(name: "size", value: "thumb")') || iosApi.includes('?size=thumb')) &&
      iosApi.includes('image/webp')
  );
  assert.ok(iosGallery.includes('size: "thumb"'));

  // Android chunked upload + 360px thumb
  assert.ok(androidApi.includes('suspend fun uploadMasterChunked('));
  assert.ok(androidApi.includes('/api/upload/chunked/init'));
  assert.ok(androidApi.includes('X-Chunk-Sha256') && androidApi.includes('chunked-android'));
  assert.ok(androidApi.includes('resumeUploadId') && androidApi.includes('Retry-After'));
  assert.ok(androidApi.includes('suspend fun downloadPhotoPreviewData(hash: String, size: String? = null)'));
  assert.ok(androidApi.includes('?size=thumb') && androidApi.includes('image/webp'));
  assert.ok(androidGalleryVm.includes('size = "thumb"'));
});

test('57) Metadata edit API (PATCH /api/photo/:hash/metadata), Webpage v19 polish, and iOS/Android Albums & Smart Cleanup parity', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'polish-test-key',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer polish-test-key' };
  const sampleBytes = Buffer.from('FAKE_JPEG_METADATA_POLISH_TEST_2026');
  const sampleHash = crypto.createHash('sha256').update(sampleBytes).digest('hex');

  // 1. Upload photo without GPS / location
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'TOKYO_TRIP.JPG',
      'X-File-Sha256': sampleHash,
      'X-Skip-Auto-Proxy': '1',
    },
    body: sampleBytes,
  });
  assert.equal(upRes.status, 200);

  // 2. Reject invalid metadata payloads with 400
  const badDateRes = await ctx.request(`/api/photo/${sampleHash}/metadata`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ photoDate: 'not-a-date' }),
  });
  assert.equal(badDateRes.status, 400);

  const badCoordRes = await ctx.request(`/api/photo/${sampleHash}/metadata`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ gpsLat: 120, gpsLng: 139.65 }),
  });
  assert.equal(badCoordRes.status, 400);

  // 3. Valid PATCH /api/photo/:hash/metadata updates photoDate, locationLabel, gpsLat, gpsLng and surfaces in /api/photos/map
  const patchRes = await ctx.request(`/api/photo/${sampleHash}/metadata`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      photoDate: '2025-04-12',
      locationLabel: 'Shibuya, Tokyo',
      gpsLat: 35.6595,
      gpsLng: 139.7004,
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json();
  assert.equal(patchBody.success, true);
  assert.equal(patchBody.photo.photoDate, '2025-04-12');
  assert.equal(patchBody.photo.locationLabel, 'Shibuya, Tokyo');
  assert.equal(patchBody.photo.gpsLat, 35.6595);
  assert.equal(patchBody.photo.gpsLng, 139.7004);

  const mapRes = await ctx.request('/api/photos/map', { headers });
  assert.equal(mapRes.status, 200);
  const mapBody = await mapRes.json();
  assert.equal(mapBody.geoTaggedCount, 1);
  assert.equal(mapBody.photos[0].locationLabel, 'Shibuya, Tokyo');

  // 4. Verify Gateway proxy allowlist, Webpage v19 polish, and iOS/Android parity markers
  const [appJs, webHtml, webSw, webJs, androidApi, androidGallery, androidShare, androidSettings, iosApi, iosGallery] =
    await Promise.all([
      fsp.readFile(path.join(__dirname, '..', 'src', 'app.js'), 'utf8'),
      fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8'),
      fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8'),
      fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8'),
      fsp.readFile(
        path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'network', 'PhotoHubApiClient.kt'),
        'utf8'
      ),
      fsp.readFile(
        path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'ui', 'screens', 'ServerGalleryScreen.kt'),
        'utf8'
      ),
      fsp.readFile(
        path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'ShareOriginalActivity.kt'),
        'utf8'
      ),
      fsp.readFile(
        path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'data', 'AppSettings.kt'),
        'utf8'
      ),
      fsp.readFile(
        path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Services', 'PhotoHubAPIClient.swift'),
        'utf8'
      ),
      fsp.readFile(
        path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Views', 'ServerGalleryView.swift'),
        'utf8'
      ),
    ]);

  assert.ok(appJs.includes('favorite|metadata'), 'Gateway /api/web-node proxy must allow /photo/:hash/metadata');
  assert.ok(webHtml.includes('id="lbMetaEditForm"') && webHtml.includes('id="mapHeatmapBtn"') && webHtml.includes('id="mapPinHoverCard"'));
  const cssVer57 = /styles\.css\?v=(\d+)/.exec(webHtml);
  const jsVer57 = /app\.js\?v=(\d+)/.exec(webHtml);
  const swVer57 = /photohub-shell-v(\d+)/.exec(webSw);
  assert.ok(cssVer57 && Number(cssVer57[1]) >= 19 && jsVer57 && Number(jsVer57[1]) >= 19 && swVer57 && Number(swVer57[1]) >= 19);
  assert.ok(webJs.includes('function showUndoToast(') && webJs.includes('function updateOpenFreeMapHeatmap(') && webJs.includes('async function handleSaveLightboxMetadata('));

  assert.ok(androidApi.includes('suspend fun fetchAlbums(') && androidApi.includes('suspend fun fetchCleanupSuggestions(') && androidApi.includes('suspend fun updatePhotoMetadata('));
  assert.ok(androidSettings.includes('refreshedToken: String? = null'));
  assert.ok(androidShare.includes('Share Link (No Compression)') && androidShare.includes('createShareLink('));
  assert.ok(androidGallery.includes('ServerAlbumsDialog') && androidGallery.includes('SmartCleanupDialog'));

  assert.ok(iosApi.includes('func fetchAlbums()') && iosApi.includes('func createAlbum(') && iosApi.includes('func fetchCleanupSuggestions(') && iosApi.includes('func updatePhotoMetadata('));
  assert.ok(iosGallery.includes('ServerAlbumsSheetView') && iosGallery.includes('SmartCleanupSheetView'));
});

test('58) Phase 1 stability: SQLite WAL persistence + legacy JSON auto-migration, X-Request-Id, /api/ready probe, and backend-ci.yml', async (t) => {
  // 1. Seed a legacy hash-index.json before startup and verify automatic migration into SQLite WAL (when SQLite active)
  const migRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-phase1-'));
  const migStorage = path.join(migRoot, 'uploads');
  const migData = path.join(migRoot, 'data');
  await fsp.mkdir(path.join(migStorage, '2025', '2025-08-15'), { recursive: true });
  await fsp.mkdir(migData, { recursive: true });

  const legacyBytes = Buffer.from('LEGACY_JSON_MIGRATION_PHOTO_BYTES_2026');
  const legacyHash = crypto.createHash('sha256').update(legacyBytes).digest('hex');
  await fsp.writeFile(path.join(migStorage, '2025', '2025-08-15', 'LEGACY_MIG.JPG'), legacyBytes);
  await fsp.writeFile(
    path.join(migData, 'hash-index.json'),
    JSON.stringify({
      [legacyHash]: {
        hash: legacyHash,
        diskHash: legacyHash,
        relativePath: '2025/2025-08-15/LEGACY_MIG.JPG',
        originalName: 'LEGACY_MIG.JPG',
        size: legacyBytes.length,
        photoDate: '2025-08-15',
        uploadedAt: '2025-08-15T09:00:00.000Z',
        isFavorite: true,
      },
    }),
    'utf8'
  );

  const ctx = await startTestServer({
    storageDir: migStorage,
    dataDir: migData,
    apiKey: 'phase1-key',
    requireAuth: true,
    rateLimitEnabled: false,
    scanStorageOnStartup: false,
  });
  t.after(async () => {
    await ctx.cleanup();
    await fsp.rm(migRoot, { recursive: true, force: true });
  });

  // 2. /api/health reports indexEngine and echoes/generates X-Request-Id
  const customReqId = 'req-phase1-trace-001';
  const healthRes = await ctx.request('/api/health', {
    headers: { 'X-Request-Id': customReqId },
  });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers['x-request-id'], customReqId);
  const healthBody = await healthRes.json();
  const expectedEngine =
    String(process.env.INDEX_STORAGE_ENGINE || 'sqlite').trim().toLowerCase() === 'json' ? 'json' : 'sqlite';
  assert.equal(healthBody.indexEngine, expectedEngine);

  // Auto-generated X-Request-Id when caller does not send one
  const readyRes = await ctx.request('/api/ready');
  assert.equal(readyRes.status, 200);
  assert.ok(readyRes.headers['x-request-id'] && readyRes.headers['x-request-id'].length >= 8);
  const readyBody = await readyRes.json();
  assert.equal(readyBody.ready, true);
  assert.equal(readyBody.checks.dataDir, true);
  assert.equal(readyBody.checks.storage, true);
  assert.equal(readyBody.checks.indexStore, true);

  // 3. Verify legacy photo migrated cleanly and persists across mutations
  const listRes = await ctx.request('/api/photos', {
    headers: { Authorization: 'Bearer phase1-key' },
  });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.total, 1);
  assert.equal(listBody.photos[0].originalName, 'LEGACY_MIG.JPG');
  assert.equal(listBody.photos[0].isFavorite, true);

  if (expectedEngine === 'sqlite') {
    const sqliteStat = await fsp.stat(path.join(migData, 'hash-index.sqlite'));
    assert.ok(sqliteStat.size > 0, 'hash-index.sqlite must be created on migration');
    const jsonStillExists = await fsp.access(path.join(migData, 'hash-index.json')).then(() => true, () => false);
    assert.equal(jsonStillExists, true, 'Original hash-index.json backup must be preserved');
  }

  // 4. Readiness probe flips to 503 immediately during graceful shutdown
  ctx.app.locals.isShuttingDown = true;
  const drainingRes = await ctx.request('/api/ready');
  assert.equal(drainingRes.status, 503);
  const drainingBody = await drainingRes.json();
  assert.equal(drainingBody.ready, false);
  assert.equal(drainingBody.reason, 'shutting_down');

  // 5. Verify Backend CI workflow exists with test, audit, and Docker build jobs
  const ciYml = await fsp.readFile(path.join(__dirname, '..', '.github', 'workflows', 'backend-ci.yml'), 'utf8');
  assert.ok(ciYml.includes('npm test') && ciYml.includes('npm audit') && ciYml.includes('docker build'));
});

test('59) Phase 2 compliance & security: Sign in with Apple (RS256 JWKS), revocable sessions/refresh, HttpOnly cookies, CSP, account deletion, legal pages & PrivacyInfo.xcprivacy', async (t) => {
  // Generate real RSA-2048 keypair to test full cryptographic RS256 Apple JWKS verification offline
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  jwk.kid = 'apple-test-kid-1';
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  const { verifyAppleIdentityToken } = require('../src/services/appleAuthService');
  const signMockAppleJwt = (claims) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: jwk.kid })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf8'), privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  const ctx = await startTestServer({
    appleClientId: 'com.photohub.compressor',
    requireAuth: true,
    rateLimitEnabled: false,
    verifyAppleIdentityToken: ({ identityToken, allowedAudiences }) =>
      verifyAppleIdentityToken({ identityToken, allowedAudiences, jwksKeys: [jwk] }),
  });
  t.after(() => ctx.cleanup());

  // 1. /api/auth/config advertises appleEnabled and responses include CSP header
  const cfgRes = await ctx.request('/api/auth/config');
  assert.equal(cfgRes.status, 200);
  assert.ok(String(cfgRes.headers['content-security-policy'] || '').includes("frame-ancestors 'none'"));
  const cfgBody = await cfgRes.json();
  assert.equal(cfgBody.appleEnabled, true);

  // 2. Sign in with Apple verifies RS256 JWT, creates revocable session, and sets HttpOnly cookies
  const appleJwt = signMockAppleJwt({
    iss: 'https://appleid.apple.com',
    aud: 'com.photohub.compressor',
    sub: '001234.appleuser.5678',
    email: 'apple.tester@example.com',
    email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 600,
  });
  const appleRes = await ctx.request('/api/auth/apple', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identityToken: appleJwt, fullName: 'Apple Tester', deviceName: 'iPhone 16 Pro' }),
  });
  assert.equal(appleRes.status, 200);
  const setCookies = Array.isArray(appleRes.headers['set-cookie'])
    ? appleRes.headers['set-cookie']
    : [appleRes.headers['set-cookie']].filter(Boolean);
  assert.ok(setCookies.some((c) => c.includes('photohub_session=') && c.includes('HttpOnly') && c.includes('SameSite=Lax')));
  assert.ok(setCookies.some((c) => c.includes('photohub_refresh=') && c.includes('HttpOnly')));
  const appleBody = await appleRes.json();
  assert.equal(appleBody.success, true);
  assert.ok(appleBody.token && appleBody.refreshToken && appleBody.sid);

  // 3. HttpOnly cookie authenticates /api/whoami without needing an Authorization header
  const whoCookieRes = await ctx.request('/api/whoami', {
    headers: { Cookie: `photohub_session=${encodeURIComponent(appleBody.token)}` },
  });
  assert.equal(whoCookieRes.status, 200);
  const whoCookieBody = await whoCookieRes.json();
  assert.equal(whoCookieBody.email, 'apple.tester@example.com');

  // 4. Refresh token rotates cleanly and old refresh token is rejected on replay
  const refRes = await ctx.request('/api/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: appleBody.refreshToken }),
  });
  assert.equal(refRes.status, 200);
  const refBody = await refRes.json();
  assert.ok(refBody.token && refBody.refreshToken && refBody.refreshToken !== appleBody.refreshToken);

  const replayRes = await ctx.request('/api/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: appleBody.refreshToken }),
  });
  assert.equal(replayRes.status, 401);

  // 5. Upload a photo, list active sessions, then test Account Deletion (Apple Guideline 5.1.1(v))
  const authHeaders = { Authorization: `Bearer ${refBody.token}` };
  const photoBytes = Buffer.from('APPLE_USER_PHOTO_TO_DELETE_2026');
  const photoHash = crypto.createHash('sha256').update(photoBytes).digest('hex');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'DELETE_ME.JPG', 'X-File-Sha256': photoHash, 'X-Skip-Auto-Proxy': '1' },
    body: photoBytes,
  });
  assert.equal(upRes.status, 200);

  const sessListRes = await ctx.request('/api/auth/sessions', { headers: authHeaders });
  assert.equal(sessListRes.status, 200);
  const sessListBody = await sessListRes.json();
  assert.equal(sessListBody.total, 1);
  assert.equal(sessListBody.sessions[0].current, true);

  // Reject account deletion without explicit confirm:"DELETE"
  const badDelRes = await ctx.request('/api/account', {
    method: 'DELETE',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: 'nope' }),
  });
  assert.equal(badDelRes.status, 400);

  // Confirm account deletion purges media & revokes session immediately
  const delRes = await ctx.request('/api/account', {
    method: 'DELETE',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: 'DELETE' }),
  });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.deleted, true);
  assert.equal(delBody.deletedPhotos, 1);
  assert.equal(delBody.revokedSessions, 1);

  // Old JWT is immediately rejected (401 Session revoked)
  const postDelWho = await ctx.request('/api/whoami', { headers: authHeaders });
  assert.equal(postDelWho.status, 401);

  // 6. Public legal & account deletion pages return 200 HTML
  for (const p of ['/privacy', '/terms', '/delete-account']) {
    const r = await ctx.request(p);
    assert.equal(r.status, 200, `${p} must return 200`);
    assert.ok(r.buffer.toString('utf8').includes('PhotoHub'));
  }

  // 7. Verify iOS PrivacyInfo.xcprivacy, SignInWithAppleButton, Android SettingsScreen & Webpage v20
  const [privacyPlist, iosContent, iosSettings, androidSettings, webHtml, webSw] = await Promise.all([
    fsp.readFile(path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'PrivacyInfo.xcprivacy'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Views', 'ContentView.swift'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'ios', 'PhotoHubCompressor', 'PhotoHubCompressor', 'Views', 'SettingsView.swift'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'photohub', 'compressor', 'ui', 'screens', 'SettingsScreen.kt'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8'),
    fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8'),
  ]);
  assert.ok(privacyPlist.includes('NSPrivacyAccessedAPICategoryUserDefaults') && privacyPlist.includes('CA92.1'));
  assert.ok(iosContent.includes('SignInWithAppleButton'));
  assert.ok(iosSettings.includes('Delete Account') && iosSettings.includes('deleteAccount()'));
  assert.ok(androidSettings.includes('Delete Account') && androidSettings.includes('deleteAccount()'));
  const swVer59 = /photohub-shell-v(\d+)/.exec(webSw);
  assert.ok(webHtml.includes('id="accountSecurityModal"') && webHtml.includes('/privacy') && swVer59 && Number(swVer59[1]) >= 20);
});

test('60) Crash-safe metadata backup (SQLite VACUUM INTO -> /storage/.photohub-backups/), retention rotation, streaming ZIP download & rescan exclusion', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'backup-test-key',
    adminKey: 'backup-admin-secret',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const userHeaders = { Authorization: 'Bearer backup-test-key' };
  const adminHeaders = { 'X-Admin-Key': 'backup-admin-secret' };

  // 1. Upload a photo + create an album so SQLite index & albums.json are populated
  const bytes = Buffer.from('BACKUP_VERIFICATION_PHOTO_2026');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'SAFE_PHOTO.JPG', 'X-File-Sha256': hash, 'X-Skip-Auto-Proxy': '1' },
    body: bytes,
  });
  assert.equal(upRes.status, 200);

  const albRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Family Vault', category: 'Family', hashes: [hash] }),
  });
  assert.equal(albRes.status, 201);

  // 2. Run 3 snapshots with keepCount=2 and verify auto-rotation keeps only the 2 newest
  const snap1 = await (await ctx.request('/api/admin/backups/run', {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepCount: 2 }),
  })).json();
  assert.equal(snap1.success, true);
  assert.ok(snap1.fileCount >= 2);
  await new Promise((r) => setTimeout(r, 15));

  const snap2 = await (await ctx.request('/api/admin/backups/run', {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepCount: 2 }),
  })).json();
  assert.equal(snap2.success, true);
  await new Promise((r) => setTimeout(r, 15));

  const snap3 = await (await ctx.request('/api/admin/backups/run', {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepCount: 2 }),
  })).json();
  assert.equal(snap3.success, true);
  assert.equal(snap3.prunedCount, 1);

  const listBody = await (await ctx.request('/api/admin/backups', { headers: adminHeaders })).json();
  assert.equal(listBody.success, true);
  assert.equal(listBody.total, 2);
  assert.equal(listBody.backups[0].name, snap3.snapshotName);

  // 3. Verify backed-up SQLite snapshot opens cleanly and contains our uploaded photo (disaster recovery check!)
  const backedUpDir = path.join(ctx.storageDir, '.photohub-backups', snap3.snapshotName);
  const restoreGuide = await fsp.readFile(path.join(backedUpDir, 'RESTORE.txt'), 'utf8');
  assert.ok(restoreGuide.includes('10-Second Disaster Recovery'));
  const backedUpAlbums = JSON.parse(await fsp.readFile(path.join(backedUpDir, 'albums.json'), 'utf8'));
  assert.ok(Object.values(backedUpAlbums).some((a) => a && a.name === 'Family Vault'));
  if (ctx.app.locals.hashIndex.storageEngine === 'sqlite') {
    const { SqliteHashStore } = require('../src/services/sqliteStoreService');
    const restoredDb = new SqliteHashStore(path.join(backedUpDir, 'hash-index.sqlite'));
    const restoredRows = restoredDb.loadAll();
    restoredDb.checkpointAndClose();
    assert.ok(restoredRows.some(([h, rec]) => h === hash && rec.originalName === 'SAFE_PHOTO.JPG'));
  }

  // 4. Download streaming ZIP of the latest backup
  const zipRes = await ctx.request('/api/admin/backups/download', { headers: adminHeaders });
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.buffer.subarray(0, 2).toString('ascii'), 'PK');

  // 5. Verify .photohub-backups is NEVER indexed as user photos during storage rescan
  await ctx.request('/api/admin/rescan', {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const photosAfterRescan = await (await ctx.request('/api/photos', { headers: userHeaders })).json();
  assert.equal(photosAfterRescan.total, 1);
  assert.equal(photosAfterRescan.photos[0].originalName, 'SAFE_PHOTO.JPG');
});

test('61) Hardening pass: resized thumb purge on delete, RFC 6266 Content-Disposition, video-proxy fast streaming (HEAD/304/206/416), /api/web-node/proxy/register allowlist & TRUST_PROXY parsing', async (t) => {
  // 1. TRUST_PROXY parsing in getConfig()
  const { getConfig } = require('../src/config/env');
  assert.equal(getConfig({ trustProxy: undefined }).trustProxy, 1);
  assert.equal(getConfig({ trustProxy: '2' }).trustProxy, 2);
  assert.equal(getConfig({ trustProxy: 'false' }).trustProxy, false);
  assert.equal(getConfig({ trustProxy: 'true' }).trustProxy, true);
  assert.equal(getConfig({ trustProxy: 'loopback' }).trustProxy, 'loopback');

  const ctx = await startTestServer({
    apiKey: 'harden-key',
    requireAuth: true,
    rateLimitEnabled: false,
    trustProxy: '2',
  });
  t.after(() => ctx.cleanup());
  assert.equal(ctx.app.get('trust proxy'), 2);

  const headers = { Authorization: 'Bearer harden-key' };

  // 2. Upload a photo with a non-ASCII / emoji filename & verify RFC 6266 Content-Disposition
  const photoBytes = Buffer.from('HARDENING_PASS_UTF8_FILENAME_PHOTO_2026');
  const photoHash = crypto.createHash('sha256').update(photoBytes).digest('hex');
  const intlName = '东京旅行_🌸_2026.jpg';
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': encodeURIComponent(intlName),
      'X-File-Sha256': photoHash,
      'X-Skip-Auto-Proxy': '1',
    },
    body: photoBytes,
  });
  assert.equal(upRes.status, 200);

  // Set originalName directly to verify unescaped UTF-8 filename handling in downloadMaster
  const rec = ctx.app.locals.hashIndex.records.get(photoHash);
  rec.originalName = intlName;

  const dlRes = await ctx.request(`/api/photo/${photoHash}`, { headers });
  assert.equal(dlRes.status, 200);
  const cd = String(dlRes.headers['content-disposition'] || '');
  assert.ok(cd.startsWith('inline; filename="'), `Expected ASCII filename fallback, got: ${cd}`);
  assert.ok(
    cd.includes(`filename*=UTF-8''${encodeURIComponent(intlName)}`),
    `Expected RFC 6266 filename*=UTF-8'' parameter, got: ${cd}`
  );

  // 3. Seed default + resized thumbnail variants in DATA_DIR/thumb-cache/_root_ and verify DELETE purges ALL of them
  const thumbDir = path.join(ctx.dataDir, 'thumb-cache', '_root_');
  await fsp.mkdir(thumbDir, { recursive: true });
  const thumbFiles = [
    `${photoHash}.webp`,
    `${photoHash}.jpg`,
    `${photoHash}_preview.jpg`,
    `${photoHash}_480.webp`,
    `${photoHash}_240.jpg`,
  ];
  for (const f of thumbFiles) {
    await fsp.writeFile(path.join(thumbDir, f), Buffer.from('thumb-bytes'));
  }
  const delRes = await ctx.request(`/api/photo/${photoHash}`, { method: 'DELETE', headers });
  assert.equal(delRes.status, 200);
  for (const f of thumbFiles) {
    const exists = await fsp.access(path.join(thumbDir, f)).then(() => true, () => false);
    assert.equal(exists, false, `Expected thumbnail variant ${f} to be deleted`);
  }

  // 4. Upload a video + video proxy and verify streamVideoProxy uses streamImmutableFileFast (HEAD, 304, 206, 416)
  const vidBytes = Buffer.alloc(64, 0x41);
  const vidHash = crypto.createHash('sha256').update(vidBytes).digest('hex');
  const upVid = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'video/mp4',
      'X-File-Name': 'CLIP_FAST.MP4',
      'X-File-Sha256': vidHash,
      'X-Skip-Auto-Proxy': '1',
    },
    body: vidBytes,
  });
  assert.equal(upVid.status, 200);

  const proxyVideoBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const proxyVidRes = await ctx.request(`/api/proxy/${vidHash}/video`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'video/mp4' },
    body: proxyVideoBytes,
  });
  assert.equal(proxyVidRes.status, 200);

  // HEAD request
  const headRes = await ctx.request(`/api/photo/${vidHash}/video-proxy`, { method: 'HEAD', headers });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['accept-ranges'], 'bytes');
  assert.equal(Number(headRes.headers['content-length']), proxyVideoBytes.length);
  const vpEtag = headRes.headers.etag;
  assert.ok(vpEtag, 'Expected ETag on video-proxy');

  // If-None-Match -> 304 Not Modified
  const notModRes = await ctx.request(`/api/photo/${vidHash}/video-proxy`, {
    headers: { ...headers, 'If-None-Match': vpEtag },
  });
  assert.equal(notModRes.status, 304);

  // Valid Range -> 206 Partial Content
  const rangeRes = await ctx.request(`/api/photo/${vidHash}/video-proxy`, {
    headers: { ...headers, Range: 'bytes=0-9' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.buffer.toString('utf8'), '0123456789');
  assert.equal(rangeRes.headers['content-range'], `bytes 0-9/${proxyVideoBytes.length}`);

  // Invalid Range -> 416 Range Not Satisfiable
  const badRangeRes = await ctx.request(`/api/photo/${vidHash}/video-proxy`, {
    headers: { ...headers, Range: 'bytes=9999-10000' },
  });
  assert.equal(badRangeRes.status, 416);

  // 5. /api/web-node/proxy/register passes WEB_PROXY_ALLOWED_PATH_RE (returns 401 unauth instead of 404 unsupported)
  const webNodeRegRes = await ctx.request('/api/web-node/proxy/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(webNodeRegRes.status, 401, 'Expected 401 (auth check), not 404 (blocked by allowlist)');

  // 6. Verify frontend fixes in src/views/web/app.js
  const webJs = await fsp.readFile(path.join(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8');
  assert.equal(webJs.includes('fetchThumbnailObjectUrl('), false, 'Undefined fetchThumbnailObjectUrl must be removed');
  assert.equal(webJs.includes('escapeHtml('), false, 'Undefined escapeHtml must be removed');
  assert.ok(webJs.includes('function renderErrorBanner('), 'Safe renderErrorBanner helper must exist');
  assert.ok(webJs.includes('mapHeatmapEnabled: false'), 'mapHeatmapEnabled must be initialized in state');
});

test('62) Capture-date resolution: EXIF > X-Photo-Date > filename > X-Created-At, MP4 mvhd v0/v1, and TZ-safe QuickTime dates', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'capture-date-key',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const { parseDateFolder } = require('../src/services/storageService');
  const { parseMediaExifFromBuffer } = require('../src/services/exifGeoService');
  const authHeaders = { 'X-API-Key': 'capture-date-key', 'X-Skip-Auto-Proxy': '1' };

  const buildJpegWithExif = (dateStr, uniqueTag) => {
    // Minimal little-endian TIFF with IFD0 -> ExifIFD(0x8769) -> DateTimeOriginal(0x9003)
    const dtBuf = Buffer.from(`${dateStr}\0`, 'ascii'); // 20 bytes
    const tiff = Buffer.alloc(8 + 2 + 12 + 4 + 2 + 12 + 4 + dtBuf.length, 0);
    tiff.write('II', 0, 2, 'ascii');
    tiff.writeUInt16LE(0x002a, 2);
    tiff.writeUInt32LE(8, 4); // IFD0 offset
    // IFD0: 1 entry (ExifIFDPointer 0x8769)
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x8769, 10);
    tiff.writeUInt16LE(4, 12); // LONG
    tiff.writeUInt32LE(1, 14);
    const exifIfdOff = 8 + 2 + 12 + 4; // 26
    tiff.writeUInt32LE(exifIfdOff, 18);
    tiff.writeUInt32LE(0, 22); // next IFD = 0
    // ExifIFD: 1 entry (DateTimeOriginal 0x9003)
    tiff.writeUInt16LE(1, exifIfdOff);
    tiff.writeUInt16LE(0x9003, exifIfdOff + 2);
    tiff.writeUInt16LE(2, exifIfdOff + 4); // ASCII
    tiff.writeUInt32LE(dtBuf.length, exifIfdOff + 6);
    const valOff = exifIfdOff + 2 + 12 + 4; // 44
    tiff.writeUInt32LE(valOff, exifIfdOff + 10);
    tiff.writeUInt32LE(0, exifIfdOff + 14);
    dtBuf.copy(tiff, valOff);

    const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
    const app1Hdr = Buffer.alloc(4);
    app1Hdr[0] = 0xff;
    app1Hdr[1] = 0xe1;
    app1Hdr.writeUInt16BE(exifPayload.length + 2, 2);
    return Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app1Hdr,
      exifPayload,
      Buffer.from([0xff, 0xd9]),
      Buffer.from(uniqueTag, 'utf8'),
    ]);
  };

  const makeBox = (type, payloadBuf) => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payloadBuf.length, 0);
    hdr.write(type, 4, 4, 'ascii');
    return Buffer.concat([hdr, payloadBuf]);
  };

  const makeFtyp = () => makeBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isommp41', 'binary'));

  const makeMvhdV0 = (qtSeconds) => {
    const body = Buffer.alloc(100, 0);
    body[0] = 0; // version 0
    body.writeUInt32BE(qtSeconds >>> 0, 4); // creation_time
    body.writeUInt32BE(qtSeconds >>> 0, 8); // modification_time
    return makeBox('mvhd', body);
  };

  const makeMvhdV1 = (qtSecondsBig) => {
    const body = Buffer.alloc(112, 0);
    body[0] = 1; // version 1
    body.writeBigUInt64BE(BigInt(qtSecondsBig), 4); // creation_time (64-bit)
    body.writeBigUInt64BE(BigInt(qtSecondsBig), 12); // modification_time (64-bit)
    return makeBox('mvhd', body);
  };

  const makeQtCreationDateMeta = (isoString) => {
    const keyName = Buffer.from('com.apple.quicktime.creationdate', 'utf8');
    const keyEntry = Buffer.alloc(8 + keyName.length);
    keyEntry.writeUInt32BE(8 + keyName.length, 0);
    keyEntry.write('mdta', 4, 4, 'ascii');
    keyName.copy(keyEntry, 8);

    const keysBody = Buffer.alloc(8 + keyEntry.length);
    keysBody.writeUInt32BE(0, 0); // version/flags
    keysBody.writeUInt32BE(1, 4); // entry_count = 1
    keyEntry.copy(keysBody, 8);
    const keysBox = makeBox('keys', keysBody);

    const valBytes = Buffer.from(isoString, 'utf8');
    const dataBody = Buffer.alloc(8 + valBytes.length);
    dataBody.writeUInt32BE(1, 0); // UTF-8 type
    valBytes.copy(dataBody, 8);
    const dataBox = makeBox('data', dataBody);

    const itemHdr = Buffer.alloc(8);
    itemHdr.writeUInt32BE(8 + dataBox.length, 0);
    itemHdr.writeUInt32BE(1, 4); // 1-based key index
    const itemBox = Buffer.concat([itemHdr, dataBox]);
    const ilstBox = makeBox('ilst', itemBox);

    const metaBody = Buffer.concat([Buffer.alloc(4, 0), keysBox, ilstBox]);
    return makeBox('meta', metaBody);
  };

  // 0. Unit check: parseDateFolder preserves local calendar day on non-Z ISO offsets (even on UTC servers)
  const tzParsed = parseDateFolder('2026-08-15T00:30:00+08:00');
  assert.equal(tzParsed.year, '2026');
  assert.equal(tzParsed.dateFolder, '2026-08-15');
  assert.equal(tzParsed.takenAt, '2026-08-14T16:30:00.000Z');

  // 1a. EXIF DateTimeOriginal (2023:07:04 09:15:00) beats X-Created-At (2026-12-03T00:00:00Z) on direct raw streaming upload
  const exifJpegDirect = buildJpegWithExif('2023:07:04 09:15:00', 'direct-exif-1');
  const rDirect = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'exported_copy_direct.jpg',
      'X-Created-At': '2026-12-03T00:00:00Z',
    },
    body: exifJpegDirect,
  });
  assert.equal(rDirect.status, 200);
  const directBody = await rDirect.json();
  assert.equal(directBody.photoDate, '2023-07-04');
  assert.ok(directBody.savedPath.startsWith('2023/2023-07-04/'), `Expected 2023/2023-07-04/, got ${directBody.savedPath}`);

  // 1b. EXIF DateTimeOriginal beats createdAt on multipart form upload
  const exifJpegMulti = buildJpegWithExif('2023:07:04 09:15:00', 'multipart-exif-2');
  const mpForm = new FormData();
  mpForm.append('photo', new Blob([exifJpegMulti], { type: 'image/jpeg' }), 'exported_copy_multi.jpg');
  mpForm.append('createdAt', '2026-12-03T00:00:00Z');
  const rMulti = await ctx.request('/api/upload', {
    method: 'POST',
    headers: authHeaders,
    body: mpForm,
  });
  assert.equal(rMulti.status, 200);
  const multiBody = await rMulti.json();
  assert.equal(multiBody.photoDate, '2023-07-04');
  assert.ok(multiBody.savedPath.startsWith('2023/2023-07-04/'), `Expected 2023/2023-07-04/, got ${multiBody.savedPath}`);

  // 1c. EXIF DateTimeOriginal beats createdAt on chunked upload
  const exifJpegChunked = buildJpegWithExif('2023:07:04 09:15:00', 'chunked-exif-3');
  const initRes = await ctx.request('/api/upload/chunked/init', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: 'exported_copy_chunked.jpg',
      mimeType: 'image/jpeg',
      fileSize: exifJpegChunked.length,
      createdAt: '2026-12-03T00:00:00Z',
    }),
  });
  assert.equal(initRes.status, 201);
  const { uploadId } = await initRes.json();
  const partRes = await ctx.request(`/api/upload/chunked/${uploadId}/part/0`, {
    method: 'PUT',
    headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
    body: exifJpegChunked,
  });
  assert.equal(partRes.status, 200);
  const compRes = await ctx.request(`/api/upload/chunked/${uploadId}/complete`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(compRes.status, 200);
  const compBody = await compRes.json();
  assert.equal(compBody.photoDate, '2023-07-04');
  assert.ok(compBody.savedPath.startsWith('2023/2023-07-04/'), `Expected 2023/2023-07-04/, got ${compBody.savedPath}`);

  // 2a. Minimal MP4 with moov -> mvhd v0 (2024-06-15T10:20:30Z) and no QuickTime creationdate
  const QT_OFFSET = 2082844800;
  const mvhdV0Unix = Math.floor(Date.UTC(2024, 5, 15, 10, 20, 30) / 1000);
  const mp4V0 = Buffer.concat([makeFtyp(), makeBox('moov', makeMvhdV0(mvhdV0Unix + QT_OFFSET)), makeBox('mdat', Buffer.from('v0-payload'))]);
  const parsedV0 = parseMediaExifFromBuffer(mp4V0);
  assert.equal(parsedV0 && parsedV0.day, '2024-06-15');
  const rMp4V0 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'video/mp4',
      'X-File-Name': 'android_clip_v0.mp4',
      'X-Created-At': '2026-12-03T00:00:00Z',
    },
    body: mp4V0,
  });
  assert.equal(rMp4V0.status, 200);
  const mp4V0Body = await rMp4V0.json();
  assert.equal(mp4V0Body.photoDate, '2024-06-15');
  assert.ok(mp4V0Body.savedPath.startsWith('2024/2024-06-15/'), `Expected 2024/2024-06-15/, got ${mp4V0Body.savedPath}`);

  // 2b. Minimal MP4 with moov -> mvhd v1 (64-bit, 2022-11-08T14:00:00Z)
  const mvhdV1Unix = Math.floor(Date.UTC(2022, 10, 8, 14, 0, 0) / 1000);
  const mp4V1 = Buffer.concat([makeFtyp(), makeBox('moov', makeMvhdV1(mvhdV1Unix + QT_OFFSET)), makeBox('mdat', Buffer.from('v1-payload'))]);
  const parsedV1 = parseMediaExifFromBuffer(mp4V1);
  assert.equal(parsedV1 && parsedV1.day, '2022-11-08');
  const rMp4V1 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'video/mp4',
      'X-File-Name': 'camera_clip_v1.mp4',
      'X-Created-At': '2026-12-03T00:00:00Z',
    },
    body: mp4V1,
  });
  assert.equal(rMp4V1.status, 200);
  const mp4V1Body = await rMp4V1.json();
  assert.equal(mp4V1Body.photoDate, '2022-11-08');
  assert.ok(mp4V1Body.savedPath.startsWith('2022/2022-11-08/'), `Expected 2022/2022-11-08/, got ${mp4V1Body.savedPath}`);

  // 2c. MP4 with mvhd creation_time = 0 (sentinel) is safely ignored and falls back to X-Created-At
  const mp4Zero = Buffer.concat([makeFtyp(), makeBox('moov', makeMvhdV0(0)), makeBox('mdat', Buffer.from('zero-mvhd-payload'))]);
  assert.equal(parseMediaExifFromBuffer(mp4Zero), null);
  const rMp4Zero = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'video/mp4',
      'X-File-Name': 'unnamed_clip.mp4',
      'X-Created-At': '2025-04-02T12:00:00Z',
    },
    body: mp4Zero,
  });
  assert.equal(rMp4Zero.status, 200);
  const mp4ZeroBody = await rMp4Zero.json();
  assert.equal(mp4ZeroBody.photoDate, '2025-04-02');
  assert.ok(mp4ZeroBody.savedPath.startsWith('2025/2025-04-02/'), `Expected 2025/2025-04-02/, got ${mp4ZeroBody.savedPath}`);

  // 3. QuickTime com.apple.quicktime.creationdate = 2026-08-15T00:30:00+08:00 beats UTC mvhd (2026-08-14)
  //    and lands in 2026/2026-08-15/ even on a UTC server!
  const mvhdUtcUnix = Math.floor(Date.UTC(2026, 7, 14, 16, 30, 0) / 1000);
  const movWithTz = Buffer.concat([
    makeFtyp(),
    makeBox('moov', Buffer.concat([makeMvhdV0(mvhdUtcUnix + QT_OFFSET), makeQtCreationDateMeta('2026-08-15T00:30:00+08:00')])),
    makeBox('mdat', Buffer.from('apple-tz-mov-payload')),
  ]);
  const rMovTz = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'video/quicktime',
      'X-File-Name': 'apple_midnight.mov',
      'X-Created-At': '2026-12-03T00:00:00Z',
    },
    body: movWithTz,
  });
  assert.equal(rMovTz.status, 200);
  const movTzBody = await rMovTz.json();
  assert.equal(movTzBody.photoDate, '2026-08-15');
  assert.ok(movTzBody.savedPath.startsWith('2026/2026-08-15/'), `Expected 2026/2026-08-15/, got ${movTzBody.savedPath}`);

  // 4. No-EXIF IMG_20240519_143022.jpg with X-Created-At = 2026-12-03T00:00:00Z lands in 2024/2024-05-19/
  const noExifNamed = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from('no-exif-named-img')]);
  const rNamed = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'IMG_20240519_143022.jpg',
      'X-Created-At': '2026-12-03T00:00:00Z',
    },
    body: noExifNamed,
  });
  assert.equal(rNamed.status, 200);
  const namedBody = await rNamed.json();
  assert.equal(namedBody.photoDate, '2024-05-19');
  assert.ok(namedBody.savedPath.startsWith('2024/2024-05-19/'), `Expected 2024/2024-05-19/, got ${namedBody.savedPath}`);

  // 5. No-EXIF random.jpg with X-Created-At = 2025-03-10T12:00:00Z lands in 2025/2025-03-10/
  const noExifRandom = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from('no-exif-random-img')]);
  const rRandom = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'random.jpg',
      'X-Created-At': '2025-03-10T12:00:00Z',
    },
    body: noExifRandom,
  });
  assert.equal(rRandom.status, 200);
  const randomBody = await rRandom.json();
  assert.equal(randomBody.photoDate, '2025-03-10');
  assert.ok(randomBody.savedPath.startsWith('2025/2025-03-10/'), `Expected 2025/2025-03-10/, got ${randomBody.savedPath}`);
  const savedStat = await fsp.stat(path.join(ctx.storageDir, randomBody.savedPath));
  assert.ok(savedStat.isFile());
});

test('63) DNG RAW embedded JPEG preview extraction (II/MM, SubIFD selection, CFA/SOF3 rejection, orientation, and preview-less safety)', async (t) => {
  const sharp = require('sharp');
  const {
    extractDngEmbeddedJpeg,
    isDngSource,
  } = require('../src/services/dngPreviewService');

  // Helper: build a synthetic TIFF/DNG binary in either little-endian ('II') or big-endian ('MM')
  const buildSyntheticDng = ({
    endian = 'II',
    orientation = 6,
    tinyThumbJpeg = null,
    largePreviewJpeg = null,
    cfaLosslessStrip = null,
  }) => {
    const le = endian === 'II';
    const w16 = (buf, off, val) => (le ? buf.writeUInt16LE(val, off) : buf.writeUInt16BE(val, off));
    const w32 = (buf, off, val) => (le ? buf.writeUInt32LE(val, off) : buf.writeUInt32BE(val, off));

    const writeIfdBlock = (entries, nextOff = 0) => {
      entries.sort((a, b) => a.tag - b.tag);
      const buf = Buffer.alloc(2 + entries.length * 12 + 4, 0);
      w16(buf, 0, entries.length);
      entries.forEach((e, i) => {
        const base = 2 + i * 12;
        w16(buf, base, e.tag);
        w16(buf, base + 2, e.type);
        w32(buf, base + 4, e.count);
        if (Buffer.isBuffer(e.raw4)) {
          e.raw4.copy(buf, base + 8, 0, 4);
        } else if (e.type === 3 && e.count === 1) {
          w16(buf, base + 8, e.value);
        } else {
          w32(buf, base + 8, e.value);
        }
      });
      w32(buf, 2 + entries.length * 12, nextOff);
      return buf;
    };

    // Layout: [8-byte TIFF header][IFD0][SubIFD array if >1][SubIFD1][SubIFD2][data blobs...]
    const subIfdSpecs = [];
    if (largePreviewJpeg) subIfdSpecs.push({ kind: 'preview', data: largePreviewJpeg });
    if (cfaLosslessStrip) subIfdSpecs.push({ kind: 'cfa', data: cfaLosslessStrip });

    const ifd0EntriesCount =
      2 + // DNGVersion (0xC612) + Orientation (0x0112)
      (tinyThumbJpeg ? 3 : 0) + // Photometric + JPEGOffset + JPEGLength
      (subIfdSpecs.length > 0 ? 1 : 0); // SubIFDs (0x014A)

    const ifd0Off = 8;
    const ifd0Size = 2 + ifd0EntriesCount * 12 + 4;
    let cursor = ifd0Off + ifd0Size;

    const subIfdArrayOff = subIfdSpecs.length > 1 ? cursor : 0;
    if (subIfdSpecs.length > 1) cursor += subIfdSpecs.length * 4;

    const subIfdOffsets = [];
    for (const spec of subIfdSpecs) {
      subIfdOffsets.push(cursor);
      // Each SubIFD has 4 tags: Compression(0x0103), Photometric(0x0106), StripOffsets(0x0111), StripByteCounts(0x0117)
      cursor += 2 + 4 * 12 + 4;
    }

    const tinyThumbOff = tinyThumbJpeg ? cursor : 0;
    if (tinyThumbJpeg) cursor += tinyThumbJpeg.length;

    const subDataOffsets = [];
    for (const spec of subIfdSpecs) {
      subDataOffsets.push(cursor);
      cursor += spec.data.length;
    }

    const out = Buffer.alloc(cursor, 0);
    out.write(endian, 0, 2, 'ascii');
    w16(out, 2, 0x002a);
    w32(out, 4, ifd0Off);

    const ifd0Entries = [
      { tag: 0xc612, type: 1, count: 4, raw4: Buffer.from([1, 4, 0, 0]) }, // DNGVersion 1.4.0.0
      { tag: 0x0112, type: 3, count: 1, value: orientation }, // Orientation
    ];
    if (tinyThumbJpeg) {
      ifd0Entries.push({ tag: 0x0106, type: 3, count: 1, value: 6 }); // YCbCr
      ifd0Entries.push({ tag: 0x0201, type: 4, count: 1, value: tinyThumbOff });
      ifd0Entries.push({ tag: 0x0202, type: 4, count: 1, value: tinyThumbJpeg.length });
    }
    if (subIfdSpecs.length === 1) {
      ifd0Entries.push({ tag: 0x014a, type: 4, count: 1, value: subIfdOffsets[0] });
    } else if (subIfdSpecs.length > 1) {
      ifd0Entries.push({ tag: 0x014a, type: 4, count: subIfdSpecs.length, value: subIfdArrayOff });
      subIfdOffsets.forEach((off, idx) => w32(out, subIfdArrayOff + idx * 4, off));
    }
    writeIfdBlock(ifd0Entries, 0).copy(out, ifd0Off);

    subIfdSpecs.forEach((spec, idx) => {
      const entries = [
        { tag: 0x0103, type: 3, count: 1, value: 7 }, // JPEG compression
        { tag: 0x0106, type: 3, count: 1, value: spec.kind === 'cfa' ? 32803 : 6 }, // CFA vs YCbCr
        { tag: 0x0111, type: 4, count: 1, value: subDataOffsets[idx] },
        { tag: 0x0117, type: 4, count: 1, value: spec.data.length },
      ];
      writeIfdBlock(entries, 0).copy(out, subIfdOffsets[idx]);
      spec.data.copy(out, subDataOffsets[idx]);
    });

    if (tinyThumbJpeg) tinyThumbJpeg.copy(out, tinyThumbOff);
    return out;
  };

  // Create distinct real JPEGs: tiny blue 24x16 thumbnail vs larger bright-red 120x60 preview
  const tinyBlueJpeg = await sharp({
    create: { width: 24, height: 16, channels: 3, background: { r: 20, g: 40, b: 230 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();

  const largeRedJpeg = await sharp({
    create: { width: 120, height: 60, channels: 3, background: { r: 235, g: 30, b: 25 } },
  })
    .jpeg({ quality: 92 })
    .toBuffer();

  // Build a larger fake Lossless JPEG (SOF3 = 0xFF 0xC3) CFA raw strip to ensure it is strictly rejected
  const cfaLosslessStrip = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc3, 0x00, 0x0b, 0x0c, 0x00, 0x40, 0x00, 0x40, 0x01, 0x01, 0x11, 0x00]),
    Buffer.alloc(largeRedJpeg.length + 4096, 0x55),
    Buffer.from([0xff, 0xd9]),
  ]);

  // 1. Unit check (Little-Endian 'II' + Big-Endian 'MM'): picks larger red JPEG, ignores CFA strip, propagates Orientation=6
  for (const endian of ['II', 'MM']) {
    const dngBuf = buildSyntheticDng({
      endian,
      orientation: 6,
      tinyThumbJpeg: tinyBlueJpeg,
      largePreviewJpeg: largeRedJpeg,
      cfaLosslessStrip,
    });
    assert.equal(await isDngSource({ sourceBuffer: dngBuf }), true, `DNG tag detected for ${endian}`);
    const extracted = await extractDngEmbeddedJpeg({ sourceBuffer: dngBuf });
    assert.ok(extracted && Buffer.isBuffer(extracted.buffer), `Expected extracted JPEG for ${endian}`);
    assert.equal(extracted.buffer.equals(largeRedJpeg), true, `Must pick largest valid preview (red) over tiny thumb and CFA strip (${endian})`);
    assert.equal(extracted.orientation, 6, `Orientation=6 must propagate from IFD0 (${endian})`);
    assert.equal(extracted.hasExifOrientation, false);
  }

  // 2. Preview-less DNG (CFA strip only): extractDngEmbeddedJpeg returns null
  const cfaOnlyDng = buildSyntheticDng({
    endian: 'II',
    orientation: 1,
    tinyThumbJpeg: null,
    largePreviewJpeg: null,
    cfaLosslessStrip,
  });
  assert.equal(await extractDngEmbeddedJpeg({ sourceBuffer: cfaOnlyDng }), null);

  // 3. End-to-end server test: upload valid DNG + preview-less DNG and test /preview?size=thumb and /preview
  const ctx = await startTestServer({
    apiKey: 'dng-test-key',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());
  const headers = { 'X-API-Key': 'dng-test-key', 'X-Skip-Auto-Proxy': '1' };

  const validDngBuf = buildSyntheticDng({
    endian: 'II',
    orientation: 6,
    tinyThumbJpeg: tinyBlueJpeg,
    largePreviewJpeg: largeRedJpeg,
    cfaLosslessStrip,
  });
  const upValid = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/x-adobe-dng', 'X-File-Name': 'IMG_PRORAW_TEST.DNG' },
    body: validDngBuf,
  });
  assert.equal(upValid.status, 200);
  const validHash = (await upValid.json()).hash;

  // 3a. Grid thumbnail (?size=thumb) renders bright-red rotated preview (60x120), NOT green!
  const thumbRes = await ctx.request(`/api/photo/${validHash}/preview?size=thumb`, {
    headers: { ...headers, Accept: 'image/webp,image/jpeg' },
  });
  assert.equal(thumbRes.status, 200);
  assert.match(String(thumbRes.headers['content-type'] || ''), /^image\/(webp|jpeg)$/);
  const thumbMeta = await sharp(thumbRes.buffer).metadata();
  assert.equal(thumbMeta.width, 60, 'Orientation=6 must rotate 120x60 preview to 60x120');
  assert.equal(thumbMeta.height, 120);
  const thumbStats = await sharp(thumbRes.buffer).stats();
  assert.ok(thumbStats.channels[0].mean > 180, `Red channel should be bright, got ${thumbStats.channels[0].mean}`);
  assert.ok(thumbStats.channels[1].mean < 80, `Green channel must NOT dominate, got ${thumbStats.channels[1].mean}`);

  // 3b. Full Lightbox preview (/preview) renders valid browser-safe JPEG matching red preview
  const prevRes = await ctx.request(`/api/photo/${validHash}/preview`, { headers });
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.headers['content-type'], 'image/jpeg');
  const prevStats = await sharp(prevRes.buffer).stats();
  assert.ok(prevStats.channels[0].mean > 180, `Lightbox preview red channel should be bright, got ${prevStats.channels[0].mean}`);
  assert.ok(prevStats.channels[1].mean < 80, `Lightbox preview green channel must NOT dominate, got ${prevStats.channels[1].mean}`);

  // 4. Preview-less DNG safety: returns 422 (never raw DNG or green fallback) and caches nothing in thumb-cache
  const upCfaOnly = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/x-adobe-dng', 'X-File-Name': 'IMG_CFA_ONLY.DNG' },
    body: cfaOnlyDng,
  });
  assert.equal(upCfaOnly.status, 200);
  const cfaHash = (await upCfaOnly.json()).hash;

  const cfaThumbRes = await ctx.request(`/api/photo/${cfaHash}/preview?size=thumb`, { headers });
  assert.equal(cfaThumbRes.status, 422, 'Preview-less DNG must not fall back to raw DNG or green libtiff output');
  const thumbsDir = path.join(ctx.dataDir, 'thumb-cache', '_root_');
  const cachedFiles = await fsp.readdir(thumbsDir).catch(() => []);
  assert.equal(
    cachedFiles.some((f) => f.startsWith(`${cfaHash}.`) || f.startsWith(`${cfaHash}_`)),
    false,
    'Preview-less DNG must not write any broken green image to thumb-cache'
  );
});

test('64) Space Saved accounting: deviceProxySize persistence, protected/trashed/un-proxied exclusion, and per-item zero clamping', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'savings-key',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());
  const headers = { 'X-API-Key': 'savings-key', 'X-Skip-Auto-Proxy': '1' };

  const uploadBuf = async (name, contentType, sizeBytes, fillByte) => {
    const buf = Buffer.alloc(sizeBytes, fillByte);
    const res = await ctx.request('/api/upload', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': contentType, 'X-File-Name': name },
      body: buf,
    });
    assert.equal(res.status, 200);
    return (await res.json()).hash;
  };

  // 1. Normal proxied photo: 10,000 B original, 1,200 B deviceProxySize -> saves 8,800 B
  const hNormal = await uploadBuf('NORMAL_10K.JPG', 'image/jpeg', 10000, 0x41);
  const regNormal = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: hNormal,
      proxyHash: 'a'.repeat(64),
      assetId: 'asset-normal',
      deviceProxySize: 1200,
    }),
  });
  assert.equal(regNormal.status, 200);
  const regNormalBody = await regNormal.json();
  assert.equal(regNormalBody.deviceProxySize, 1200);

  // 2. Tiny proxied photo where deviceProxySize (5,000 B) > masterSize (2,000 B) -> clamps to 0 B saved
  const hTiny = await uploadBuf('TINY_2K.JPG', 'image/jpeg', 2000, 0x42);
  const regTiny = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: hTiny,
      proxyHash: 'b'.repeat(64),
      assetId: 'asset-tiny',
      deviceProxySize: 5000,
    }),
  });
  assert.equal(regTiny.status, 200);

  // 3. Protected restored original (8,000 B original, 1,000 B proxy, keepOriginalOnDevice=true) -> excluded!
  const hProtected = await uploadBuf('PROTECTED_8K.JPG', 'image/jpeg', 8000, 0x43);
  await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: hProtected,
      proxyHash: 'c'.repeat(64),
      assetId: 'asset-protected',
      deviceProxySize: 1000,
    }),
  });
  const protRes = await ctx.request(`/api/photo/${hProtected}/protect-original`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepOriginalOnDevice: true }),
  });
  assert.equal(protRes.status, 200);

  // 4. Trashed proxied photo (9,000 B original, 900 B proxy, soft-deleted) -> excluded!
  const hTrashed = await uploadBuf('TRASHED_9K.JPG', 'image/jpeg', 9000, 0x44);
  await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: hTrashed,
      proxyHash: 'd'.repeat(64),
      assetId: 'asset-trashed',
      deviceProxySize: 900,
    }),
  });
  const trashRes = await ctx.request(`/api/photo/${hTrashed}`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(trashRes.status, 200);

  // 5. Un-proxied photo (7,000 B original, no proxy) -> excluded!
  await uploadBuf('UNPROXIED_7K.JPG', 'image/jpeg', 7000, 0x45);

  // 6. Verify GET /api/storage & GET /api/whoami return exact reconciled node-level savings:
  //    Only hNormal (10,000 - 1,200 = 8,800) + hTiny (max(0, 2,000 - 5,000) = 0) count!
  const storageRes = await ctx.request('/api/storage', { headers });
  assert.equal(storageRes.status, 200);
  const storage = await storageRes.json();
  assert.equal(storage.proxiedItemCount, 2);
  assert.equal(storage.proxiedOriginalsBytes, 12000);
  assert.equal(storage.proxiedBytes, 6200);
  assert.equal(storage.estimatedSpaceSavedBytes, 8800);

  const whoamiRes = await ctx.request('/api/whoami', { headers });
  assert.equal(whoamiRes.status, 200);
  const whoami = await whoamiRes.json();
  assert.equal(whoami.storage.estimatedSpaceSavedBytes, 8800);
  assert.equal(whoami.storage.spaceSavedBytes, 8800);
  assert.equal(whoami.storage.proxiedItemCount, 2);
});

test('65) EXIF OffsetTimeOriginal (+08:00), TZ-safe parseDateFolder, and live storage.spaceSavedBytes across register/trash/restore/delete/protect', async (t) => {
  const { parseTiffExifFromBuffer, parseExifDateString } = require('../src/services/exifGeoService');
  const { parseDateFolder } = require('../src/services/storageService');

  // 1. Build a minimal little-endian TIFF buffer with IFD0 -> ExifIFD containing
  //    DateTimeOriginal (0x9003 = "2026:12:03 17:30:00") and OffsetTimeOriginal (0x9011 = "+08:00")
  const buildTiffWithExifOffset = (dateStr, offsetStr) => {
    const dtBytes = Buffer.from(`${dateStr}\0`, 'ascii');
    const offBytes = Buffer.from(`${offsetStr}\0`, 'ascii');
    const buf = Buffer.alloc(256, 0);
    // TIFF header: II, 42, IFD0 at offset 8
    buf.write('II', 0, 'ascii');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    // IFD0 at 8: 1 entry (0x8769 ExifIFD pointer -> 32)
    buf.writeUInt16LE(1, 8);
    buf.writeUInt16LE(0x8769, 10);
    buf.writeUInt16LE(4, 12); // LONG
    buf.writeUInt32LE(1, 14);
    buf.writeUInt32LE(32, 18);
    buf.writeUInt32LE(0, 22);
    // ExifIFD at 32: 2 entries (0x9003 DateTimeOriginal -> 96, 0x9011 OffsetTimeOriginal -> 128)
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(0x9003, 34);
    buf.writeUInt16LE(2, 36); // ASCII
    buf.writeUInt32LE(dtBytes.length, 38);
    buf.writeUInt32LE(96, 42);
    buf.writeUInt16LE(0x9011, 46);
    buf.writeUInt16LE(2, 48); // ASCII
    buf.writeUInt32LE(offBytes.length, 50);
    buf.writeUInt32LE(128, 54);
    buf.writeUInt32LE(0, 58);
    dtBytes.copy(buf, 96);
    offBytes.copy(buf, 128);
    return buf;
  };

  const tiffBuf = buildTiffWithExifOffset('2026:12:03 17:30:00', '+08:00');
  const exif = parseTiffExifFromBuffer(tiffBuf, 0, tiffBuf.length);
  assert.ok(exif);
  assert.equal(exif.day, '2026-12-03');
  assert.equal(exif.takenAt, '2026-12-03T09:30:00.000Z');

  // Timezone-less EXIF keeps wall-clock day and noon-UTC anchor so it never shifts to tomorrow in UTC+8
  const noTz = parseExifDateString('2026:12:03 17:30:00');
  assert.equal(noTz.day, '2026-12-03');
  assert.equal(noTz.takenAt, '2026-12-03T12:00:00.000Z');

  // 2. parseDateFolder preserves local calendar date for +08:00 afternoon & post-midnight timestamps
  const pAfternoon = parseDateFolder('2026-12-03T17:30:00+08:00');
  assert.equal(pAfternoon.dateFolder, '2026-12-03');
  assert.equal(pAfternoon.year, '2026');
  assert.equal(pAfternoon.takenAt, '2026-12-03T09:30:00.000Z');

  const pMidnight = parseDateFolder('2026-12-03T00:30:00+08:00');
  assert.equal(pMidnight.dateFolder, '2026-12-03');
  assert.equal(pMidnight.year, '2026');

  // 3. Server-authoritative storage.spaceSavedBytes across register -> protect -> unprotect -> trash -> restore -> delete
  const ctx = await startTestServer({ apiKey: 'test-key-65', rateLimitEnabled: false });
  t.after(() => ctx.cleanup());
  const headers = { 'X-API-Key': 'test-key-65' };

  const upload = async (name, size, fill) => {
    const buf = Buffer.alloc(size, fill);
    const res = await ctx.request('/api/upload', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': name },
      body: buf,
    });
    assert.equal(res.status, 200);
    return (await res.json()).serverSha256;
  };

  const h1 = await upload('A_10K.JPG', 10000, 0x51);
  const h2 = await upload('B_2K_CLAMP.JPG', 2000, 0x52);

  // Register proxy for h1 (10000 - 1500 = 8500) -> response includes updated storage.spaceSavedBytes
  const reg1 = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: h1,
      proxyHash: '1'.repeat(64),
      assetId: 'asset-1',
      deviceProxySize: 1500,
    }),
  });
  assert.equal(reg1.status, 200);
  const reg1Body = await reg1.json();
  assert.equal(reg1Body.storage.spaceSavedBytes, 8500);
  assert.equal(reg1Body.storage.proxiedItemCount, 1);

  // Register proxy for h2 where proxy > master (clamped to 0, never negative)
  const reg2 = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash: h2,
      proxyHash: '2'.repeat(64),
      assetId: 'asset-2',
      deviceProxySize: 5000,
    }),
  });
  assert.equal(reg2.status, 200);
  const reg2Body = await reg2.json();
  assert.equal(reg2Body.storage.spaceSavedBytes, 8500);
  assert.equal(reg2Body.storage.proxiedItemCount, 2);

  // Protect h1 (keepOriginalOnDevice: true) -> decreases spaceSavedBytes to 0 immediately in response
  const protOn = await ctx.request(`/api/photo/${h1}/protect-original`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepOriginalOnDevice: true }),
  });
  assert.equal(protOn.status, 200);
  const protOnBody = await protOn.json();
  assert.equal(protOnBody.storage.spaceSavedBytes, 0);

  // Unprotect h1 -> increases spaceSavedBytes back to 8500
  const protOff = await ctx.request(`/api/photo/${h1}/protect-original`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepOriginalOnDevice: false }),
  });
  assert.equal(protOff.status, 200);
  assert.equal((await protOff.json()).storage.spaceSavedBytes, 8500);

  // Move h1 to Trash -> decreases spaceSavedBytes to 0
  const trashRes = await ctx.request('/api/photos/delete', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [h1], mode: 'trash' }),
  });
  assert.equal(trashRes.status, 200);
  assert.equal((await trashRes.json()).storage.spaceSavedBytes, 0);

  // Restore h1 from Trash -> increases spaceSavedBytes back to 8500
  const restoreRes = await ctx.request('/api/photos/trash/restore', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [h1] }),
  });
  assert.equal(restoreRes.status, 200);
  assert.equal((await restoreRes.json()).storage.spaceSavedBytes, 8500);

  // Permanently delete h1 -> decreases spaceSavedBytes to 0
  const delRes = await ctx.request(`/api/photo/${h1}`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).storage.spaceSavedBytes, 0);
});

test('66) MEGA S4 20 GB free-tier quotas, plan transitions, reservedBytes race guard, SigV4 Content-Length lock, confirm cleanup, S3 orphan sweep & <=100 batch delete', async (t) => {
  const { getConfig } = require('../src/config/env');
  const { createPresignedUrl, deleteS3ObjectsBatch } = require('../src/services/s3Service');

  // 1. Default free-tier quota is 20 GiB (21,474,836,480 bytes)
  const defaultCfg = getConfig({});
  assert.equal(defaultCfg.freeTierQuotaBytes, 20 * 1024 * 1024 * 1024);

  // 2. SigV4 presigned PUT with contentLength includes content-length;host in X-Amz-SignedHeaders (sorted)
  const signedPut = createPresignedUrl({
    s3Config: {
      endpoint: 'https://s3.eu-central-1.s4.mega.io',
      region: 'eu-central-1',
      bucket: 'photohub-test',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      forcePathStyle: true,
    },
    method: 'PUT',
    objectKey: 'user1/2026/2026-12-03/a.jpg',
    expiresIn: 900,
    contentLength: 12345,
  });
  const parsedSignedUrl = new URL(signedPut);
  assert.equal(parsedSignedUrl.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');

  // 3. Batch S3 delete chunks 250 keys into <=100-key batches (3 batches: 100, 100, 50)
  const deletedKeys = [];
  const keys250 = Array.from({ length: 250 }, (_, i) => `u/2026/file_${i}.jpg`);
  const batchOut = await deleteS3ObjectsBatch({
    s3Config: {},
    objectKeys: keys250,
    batchSize: 100,
    concurrency: 4,
    deleteFn: async (k) => {
      deletedKeys.push(k);
    },
  });
  assert.equal(batchOut.deletedCount, 250);
  assert.equal(batchOut.failedKeys.length, 0);
  assert.equal(batchOut.batches, 3);
  assert.equal(deletedKeys.length, 250);

  // 4. Live mock S3 server to test presign, parallel reservedBytes, confirm auto-delete, plan upgrade/expiry & orphan sweep
  const s3Objects = new Map();
  const deletedFromMockS3 = [];
  const mockS3 = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    // Path-style: /bucket/<key>
    const key = decodeURIComponent(u.pathname.replace(/^\/[^/]+\//, ''));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      });
      return;
    }
    if (req.method === 'GET') {
      const data = s3Objects.get(key);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(data.length) });
      res.end(data);
      return;
    }
    if (req.method === 'HEAD') {
      const data = s3Objects.get(key);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(data.length) });
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      deletedFromMockS3.push(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });
  const s3Port = mockS3.address().port;

  const ctx = await startTestServer({
    googleClientId: 'g-cid',
    googleClientSecret: 'g-csec',
    adminKey: 'admin-secret-66',
    defaultQuotaBytes: 0,
    freeTierQuotaBytes: 1000, // simulate 20 GB free tier at 1,000 bytes
    s3Endpoint: `http://127.0.0.1:${s3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'testbucket',
    s3AccessKeyId: 'testkey',
    s3SecretAccessKey: 'testsecret',
    s3ForcePathStyle: true,
    s3ConfirmVerifyMode: 'stream',
    rateLimitEnabled: false,
    exchangeGoogleCodeForProfile: async () => ({
      sub: 'sub-quota-user',
      email: 'freeuser@example.com',
      name: 'Free User',
    }),
  });
  t.after(() => ctx.cleanup());

  // Sign in via Google OAuth PKCE mock to create a user in users.json
  const codeVerifier = 'pkce_verifier_mega_s4_quota_test_string_32chars_min';
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'utf8')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  const startRes = await ctx.request(
    `/api/auth/google/start?code_challenge=${encodeURIComponent(codeChallenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`
  );
  assert.equal(startRes.status, 302);
  const signedState = new URL(startRes.headers.location).searchParams.get('state');
  const cbRes = await ctx.request(
    `/api/auth/google/callback?code=mock-code&state=${encodeURIComponent(signedState)}`
  );
  assert.equal(cbRes.status, 302);
  const oneTimeCode = new URL(cbRes.headers.location).searchParams.get('code');
  const loginRes = await ctx.request('/api/auth/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: oneTimeCode, codeVerifier }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();
  const userHeaders = { Authorization: `Bearer ${token}` };
  const adminHeaders = { 'X-Admin-Key': 'admin-secret-66', 'Content-Type': 'application/json' };

  // Verify initial free-tier quota & plan metadata in /api/whoami and /api/storage
  const who1 = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(who1.storage.plan, 'free');
  assert.equal(who1.storage.quotaBytes, 1000);
  assert.equal(who1.storage.reservedBytes, 0);
  assert.equal(who1.storage.isOverQuota, false);

  // 5. presignUpload rejects missing fileSize with 400 when quota is active
  const badPresign = await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'NO_SIZE.JPG', expectedHash: 'a'.repeat(64) }),
  });
  assert.equal(badPresign.status, 400);

  // 6. Parallel reservedBytes guard: 3 concurrent presign requests of 400 B each against 1000 B quota
  //    First two (800 B total) succeed; third (1200 B > 1000 B) is rejected with 507 + upgradeRequired: true!
  const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const bufA = Buffer.alloc(400, 0x61);
  const bufB = Buffer.alloc(400, 0x62);
  const bufC = Buffer.alloc(400, 0x63);
  const hashA = sha256(bufA);
  const hashB = sha256(bufB);
  const hashC = sha256(bufC);

  const [pA, pB, pC] = await Promise.all([
    ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'A.JPG', expectedHash: hashA, fileSize: 400 }),
    }),
    ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'B.JPG', expectedHash: hashB, fileSize: 400 }),
    }),
    ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'C.JPG', expectedHash: hashC, fileSize: 400 }),
    }),
  ]);
  const statuses = [pA.status, pB.status, pC.status].sort();
  assert.deepEqual(statuses, [200, 200, 507]);
  const pBodies = await Promise.all([pA.json(), pB.json(), pC.json()]);
  const rejectedBody = pBodies.find((b) => b.success === false);
  assert.equal(rejectedBody.upgradeRequired, true);
  const okPresigns = pBodies.filter((b) => b.success === true);
  assert.equal(okPresigns.length, 2);
  assert.equal(okPresigns[0].requiredHeaders['Content-Length'], '400');

  // Verify reservedBytes is 800 while both presigns are in flight
  const stInFlight = await (await ctx.request('/api/storage', { headers: userHeaders })).json();
  assert.equal(stInFlight.reservedBytes, 800);
  assert.equal(stInFlight.remainingBytes, 200);

  // 7. Confirm rejection auto-cleanup: upload wrong bytes to okPresigns[1] -> 422 -> object auto-deleted & reservation released!
  const wrongBytes = Buffer.alloc(400, 0x7f);
  await fetch(okPresigns[1].uploadUrl, { method: 'PUT', body: wrongBytes });
  assert.equal(s3Objects.has(okPresigns[1].objectKey), true);
  const badConfirm = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      objectKey: okPresigns[1].objectKey,
      expectedHash: okPresigns[1].objectKey.includes(hashA.slice(0, 8)) ? hashA : hashB,
      fileName: 'BAD.JPG',
    }),
  });
  assert.equal(badConfirm.status, 422);
  assert.equal(s3Objects.has(okPresigns[1].objectKey), false, 'Rejected 422 S3 object must be auto-deleted');
  assert.ok(deletedFromMockS3.includes(okPresigns[1].objectKey));

  // Confirm okPresigns[0] legitimately so it is indexed in hashIndex
  const goodBuf = okPresigns[0].objectKey.includes(hashA.slice(0, 8)) ? bufA : bufB;
  const goodHash = sha256(goodBuf);
  await fetch(okPresigns[0].uploadUrl, { method: 'PUT', body: goodBuf });
  const goodConfirm = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      objectKey: okPresigns[0].objectKey,
      expectedHash: goodHash,
      fileName: 'GOOD.JPG',
    }),
  });
  assert.equal(goodConfirm.status, 200);

  // Reservations are now 0
  const stAfter = await (await ctx.request('/api/storage', { headers: userHeaders })).json();
  assert.equal(stAfter.reservedBytes, 0);
  assert.equal(stAfter.usedBytes, 400);

  // 8. Admin live plan upgrade via PATCH /api/admin/users/:id/quota -> allows 2000 B upload!
  const upgradeRes = await ctx.request('/api/admin/users/sub-quota-user/quota', {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({
      plan: 'pro',
      quotaBytes: 5000,
      subscriptionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
  });
  assert.equal(upgradeRes.status, 200);

  const bigBuf = Buffer.alloc(2000, 0x64);
  const bigUp = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'PRO_BIG.JPG' },
    body: bigBuf,
  });
  assert.equal(bigUp.status, 200);
  const bigHash = (await bigUp.json()).hash;

  // 9. Expire subscription -> automatically reverts to 1000 B free-tier quota without restart!
  //    User now has 2400 B used (> 1000 B): new upload returns 507, while GET and DELETE still work!
  const expireRes = await ctx.request('/api/admin/users/sub-quota-user/quota', {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({
      plan: 'pro',
      quotaBytes: 5000,
      subscriptionExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  });
  assert.equal(expireRes.status, 200);

  const whoExp = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoExp.storage.plan, 'free');
  assert.equal(whoExp.storage.quotaBytes, 1000);
  assert.equal(whoExp.storage.isOverQuota, true);

  const blockedUp = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'BLOCKED.JPG' },
    body: Buffer.alloc(50, 0x65),
  });
  assert.equal(blockedUp.status, 507);
  assert.equal((await blockedUp.json()).upgradeRequired, true);

  // Browse & delete still work while over quota
  const listWhileOver = await ctx.request('/api/photos', { headers: userHeaders });
  assert.equal(listWhileOver.status, 200);
  const delBig = await ctx.request(`/api/photo/${bigHash}`, { method: 'DELETE', headers: userHeaders });
  assert.equal(delBig.status, 200);

  // 10. S3 Orphan Sweep: expired unconfirmed pending presign is deleted, while confirmed object in hashIndex is untouched!
  const orphanKey = `${whoExp.userFolder}/2026/2026-12-03/orphan_abandoned.jpg`;
  s3Objects.set(orphanKey, Buffer.alloc(321, 0x70));
  const pendingStore = ctx.app.locals.pendingS3UploadStore;
  await pendingStore.record({
    objectKey: orphanKey,
    folderName: whoExp.userFolder,
    expectedHash: 'e'.repeat(64),
    expectedSize: 321,
    expiresInSeconds: 1,
  });
  // Backdate expiresAt so it is past the orphan grace window
  pendingStore.entries.get(orphanKey).expiresAt = new Date(Date.now() - 120 * 60 * 1000).toISOString();
  // Also insert an expired tracker entry for the ALREADY CONFIRMED object to verify it is NEVER deleted
  await pendingStore.record({
    objectKey: okPresigns[0].objectKey,
    folderName: whoExp.userFolder,
    expectedHash: goodHash,
    expectedSize: 400,
    expiresInSeconds: 1,
  });
  pendingStore.entries.get(okPresigns[0].objectKey).expiresAt = new Date(Date.now() - 120 * 60 * 1000).toISOString();

  const hygieneReport = await ctx.app.locals.runStorageHygiene({ s3OrphanMaxAgeMs: 60 * 1000 });
  assert.equal(hygieneReport.s3OrphansDeleted, 1);
  assert.equal(hygieneReport.s3OrphansReclaimedBytes, 321);
  assert.equal(s3Objects.has(orphanKey), false, 'Expired unconfirmed S3 orphan must be deleted');
  assert.equal(s3Objects.has(okPresigns[0].objectKey), true, 'Confirmed S3 object in HashIndex must NEVER be deleted');
});


test('67) Direct-to-S3 HeadObject confirm, 302 redirect, webpage billing/Stripe webhook, admin quota presets & web-node allowlist', async (t) => {
  const s3Objects = new Map();
  let s3HeadCount = 0;
  let s3GetCount = 0;
  let s3DeleteCount = 0;
  const mockS3 = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const pathParts = parsed.pathname.replace(/^\/+/, '').split('/');
    pathParts.shift(); // bucket
    const key = decodeURIComponent(pathParts.join('/'));

    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"mock-etag"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      s3HeadCount += 1;
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Length': String(buf.length),
        'Content-Type': 'image/jpeg',
        ETag: '"mock-etag"',
      });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      s3GetCount += 1;
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg' });
      res.end(buf);
      return;
    }
    if (req.method === 'DELETE') {
      s3DeleteCount += 1;
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const stripeWebhookSecret = 'whsec_test_photohub_secret_123';
  const adminKey = 'admin-secret-67';
  const ctx = await startTestServer({
    requireAuth: true,
    adminKey,
    googleClientId: 'mock-google-client-67',
    googleClientSecret: 'mock-google-secret-67',
    defaultQuotaBytes: 0,
    freeTierQuotaBytes: 20 * 1024 * 1024 * 1024, // 20 GiB default
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'g',
    s3Bucket: 'photohub-67',
    s3AccessKeyId: 'test-ak',
    s3SecretAccessKey: 'test-sk',
    s3ForcePathStyle: true,
    s3StreamProxy: false,
    s3ConfirmVerifyMode: 'head',
    rateLimitEnabled: false,
    billingProvider: 'manual',
    billingCurrency: 'USD',
    stripeWebhookSecret,
    exchangeGoogleCodeForProfile: async () => ({
      sub: 'sub-user-67',
      email: 'billing67@example.com',
      name: 'Billing Tester',
      picture: '',
    }),
  });
  t.after(() => ctx.cleanup());

  // Sign in via Google OAuth PKCE
  const verifier = 'pkce-verifier-67-abcdefghijklmnopqrstuvwxyz0123456789';
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const startRes = await ctx.request(
    `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
    { redirect: 'manual' }
  );
  assert.equal(startRes.status, 302);
  const stateParam = new URL(startRes.headers.location).searchParams.get('state');
  const cbRes = await ctx.request(
    `/api/auth/google/callback?code=mock-code-67&state=${encodeURIComponent(stateParam)}`,
    { redirect: 'manual' }
  );
  assert.equal(cbRes.status, 302);
  const exchangeCode = new URL(cbRes.headers.location).searchParams.get('code');
  const exRes = await ctx.request('/api/auth/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: exchangeCode, codeVerifier: verifier }),
  });
  assert.equal(exRes.status, 200);
  const { token } = await exRes.json();
  const userHeaders = { Authorization: `Bearer ${token}` };
  const adminHeaders = { 'X-Admin-Key': adminKey, 'Content-Type': 'application/json' };

  // 1. Default 20 GiB free quota on /api/whoami
  const who1 = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(who1.storage.plan, 'free');
  assert.equal(who1.storage.quotaBytes, 20 * 1024 * 1024 * 1024);

  // 2. Admin PATCH /api/admin/users/:id/quota -> 100 GiB -> unlimited -> resetToDefault
  const patch100 = await ctx.request('/api/admin/users/sub-user-67/quota', {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ plan: 'plus', quotaBytes: 100 * 1024 * 1024 * 1024 }),
  });
  assert.equal(patch100.status, 200);
  const who100 = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(who100.storage.plan, 'plus');
  assert.equal(who100.storage.quotaBytes, 100 * 1024 * 1024 * 1024);

  const patchUnlim = await ctx.request('/api/admin/users/sub-user-67/quota', {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ plan: 'custom', unlimited: true }),
  });
  assert.equal(patchUnlim.status, 200);
  const whoUnlim = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoUnlim.storage.quotaBytes, null);

  const patchReset = await ctx.request('/api/admin/users/sub-user-67/quota', {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ plan: 'free', resetToDefault: true }),
  });
  assert.equal(patchReset.status, 200);
  const whoReset = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoReset.storage.quotaBytes, 20 * 1024 * 1024 * 1024);

  // 3. Zero-gateway confirmUpload (HeadObject only: GET count stays 0!) + 302 redirect on GET /api/photo/:hash
  const imgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(500, 0x42)]);
  const imgHash = crypto.createHash('sha256').update(imgBuf).digest('hex');
  const presignRes = await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedHash: imgHash, fileName: 'ZERO_GW.JPG', fileSize: imgBuf.length, mimeType: 'image/jpeg' }),
  });
  assert.equal(presignRes.status, 200);
  const presignData = await presignRes.json();
  assert.ok(presignData.uploadUrl);
  assert.ok(presignData.objectKey);

  const putRes = await fetch(presignData.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg' },
    body: imgBuf,
  });
  assert.equal(putRes.status, 200);

  s3HeadCount = 0;
  s3GetCount = 0;
  const confirmRes = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedHash: imgHash,
      objectKey: presignData.objectKey,
      fileName: 'ZERO_GW.JPG',
    }),
  });
  assert.equal(confirmRes.status, 200);
  assert.ok(s3HeadCount >= 1, 'HeadObject must be called in head verify mode');
  assert.equal(s3GetCount, 0, 'GET must NEVER be called during zero-gateway confirmUpload');

  // Verify S3_STREAM_PROXY=false returns 302 redirect to presigned S3 GET URL
  const dlRedirect = await ctx.request(`/api/photo/${imgHash}`, {
    headers: userHeaders,
    redirect: 'manual',
  });
  assert.equal(dlRedirect.status, 302);
  const loc = dlRedirect.headers.location || '';
  assert.ok(loc.includes(`127.0.0.1:${mockS3Port}`) && loc.includes('X-Amz-Signature='), `Expected presigned S3 redirect, got: ${loc}`);

  // 4. Size mismatch on confirmUpload -> 422 + auto-delete S3 object + release reservedBytes
  const badBuf = Buffer.alloc(300, 0x55);
  const badHash = crypto.createHash('sha256').update(badBuf).digest('hex');
  const badPresign = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHash: badHash, fileName: 'MISMATCH.JPG', fileSize: 999, mimeType: 'image/jpeg' }),
    })
  ).json();
  await fetch(badPresign.uploadUrl, { method: 'PUT', body: badBuf });
  const delBefore = s3DeleteCount;
  const badConfirm = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedHash: badHash, objectKey: badPresign.objectKey, fileName: 'MISMATCH.JPG' }),
  });
  assert.equal(badConfirm.status, 422);
  assert.ok(s3DeleteCount > delBefore, 'Mismatched S3 object must be deleted immediately');
  assert.equal(s3Objects.has(badPresign.objectKey), false);
  assert.equal(ctx.app.locals.quotaReservationService.getReservedBytes(who1.userFolder), 0);

  // 5. Public GET /api/billing/plans, manual checkout + admin approval, Stripe HMAC webhook & cancel
  const plansRes = await ctx.request('/api/billing/plans');
  assert.equal(plansRes.status, 200);
  const plansData = await plansRes.json();
  assert.ok(plansData.plans.some((p) => p.id === 'free'));
  assert.ok(plansData.plans.some((p) => p.id === 'pro'));

  const checkoutRes = await ctx.request('/api/billing/checkout', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'pro', interval: 'monthly' }),
  });
  assert.equal(checkoutRes.status, 200);
  const checkoutData = await checkoutRes.json();
  assert.ok(checkoutData.orderId);

  const adminOrders = await (await ctx.request('/api/admin/billing/orders', { headers: adminHeaders })).json();
  assert.ok(adminOrders.orders.some((o) => o.orderId === checkoutData.orderId && o.status === 'pending_payment'));

  const approveRes = await ctx.request(`/api/admin/billing/orders/${encodeURIComponent(checkoutData.orderId)}/approve`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(approveRes.status, 200);
  const whoPro = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoPro.storage.plan, 'pro');
  assert.equal(whoPro.storage.subscriptionStatus, 'active');
  assert.equal(whoPro.storage.quotaBytes, 600 * 1024 * 1024 * 1024);

  // Stripe HMAC webhook: create a second order for Ultra, verify invalid sig -> 400, valid sig -> 200, replay -> idempotent
  const ultraCheckout = await (
    await ctx.request('/api/billing/checkout', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId: 'ultra', interval: 'yearly' }),
    })
  ).json();

  const stripePayload = JSON.stringify({
    id: 'evt_test_ultra_67',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_67',
        client_reference_id: ultraCheckout.orderId,
        customer: 'cus_67',
        subscription: 'sub_stripe_67',
        metadata: { orderId: ultraCheckout.orderId },
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  const validSig = crypto
    .createHmac('sha256', stripeWebhookSecret)
    .update(`${ts}.${stripePayload}`)
    .digest('hex');

  const badWebhook = await ctx.request('/api/billing/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=deadbeef` },
    body: stripePayload,
  });
  assert.equal(badWebhook.status, 400);

  const okWebhook = await ctx.request('/api/billing/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${validSig}` },
    body: stripePayload,
  });
  assert.equal(okWebhook.status, 200);
  const okWebhookBody = await okWebhook.json();
  assert.equal(okWebhookBody.success, true);
  assert.equal(okWebhookBody.received, true);
  assert.equal(okWebhookBody.duplicate, false);

  const replayWebhook = await ctx.request('/api/billing/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${validSig}` },
    body: stripePayload,
  });
  assert.equal(replayWebhook.status, 200);
  assert.equal((await replayWebhook.json()).duplicate, true);

  const whoUltra = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoUltra.storage.plan, 'ultra');
  assert.equal(whoUltra.storage.quotaBytes, 2048 * 1024 * 1024 * 1024);

  // Cancel renewal keeps paid quota until expiry
  const cancelRes = await ctx.request('/api/billing/cancel', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(cancelRes.status, 200);
  const whoCanceling = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoCanceling.storage.subscriptionStatus, 'canceling');
  assert.equal(whoCanceling.storage.quotaBytes, 2048 * 1024 * 1024 * 1024);

  // 6. Verify /api/web-node/* allowlist accepts presign, confirm, and billing/* (returns 401 unauth, NOT 404)
  for (const [method, p] of [
    ['POST', '/api/web-node/upload/presign'],
    ['POST', '/api/web-node/upload/confirm'],
    ['GET', '/api/web-node/billing/status'],
    ['POST', '/api/web-node/billing/checkout'],
  ]) {
    const r = await ctx.request(p, { method });
    assert.equal(r.status, 401, `Expected 401 (allowed by web-node proxy), not 404 for ${method} ${p}`);
  }
});


test('68) MYR pricing catalog, PAYG wallet top-up/dynamic quota/daily billing sweep/depletion, Stripe subscription.deleted & Admin wallet credits', async (t) => {
  const stripeWebhookSecret = 'whsec_test_payg_68';
  const adminKey = 'admin-secret-68';
  const ctx = await startTestServer({
    requireAuth: true,
    adminKey,
    googleClientId: 'mock-google-client-68',
    googleClientSecret: 'mock-google-secret-68',
    defaultQuotaBytes: 0,
    freeTierQuotaBytes: 20 * 1024 * 1024 * 1024, // 20 GiB free
    billingProvider: 'manual',
    billingCurrency: 'MYR',
    paygRateSenPerGbMonth: 4.5,
    paygMaxQuotaGb: 5120,
    paygMinRunwayDays: 3,
    stripeWebhookSecret,
    rateLimitEnabled: false,
    exchangeGoogleCodeForProfile: async () => ({
      sub: 'sub-payg-68',
      email: 'payg68@example.com',
      name: 'PAYG User',
      picture: '',
    }),
  });
  t.after(() => ctx.cleanup());

  const signStripe = (payloadStr) => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac('sha256', stripeWebhookSecret)
      .update(`${ts}.${payloadStr}`)
      .digest('hex');
    return `t=${ts},v1=${sig}`;
  };

  // Sign in via Google OAuth PKCE
  const verifier = 'pkce-verifier-68-abcdefghijklmnopqrstuvwxyz0123456789';
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const startRes = await ctx.request(
    `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
    { redirect: 'manual' }
  );
  const stateParam = new URL(startRes.headers.location).searchParams.get('state');
  const cbRes = await ctx.request(
    `/api/auth/google/callback?code=mock-code-68&state=${encodeURIComponent(stateParam)}`,
    { redirect: 'manual' }
  );
  const exchangeCode = new URL(cbRes.headers.location).searchParams.get('code');
  const { token } = await (
    await ctx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: exchangeCode, codeVerifier: verifier }),
    })
  ).json();
  const userHeaders = { Authorization: `Bearer ${token}` };
  const adminHeaders = { 'X-Admin-Key': adminKey, 'Content-Type': 'application/json' };

  // 1. Verify default MYR catalog & PAYG config
  const plansData = await (await ctx.request('/api/billing/plans')).json();
  assert.equal(plansData.currency, 'MYR');
  const plusPlan = plansData.plans.find((p) => p.id === 'plus');
  const proPlan = plansData.plans.find((p) => p.id === 'pro');
  const ultraPlan = plansData.plans.find((p) => p.id === 'ultra');
  assert.equal(plusPlan.quotaGb, 200);
  assert.equal(plusPlan.monthlyPriceCents, 890);
  assert.equal(proPlan.quotaGb, 600);
  assert.equal(proPlan.monthlyPriceCents, 1690);
  assert.equal(ultraPlan.quotaGb, 2048);
  assert.equal(ultraPlan.monthlyPriceCents, 3690);
  assert.equal(plansData.payg.freeGb, 20);
  assert.equal(plansData.payg.rateSenPerGbMonth, 4.5);

  // 2. PAYG top-up below minimum RM 10 rejected with 400
  const tooSmall = await ctx.request('/api/billing/checkout', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'payg', topUpAmountSen: 500 }),
  });
  assert.equal(tooSmall.status, 400);

  // 3. PAYG RM 10 (1000 sen) top-up via checkout + Stripe webhook credits wallet & expands dynamic quota
  const topUpOrder = await (
    await ctx.request('/api/billing/checkout', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId: 'payg', topUpAmountSen: 1000 }),
    })
  ).json();
  assert.equal(topUpOrder.kind, 'payg_topup');

  const topUpWebhookBody = JSON.stringify({
    id: 'evt_payg_topup_68',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_payg_68',
        client_reference_id: topUpOrder.orderId,
        customer: 'cus_payg_68',
        metadata: { orderId: topUpOrder.orderId, kind: 'payg_topup' },
      },
    },
  });
  const topUpHookRes = await ctx.request('/api/billing/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(topUpWebhookBody) },
    body: topUpWebhookBody,
  });
  assert.equal(topUpHookRes.status, 200);

  const whoPayg = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoPayg.storage.plan, 'payg');
  assert.equal(whoPayg.storage.walletBalanceSen, 1000);
  assert.ok(
    whoPayg.storage.quotaBytes > 20 * 1024 * 1024 * 1024,
    'RM 10 PAYG wallet must expand dynamic quota above 20 GiB'
  );

  // 4. Idempotent daily PAYG billing sweep: simulate 120 GiB used (100 GiB billable above 20 GiB)
  // Daily rate = 4.5 / 30 = 0.15 sen/GB-day -> 100 GB * 0.15 = 15 sen/day
  const folderCtx = ctx.app.locals.folderContexts.get(whoPayg.userFolder);
  assert.ok(folderCtx && folderCtx.hashIndex);
  const origGetUsage = folderCtx.hashIndex.getStorageUsage.bind(folderCtx.hashIndex);
  folderCtx.hashIndex.getStorageUsage = () => ({
    ...origGetUsage(),
    usedBytes: 120 * 1024 * 1024 * 1024,
  });

  const sweep1 = await ctx.app.locals.runPaygDailyBillingSweep({ today: '2026-12-03' });
  assert.equal(sweep1.usersBilled, 1);
  assert.equal(sweep1.totalDeductedSen, 15);

  // Re-running on the same UTC date must be strictly idempotent (0 deducted)
  const sweep1Again = await ctx.app.locals.runPaygDailyBillingSweep({ today: '2026-12-03' });
  assert.equal(sweep1Again.usersBilled, 0);
  assert.equal(sweep1Again.totalDeductedSen, 0);

  const statusAfterSweep = await (await ctx.request('/api/billing/status', { headers: userHeaders })).json();
  assert.equal(statusAfterSweep.walletBalanceSen, 985);
  assert.ok(statusAfterSweep.ledger.some((e) => e.kind === 'payg_daily_deduction' && e.amountSen === -15));

  // 5. Admin adjusts wallet to 0 -> quota immediately reverts to 20 GiB Free, over-quota upload returns 507, reads still work
  const drainRes = await ctx.request('/api/admin/users/sub-payg-68/quota', {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ walletCreditDeltaSen: -985, note: 'Test drain' }),
  });
  assert.equal(drainRes.status, 200);
  const whoDrained = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoDrained.storage.walletBalanceSen, 0);
  assert.equal(whoDrained.storage.quotaBytes, 20 * 1024 * 1024 * 1024);
  assert.equal(whoDrained.storage.isOverQuota, true);

  const blockedUpload = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...userHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'OVER_PAYG.JPG' },
    body: Buffer.alloc(64, 0x33),
  });
  assert.equal(blockedUpload.status, 507);
  assert.equal((await blockedUpload.json()).upgradeRequired, true);
  assert.equal((await ctx.request('/api/photos', { headers: userHeaders })).status, 200);
  folderCtx.hashIndex.getStorageUsage = origGetUsage;

  // 6. Stripe customer.subscription.deleted reverts a fixed subscription back to 20 GiB Free
  const subOrder = await (
    await ctx.request('/api/billing/checkout', {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId: 'plus', interval: 'monthly' }),
    })
  ).json();
  const subPaidBody = JSON.stringify({
    id: 'evt_sub_paid_68',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_sub_68',
        client_reference_id: subOrder.orderId,
        customer: 'cus_sub_68',
        subscription: 'sub_live_68',
        metadata: { orderId: subOrder.orderId },
      },
    },
  });
  assert.equal(
    (
      await ctx.request('/api/billing/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(subPaidBody) },
        body: subPaidBody,
      })
    ).status,
    200
  );
  assert.equal(
    (await (await ctx.request('/api/whoami', { headers: userHeaders })).json()).storage.quotaBytes,
    200 * 1024 * 1024 * 1024
  );

  const subDelBody = JSON.stringify({
    id: 'evt_sub_deleted_68',
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_live_68', customer: 'cus_sub_68', status: 'canceled' } },
  });
  assert.equal(
    (
      await ctx.request('/api/billing/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(subDelBody) },
        body: subDelBody,
      })
    ).status,
    200
  );
  const whoReverted = await (await ctx.request('/api/whoami', { headers: userHeaders })).json();
  assert.equal(whoReverted.storage.plan, 'free');
  assert.equal(whoReverted.storage.subscriptionStatus, 'expired');
  assert.equal(whoReverted.storage.quotaBytes, 20 * 1024 * 1024 * 1024);

  // 7. Verify /api/web-node/billing/topup allowlist (401 unauth, not 404)
  assert.equal((await ctx.request('/api/web-node/billing/topup', { method: 'POST' })).status, 401);
});


test('69) Stealth Admin Lockdown: unauth & non-admin get 404 on /admin & /api/admin/*, zero static /admin in index.html, and ADMIN_EMAILS admin gets 200', async (t) => {
  let activeGoogleUser = {
    sub: 'sub-regular-69',
    email: 'regular69@example.com',
    name: 'Regular User',
    picture: '',
  };

  const ctx = await startTestServer({
    requireAuth: true,
    googleClientId: 'mock-google-client-69',
    googleClientSecret: 'mock-google-secret-69',
    adminEmails: 'boss@example.com',
    adminToken: 'secret-admin-token-69',
    rateLimitEnabled: false,
    exchangeGoogleCodeForProfile: async () => activeGoogleUser,
  });
  t.after(() => ctx.cleanup());

  async function signInCurrentGoogleUser() {
    const verifier = `pkce-verifier-69-${crypto.randomBytes(16).toString('hex')}`;
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const startRes = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
      { redirect: 'manual' }
    );
    const stateParam = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await ctx.request(
      `/api/auth/google/callback?code=mock-code-69&state=${encodeURIComponent(stateParam)}`,
      { redirect: 'manual' }
    );
    const exchangeCode = new URL(cbRes.headers.location).searchParams.get('code');
    const exRes = await ctx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: exchangeCode, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return (await exRes.json()).token;
  }

  // 1. Unauthenticated requests to /admin, /admin/*, /api/admin/*, and /api/web-node/admin/* all return 404
  assert.equal((await ctx.request('/admin')).status, 404);
  assert.equal((await ctx.request('/admin/anything')).status, 404);
  assert.equal((await ctx.request('/api/admin/overview')).status, 404);
  assert.equal((await ctx.request('/api/admin/billing/orders')).status, 404);
  assert.equal((await ctx.request('/api/web-node/admin/overview')).status, 404);

  // Verify static index.html has ZERO /admin links
  const htmlRes = await ctx.request('/');
  assert.equal(htmlRes.status, 200);
  const htmlText = htmlRes.buffer.toString('utf8');
  assert.equal(htmlText.includes('href="/admin"'), false, 'Static index.html must never contain /admin link');

  // 2. Authenticated regular user gets isAdmin: false and stealth 404 on /admin & /api/admin/*
  const regularToken = await signInCurrentGoogleUser();
  const regularHeaders = { Authorization: `Bearer ${regularToken}` };

  const whoRegular = await (await ctx.request('/api/whoami', { headers: regularHeaders })).json();
  assert.equal(whoRegular.isAdmin, false);

  assert.equal((await ctx.request('/admin', { headers: regularHeaders })).status, 404);
  assert.equal((await ctx.request('/api/admin/overview', { headers: regularHeaders })).status, 404);
  assert.equal(
    (
      await ctx.request('/api/admin/users/sub-regular-69/quota', {
        method: 'PATCH',
        headers: { ...regularHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isAdmin: true, unlimited: true }),
      })
    ).status,
    404
  );

  // 3. Authenticated admin user (in ADMIN_EMAILS) gets isAdmin: true and 200 on /admin & /api/admin/*
  activeGoogleUser = {
    sub: 'sub-boss-69',
    email: 'boss@example.com',
    name: 'Admin Boss',
    picture: '',
  };
  const adminSessionToken = await signInCurrentGoogleUser();
  const adminSessionHeaders = { Authorization: `Bearer ${adminSessionToken}` };

  const whoAdmin = await (await ctx.request('/api/whoami', { headers: adminSessionHeaders })).json();
  assert.equal(whoAdmin.isAdmin, true);

  const adminHtmlRes = await ctx.request('/admin', { headers: adminSessionHeaders });
  assert.equal(adminHtmlRes.status, 200);
  assert.match(adminHtmlRes.buffer.toString('utf8'), /photoHub Admin Console/);

  const adminOverviewRes = await ctx.request('/api/admin/overview', { headers: adminSessionHeaders });
  assert.equal(adminOverviewRes.status, 200);

  // Also works with HttpOnly cookie & ADMIN_TOKEN header
  const adminCookieRes = await ctx.request('/admin', {
    headers: { Cookie: `photohub_session=${adminSessionToken}` },
  });
  assert.equal(adminCookieRes.status, 200);

  const adminTokenRes = await ctx.request('/api/admin/overview', {
    headers: { 'X-Admin-Token': 'secret-admin-token-69' },
  });
  assert.equal(adminTokenRes.status, 200);
});


test('70) Proxy re-upload guard: registered proxy SHA-256, PHOTOHUB_PROXY_<prefix> upload & presign, and embedded PHOTOHUB_PROXY: tag skip cleanly without duplicating masters', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'proxy-guard-key-70',
    requireAuth: true,
    s3Endpoint: 'http://127.0.0.1:9',
    s3Region: 'g',
    s3Bucket: 'photohub-70',
    s3AccessKeyId: 'ak-70',
    s3SecretAccessKey: 'sk-70',
    s3ForcePathStyle: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer proxy-guard-key-70' };

  // 1. Upload original master photo
  const masterBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(400, 0x31)]);
  const masterHash = crypto.createHash('sha256').update(masterBuf).digest('hex');
  const upMaster = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'FAMILY_ORIG.JPG' },
    body: masterBuf,
  });
  assert.equal(upMaster.status, 200);

  // 2. Register a proxy SHA-256 for this master
  const proxyBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(120, 0x44)]);
  const proxyHash = crypto.createHash('sha256').update(proxyBuf).digest('hex');
  const regRes = await ctx.request('/api/proxy/register', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      masterHash,
      proxyHash,
      deviceProxySize: proxyBuf.length,
    }),
  });
  assert.equal(regRes.status, 200);

  // 3. Re-uploading the registered proxy bytes must return { deduplicated: true, isProxy: true, skipped: true } without adding a new master
  const reupProxy = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'RENAMED_COPY.JPG' },
    body: proxyBuf,
  });
  assert.equal(reupProxy.status, 200);
  const reupProxyJson = await reupProxy.json();
  assert.equal(reupProxyJson.deduplicated, true);
  assert.equal(reupProxyJson.isProxy, true);
  assert.equal(reupProxyJson.skipped, true);
  assert.equal(reupProxyJson.masterHash, masterHash);

  // 4. Uploading a new-bytes file named PHOTOHUB_PROXY_<masterPrefix16>_photo.jpg skips cleanly
  const reencodedProxyBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(140, 0x55)]);
  const reencodedHash = crypto.createHash('sha256').update(reencodedProxyBuf).digest('hex');
  const namedProxyName = `PHOTOHUB_PROXY_${masterHash.slice(0, 16)}_photo.jpg`;
  const reupNamed = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': namedProxyName },
    body: reencodedProxyBuf,
  });
  assert.equal(reupNamed.status, 200);
  const reupNamedJson = await reupNamed.json();
  assert.equal(reupNamedJson.deduplicated, true);
  assert.equal(reupNamedJson.isProxy, true);
  assert.equal(reupNamedJson.skipped, true);
  assert.equal(reupNamedJson.masterHash, masterHash);

  // 5. Presigning a file named PHOTOHUB_PROXY_<masterPrefix16>_photo.jpg skips cleanly with zero uploadUrl / zero reservation
  const presignNamed = await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedHash: reencodedHash,
      fileName: namedProxyName,
      fileSize: reencodedProxyBuf.length,
    }),
  });
  assert.equal(presignNamed.status, 200);
  const presignNamedJson = await presignNamed.json();
  assert.equal(presignNamedJson.deduplicated, true);
  assert.equal(presignNamedJson.isProxy, true);
  assert.equal(presignNamedJson.skipped, true);
  assert.equal(presignNamedJson.masterHash, masterHash);
  assert.equal(presignNamedJson.uploadUrl, undefined);

  // 6. Confirm only 1 master exists in /api/photos (zero duplicate proxy masters created)
  const listJson = await (await ctx.request('/api/photos', { headers })).json();
  assert.equal(listJson.total, 1);
  assert.equal(listJson.photos[0].hash, masterHash);
});


test('71) Apple Photos Native Favorites Sync: upload header, presign/confirm, duplicate promotion, and batch /api/photos/favorite', async (t) => {
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const parts = urlPath.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"mock-etag-71"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"mock-etag-71"' });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg' });
      res.end(buf);
      return;
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    apiKey: 'fav-sync-key-71',
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-71',
    s3AccessKeyId: 'ak-71',
    s3SecretAccessKey: 'sk-71',
    s3ForcePathStyle: true,
    s3UploadVerifyMode: 'head',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer fav-sync-key-71' };

  // 1. Direct upload with X-Photo-Favorite: 1 preserves full-res original + isFavorite: true
  const directFavBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(320, 0x11)]);
  const directFavHash = crypto.createHash('sha256').update(directFavBuf).digest('hex');
  const up1 = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'APPLE_FAV_DIRECT.JPG',
      'X-Photo-Favorite': '1',
    },
    body: directFavBuf,
  });
  assert.equal(up1.status, 200);
  const up1Json = await up1.json();
  assert.equal(up1Json.isFavorite, true);

  // 2. Presign + PUT + confirm with isFavorite: true on presign preserves isFavorite: true
  const presignFavBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(340, 0x22)]);
  const presignFavHash = crypto.createHash('sha256').update(presignFavBuf).digest('hex');
  const presignRes = await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedHash: presignFavHash,
      fileName: 'APPLE_FAV_PRESIGN.JPG',
      fileSize: presignFavBuf.length,
      mimeType: 'image/jpeg',
      isFavorite: true,
    }),
  });
  assert.equal(presignRes.status, 200);
  const presignData = await presignRes.json();
  assert.ok(presignData.uploadUrl);
  const putRes = await fetch(presignData.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg' },
    body: presignFavBuf,
  });
  assert.equal(putRes.status, 200);
  const confirmRes = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedHash: presignFavHash,
      objectKey: presignData.objectKey,
      fileName: 'APPLE_FAV_PRESIGN.JPG',
    }),
  });
  assert.equal(confirmRes.status, 200);
  const confirmJson = await confirmRes.json();
  assert.equal(confirmJson.isFavorite, true);

  // 3. Upload a non-favorite photo, then re-upload same hash with X-Photo-Favorite: 1 -> promotes to favorite without duplicating
  const promoBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(360, 0x33)]);
  const promoHash = crypto.createHash('sha256').update(promoBuf).digest('hex');
  const upPlain = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'PROMOTE_ME.JPG',
    },
    body: promoBuf,
  });
  assert.equal(upPlain.status, 200);
  assert.equal((await upPlain.json()).isFavorite, false);

  const reupFav = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'PROMOTE_ME.JPG',
      'X-Photo-Favorite': '1',
    },
    body: promoBuf,
  });
  assert.equal(reupFav.status, 200);
  const reupFavJson = await reupFav.json();
  assert.equal(reupFavJson.deduplicated, true);
  assert.equal(reupFavJson.isFavorite, true);

  const listAll = await (await ctx.request('/api/photos', { headers })).json();
  assert.equal(listAll.total, 3);
  assert.equal(listAll.favoriteCount, 3);
  assert.ok(listAll.photos.every((p) => p.isFavorite === true));

  // 4. Batch POST /api/photos/favorite with mixed updates [{ hash, isFavorite }]
  const batchRes = await ctx.request('/api/photos/favorite', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      updates: [
        { hash: directFavHash, isFavorite: false },
        { hash: presignFavHash, isFavorite: true },
        { hash: promoHash, isFavorite: false },
      ],
    }),
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(batchJson.success, true);
  assert.equal(batchJson.updatedCount, 3);
  assert.equal(batchJson.favoriteCount, 1);

  const favOnly = await (await ctx.request('/api/photos?favorite=1', { headers })).json();
  assert.equal(favOnly.total, 1);
  assert.equal(favOnly.photos[0].hash, presignFavHash);
  assert.equal(favOnly.photos[0].isFavorite, true);

  // Also test { hashes: [...], isFavorite: true } shorthand form
  const batchShorthand = await ctx.request('/api/photos/favorite', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hashes: [directFavHash, promoHash],
      isFavorite: true,
    }),
  });
  assert.equal(batchShorthand.status, 200);
  const shortJson = await batchShorthand.json();
  assert.equal(shortJson.updatedCount, 2);
  assert.equal(shortJson.favoriteCount, 3);
});


test('72) Optimistic upload photo+storage payload, Trash isProxiedOnDevice + batch protect-original, and Cloud Albums API/web-node allowlist', async (t) => {
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const parts = urlPath.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"etag-72"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"etag-72"' });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg' });
      res.end(buf);
      return;
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    apiKey: 'upgrade-key-72',
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-72',
    s3AccessKeyId: 'ak-72',
    s3SecretAccessKey: 'sk-72',
    s3ForcePathStyle: true,
    s3UploadVerifyMode: 'head',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer upgrade-key-72' };

  // 1a. Direct POST /api/upload returns normalized `photo` + `storage` summary
  const buf1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(310, 0x61)]);
  const hash1 = crypto.createHash('sha256').update(buf1).digest('hex');
  const up1Res = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'OPT_DIRECT.JPG' },
    body: buf1,
  });
  assert.equal(up1Res.status, 200);
  const up1Json = await up1Res.json();
  assert.ok(up1Json.photo, 'Direct upload must return photo metadata');
  assert.equal(up1Json.photo.hash, hash1);
  assert.equal(up1Json.photo.filename, 'OPT_DIRECT.JPG');
  assert.equal(up1Json.photo.size, buf1.length);
  assert.equal(up1Json.photo.hasOriginal, true);
  assert.equal(up1Json.photo.isProxiedOnDevice, true);
  assert.ok(Array.isArray(up1Json.photo.albumIds));
  assert.ok(up1Json.storage && typeof up1Json.storage.usedBytes === 'number');

  // 1b. S3 presign + PUT + confirmUpload returns normalized `photo` + `storage` summary
  const buf2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(330, 0x62)]);
  const hash2 = crypto.createHash('sha256').update(buf2).digest('hex');
  const presignJson = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHash: hash2, fileName: 'OPT_S3.JPG', fileSize: buf2.length, mimeType: 'image/jpeg' }),
    })
  ).json();
  await fetch(presignJson.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: buf2 });
  const confirmJson = await (
    await ctx.request('/api/upload/confirm', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHash: hash2, objectKey: presignJson.objectKey, fileName: 'OPT_S3.JPG' }),
    })
  ).json();
  assert.equal(confirmJson.success, true);
  assert.ok(confirmJson.photo, 'S3 confirmUpload must return photo metadata');
  assert.equal(confirmJson.photo.hash, hash2);
  assert.equal(confirmJson.photo.size, buf2.length);
  assert.ok(confirmJson.storage && confirmJson.storage.usedBytes >= buf1.length + buf2.length);

  // 2. Cloud Albums CRUD returns both itemCount & photoCount + hashes & photoHashes
  const createAlbRes = await ctx.request('/api/albums', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Tokyo 2026', category: 'Trip', hashes: [hash1] }),
  });
  assert.equal(createAlbRes.status, 201);
  const createdAlb = (await createAlbRes.json()).album;
  assert.equal(createdAlb.itemCount, 1);
  assert.equal(createdAlb.photoCount, 1);
  assert.deepEqual(createdAlb.photoHashes, [hash1]);

  const addRes = await ctx.request(`/api/albums/${createdAlb.id}/photos`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [hash2] }),
  });
  assert.equal(addRes.status, 200);
  const addJson = await addRes.json();
  assert.equal(addJson.album.photoCount, 2);

  const listAlbsJson = await (await ctx.request('/api/albums', { headers })).json();
  assert.equal(listAlbsJson.albums.length, 1);
  assert.equal(listAlbsJson.albums[0].photoCount, 2);

  // Verify /api/web-node/albums passes WEB_PROXY_ALLOWED_PATH_RE (does not return 404 unsupported proxy endpoint)
  const webNodeAlbsRes = await ctx.request('/api/web-node/albums', { headers });
  assert.notEqual(webNodeAlbsRes.status, 404);

  // 3. Trash metadata exposes hasOriginal + isProxiedOnDevice + size, and batch protect-original works before empty
  const trashMoveRes = await ctx.request('/api/photos/trash', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [hash1] }),
  });
  assert.equal(trashMoveRes.status, 200);

  const trashListJson = await (await ctx.request('/api/photos/trash', { headers })).json();
  assert.equal(trashListJson.photos.length, 1);
  assert.equal(trashListJson.photos[0].size, buf1.length);
  assert.equal(trashListJson.photos[0].hasOriginal, true);
  assert.equal(trashListJson.photos[0].isProxiedOnDevice, true);

  const protectBatchRes = await ctx.request('/api/photos/protect-original', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [hash1], keepOriginalOnDevice: true }),
  });
  assert.equal(protectBatchRes.status, 200);
  const protectBatchJson = await protectBatchRes.json();
  assert.equal(protectBatchJson.updatedCount, 1);
  assert.equal(protectBatchJson.photos[0].isProxiedOnDevice, false);
});


test('73) Original capture timestamp preservation via X-Photo-Created-At and S3 confirmUpload createdAt (never overwritten by server clock)', async (t) => {
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const parts = urlPath.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"etag-73"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"etag-73"' });
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    apiKey: 'ts-key-73',
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-73',
    s3AccessKeyId: 'ak-73',
    s3SecretAccessKey: 'sk-73',
    s3ForcePathStyle: true,
    s3UploadVerifyMode: 'head',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer ts-key-73' };
  const oldCaptureIso = '2024-06-15T14:30:00.000Z';

  // 1. Direct upload with X-Photo-Created-At preserves 2024-06-15 original capture time
  const buf1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(240, 0x71)]);
  const up1Json = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'image/jpeg',
        'X-File-Name': 'OLD_DIRECT.JPG',
        'X-Photo-Created-At': oldCaptureIso,
      },
      body: buf1,
    })
  ).json();
  assert.equal(up1Json.success, true);
  assert.equal(up1Json.photo.photoDate, '2024-06-15');
  assert.equal(up1Json.photo.createdAt, oldCaptureIso);

  // 2. S3 presign + PUT + confirm with createdAt preserves 2024-06-15 original capture time
  const buf2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(260, 0x72)]);
  const hash2 = crypto.createHash('sha256').update(buf2).digest('hex');
  const presignJson = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHash: hash2,
        fileName: 'OLD_S3.JPG',
        fileSize: buf2.length,
        mimeType: 'image/jpeg',
        createdAt: oldCaptureIso,
      }),
    })
  ).json();
  await fetch(presignJson.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: buf2 });
  const confirmJson = await (
    await ctx.request('/api/upload/confirm', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHash: hash2,
        objectKey: presignJson.objectKey,
        fileName: 'OLD_S3.JPG',
        createdAt: oldCaptureIso,
      }),
    })
  ).json();
  assert.equal(confirmJson.success, true);
  assert.equal(confirmJson.photo.photoDate, '2024-06-15');
  assert.equal(confirmJson.photo.createdAt, oldCaptureIso);

  // 3. GET /api/photos returns canonical createdAt matching original capture time (not today's upload clock)
  const listJson = await (await ctx.request('/api/photos', { headers })).json();
  assert.equal(listJson.total, 2);
  assert.ok(listJson.photos.every((p) => p.photoDate === '2024-06-15' && p.createdAt === oldCaptureIso));
});


test('74) Timezone-aware client photoDate beats offset-less EXIF, presign persists photoDate to confirm, and undated uploads never substitute uploadedAt into createdAt', async (t) => {
  const { resolveCaptureDate } = require('../src/services/storageService');

  // 1. Direct unit check: timezone-aware client photoDate beats offset-less EXIF
  const resolved = resolveCaptureDate({
    exifMeta: {
      day: '2026-12-05',
      takenAt: '2026-12-05T12:00:00.000Z',
      hasTimezoneOffset: false,
    },
    photoDate: '2026-12-05T01:30:00+08:00',
    originalName: 'IMG_1000.JPG',
  });
  assert.equal(resolved.dateFolder, '2026-12-05');
  assert.equal(resolved.takenAt, '2026-12-04T17:30:00.000Z');

  // Timezone-aware EXIF still wins when it has an explicit offset
  const resolvedTzExif = resolveCaptureDate({
    exifMeta: {
      day: '2026-12-05',
      takenAt: '2026-12-04T18:00:00.000Z',
      hasTimezoneOffset: true,
    },
    photoDate: '2026-12-05T01:30:00+08:00',
    originalName: 'IMG_1001.JPG',
  });
  assert.equal(resolvedTzExif.dateFolder, '2026-12-05');
  assert.equal(resolvedTzExif.takenAt, '2026-12-04T18:00:00.000Z');

  // 2. S3 presignUpload persists photoDate -> confirmUpload (even when omitted on confirm) and preserves exact takenAt on WA filename
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const parts = urlPath.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"etag-74"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"etag-74"' });
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    apiKey: 'tz-key-74',
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-74',
    s3AccessKeyId: 'ak-74',
    s3SecretAccessKey: 'sk-74',
    s3ForcePathStyle: true,
    s3UploadVerifyMode: 'head',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer tz-key-74' };

  const waBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(220, 0x74)]);
  const waHash = crypto.createHash('sha256').update(waBuf).digest('hex');
  const presignJson = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHash: waHash,
        fileName: 'IMG-20250501-WA0001.jpg',
        fileSize: waBuf.length,
        mimeType: 'image/jpeg',
        photoDate: '2025-05-01T14:22:10+08:00',
      }),
    })
  ).json();
  await fetch(presignJson.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: waBuf });

  // Omit photoDate/createdAt on confirm to verify fallback to pendingS3UploadStore
  const confirmJson = await (
    await ctx.request('/api/upload/confirm', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHash: waHash,
        objectKey: presignJson.objectKey,
        fileName: 'IMG-20250501-WA0001.jpg',
      }),
    })
  ).json();
  assert.equal(confirmJson.success, true);
  assert.equal(confirmJson.photo.photoDate, '2025-05-01');
  assert.equal(confirmJson.photo.takenAt, '2025-05-01T06:22:10.000Z');
  assert.equal(confirmJson.photo.createdAt, '2025-05-01T06:22:10.000Z');

  // 3. Date-only filename upload (takenAt === null) must NOT disguise uploadedAt as photo.createdAt
  const undatedBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(210, 0x75)]);
  const undatedJson = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'image/jpeg',
        'X-File-Name': 'IMG-20240704-WA0002.jpg',
      },
      body: undatedBuf,
    })
  ).json();
  assert.equal(undatedJson.success, true);
  assert.equal(undatedJson.photo.photoDate, '2024-07-04');
  assert.equal(undatedJson.photo.takenAt, null);
  assert.equal(undatedJson.photo.createdAt, null);
});

test('75. S3 presignUpload + confirmUpload persist client GPS coordinates and surface photo in GET /api/photos/map', async (t) => {
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const parts = urlPath.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"etag-75"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"etag-75"' });
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    apiKey: 'gps-key-75',
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-75',
    s3AccessKeyId: 'ak-75',
    s3SecretAccessKey: 'sk-75',
    s3ForcePathStyle: true,
    s3UploadVerifyMode: 'head',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer gps-key-75' };
  const imgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(240, 0x75)]);
  const imgHash = crypto.createHash('sha256').update(imgBuf).digest('hex');

  // 1. Send gpsLat / gpsLng on presign (Tokyo coordinates)
  const presignJson = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHash: imgHash,
        fileName: 'IMG_TOKYO_75.jpg',
        fileSize: imgBuf.length,
        mimeType: 'image/jpeg',
        photoDate: '2026-04-10T10:15:00+09:00',
        gpsLat: 35.6762,
        gpsLng: 139.6503,
      }),
    })
  ).json();
  assert.equal(presignJson.success, true);

  await fetch(presignJson.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: imgBuf });

  // 2. Confirm without repeating gpsLat/gpsLng to verify pendingS3UploadStore carries them over
  const confirmJson = await (
    await ctx.request('/api/upload/confirm', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHash: imgHash,
        objectKey: presignJson.objectKey,
        fileName: 'IMG_TOKYO_75.jpg',
      }),
    })
  ).json();
  assert.equal(confirmJson.success, true);
  assert.ok(Math.abs(confirmJson.gpsLat - 35.6762) < 1e-4);
  assert.ok(Math.abs(confirmJson.gpsLng - 139.6503) < 1e-4);
  assert.ok(typeof confirmJson.locationLabel === 'string' && confirmJson.locationLabel.length > 0);
  assert.ok(confirmJson.photo && Math.abs(confirmJson.photo.gpsLat - 35.6762) < 1e-4);

  // 3. Verify photo appears in GET /api/photos/map
  const mapJson = await (
    await ctx.request('/api/photos/map', {
      method: 'GET',
      headers,
    })
  ).json();
  assert.equal(mapJson.success, true);
  const found = (mapJson.photos || []).find((p) => p.hash === imgHash);
  assert.ok(found, 'S3 confirmed photo with client GPS should appear in GET /api/photos/map');
  assert.ok(Math.abs(found.gpsLat - 35.6762) < 1e-4);
  assert.ok(Math.abs(found.gpsLng - 139.6503) < 1e-4);
  assert.ok(typeof found.locationLabel === 'string' && found.locationLabel.length > 0);
});

test('76. GET /api/client-config, POST /api/auth/resolve, and GET /api/whoami return CLIENT_GATEWAY_URL and fallback serverUrl to PUBLIC_URL when STORAGE_NODES is empty', async (t) => {
  const ctx = await startTestServer({
    apiKey: 'gw-key-76',
    requireAuth: true,
    publicUrl: 'https://e2.photohub.example.com/',
    clientGatewayUrl: 'https://gw.photohub.example.com/',
    clientFallbackGatewayUrls: 'https://backup1.example.com/, https://backup2.example.com',
    storageNodes: [],
    userNodeMap: new Map(),
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  // 1. Public GET /api/client-config (no auth required)
  const cfgRes = await ctx.request('/api/client-config', { method: 'GET' });
  assert.equal(cfgRes.status, 200);
  const cfgJson = await cfgRes.json();
  assert.equal(cfgJson.success, true);
  assert.equal(cfgJson.gatewayUrl, 'https://gw.photohub.example.com');
  assert.deepEqual(cfgJson.fallbackGatewayUrls, [
    'https://backup1.example.com',
    'https://backup2.example.com',
  ]);
  assert.equal(cfgJson.serverUrl, 'https://e2.photohub.example.com');
  assert.equal(typeof cfgJson.s3Enabled, 'boolean');

  // 2. Authenticated POST /api/auth/resolve returns gatewayUrl + single-VPS PUBLIC_URL serverUrl
  const authHeaders = { Authorization: 'Bearer gw-key-76' };
  const resolveRes = await ctx.request('/api/auth/resolve', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(resolveRes.status, 200);
  const resolveJson = await resolveRes.json();
  assert.equal(resolveJson.success, true);
  assert.equal(resolveJson.gatewayUrl, 'https://gw.photohub.example.com');
  assert.equal(resolveJson.serverUrl, 'https://e2.photohub.example.com');
  assert.equal(resolveJson.nodeId, 'primary');

  // 3. Authenticated GET /api/whoami returns gatewayUrl + single-VPS PUBLIC_URL serverUrl
  const whoRes = await ctx.request('/api/whoami', {
    method: 'GET',
    headers: authHeaders,
  });
  assert.equal(whoRes.status, 200);
  const whoJson = await whoRes.json();
  assert.equal(whoJson.success, true);
  assert.equal(whoJson.gatewayUrl, 'https://gw.photohub.example.com');
  assert.equal(whoJson.serverUrl, 'https://e2.photohub.example.com');
});

test('77. SQLite WAL pragmas, POST /api/upload/check-hashes (<=200 cap + SQL IN), and non-blocking S3 head confirmUpload', async (t) => {
  const { SqliteHashStore } = require('../src/services/sqliteStoreService');

  // 1. Direct SQLite WAL verification
  const tmpSqliteDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-wal-77-'));
  t.after(() => fsp.rm(tmpSqliteDir, { recursive: true, force: true }).catch(() => {}));
  const walStore = new SqliteHashStore(path.join(tmpSqliteDir, 'test.sqlite'));
  assert.equal(walStore.getJournalMode(), 'wal');
  walStore.checkpointAndClose();

  // 2. Mock S3 server that tracks GET vs HEAD and delays any background GET (simulating slow video/thumb download)
  const s3Objects = new Map();
  let headCount = 0;
  let getCount = 0;
  const mockS3 = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const parts = urlPath.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"etag-77"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      headCount += 1;
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"etag-77"' });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      getCount += 1;
      const buf = s3Objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      // Delay GET by 600ms to prove confirmUpload does NOT block waiting for background proxy/thumbnail download
      setTimeout(() => {
        res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg' });
        res.end(buf);
      }, 600);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  // Note: omit s3ConfirmVerifyMode so we verify it defaults to 'head' automatically when S3 is configured!
  const ctx = await startTestServer({
    apiKey: 'bulk-key-77',
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-77',
    s3AccessKeyId: 'ak-77',
    s3SecretAccessKey: 'sk-77',
    s3ForcePathStyle: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { Authorization: 'Bearer bulk-key-77', 'Content-Type': 'application/json' };
  const imgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(240, 0x77)]);
  const imgHash = crypto.createHash('sha256').update(imgBuf).digest('hex');

  const presignJson = await (
    await ctx.request('/api/upload/presign', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedHash: imgHash,
        fileName: 'IMG_FAST_CONFIRM_77.jpg',
        fileSize: imgBuf.length,
        mimeType: 'image/jpeg',
      }),
    })
  ).json();
  assert.equal(presignJson.success, true);

  await fetch(presignJson.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: imgBuf });

  // 3. Confirm with X-Auto-Proxy=1 -> must use HEAD (default) and return 200 immediately (< 400ms, not waiting 600ms for async job)
  const t0 = Date.now();
  const confirmRes = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...headers, 'X-Auto-Proxy': '1' },
    body: JSON.stringify({
      expectedHash: imgHash,
      objectKey: presignJson.objectKey,
      fileName: 'IMG_FAST_CONFIRM_77.jpg',
    }),
  });
  const confirmElapsedMs = Date.now() - t0;
  assert.equal(confirmRes.status, 200);
  const confirmJson = await confirmRes.json();
  assert.equal(confirmJson.success, true);
  assert.equal(confirmJson.proxyQueued, true);
  assert.ok(headCount >= 1, 'Expected default S3_CONFIRM_VERIFY_MODE=head to use HeadObject');
  assert.ok(confirmElapsedMs < 450, `Expected non-blocking confirmUpload (<450ms), took ${confirmElapsedMs}ms`);

  // 4. POST /api/upload/check-hashes accurately splits existing vs missing hashes
  const missingHash = 'b'.repeat(64);
  const checkRes = await ctx.request('/api/upload/check-hashes', {
    method: 'POST',
    headers,
    body: JSON.stringify({ hashes: [imgHash.toUpperCase(), missingHash] }),
  });
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.success, true);
  assert.deepEqual(checkJson.existing, [imgHash]);
  assert.deepEqual(checkJson.missing, [missingHash]);

  // 5. Rejects > 200 hashes with 400
  const tooMany = Array.from({ length: 201 }, (_, i) => i.toString(16).padStart(64, '0'));
  const overLimitRes = await ctx.request('/api/upload/check-hashes', {
    method: 'POST',
    headers,
    body: JSON.stringify({ hashes: tooMany }),
  });
  assert.equal(overLimitRes.status, 400);

  // 6. Rejects non-hex hash with 400
  const badHexRes = await ctx.request('/api/upload/check-hashes', {
    method: 'POST',
    headers,
    body: JSON.stringify({ hashes: ['not-a-valid-hex-hash!'] }),
  });
  assert.equal(badHexRes.status, 400);
});

test('78. S3 Multipart Upload endpoints (init -> part-urls -> complete, abort, quota rejection, ownership & emoji key sanitization)', async (t) => {
  const { buildS3ObjectKey } = require('../src/services/s3Service');

  // 1. Emoji / non-BMP UTF-32 sanitization in buildS3ObjectKey
  const sanitizedKey = buildS3ObjectKey({
    folderName: 'alice',
    year: '2026',
    dateFolder: '2026-12-06',
    hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    fileName: 'vacation_🏖️🌅_4K🎉.mp4',
  });
  assert.equal(/[\u{10000}-\u{10FFFF}]/u.test(sanitizedKey), false, 'S3 key must not contain non-BMP/emoji characters');
  assert.ok(sanitizedKey.endsWith('.mp4'));
  assert.ok(sanitizedKey.includes('a1b2c3d4_vacation_4K.mp4'));

  // 2. Mock S3 server supporting CreateMultipartUpload, UploadPart, CompleteMultipartUpload, AbortMultipartUpload & HeadObject
  const multipartSessions = new Map(); // uploadId -> { key, parts: Map<partNumber, Buffer> }
  const completedObjects = new Map(); // key -> Buffer
  const abortedUploadIds = [];
  let lastCompletePartOrder = [];
  let uploadCounter = 0;

  const mockS3 = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathParts = parsedUrl.pathname.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(pathParts.slice(1).join('/'));
    const uploadId = parsedUrl.searchParams.get('uploadId');
    const partNumber = parsedUrl.searchParams.get('partNumber');
    const isUploadsInit = parsedUrl.searchParams.has('uploads');

    if (req.method === 'POST' && isUploadsInit) {
      uploadCounter += 1;
      const newId = `mp-upload-${uploadCounter}`;
      multipartSessions.set(newId, { key, parts: new Map() });
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<InitiateMultipartUploadResult><UploadId>${newId}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }

    if (req.method === 'PUT' && uploadId && partNumber) {
      const sess = multipartSessions.get(uploadId);
      if (!sess) { res.writeHead(404); res.end(); return; }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const num = Number(partNumber);
        sess.parts.set(num, buf);
        const etag = `"etag-part-${num}-${buf.length}"`;
        res.writeHead(200, { ETag: etag });
        res.end();
      });
      return;
    }

    if (req.method === 'POST' && uploadId) {
      const sess = multipartSessions.get(uploadId);
      if (!sess) { res.writeHead(404); res.end(); return; }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const xml = Buffer.concat(chunks).toString('utf8');
        const nums = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        lastCompletePartOrder = nums;
        const assembled = Buffer.concat(nums.map((n) => sess.parts.get(n) || Buffer.alloc(0)));
        completedObjects.set(key, assembled);
        multipartSessions.delete(uploadId);
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<CompleteMultipartUploadResult><ETag>"final-etag-${nums.length}"</ETag></CompleteMultipartUploadResult>`);
      });
      return;
    }

    if (req.method === 'DELETE' && uploadId) {
      abortedUploadIds.push(uploadId);
      multipartSessions.delete(uploadId);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'HEAD') {
      const buf = completedObjects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'video/mp4', ETag: '"final-etag"' });
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    userKeys: 'alice_key:alice,bob_key:bob',
    requireAuth: true,
    defaultQuotaBytes: 5000, // 5 KB quota so we can test 507 rejection cleanly
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'photohub-mp-78',
    s3AccessKeyId: 'ak-78',
    s3SecretAccessKey: 'sk-78',
    s3ForcePathStyle: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const aliceHeaders = { Authorization: 'Bearer alice_key', 'Content-Type': 'application/json' };
  const bobHeaders = { Authorization: 'Bearer bob_key', 'Content-Type': 'application/json' };

  // 3. Quota rejection (507) when sizeBytes exceeds user quota
  const overQuotaHash = 'c'.repeat(64);
  const overQuotaRes = await ctx.request('/api/upload/multipart/init', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      hash: overQuotaHash,
      filename: 'HUGE_4K.mp4',
      sizeBytes: 99999,
      mimeType: 'video/mp4',
    }),
  });
  assert.equal(overQuotaRes.status, 507);

  // 4. Full init -> part-urls -> upload parts -> complete (with unsorted parts + emoji filename + GPS)
  const part1 = Buffer.alloc(600, 0x11);
  const part2 = Buffer.alloc(400, 0x22);
  const fullVideo = Buffer.concat([part1, part2]);
  const videoHash = crypto.createHash('sha256').update(fullVideo).digest('hex');

  const initRes = await ctx.request('/api/upload/multipart/init', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      hash: videoHash,
      filename: 'tokyo_trip_🗼🎬.mp4',
      sizeBytes: fullVideo.length,
      mimeType: 'video/mp4',
      capturedAt: '2026-05-10T18:30:00+09:00',
      gpsLat: 35.6762,
      gpsLng: 139.6503,
    }),
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.success, true);
  assert.equal(initJson.partSizeBytes, 16 * 1024 * 1024);
  assert.equal(initJson.totalParts, 1);
  assert.equal(/[\u{10000}-\u{10FFFF}]/u.test(initJson.key), false);

  // Cross-user ownership check (bob cannot request part-urls for alice's uploadId)
  const bobStealRes = await ctx.request('/api/upload/multipart/part-urls', {
    method: 'POST',
    headers: bobHeaders,
    body: JSON.stringify({ uploadId: initJson.uploadId, partNumbers: [1] }),
  });
  assert.equal(bobStealRes.status, 403);

  // > 20 partNumbers rejected with 400
  const tooManyPartsRes = await ctx.request('/api/upload/multipart/part-urls', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      uploadId: initJson.uploadId,
      partNumbers: Array.from({ length: 21 }, (_, i) => i + 1),
    }),
  });
  assert.equal(tooManyPartsRes.status, 400);

  // Request presigned part URL for part 1 and upload fullVideo directly to mock S3
  const partUrlsRes = await ctx.request('/api/upload/multipart/part-urls', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ uploadId: initJson.uploadId, partNumbers: [1] }),
  });
  assert.equal(partUrlsRes.status, 200);
  const partUrlsJson = await partUrlsRes.json();
  assert.equal(partUrlsJson.urls.length, 1);
  assert.equal(partUrlsJson.urls[0].partNumber, 1);

  const putPartRes = await fetch(partUrlsJson.urls[0].url, { method: 'PUT', body: fullVideo });
  assert.equal(putPartRes.status, 200);
  const etag1 = putPartRes.headers.get('etag');
  assert.ok(etag1);

  // Complete multipart upload
  const completeRes = await ctx.request('/api/upload/multipart/complete', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      uploadId: initJson.uploadId,
      parts: [{ partNumber: 1, etag: etag1 }],
    }),
  });
  assert.equal(completeRes.status, 200);
  const completeJson = await completeRes.json();
  assert.equal(completeJson.success, true);
  assert.equal(completeJson.hash, videoHash);
  assert.equal(completeJson.size, fullVideo.length);
  assert.ok(Math.abs(completeJson.gpsLat - 35.6762) < 1e-4);
  assert.ok(typeof completeJson.locationLabel === 'string' && completeJson.locationLabel.length > 0);
  assert.deepEqual(lastCompletePartOrder, [1]);

  // 5. Abort multipart upload cleans up pending state and releases quota
  const abortHash = 'd'.repeat(64);
  const abortInitJson = await (
    await ctx.request('/api/upload/multipart/init', {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        hash: abortHash,
        filename: 'CANCELLED_CLIP.mp4',
        sizeBytes: 500,
        mimeType: 'video/mp4',
      }),
    })
  ).json();
  assert.equal(abortInitJson.success, true);

  const abortRes = await ctx.request('/api/upload/multipart/abort', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ uploadId: abortInitJson.uploadId }),
  });
  assert.equal(abortRes.status, 200);
  const abortJson = await abortRes.json();
  assert.equal(abortJson.success, true);
  assert.equal(abortJson.aborted, true);
  assert.ok(abortedUploadIds.includes(abortInitJson.uploadId));

  // Second abort on cleaned-up uploadId returns 404
  const abortAgainRes = await ctx.request('/api/upload/multipart/abort', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ uploadId: abortInitJson.uploadId }),
  });
  assert.equal(abortAgainRes.status, 404);
});

test('79. Hybrid S3 streaming: S3_STREAM_PROXY=false returns 302 by default and streams 200/206 via VPS when ?proxy=1 is set', async (t) => {
  const s3Objects = new Map();
  const mockS3 = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const key = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        s3Objects.set(key, { body, contentType: req.headers['content-type'] || 'application/octet-stream' });
        res.writeHead(200, { ETag: '"mock-etag"' });
        res.end();
      });
      return;
    }
    const obj = s3Objects.get(key);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': String(obj.body.length),
        'Content-Type': obj.contentType,
        ETag: '"mock-etag"',
      });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const rangeHeader = req.headers.range;
      if (rangeHeader && /^bytes=(\d+)-(\d*)$/i.test(rangeHeader)) {
        const m = rangeHeader.match(/^bytes=(\d+)-(\d*)$/i);
        const start = Number(m[1]);
        const end = m[2] !== '' ? Math.min(obj.body.length - 1, Number(m[2])) : obj.body.length - 1;
        const slice = obj.body.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': obj.contentType,
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${obj.body.length}`,
          'Accept-Ranges': 'bytes',
          ETag: '"mock-etag"',
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': obj.contentType,
        'Content-Length': String(obj.body.length),
        'Accept-Ranges': 'bytes',
        ETag: '"mock-etag"',
      });
      res.end(obj.body);
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
  const mockS3Port = mockS3.address().port;
  t.after(() => {
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    mockS3.close();
  });

  const ctx = await startTestServer({
    requireAuth: true,
    storageBackend: 's3',
    s3Endpoint: `http://127.0.0.1:${mockS3Port}`,
    s3Region: 'us-east-1',
    s3Bucket: 'hybrid-bucket',
    s3AccessKeyId: 'MOCK_KEY',
    s3SecretAccessKey: 'MOCK_SECRET',
    s3ForcePathStyle: true,
    s3StreamProxy: false,
    s3ConfirmVerifyMode: 'head',
    rateLimitEnabled: false,
    userKeys: 'alice-hybrid-key:alice',
  });
  t.after(() => ctx.cleanup());

  const authHeaders = { Authorization: 'Bearer alice-hybrid-key' };
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_HYBRID_S3_MEDIA');
  const hash = crypto.createHash('sha256').update(payload).digest('hex');

  const presignRes = await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedHash: hash,
      fileName: 'HYBRID_CLIP.MP4',
      fileSize: payload.length,
      mimeType: 'video/mp4',
    }),
  });
  assert.equal(presignRes.status, 200);
  const presignJson = await presignRes.json();
  const putRes = await fetch(presignJson.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'video/mp4' },
    body: payload,
  });
  assert.equal(putRes.status, 200);

  const confirmRes = await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedHash: hash,
      objectKey: presignJson.objectKey,
      fileName: 'HYBRID_CLIP.MP4',
    }),
  });
  assert.equal(confirmRes.status, 200);

  // 1. Default request with S3_STREAM_PROXY=false -> 302 redirect to presigned S3 GET URL
  const redirectRes = await ctx.request(`/api/photo/${hash}`, {
    headers: authHeaders,
    redirect: 'manual',
  });
  assert.equal(redirectRes.status, 302);
  const loc = redirectRes.headers.location || '';
  assert.ok(loc.includes(`127.0.0.1:${mockS3Port}`) && loc.includes('X-Amz-Signature='), `Expected S3 302, got: ${loc}`);

  // 2. ?proxy=1 -> bypasses 302 and streams 200 OK directly from VPS
  const proxyRes = await ctx.request(`/api/photo/${hash}?proxy=1`, {
    headers: authHeaders,
    redirect: 'manual',
  });
  assert.equal(proxyRes.status, 200);
  assert.deepEqual(proxyRes.buffer, payload);

  // 3. ?proxy=1 with Range header -> streams 206 Partial Content directly from VPS
  const rangeRes = await ctx.request(`/api/photo/${hash}?proxy=1`, {
    headers: { ...authHeaders, Range: 'bytes=0-9' },
    redirect: 'manual',
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers['content-range'], `bytes 0-9/${payload.length}`);
  assert.deepEqual(rangeRes.buffer, payload.subarray(0, 10));

  // 4. ?proxy=true also forces VPS streaming
  const proxyTrueRes = await ctx.request(`/api/photo/${hash}?proxy=true`, {
    headers: authHeaders,
    redirect: 'manual',
  });
  assert.equal(proxyTrueRes.status, 200);
  assert.deepEqual(proxyTrueRes.buffer, payload);

  // 5. ?download=1 bypasses 302 and streams with Content-Disposition: attachment (S3 CORS-safe web Download Original)
  const downloadRes = await ctx.request(`/api/photo/${hash}?download=1`, {
    headers: authHeaders,
    redirect: 'manual',
  });
  assert.equal(downloadRes.status, 200);
  assert.ok(
    String(downloadRes.headers['content-disposition'] || '').startsWith('attachment;') &&
      String(downloadRes.headers['content-disposition'] || '').includes('HYBRID_CLIP.MP4'),
    `Expected attachment Content-Disposition with filename, got: ${downloadRes.headers['content-disposition']}`
  );
  assert.deepEqual(downloadRes.buffer, payload);
});

test('80. Admin runtime config live updates clientGatewayUrl & s3StreamProxy, masks S3 secrets, and resets cleanly to .env', async (t) => {
  const ctx = await startTestServer({
    adminKey: 'admin-runtime-cfg-key',
    clientGatewayUrl: 'https://env-gateway.example.com',
    s3Endpoint: 'https://s3.env.example.com',
    s3Region: 'eu-central-1',
    s3Bucket: 'env-bucket',
    s3AccessKeyId: 'AKIAENVKEY9876',
    s3SecretAccessKey: 'SUPER_SECRET_ENV_KEY_DO_NOT_LEAK',
    s3StreamProxy: 'true',
  });
  t.after(() => ctx.cleanup());

  const adminHeaders = { 'X-Admin-Key': 'admin-runtime-cfg-key' };

  // 1. Initial GET /api/client-config returns .env gatewayUrl
  const clientCfg1Res = await ctx.request('/api/client-config');
  assert.equal(clientCfg1Res.status, 200);
  const clientCfg1 = await clientCfg1Res.json();
  assert.equal(clientCfg1.gatewayUrl, 'https://env-gateway.example.com');

  // 2. Initial GET /api/admin/overview includes runtimeConfig and NEVER leaks raw S3 secret
  const ov1Res = await ctx.request('/api/admin/overview', { headers: adminHeaders });
  assert.equal(ov1Res.status, 200);
  const ov1 = await ov1Res.json();
  const ov1Str = JSON.stringify(ov1);
  assert.ok(!ov1Str.includes('SUPER_SECRET_ENV_KEY_DO_NOT_LEAK'), 'Raw S3 secret must never appear in overview');
  assert.ok(!ov1Str.includes('AKIAENVKEY9876'), 'Raw S3 access key must never appear in overview');
  assert.equal(ov1.runtimeConfig.values.hasAccessKey, true);
  assert.equal(ov1.runtimeConfig.values.accessKeyPreview, '••••9876');
  assert.equal(ov1.runtimeConfig.values.hasSecretKey, true);
  assert.equal(ov1.runtimeConfig.sources.clientGatewayUrl, 'env');
  assert.equal(ov1.runtimeConfig.sources.s3StreamProxy, 'env');

  // 3. Rejects non-https URLs with HTTP 400
  const badUrlRes = await ctx.request('/api/admin/config', {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientGatewayUrl: 'http://insecure.example.com' }),
  });
  assert.equal(badUrlRes.status, 400);

  // 4. PATCH /api/admin/config updates clientGatewayUrl, s3StreamProxy, and rotates S3 credentials live without restart
  const patchRes = await ctx.request('/api/admin/config', {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientGatewayUrl: 'https://live-gateway.example.com',
      s3StreamProxy: false,
      s3AccessKeyId: 'AKIAROTATED4321',
      s3SecretAccessKey: 'ROTATED_SECRET_NEVER_LEAK_ME',
      transcodeConcurrency: 4,
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  const patchStr = JSON.stringify(patchJson);
  assert.ok(!patchStr.includes('ROTATED_SECRET_NEVER_LEAK_ME'), 'Rotated S3 secret must never leak in PATCH response');
  assert.ok(!patchStr.includes('AKIAROTATED4321'), 'Rotated S3 access key must never leak in PATCH response');
  assert.equal(patchJson.config.values.clientGatewayUrl, 'https://live-gateway.example.com');
  assert.equal(patchJson.config.values.s3StreamProxy, false);
  assert.equal(patchJson.config.values.accessKeyPreview, '••••4321');
  assert.equal(patchJson.config.values.transcodeConcurrency, 4);
  assert.equal(patchJson.config.sources.clientGatewayUrl, 'override');
  assert.equal(patchJson.config.sources.s3StreamProxy, 'override');
  assert.equal(patchJson.config.sources.s3Credentials, 'override');

  // Verify live in-memory config updated immediately
  assert.equal(ctx.app.locals.config.s3.streamProxy, false);
  assert.equal(ctx.app.locals.config.s3.accessKeyId, 'AKIAROTATED4321');
  assert.equal(ctx.app.locals.config.s3.secretAccessKey, 'ROTATED_SECRET_NEVER_LEAK_ME');
  assert.equal(ctx.app.locals.proxyQueue.concurrency, 4);

  // 5. GET /api/client-config immediately reflects the new gatewayUrl without restart
  const clientCfg2Res = await ctx.request('/api/client-config');
  assert.equal(clientCfg2Res.status, 200);
  const clientCfg2 = await clientCfg2Res.json();
  assert.equal(clientCfg2.gatewayUrl, 'https://live-gateway.example.com');

  // 6. POST /api/admin/config/reset reverts cleanly back to .env defaults
  const resetRes = await ctx.request('/api/admin/config/reset', {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(resetRes.status, 200);
  const resetJson = await resetRes.json();
  assert.equal(resetJson.config.values.clientGatewayUrl, 'https://env-gateway.example.com');
  assert.equal(resetJson.config.values.s3StreamProxy, true);
  assert.equal(resetJson.config.values.accessKeyPreview, '••••9876');
  assert.equal(resetJson.config.sources.clientGatewayUrl, 'env');
  assert.equal(resetJson.config.sources.s3StreamProxy, 'env');
  assert.equal(resetJson.config.overrideCount, 0);

  const clientCfg3Res = await ctx.request('/api/client-config');
  assert.equal(clientCfg3Res.status, 200);
  const clientCfg3 = await clientCfg3Res.json();
  assert.equal(clientCfg3.gatewayUrl, 'https://env-gateway.example.com');
});

test('81. Android App Links /.well-known/assetlinks.json (HTTP 200, zero redirects), /join-storage fallback, and /api/storage-pool invite/join/cap/remove flow', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'owner_key:owner_folder,friend_key:friend_folder',
    defaultQuotaGb: 0,
    defaultFreeQuotaGb: 100,
    androidAppLinkSha256Fingerprints: 'AA:BB:CC:11,DD:EE:FF:22',
  });
  t.after(() => ctx.cleanup());

  // 1. /.well-known/assetlinks.json returns direct HTTP 200 JSON with zero redirects
  const assetLinksRes = await ctx.request('/.well-known/assetlinks.json', { redirect: 'manual' });
  assert.equal(assetLinksRes.status, 200);
  assert.ok(String(assetLinksRes.headers['content-type'] || '').includes('application/json'));
  const assetLinks = await assetLinksRes.json();
  assert.ok(Array.isArray(assetLinks) && assetLinks.length === 1);
  assert.equal(assetLinks[0].target.package_name, 'com.photohub.compressor');
  assert.deepEqual(assetLinks[0].target.sha256_cert_fingerprints, ['AA:BB:CC:11', 'DD:EE:FF:22']);

  // 2. /join-storage serves the warm web fallback page
  const joinPageRes = await ctx.request('/join-storage?token=sample123', { redirect: 'manual' });
  assert.equal(joinPageRes.status, 200);
  const joinHtml = joinPageRes.buffer.toString('utf8');
  assert.ok(joinHtml.includes('photohub://join-storage?token='));
  assert.ok(joinHtml.includes('/api/storage-pool/join'));

  // 3. Owner creates a storage pool invite with a 50 GB cap
  const ownerHeaders = { 'X-Api-Key': 'owner_key', 'Content-Type': 'application/json' };
  const friendHeaders = { 'X-Api-Key': 'friend_key', 'Content-Type': 'application/json' };

  const inviteRes = await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: 50 * 1024 * 1024 * 1024, expiresInHours: 48 }),
  });
  assert.equal(inviteRes.status, 200);
  const inviteJson = await inviteRes.json();
  assert.ok(inviteJson.invite && inviteJson.invite.token);

  // 4. Friend joins via token and receives quota upgrade details
  const joinRes = await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: friendHeaders,
    body: JSON.stringify({ token: inviteJson.invite.token }),
  });
  assert.equal(joinRes.status, 200);
  const joinJson = await joinRes.json();
  assert.equal(joinJson.joined, true);
  assert.equal(joinJson.newQuotaBytes, 50 * 1024 * 1024 * 1024);

  // 5. Owner sees member in GET /api/storage-pool, updates cap, and removes member
  const poolOwnerRes = await ctx.request('/api/storage-pool', { headers: { 'X-Api-Key': 'owner_key' } });
  assert.equal(poolOwnerRes.status, 200);
  const poolOwner = await poolOwnerRes.json();
  assert.equal(poolOwner.pool.members.length, 1);
  const memberId = poolOwner.pool.members[0].userId;

  const capRes = await ctx.request(`/api/storage-pool/members/${encodeURIComponent(memberId)}`, {
    method: 'PATCH',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: 80 * 1024 * 1024 * 1024 }),
  });
  assert.equal(capRes.status, 200);
  const capJson = await capRes.json();
  assert.equal(capJson.member.personalCapBytes, 80 * 1024 * 1024 * 1024);

  const removeRes = await ctx.request(`/api/storage-pool/members/${encodeURIComponent(memberId)}`, {
    method: 'DELETE',
    headers: { 'X-Api-Key': 'owner_key' },
  });
  assert.equal(removeRes.status, 200);
  const removeJson = await removeRes.json();
  assert.equal(removeJson.pool.members.length, 0);
});

test('82. Shared Storage Pool enforces live CAP_EXCEEDS_AVAILABLE_STORAGE validation and hides other members emails from role=member', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'owner_k:owner_dir,friend1_k:friend1_dir,friend2_k:friend2_dir',
    defaultQuotaGb: 0,
    defaultFreeQuotaGb: 1, // 1 GiB pool
  });
  t.after(() => ctx.cleanup());

  const ownerHeaders = { 'X-Api-Key': 'owner_k', 'Content-Type': 'application/json' };
  const f1Headers = { 'X-Api-Key': 'friend1_k', 'Content-Type': 'application/json' };
  const f2Headers = { 'X-Api-Key': 'friend2_k', 'Content-Type': 'application/json' };

  const oneGiB = 1024 * 1024 * 1024;

  // 1. Invite cap > poolFreeBytes returns HTTP 400 CAP_EXCEEDS_AVAILABLE_STORAGE
  const overInviteRes = await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: oneGiB + 1024 }),
  });
  assert.equal(overInviteRes.status, 400);
  const overInviteJson = await overInviteRes.json();
  assert.equal(overInviteJson.error, 'CAP_EXCEEDS_AVAILABLE_STORAGE');
  assert.equal(overInviteJson.maxAllowedBytes, oneGiB);

  // 2. Cap <= 0 also returns HTTP 400 CAP_EXCEEDS_AVAILABLE_STORAGE
  const zeroInviteRes = await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: 0 }),
  });
  assert.equal(zeroInviteRes.status, 400);
  const zeroInviteJson = await zeroInviteRes.json();
  assert.equal(zeroInviteJson.error, 'CAP_EXCEEDS_AVAILABLE_STORAGE');

  // 3. Create two valid invites and join friend1 & friend2
  const inv1 = await (await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: 512 * 1024 * 1024 }),
  })).json();
  const inv2 = await (await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: 256 * 1024 * 1024 }),
  })).json();

  assert.equal((await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: f1Headers,
    body: JSON.stringify({ token: inv1.invite.token }),
  })).status, 200);
  assert.equal((await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: f2Headers,
    body: JSON.stringify({ token: inv2.invite.token }),
  })).status, 200);

  // 4. Owner updating member cap > poolFreeBytes + memberUsedBytes returns HTTP 400 CAP_EXCEEDS_AVAILABLE_STORAGE
  const ownerPool = await (await ctx.request('/api/storage-pool', { headers: { 'X-Api-Key': 'owner_k' } })).json();
  assert.equal(ownerPool.pool.role, 'owner');
  assert.equal(ownerPool.pool.members.length, 2);
  assert.equal(ownerPool.pool.poolFreeBytes, oneGiB);
  assert.equal(ownerPool.pool.maxAllocatableCapBytes, oneGiB);
  const f1Id = ownerPool.pool.members[0].userId;

  const overCapUpdate = await ctx.request(`/api/storage-pool/members/${encodeURIComponent(f1Id)}`, {
    method: 'PATCH',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: oneGiB * 2 }),
  });
  assert.equal(overCapUpdate.status, 400);
  const overCapJson = await overCapUpdate.json();
  assert.equal(overCapJson.error, 'CAP_EXCEEDS_AVAILABLE_STORAGE');

  // 5. Member (role === 'member') GET /api/storage-pool hides members array and other users' names/emails
  const memberPoolRes = await ctx.request('/api/storage-pool', { headers: { 'X-Api-Key': 'friend1_k' } });
  assert.equal(memberPoolRes.status, 200);
  const memberPoolJson = await memberPoolRes.json();
  assert.equal(memberPoolJson.pool.role, 'member');
  assert.equal(memberPoolJson.pool.members, undefined);
  assert.equal(memberPoolJson.pool.ownerEmail, undefined);
  assert.equal(memberPoolJson.pool.ownerName, undefined);
  const memberPoolStr = JSON.stringify(memberPoolJson);
  assert.ok(!memberPoolStr.includes('friend2_dir'), 'Member response must not expose other member identities');
  assert.ok(!memberPoolStr.includes('owner_dir'), 'Member response must not expose owner identity');
  assert.equal(memberPoolJson.pool.totalQuotaBytes, oneGiB);
  assert.equal(memberPoolJson.pool.personalCapBytes, 512 * 1024 * 1024);

  // 6. Verify DEFAULT_QUOTA_GB=10 matches GET /api/me and GET /api/storage-pool identically (never 20 GiB)
  const ctx10 = await startTestServer({
    userKeys: 'u10_k:u10_dir',
    defaultQuotaGb: 10,
  });
  t.after(() => ctx10.cleanup());
  const me10 = await (await ctx10.request('/api/me', { headers: { 'X-Api-Key': 'u10_k' } })).json();
  const pool10 = await (await ctx10.request('/api/storage-pool', { headers: { 'X-Api-Key': 'u10_k' } })).json();
  assert.equal(me10.storage.quotaBytes, 10_000_000_000);
  assert.equal(pool10.pool.totalQuotaBytes, me10.storage.quotaBytes);
  assert.equal(pool10.pool.poolFreeBytes, 10_000_000_000);
});

test('83. Pool owned by a 10 GB user stays strictly 10 GB after a second 10 GB user joins and updates live to 50 GB when owner quota changes', async (t) => {
  let activeProfile = { sub: 'sub-pool-owner-10', email: 'owner10@example.com', name: 'Owner Ten' };
  const ctx = await startTestServer({
    publicUrl: 'https://pool83.photohub.test',
    adminKey: 'pool-quota-admin-key',
    googleClientId: 'pool-client-id',
    googleClientSecret: 'pool-client-secret',
    authSessionSecret: 'pool-session-secret-0123456789abcdef',
    defaultQuotaGb: 10, // 10,000,000,000 bytes per user
    exchangeGoogleCodeForProfile: async () => activeProfile,
  });
  t.after(() => ctx.cleanup());

  async function oauthSignIn(profile) {
    activeProfile = profile;
    const verifier = `pkce_pool_${profile.sub}_verifier_at_least_32_characters_long`;
    const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
    const startRes = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
      { redirect: 'manual' }
    );
    const state = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await ctx.request(
      `/api/auth/google/callback?code=mock_code&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    const appCode = new URL(cbRes.headers.location).searchParams.get('code');
    const exRes = await ctx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: appCode, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return (await exRes.json()).token;
  }

  const ownerToken = await oauthSignIn({ sub: 'sub-pool-owner-10', email: 'owner10@example.com', name: 'Owner Ten' });
  const friendToken = await oauthSignIn({ sub: 'sub-pool-friend-10', email: 'friend10@example.com', name: 'Friend Ten' });

  const ownerHeaders = { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' };
  const friendHeaders = { Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/json' };

  // 1. Before invite: owner pool total === owner's 10 GB quota
  const ownerPoolBefore = await (await ctx.request('/api/storage-pool', { headers: ownerHeaders })).json();
  const ownerMeBefore = await (await ctx.request('/api/me', { headers: ownerHeaders })).json();
  assert.equal(ownerMeBefore.storage.quotaBytes, 10_000_000_000);
  assert.equal(ownerPoolBefore.pool.totalQuotaBytes, 10_000_000_000);

  // 2. Invite & join a second 10 GB user -> pool stays strictly 10 GB (never 20 GB)
  const { invite } = await (await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ personalCapBytes: null }),
  })).json();
  assert.equal(
    (await ctx.request('/api/storage-pool/join', {
      method: 'POST',
      headers: friendHeaders,
      body: JSON.stringify({ token: invite.token }),
    })).status,
    200
  );

  const ownerPoolAfterJoin = await (await ctx.request('/api/storage-pool', { headers: ownerHeaders })).json();
  const friendPoolAfterJoin = await (await ctx.request('/api/storage-pool', { headers: friendHeaders })).json();
  assert.equal(ownerPoolAfterJoin.pool.totalQuotaBytes, 10_000_000_000);
  assert.equal(friendPoolAfterJoin.pool.totalQuotaBytes, 10_000_000_000);

  // 3. Admin updates owner quota from 10 GB -> 50 GB -> GET /api/storage-pool & GET /api/me immediately report 50 GB for both owner & friend
  const quotaUpdateRes = await ctx.request(`/api/admin/users/${encodeURIComponent('sub-pool-owner-10')}/quota`, {
    method: 'PATCH',
    headers: { 'X-Admin-Key': 'pool-quota-admin-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner10@example.com', quotaGb: 50, plan: 'pro' }),
  });
  assert.equal(quotaUpdateRes.status, 200);

  const ownerPool50 = await (await ctx.request('/api/storage-pool', { headers: ownerHeaders })).json();
  const friendPool50 = await (await ctx.request('/api/storage-pool', { headers: friendHeaders })).json();
  const friendMe50 = await (await ctx.request('/api/me', { headers: friendHeaders })).json();
  assert.equal(ownerPool50.pool.totalQuotaBytes, 50_000_000_000);
  assert.equal(friendPool50.pool.totalQuotaBytes, 50_000_000_000);
  assert.equal(friendMe50.storage.quotaBytes, 50_000_000_000);

  // 4. Friend slot metadata & Web Gallery Shared Storage Pool UI assertions
  assert.equal(ownerPoolBefore.pool.friendCount, 0);
  assert.equal(ownerPoolBefore.pool.maxFriends, 5);
  assert.equal(ownerPoolBefore.pool.remainingFriendSlots, 5);
  assert.equal(ownerPool50.pool.friendCount, 1);
  assert.equal(ownerPool50.pool.maxFriends, 5);
  assert.equal(ownerPool50.pool.remainingFriendSlots, 4);
  assert.equal(friendPool50.pool.role, 'member');
  assert.equal(friendPool50.pool.members, undefined);

  const webHtml = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'index.html'), 'utf8');
  const webCss = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'styles.css'), 'utf8');
  const webJs = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8');
  assert.ok(webHtml.includes('id="accountSharedStorageCard"'));
  assert.ok(webHtml.includes("Only storage space is shared. Everyone's photos and videos stay 100% private."));
  assert.ok(webCss.includes('#D96B27') && webCss.includes('#4A7C9B') && webCss.includes('#EFE6DC'));
  assert.ok(webJs.includes('loadSharedStoragePool') && webJs.includes('/api/storage-pool/invites'));
});

test('84. Server-Driven Hybrid Storage: home_node streaming + Range proxy, S3 auto-failover + 302 redirect, delete dispatch, and zero client leakage', async (t) => {
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  resetHomeNodeHealthCache();

  // 1. Mock Home Storage Node (validates X-Node-Key, supports /health, PUT/GET+Range/DELETE /files/*)
  const homeFiles = new Map();
  let homeHealthy = true;
  let homeDeleteCount = 0;
  const HOME_SECRET = 'super-secret-tailscale-node-key-84';

  const homeServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.headers['x-node-key'] !== HOME_SECRET) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized node key' }));
      return;
    }
    if (u.pathname === '/api/health') {
      if (!homeHealthy) {
        res.writeHead(503);
        res.end('offline');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname.startsWith('/files/')) {
      const key = decodeURIComponent(u.pathname.slice('/files/'.length));
      if (req.method === 'PUT') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          homeFiles.set(key, Buffer.concat(chunks));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ stored: true, key }));
        });
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const buf = homeFiles.get(key);
        if (!buf) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        const range = req.headers.range;
        if (range && /^bytes=(\d+)-(\d*)$/.test(range)) {
          const m = range.match(/^bytes=(\d+)-(\d*)$/);
          const start = Number(m[1]);
          const end = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
          const slice = buf.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${buf.length}`,
            'Content-Length': String(slice.length),
          });
          res.end(req.method === 'HEAD' ? undefined : slice);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(buf.length),
        });
        res.end(req.method === 'HEAD' ? undefined : buf);
        return;
      }
      if (req.method === 'DELETE') {
        homeFiles.delete(key);
        homeDeleteCount += 1;
        res.writeHead(204);
        res.end();
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => homeServer.listen(0, '127.0.0.1', resolve));
  const homeUrl = `http://127.0.0.1:${homeServer.address().port}`;

  // 2. Mock S3 server
  const s3Objects = new Map();
  const s3Server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const key = decodeURIComponent(u.pathname.replace(/^\/test-bucket\//, ''));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"mock-etag"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(buf.length), ETag: '"mock-etag"' });
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end();
  });

  await new Promise((resolve) => s3Server.listen(0, '127.0.0.1', resolve));
  const s3Url = `http://127.0.0.1:${s3Server.address().port}`;

  const ctx = await startTestServer({
    adminKey: 'hybrid-admin-key-84',
    userKeys: 'alice_hybrid:alice',
    storageBackend: 's3',
    storageMode: 'hybrid',
    directNodeMedia: false,
    homeNodeUrl: homeUrl,
    homeNodeApiKey: HOME_SECRET,
    homeNodeAllowedUsers: 'alice',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: true,
    s3Endpoint: s3Url,
    s3Region: 'us-east-1',
    s3Bucket: 'test-bucket',
    s3AccessKeyId: 'AKIAHYBRID84',
    s3SecretAccessKey: 'SECRET_HYBRID_84',
    s3ForcePathStyle: true,
    s3StreamProxy: false,
    s3ConfirmVerifyMode: 'head',
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    await ctx.cleanup();
    await new Promise((r) => homeServer.close(r));
    await new Promise((r) => s3Server.close(r));
  });

  const userHeaders = { 'X-API-Key': 'alice_hybrid', 'Content-Type': 'application/json' };
  const adminHeaders = { 'X-Admin-Key': 'hybrid-admin-key-84', 'Content-Type': 'application/json' };

  // A) Admin test-home-node reports online + latency
  const testOnlineRes = await (await ctx.request('/api/admin/test-home-node', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({}),
  })).json();
  assert.equal(testOnlineRes.success, true);
  assert.equal(testOnlineRes.result.online, true);
  assert.equal(typeof testOnlineRes.result.latencyMs, 'number');

  // B) Hybrid mode with healthy Home Node -> routes presign to gateway_proxy -> PUT -> confirm -> home_node
  const homePayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-HOME-VIDEO');
  const homeSha = crypto.createHash('sha256').update(homePayload).digest('hex');

  const presignHome = await (await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: userHeaders,
    body: JSON.stringify({
      fileName: 'CLIP_HOME.MP4',
      mimeType: 'video/mp4',
      expectedHash: homeSha,
      fileSize: homePayload.length,
    }),
  })).json();
  assert.equal(presignHome.success, true);
  assert.equal(presignHome.strategy, 'gateway_proxy');
  assert.equal(presignHome.storageBackend, 'home_node');
  assert.ok(presignHome.uploadUrl.includes('/api/upload/gateway-put?token='));

  const putPath = new URL(presignHome.uploadUrl).pathname + new URL(presignHome.uploadUrl).search;
  const putRes = await ctx.request(putPath, {
    method: 'PUT',
    headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(homePayload.length) },
    body: homePayload,
  });
  assert.equal(putRes.status, 200);

  const confirmHome = await (await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: userHeaders,
    body: JSON.stringify({
      objectKey: presignHome.objectKey,
      expectedHash: homeSha,
      fileName: 'CLIP_HOME.MP4',
    }),
  })).json();
  assert.equal(confirmHome.success, true);
  assert.equal(confirmHome.storageBackend, 'home_node');

  // Verify SQLite `storage_backend` & `node_path` columns persisted on disk
  const { DatabaseSync } = require('node:sqlite');
  const aliceDbPath = path.join(ctx.dataDir, 'hash-index-alice.sqlite');
  const aliceDb = new DatabaseSync(aliceDbPath, { readOnly: true });
  const homeRow = aliceDb
    .prepare('SELECT storage_backend, node_path FROM hash_records WHERE hash = ?')
    .get(homeSha);
  aliceDb.close();
  assert.equal(homeRow.storage_backend, 'home_node');
  assert.equal(homeRow.node_path, presignHome.objectKey);

  // C) Download home_node file via /api/photos/:hash/original with HTTP Range -> 206 Partial Content
  const rangeRes = await ctx.request(`/api/photos/${homeSha}/original`, {
    headers: { 'X-API-Key': 'alice_hybrid', Range: 'bytes=0-9' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers['x-storage-backend'], 'home_node');
  assert.equal(rangeRes.headers['x-accel-buffering'], 'no');
  assert.equal(rangeRes.headers['accept-ranges'], 'bytes');
  assert.equal(rangeRes.headers['content-range'], `bytes 0-9/${homePayload.length}`);
  assert.equal(rangeRes.buffer.toString('utf8'), '0123456789');

  // D) Take Home Node offline -> hybrid auto-failover routes next upload to Direct S3 + 302 download
  homeHealthy = false;
  const testOfflineRes = await (await ctx.request('/api/admin/test-home-node', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({}),
  })).json();
  assert.equal(testOfflineRes.result.online, false);

  const s3Payload = Buffer.from('S3-FALLBACK-PHOTO-PAYLOAD-84');
  const s3Sha = crypto.createHash('sha256').update(s3Payload).digest('hex');
  const presignS3 = await (await ctx.request('/api/upload/presign', {
    method: 'POST',
    headers: userHeaders,
    body: JSON.stringify({
      fileName: 'FALLBACK_S3.JPG',
      mimeType: 'image/jpeg',
      expectedHash: s3Sha,
      fileSize: s3Payload.length,
    }),
  })).json();
  assert.equal(presignS3.success, true);
  assert.equal(presignS3.strategy, 'direct_s3');
  assert.equal(presignS3.storageBackend, 's3');
  assert.ok(presignS3.uploadUrl.startsWith(s3Url));

  // Put directly into mock S3 & confirm
  const s3PutRes = await fetch(presignS3.uploadUrl, { method: 'PUT', body: s3Payload });
  assert.equal(s3PutRes.status, 200);
  const confirmS3 = await (await ctx.request('/api/upload/confirm', {
    method: 'POST',
    headers: userHeaders,
    body: JSON.stringify({
      objectKey: presignS3.objectKey,
      expectedHash: s3Sha,
      fileName: 'FALLBACK_S3.JPG',
    }),
  })).json();
  assert.equal(confirmS3.success, true);

  // Download S3 file -> 302 redirect (because s3StreamProxy: false) with Cache-Control: no-store
  const s3DownloadRes = await ctx.request(`/api/photos/${s3Sha}/original`, {
    headers: { 'X-API-Key': 'alice_hybrid' },
    redirect: 'manual',
  });
  assert.equal(s3DownloadRes.status, 302);
  assert.equal(s3DownloadRes.headers['cache-control'], 'no-store');
  assert.ok(String(s3DownloadRes.headers.location || '').startsWith(s3Url));

  // E) Permanent delete dispatches to home_node for home_node file
  homeHealthy = true;
  const delRes = await ctx.request(`/api/photo/${homeSha}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'alice_hybrid' },
  });
  assert.equal(delRes.status, 200);
  assert.equal(homeDeleteCount, 1);

  // F) Security: HOME_NODE_URL and HOME_NODE_API_KEY never leak to non-admin endpoints or GET admin config
  const clientConfigText = (await ctx.request('/api/client-config')).buffer.toString('utf8');
  const meText = (await ctx.request('/api/me', { headers: { 'X-API-Key': 'alice_hybrid' } })).buffer.toString('utf8');
  assert.ok(!clientConfigText.includes(homeUrl) && !clientConfigText.includes(HOME_SECRET));
  assert.ok(!meText.includes(homeUrl) && !meText.includes(HOME_SECRET));

  const overview = await (await ctx.request('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(overview.runtimeConfig.values.hasHomeNodeApiKey, true);
  assert.ok(!JSON.stringify(overview).includes(HOME_SECRET), 'Raw HOME_NODE_API_KEY must never be returned by GET /api/admin/overview');
});

test('85. HOME_NODE_ALLOWED_USERS fail-closed allowlist: owner routes to home_node, friend routes to S3, empty list routes all to S3, direct gateway-put returns 403', async (t) => {
  const { resetHomeNodeHealthCache, createGatewayPutToken } = require('../src/services/homeNodeService');
  const { canUseHomeNode } = require('../src/config/env');
  resetHomeNodeHealthCache();

  // Unit check: fail-closed when empty/unset
  assert.equal(canUseHomeNode({ email: 'owner@example.com', id: 'sub-1' }, { homeNodeAllowedUsers: new Set() }), false);
  assert.equal(canUseHomeNode({ email: 'OWNER@Example.com' }, { homeNodeAllowedUsers: new Set(['owner@example.com']) }), true);
  assert.equal(canUseHomeNode({ email: 'friend@example.com' }, { homeNodeAllowedUsers: new Set(['owner@example.com']) }), false);

  const HOME_SECRET = 'allowlist-node-secret-85';
  const homeServer = http.createServer((req, res) => {
    if (req.headers['x-node-key'] !== HOME_SECRET) {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200);
    res.end();
  });
  await new Promise((r) => homeServer.listen(0, '127.0.0.1', r));
  const homeUrl = `http://127.0.0.1:${homeServer.address().port}`;

  const s3Server = http.createServer((req, res) => {
    res.writeHead(200, { ETag: '"s3-etag"' });
    res.end();
  });
  await new Promise((r) => s3Server.listen(0, '127.0.0.1', r));
  const s3Url = `http://127.0.0.1:${s3Server.address().port}`;

  let nextOAuthProfile = { sub: 'sub-owner-85', email: 'owner@example.com', name: 'Owner' };
  const sharedOpts = {
    googleClientId: 'mock-client-85',
    googleClientSecret: 'mock-secret-85',
    authSessionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    exchangeGoogleCodeForProfile: async () => nextOAuthProfile,
    storageBackend: 's3',
    storageMode: 'hybrid',
    directNodeMedia: false,
    homeNodeUrl: homeUrl,
    homeNodeApiKey: HOME_SECRET,
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: true,
    s3Endpoint: s3Url,
    s3Region: 'us-east-1',
    s3Bucket: 'allowlist-bucket',
    s3AccessKeyId: 'AKIAALLOW85',
    s3SecretAccessKey: 'SECRETALLOW85',
    s3ForcePathStyle: true,
    rateLimitEnabled: false,
  };

  async function signIn(ctx, profile) {
    nextOAuthProfile = profile;
    const verifier = `pkce_allow_${profile.sub}_verifier_at_least_32_characters_long`;
    const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
    const startRes = await ctx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
      { redirect: 'manual' }
    );
    const state = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await ctx.request(
      `/api/auth/google/callback?code=mock_code&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    const appCode = new URL(cbRes.headers.location).searchParams.get('code');
    const exRes = await ctx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: appCode, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return (await exRes.json()).token;
  }

  // Scenario 1: HOME_NODE_ALLOWED_USERS=owner@example.com
  const ctxAllow = await startTestServer({
    ...sharedOpts,
    homeNodeAllowedUsers: '  Owner@Example.com ',
  });
  // Scenario 2: HOME_NODE_ALLOWED_USERS empty (fail-closed)
  const ctxEmpty = await startTestServer({
    ...sharedOpts,
    homeNodeAllowedUsers: '',
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    await ctxAllow.cleanup();
    await ctxEmpty.cleanup();
    await new Promise((r) => homeServer.close(r));
    await new Promise((r) => s3Server.close(r));
  });

  const ownerToken = await signIn(ctxAllow, { sub: 'sub-owner-85', email: 'owner@example.com', name: 'Owner' });
  const friendToken = await signIn(ctxAllow, { sub: 'sub-friend-85', email: 'friend@example.com', name: 'Friend' });

  const ownerHash = crypto.createHash('sha256').update('owner-photo-85').digest('hex');
  const friendHash = crypto.createHash('sha256').update('friend-photo-85').digest('hex');

  // Owner routes to home_node
  const ownerPresign = await (await ctxAllow.request('/api/upload/presign', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'OWNER.JPG', mimeType: 'image/jpeg', expectedHash: ownerHash, fileSize: 1024 }),
  })).json();
  assert.equal(ownerPresign.success, true);
  assert.equal(ownerPresign.strategy, 'gateway_proxy');
  assert.equal(ownerPresign.storageBackend, 'home_node');

  // Friend routes strictly to Direct S3
  const friendPresign = await (await ctxAllow.request('/api/upload/presign', {
    method: 'POST',
    headers: { Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'FRIEND.JPG', mimeType: 'image/jpeg', expectedHash: friendHash, fileSize: 1024 }),
  })).json();
  assert.equal(friendPresign.success, true);
  assert.equal(friendPresign.strategy, 'direct_s3');
  assert.equal(friendPresign.storageBackend, 's3');

  // Non-allowed user calling gateway-put directly receives 403 Forbidden
  const directForbidden = await ctxAllow.request('/api/upload/gateway-put', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('unauthorized-payload'),
  });
  assert.equal(directForbidden.status, 403);

  // Even a signed token belonging to a non-allowed user is rejected with 403 Forbidden
  const nonAllowedToken = createGatewayPutToken(
    {
      objectKey: 'google_friend_85/2026/2026-12-07/test.jpg',
      folderName: 'google_friend_85',
      ownerId: 'sub-friend-85',
      ownerEmail: 'friend@example.com',
      expectedHash: friendHash,
      exp: Date.now() + 60_000,
    },
    { authSessionSecret: sharedOpts.authSessionSecret }
  );
  const tokenForbidden = await ctxAllow.request(`/api/upload/gateway-put?token=${encodeURIComponent(nonAllowedToken)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('unauthorized-payload'),
  });
  assert.equal(tokenForbidden.status, 403);

  // Scenario 2: Empty HOME_NODE_ALLOWED_USERS -> owner also routes strictly to S3 (fail-closed)
  const ownerEmptyToken = await signIn(ctxEmpty, { sub: 'sub-owner-85', email: 'owner@example.com', name: 'Owner' });
  const ownerEmptyPresign = await (await ctxEmpty.request('/api/upload/presign', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerEmptyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'OWNER_EMPTY.JPG', mimeType: 'image/jpeg', expectedHash: ownerHash, fileSize: 1024 }),
  })).json();
  assert.equal(ownerEmptyPresign.success, true);
  assert.equal(ownerEmptyPresign.strategy, 'direct_s3');
  assert.equal(ownerEmptyPresign.storageBackend, 's3');
});

test('86. Shared Storage Pool blocks non-admin users from joining an admin-only Home Storage Node pool with exact 403 message', async (t) => {
  let nextProfile = { sub: 'sub-admin-pool-86', email: 'adminnode@example.com', name: 'Admin Node Owner' };
  const baseOpts = {
    googleClientId: 'mock-client-86',
    googleClientSecret: 'mock-secret-86',
    authSessionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    exchangeGoogleCodeForProfile: async () => nextProfile,
    homeNodeAllowedUsers: 'adminnode@example.com',
    rateLimitEnabled: false,
  };

  const ctx = await startTestServer({ ...baseOpts, blockHomeNodePoolSharing: false });
  const ctxBlocked = await startTestServer({ ...baseOpts, blockHomeNodePoolSharing: true });
  t.after(async () => {
    await ctx.cleanup();
    await ctxBlocked.cleanup();
  });

  async function signIn(serverCtx, profile) {
    nextProfile = profile;
    const verifier = `pkce_guard_${profile.sub}_verifier_at_least_32_characters_long`;
    const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
    const startRes = await serverCtx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
      { redirect: 'manual' }
    );
    const state = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await serverCtx.request(
      `/api/auth/google/callback?code=mock_code&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    const appCode = new URL(cbRes.headers.location).searchParams.get('code');
    const exRes = await serverCtx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: appCode, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return (await exRes.json()).token;
  }

  const adminToken = await signIn(ctx, { sub: 'sub-admin-pool-86', email: 'adminnode@example.com', name: 'Admin Node Owner' });
  const regularToken = await signIn(ctx, { sub: 'sub-regular-86', email: 'regular@example.com', name: 'Regular User' });

  // 1. Admin creates an invite link
  const inviteRes = await (await ctx.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ personalCapBytes: null }),
  })).json();
  assert.equal(inviteRes.success, true);
  assert.ok(inviteRes.invite && inviteRes.invite.token);

  // 2. Regular user attempts to join -> HTTP 403 with exact error & message, user not added, invite not consumed
  const joinRes = await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: { Authorization: `Bearer ${regularToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: inviteRes.invite.token }),
  });
  assert.equal(joinRes.status, 403);
  const joinBody = await joinRes.json();
  assert.equal(joinBody.error, 'ADMIN_ONLY_STORAGE_NODE');
  assert.equal(joinBody.message, 'You cannot access admin-only storage node.');

  const ownerPool = await (await ctx.request('/api/storage-pool', {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  assert.equal(ownerPool.pool.members.length, 0);
  assert.equal(ownerPool.pool.activeInvites.length, 1);

  // 3. When BLOCK_HOME_NODE_POOL_SHARING=true, admin cannot create pool invites at all -> HTTP 403
  const blockedAdminToken = await signIn(ctxBlocked, { sub: 'sub-admin-pool-86', email: 'adminnode@example.com', name: 'Admin Node Owner' });
  const blockedInviteRes = await ctxBlocked.request('/api/storage-pool/invites', {
    method: 'POST',
    headers: { Authorization: `Bearer ${blockedAdminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ personalCapBytes: null }),
  });
  assert.equal(blockedInviteRes.status, 403);
  const blockedBody = await blockedInviteRes.json();
  assert.equal(blockedBody.error, 'ADMIN_ONLY_STORAGE_NODE');
  assert.equal(blockedBody.message, 'You cannot share an admin-only storage node pool.');
});

test('87. Home Storage Node /files/* routes (PUT/GET/Range/DELETE), X-Node-Key auth, traversal guard, and /api/health check', async (t) => {
  const { checkHomeNodeHealth, resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  resetHomeNodeHealthCache();

  const NODE_KEY = 'home-node-secret-key-87';
  const ctx = await startTestServer({
    homeNodeApiKey: NODE_KEY,
    rateLimitEnabled: false,
  });
  const ctxUnconfigured = await startTestServer({
    homeNodeApiKey: '',
    rateLimitEnabled: false,
  });

  const nodeServer = http.createServer(ctx.app);
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  t.after(async () => {
    resetHomeNodeHealthCache();
    await new Promise((r) => nodeServer.close(r));
    await ctx.cleanup();
    await ctxUnconfigured.cleanup();
  });

  // 1. checkHomeNodeHealth targets /api/health on a live photoHub instance
  const health = await checkHomeNodeHealth({ url: liveNodeUrl, apiKey: NODE_KEY }, { force: true });
  assert.equal(health.online, true);
  assert.equal(health.statusCode, 200);

  const filePath = '/files/alice/2026/2026-12-07/clip_test.mp4';
  const payload = Buffer.from('0123456789ABCDEF-HOME-NODE-VIDEO-STREAM-PAYLOAD');

  // 2. Unconfigured HOME_NODE_API_KEY returns 503
  const uncfgRes = await ctxUnconfigured.request(filePath, {
    method: 'PUT',
    headers: { 'X-Node-Key': NODE_KEY, 'Content-Type': 'video/mp4' },
    body: payload,
  });
  assert.equal(uncfgRes.status, 503);

  // 3. Missing or wrong X-Node-Key returns 401 on PUT, GET, DELETE
  assert.equal(
    (await ctx.request(filePath, { method: 'PUT', body: payload })).status,
    401
  );
  assert.equal(
    (await ctx.request(filePath, { method: 'PUT', headers: { 'X-Node-Key': 'wrong-key' }, body: payload })).status,
    401
  );
  assert.equal(
    (await ctx.request(filePath, { method: 'GET', headers: { 'X-Node-Key': 'wrong-key' } })).status,
    401
  );
  assert.equal(
    (await ctx.request(filePath, { method: 'DELETE', headers: { 'X-Node-Key': 'wrong-key' } })).status,
    401
  );

  // 4. Path traversal is rejected with 400
  const trav1 = await ctx.request('/files/..%2Fetc%2Fpasswd', {
    method: 'PUT',
    headers: { 'X-Node-Key': NODE_KEY },
    body: Buffer.from('bad'),
  });
  assert.equal(trav1.status, 400);

  const trav2 = await ctx.request('/files/alice/..%2F..%2Fsecret.txt', {
    method: 'GET',
    headers: { 'X-Node-Key': NODE_KEY },
  });
  assert.equal(trav2.status, 400);

  // 5. Valid PUT streams atomically to disk -> 201 Created with bytesWritten
  const putRes = await ctx.request(filePath, {
    method: 'PUT',
    headers: { 'X-Node-Key': NODE_KEY, 'Content-Type': 'video/mp4' },
    body: payload,
  });
  assert.equal(putRes.status, 201);
  const putBody = await putRes.json();
  assert.equal(putBody.ok, true);
  assert.equal(putBody.bytesWritten, payload.length);

  // 6. Full GET -> 200 OK with video/mp4 & Accept-Ranges: bytes
  const getFull = await ctx.request(filePath, {
    method: 'GET',
    headers: { 'X-Node-Key': NODE_KEY },
  });
  assert.equal(getFull.status, 200);
  assert.equal(getFull.headers['content-type'], 'video/mp4');
  assert.equal(getFull.headers['accept-ranges'], 'bytes');
  assert.equal(getFull.headers['content-length'], String(payload.length));
  assert.deepEqual(getFull.buffer, payload);

  // 7. Range GET (bytes=0-15) -> 206 Partial Content
  const getRange = await ctx.request(filePath, {
    method: 'GET',
    headers: { 'X-Node-Key': NODE_KEY, Range: 'bytes=0-15' },
  });
  assert.equal(getRange.status, 206);
  assert.equal(getRange.headers['content-range'], `bytes 0-15/${payload.length}`);
  assert.equal(getRange.headers['content-length'], '16');
  assert.equal(getRange.buffer.toString('utf8'), '0123456789ABCDEF');

  // 8. DELETE removes file -> 200 OK, subsequent GET -> 404, second DELETE -> 200 OK (idempotent)
  const del1 = await ctx.request(filePath, {
    method: 'DELETE',
    headers: { 'X-Node-Key': NODE_KEY },
  });
  assert.equal(del1.status, 200);
  assert.equal(
    (await ctx.request(filePath, { method: 'GET', headers: { 'X-Node-Key': NODE_KEY } })).status,
    404
  );
  const del2 = await ctx.request(filePath, {
    method: 'DELETE',
    headers: { 'X-Node-Key': NODE_KEY },
  });
  assert.equal(del2.status, 200);
});

test('88. Bug-hunt regressions: home_node preview/thumb/ZIP/share, multipart hybrid routing, gateway-put 413/quota release, and offline delete safety', async (t) => {
  const sharp = require('sharp');
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  resetHomeNodeHealthCache();

  const NODE_KEY = 'bug-hunt-node-key-88';
  const nodeCtx = await startTestServer({
    homeNodeApiKey: NODE_KEY,
    rateLimitEnabled: false,
  });
  const nodeServer = http.createServer(nodeCtx.app);
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;
  let nodeClosed = false;

  const gatewayCtx = await startTestServer({
    userKeys: 'alice_88:alice',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'alice',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    if (!nodeClosed) {
      await new Promise((r) => nodeServer.close(r));
    }
    await gatewayCtx.cleanup();
    await nodeCtx.cleanup();
  });

  const jpgBuf = await sharp({
    create: { width: 120, height: 90, channels: 3, background: { r: 217, g: 107, b: 39 } },
  })
    .jpeg({ quality: 82 })
    .toBuffer();

  // 1. Bug #5: Multipart POST /api/upload routes allowlisted user to home_node
  const boundary = '----PhotoHubBugHunt88';
  const mpBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="SUNSET_88.JPG"\r\nContent-Type: image/jpeg\r\n\r\n`),
    jpgBuf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const mpRes = await gatewayCtx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'alice_88',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body: mpBody,
  });
  assert.equal(mpRes.status, 200);
  const mpJson = await mpRes.json();
  assert.equal(mpJson.success, true);
  assert.equal(mpJson.storageBackend, 'home_node');
  const photoHash = mpJson.hash;

  // 2. Bug #2: Preview, micro-thumb (?size=thumb), ZIP download, and public share all work for home_node files
  const previewRes = await gatewayCtx.request(`/api/photo/${photoHash}/preview`, {
    headers: { 'X-API-Key': 'alice_88' },
  });
  assert.equal(previewRes.status, 200);
  assert.ok(previewRes.buffer.length > 0);

  const thumbRes = await gatewayCtx.request(`/api/photo/${photoHash}/preview?size=thumb`, {
    headers: { 'X-API-Key': 'alice_88' },
  });
  assert.equal(thumbRes.status, 200);
  assert.ok(thumbRes.buffer.length > 0);

  const zipRes = await gatewayCtx.request('/api/photos/download-zip', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_88', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [photoHash] }),
  });
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers['content-type'], 'application/zip');
  assert.equal(zipRes.buffer[0], 0x50); // 'P'
  assert.equal(zipRes.buffer[1], 0x4b); // 'K'

  const shareCreate = await (await gatewayCtx.request('/api/shares', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_88', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [photoHash], title: 'Home Node Share', allowDownload: true }),
  })).json();
  assert.equal(shareCreate.success, true);
  const shareToken = shareCreate.share.token;

  const sharePreview = await gatewayCtx.request(`/api/public/share/${shareToken}/preview/${photoHash}`);
  assert.equal(sharePreview.status, 200);
  const shareDownload = await gatewayCtx.request(`/api/public/share/${shareToken}/download/${photoHash}`);
  assert.equal(shareDownload.status, 200);
  assert.deepEqual(shareDownload.buffer, jpgBuf);

  // 3. Bug #3: Oversized gateway-put returns 413 and releases quota reservation cleanly
  const smallPayload = Buffer.from('0123456789abcdef');
  const smallSha = crypto.createHash('sha256').update(smallPayload).digest('hex');
  const presignSmall = await (await gatewayCtx.request('/api/upload/presign', {
    method: 'POST',
    headers: { 'X-API-Key': 'alice_88', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: 'SMALL_88.BIN',
      mimeType: 'application/octet-stream',
      expectedHash: smallSha,
      fileSize: smallPayload.length,
    }),
  })).json();
  assert.equal(presignSmall.strategy, 'gateway_proxy');
  const putPath = new URL(presignSmall.uploadUrl).pathname + new URL(presignSmall.uploadUrl).search;
  const oversizedRes = await gatewayCtx.request(putPath, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.concat([smallPayload, smallPayload]), // 32 bytes > 16 expectedSize
  });
  assert.equal(oversizedRes.status, 413);

  // 4. Bug #7: Offline node1 delete propagates failure and preserves SQLite index record (no silent orphan)
  nodeClosed = true;
  await new Promise((r) => nodeServer.close(r));

  const delOfflineRes = await gatewayCtx.request(`/api/photo/${photoHash}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': 'alice_88' },
  });
  assert.notEqual(delOfflineRes.status, 200);

  const listAfterOfflineDel = await (await gatewayCtx.request('/api/photos', {
    headers: { 'X-API-Key': 'alice_88' },
  })).json();
  assert.ok(
    (listAfterOfflineDel.photos || []).some((p) => p.hash === photoHash),
    'Photo index record must be preserved when home_node DELETE fails'
  );
});

test('89. Chunked uploads (/api/upload/chunked/*) route allowlisted OAuth user to home_node while non-allowlisted user lands in S3', async (t) => {
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  resetHomeNodeHealthCache();

  const NODE_KEY = 'chunked-hybrid-key-89';
  const nodeCtx = await startTestServer({
    homeNodeApiKey: NODE_KEY,
    rateLimitEnabled: false,
  });
  const nodeServer = http.createServer(nodeCtx.app);
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const s3Objects = new Map();
  const s3Server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const key = decodeURIComponent(u.pathname.replace(/^\/chunk-bucket\//, ''));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"s3-chunk-etag"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const b = s3Objects.get(key);
      if (!b) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(b.length), ETag: '"s3-chunk-etag"' });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end();
  });
  await new Promise((r) => s3Server.listen(0, '127.0.0.1', r));
  const s3Url = `http://127.0.0.1:${s3Server.address().port}`;

  let nextProfile = { sub: 'sub-owner-89', email: 'mingchungood1234@gmail.com', name: 'Owner' };
  const gwCtx = await startTestServer({
    googleClientId: 'mock-client-89',
    googleClientSecret: 'mock-secret-89',
    authSessionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    exchangeGoogleCodeForProfile: async () => nextProfile,
    storageBackend: 's3',
    storageMode: 'hybrid',
    directNodeMedia: false,
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: true,
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchungood1234@gmail.com',
    s3Endpoint: s3Url,
    s3Region: 'us-east-1',
    s3Bucket: 'chunk-bucket',
    s3AccessKeyId: 'AKIACHUNK89',
    s3SecretAccessKey: 'SECRETCHUNK89',
    s3ForcePathStyle: true,
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    await gwCtx.cleanup();
    await new Promise((r) => nodeServer.close(r));
    await new Promise((r) => s3Server.close(r));
    await nodeCtx.cleanup();
  });

  async function signIn(profile) {
    nextProfile = profile;
    const verifier = `pkce_chunk_${profile.sub}_verifier_at_least_32_characters_long`;
    const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
    const startRes = await gwCtx.request(
      `/api/auth/google/start?code_challenge=${encodeURIComponent(challenge)}&redirect_uri=${encodeURIComponent('photohub://auth/callback')}`,
      { redirect: 'manual' }
    );
    const state = new URL(startRes.headers.location).searchParams.get('state');
    const cbRes = await gwCtx.request(
      `/api/auth/google/callback?code=mock_code&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    const appCode = new URL(cbRes.headers.location).searchParams.get('code');
    const exRes = await gwCtx.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: appCode, codeVerifier: verifier }),
    });
    assert.equal(exRes.status, 200);
    return (await exRes.json()).token;
  }

  async function runChunkedUpload(token, fileName, payload) {
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const initRes = await (await gwCtx.request('/api/upload/chunked/init', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName,
        mimeType: 'video/mp4',
        fileSize: payload.length,
        expectedHash: sha,
      }),
    })).json();
    assert.equal(initRes.success, true);

    const partRes = await gwCtx.request(`/api/upload/chunked/${encodeURIComponent(initRes.uploadId)}/part/0`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(partRes.status, 200);

    const completeRes = await (await gwCtx.request(`/api/upload/chunked/${encodeURIComponent(initRes.uploadId)}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHash: sha, strictChecksum: true }),
    })).json();
    return completeRes;
  }

  const ownerToken = await signIn({ sub: 'sub-owner-89', email: 'mingchungood1234@gmail.com', name: 'Owner' });
  const friendToken = await signIn({ sub: 'sub-friend-89', email: 'friend89@example.com', name: 'Friend' });

  // 0. Allowlisted owner calling /api/upload/multipart/init gets HTTP 501 so mobile clients fall back cleanly to /api/upload/chunked/*
  const ownerBuf = Buffer.from('OWNER-CHUNKED-4K-VIDEO-PAYLOAD-89');
  const ownerSha = crypto.createHash('sha256').update(ownerBuf).digest('hex');
  const mpInitRes = await gwCtx.request('/api/upload/multipart/init', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hash: ownerSha,
      filename: 'OWNER_4K.MP4',
      mimeType: 'video/mp4',
      sizeBytes: ownerBuf.length,
    }),
  });
  assert.equal(mpInitRes.status, 501);
  const mpInitBody = await mpInitRes.json();
  assert.equal(mpInitBody.storageBackend, 'home_node');

  // 1. Allowlisted owner chunked upload lands on home_node (and NOT in S3)
  const ownerComplete = await runChunkedUpload(ownerToken, 'OWNER_4K.MP4', ownerBuf);
  assert.equal(ownerComplete.success, true);
  assert.equal(ownerComplete.storageBackend, 'home_node');
  assert.equal(s3Objects.size, 0);

  // 2. Non-allowlisted friend chunked upload lands strictly in S3
  const friendBuf = Buffer.from('FRIEND-CHUNKED-4K-VIDEO-PAYLOAD-89');
  const friendComplete = await runChunkedUpload(friendToken, 'FRIEND_4K.MP4', friendBuf);
  assert.equal(friendComplete.success, true);
  assert.equal(friendComplete.storageType, 's3');
  assert.equal(s3Objects.size, 1);
});

test('90. Home node canonical path normalization (no double prefix), 404 self-healing, and SQLite reconciliation CLI', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { normalizeHomeNodePath, resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  const { reconcileSqliteFile } = require('../scripts/reconcile-home-node');
  resetHomeNodeHealthCache();

  // 1. Unit assertions for normalizeHomeNodePath
  assert.equal(normalizeHomeNodePath('mingchun', 'mingchun/2026/2026-12-07/a.jpg'), 'mingchun/2026/2026-12-07/a.jpg');
  assert.equal(normalizeHomeNodePath('mingchun', 'mingchun/mingchun/2026/2026-12-07/a.jpg'), 'mingchun/2026/2026-12-07/a.jpg');
  assert.equal(normalizeHomeNodePath('mingchun', '/2026//2026-12-07/a.jpg'), 'mingchun/2026/2026-12-07/a.jpg');

  const NODE_KEY = 'reconcile-node-key-90';
  const putPathsSeen = [];
  const nodeCtx = await startTestServer({
    homeNodeApiKey: NODE_KEY,
    rateLimitEnabled: false,
  });
  const nodeServer = http.createServer((req, res) => {
    if (req.method === 'PUT' && req.url.startsWith('/files/')) {
      putPathsSeen.push(decodeURIComponent(req.url.slice('/files/'.length)));
    }
    return nodeCtx.app(req, res);
  });
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const gwCtx = await startTestServer({
    userKeys: 'mc_key_90:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  let gwApp2 = null;
  let gwServer2 = null;
  t.after(async () => {
    resetHomeNodeHealthCache();
    if (gwApp2 && typeof gwApp2.locals.flushAllIndexes === 'function') {
      await gwApp2.locals.flushAllIndexes({ close: true });
    }
    if (gwServer2) {
      if (typeof gwServer2.closeAllConnections === 'function') gwServer2.closeAllConnections();
      await new Promise((r) => gwServer2.close(r));
    }
    if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
    await gwCtx.cleanup();
    await nodeCtx.cleanup();
  });

  // 2. Upload file to home_node -> PUT path must have single `mingchun/` prefix (never `mingchun/mingchun/`)
  const payload = Buffer.from('CANONICAL-PATH-TEST-IMAGE-90');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const upRes = await (await gwCtx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'mc_key_90',
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'CANONICAL_90.JPG',
      'X-File-Sha256': sha,
    },
    body: payload,
  })).json();
  assert.equal(upRes.success, true);
  assert.equal(upRes.storageBackend, 'home_node');
  assert.equal(putPathsSeen.length, 1);
  assert.ok(putPathsSeen[0].startsWith('mingchun/'), `Expected single mingchun/ prefix, got ${putPathsSeen[0]}`);
  assert.ok(!putPathsSeen[0].startsWith('mingchun/mingchun/'), `Double prefix detected: ${putPathsSeen[0]}`);

  // 3. Original fetch streams cleanly without double-prefixing
  const dlRes = await gwCtx.request(`/api/photos/${sha}/original`, {
    headers: { 'X-API-Key': 'mc_key_90' },
  });
  assert.equal(dlRes.status, 200);
  assert.deepEqual(dlRes.buffer, payload);

  // 4. Legacy SQLite row marked `s3` with `node_path = null` reconciled by scripts/reconcile-home-node.js
  const dbPath = path.join(gwCtx.dataDir, 'hash-index-mingchun.sqlite');
  const db = new DatabaseSync(dbPath);
  const existingRow = db.prepare('SELECT payload FROM hash_records WHERE hash = ?').get(sha);
  const legacyPayload = JSON.parse(existingRow.payload);
  legacyPayload.storageType = 's3';
  legacyPayload.storageBackend = 's3';
  delete legacyPayload.nodePath;
  // Simulate legacy relativePath without userFolder prefix
  legacyPayload.relativePath = putPathsSeen[0].replace(/^mingchun\//, '');
  db.prepare(`UPDATE hash_records SET storage_backend = 's3', node_path = NULL, payload = ? WHERE hash = ?`).run(
    JSON.stringify(legacyPayload),
    sha
  );
  db.close();

  // Dry-run reports 1 match without modifying DB
  const drySummary = await reconcileSqliteFile({
    dbPath,
    userFolder: 'mingchun',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    apply: false,
  });
  assert.equal(drySummary.matched_home_node, 1);
  assert.equal(drySummary.updated, 1);
  assert.equal(drySummary.backupPath, null);

  // Apply creates backup and updates storage_backend='home_node', node_path, and payload.storageBackend
  const applySummary = await reconcileSqliteFile({
    dbPath,
    userFolder: 'mingchun',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    apply: true,
  });
  assert.equal(applySummary.matched_home_node, 1);
  assert.equal(applySummary.updated, 1);
  assert.ok(applySummary.backupPath);
  await fsp.access(applySummary.backupPath);

  const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
  const healed = verifyDb.prepare('SELECT storage_backend, node_path, payload FROM hash_records WHERE hash = ?').get(sha);
  verifyDb.close();
  assert.equal(healed.storage_backend, 'home_node');
  assert.equal(healed.node_path, putPathsSeen[0]);
  assert.equal(JSON.parse(healed.payload).storageBackend, 'home_node');
});

test('91. GET /api/photo/:hash?download=1 streams home_node original with attachment header and self-heals legacy s3 rows', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  resetHomeNodeHealthCache();

  const webJs = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8');
  assert.ok(!webJs.includes('?download=1&proxy=1'), 'Web Download Original must not append proxy=1');

  const NODE_KEY = 'download-fallback-key-91';
  const nodeCtx = await startTestServer({
    homeNodeApiKey: NODE_KEY,
    rateLimitEnabled: false,
  });
  const nodeServer = http.createServer(nodeCtx.app);
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const gwCtx = await startTestServer({
    userKeys: 'mc_91:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  let gwApp2 = null;
  let gwServer2 = null;
  t.after(async () => {
    resetHomeNodeHealthCache();
    if (gwApp2 && typeof gwApp2.locals.flushAllIndexes === 'function') {
      await gwApp2.locals.flushAllIndexes({ close: true });
    }
    if (gwServer2) {
      if (typeof gwServer2.closeAllConnections === 'function') gwServer2.closeAllConnections();
      await new Promise((r) => gwServer2.close(r));
    }
    if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
    await gwCtx.cleanup();
    await nodeCtx.cleanup();
  });

  const payload = Buffer.from('FULL-ORIGINAL-MEDIA-PAYLOAD-91');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');

  const upRes = await (await gwCtx.request('/api/upload', {
    method: 'POST',
    headers: {
      'X-API-Key': 'mc_91',
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'ORIG_91.JPG',
      'X-File-Sha256': sha,
    },
    body: payload,
  })).json();
  assert.equal(upRes.success, true);
  assert.equal(upRes.storageBackend, 'home_node');

  // 1. Direct GET /api/photo/:hash?download=1 streams full original with Content-Disposition: attachment
  const dl1 = await gwCtx.request(`/api/photo/${sha}?download=1`, {
    headers: { 'X-API-Key': 'mc_91' },
  });
  assert.equal(dl1.status, 200);
  assert.ok(String(dl1.headers['content-disposition'] || '').startsWith('attachment;'));
  assert.deepEqual(dl1.buffer, payload);

  // 2. Simulate legacy SQLite record marked `s3` with `node_path = null` & relativePath without userFolder prefix
  const dbPath = path.join(gwCtx.dataDir, 'hash-index-mingchun.sqlite');
  const db = new DatabaseSync(dbPath);
  const row = db.prepare('SELECT node_path, payload FROM hash_records WHERE hash = ?').get(sha);
  const expectedNodePath = row.node_path || upRes.nodePath || upRes.relativePath;
  assert.ok(expectedNodePath, 'Uploaded home_node record must have a node_path');
  const legacy = JSON.parse(row.payload);
  legacy.storageType = 's3';
  legacy.storageBackend = 's3';
  delete legacy.nodePath;
  legacy.relativePath = String(expectedNodePath).replace(/^mingchun\//, '');
  db.prepare(`UPDATE hash_records SET storage_backend = 's3', node_path = NULL, payload = ? WHERE hash = ?`).run(
    JSON.stringify(legacy),
    sha
  );
  db.close();

  // Re-open fresh app instance pointing at same dataDir so HashIndex loads the legacy 's3' row from SQLite
  gwApp2 = await createApp({
    dataDir: gwCtx.dataDir,
    storageDir: gwCtx.storageDir,
    userKeys: 'mc_91:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });
  gwServer2 = http.createServer(gwApp2);
  await new Promise((r) => gwServer2.listen(0, '127.0.0.1', r));
  const gwUrl2 = `http://127.0.0.1:${gwServer2.address().port}`;

  const dl2Resp = await fetch(`${gwUrl2}/api/photo/${sha}?download=1`, {
    headers: { 'X-API-Key': 'mc_91' },
  });
  assert.equal(dl2Resp.status, 200);
  assert.ok(String(dl2Resp.headers.get('content-disposition') || '').startsWith('attachment;'));
  const dl2Buf = Buffer.from(await dl2Resp.arrayBuffer());
  assert.deepEqual(dl2Buf, payload);

  // Verify SQLite row was self-healed to storage_backend = 'home_node' and node_path populated
  const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
  const healed = verifyDb.prepare('SELECT storage_backend, node_path FROM hash_records WHERE hash = ?').get(sha);
  verifyDb.close();
  assert.equal(healed.storage_backend, 'home_node');
  assert.equal(healed.node_path, expectedNodePath);
});

test('92. Web gallery boot resilience: fetchWithRetry, SW /api bypass & safe offline fallback, and CORS on API errors', async (t) => {
  const webJs = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'app.js'), 'utf8');
  assert.ok(webJs.includes('async function fetchWithRetry('), 'app.js must define fetchWithRetry');
  assert.ok(webJs.includes('[300, 800, 1500]'), 'fetchWithRetry must use 300/800/1500ms retry backoff');
  assert.ok(webJs.includes('new Set([502, 503, 504])'), 'fetchWithRetry must retry transient 502/503/504 responses');
  assert.ok(webJs.includes("fetchWithRetry('/api/auth/config')"), 'boot must use fetchWithRetry for /api/auth/config');

  const swJs = await fsp.readFile(path.resolve(__dirname, '..', 'src', 'views', 'web', 'sw.js'), 'utf8');
  assert.ok(swJs.includes("url.pathname.startsWith('/api/')"), 'sw.js must bypass /api/* requests');
  assert.ok(
    !swJs.includes("caches.match('/') || caches.match('/gallery')"),
    'sw.js must not short-circuit Promises with || on navigation fallback'
  );
  assert.ok(swJs.includes('new Response('), 'sw.js navigation offline fallback must return a valid Response');

  const ctx = await startTestServer({
    publicUrl: 'https://api.example.com',
    publicWebUrl: 'https://page.example.com',
    userKeys: 'cors_key_92:alice',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  // 401 API error response must still carry CORS headers for allowed web origin
  const unauthErr = await ctx.request('/api/photos', {
    headers: { Origin: 'https://page.example.com' },
  });
  assert.equal(unauthErr.status, 401);
  assert.equal(unauthErr.headers['access-control-allow-origin'], 'https://page.example.com');
  assert.equal(unauthErr.headers['vary'], 'Origin');

  // 404 API error response must still carry CORS headers
  const notFoundErr = await ctx.request('/api/photo/deadbeef00000000000000000000000000000000000000000000000000000000', {
    headers: {
      Origin: 'https://page.example.com',
      'X-API-Key': 'cors_key_92',
    },
  });
  assert.equal(notFoundErr.status, 404);
  assert.equal(notFoundErr.headers['access-control-allow-origin'], 'https://page.example.com');

  // GET /api/storage succeeds rapidly with expected fields
  const storageRes = await ctx.request('/api/storage', {
    headers: {
      Origin: 'https://page.example.com',
      'X-API-Key': 'cors_key_92',
    },
  });
  assert.equal(storageRes.status, 200);
  assert.equal(storageRes.headers['access-control-allow-origin'], 'https://page.example.com');
  const storageBody = await storageRes.json();
  assert.equal(storageBody.success, true);
  assert.equal(typeof storageBody.usedBytes, 'number');
});

test('93. Newly uploaded photo immediately appears in GET /api/photos with Cache-Control: no-store and fresh ETag (no restart)', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'ios_user_93:iosuser',
    requireAuth: true,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { 'X-API-Key': 'ios_user_93' };

  // 1. Initial GET /api/photos returns empty list with Cache-Control: no-store and an ETag
  const listBefore = await ctx.request('/api/photos', { headers });
  assert.equal(listBefore.status, 200);
  assert.equal(listBefore.headers['cache-control'], 'no-store');
  const etagBefore = listBefore.headers['etag'];
  assert.ok(etagBefore, 'GET /api/photos must emit an ETag');
  const bodyBefore = await listBefore.json();
  assert.equal(bodyBefore.photos.length, 0);

  // 2. Upload a new photo via raw binary upload (iOS direct path)
  const payload = Buffer.from('IOS-NEW-PHOTO-93-BYTES');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'IMG_9301.JPG',
      'X-File-Sha256': sha,
      'X-Photo-Date': '2026-12-19',
    },
    body: payload,
  });
  assert.equal(upRes.status, 200);
  const upJson = await upRes.json();
  assert.equal(upJson.success, true);

  // 3. Immediately query GET /api/photos (even passing the stale pre-upload ETag) WITHOUT ?sync=1 or restart
  const listAfter = await ctx.request('/api/photos', {
    headers: {
      ...headers,
      'If-None-Match': etagBefore,
    },
  });
  assert.equal(listAfter.status, 200, 'Stale ETag must NOT return 304 after upload');
  assert.equal(listAfter.headers['cache-control'], 'no-store');
  assert.notEqual(listAfter.headers['etag'], etagBefore);
  const bodyAfter = await listAfter.json();
  assert.equal(bodyAfter.photos.length, 1);
  assert.equal(bodyAfter.photos[0].hash, sha);
  assert.equal(bodyAfter.photos[0].originalName, 'IMG_9301.JPG');
});

test('94. Device-Proxy Mirror: PUT/GET /api/photo/:hash/device-proxy, ?generate=1, 503 HOME_NODE_OFFLINE fail-closed, and backfill CLI', async (t) => {
  const sharp = require('sharp');
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  const { backfillDeviceProxiesForDb } = require('../scripts/backfill-device-proxies');
  resetHomeNodeHealthCache();

  const NODE_KEY = 'dev-proxy-key-94';
  let nodeOnline = true;
  const putPaths = [];
  const deletedPaths = [];
  const nodeCtx = await startTestServer({
    homeNodeApiKey: NODE_KEY,
    rateLimitEnabled: false,
  });
  const nodeServer = http.createServer((req, res) => {
    if (!nodeOnline) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'node offline' }));
      return;
    }
    if (req.method === 'PUT' && req.url && req.url.startsWith('/files/')) {
      putPaths.push(decodeURIComponent(req.url.slice('/files/'.length)));
    }
    if (req.method === 'DELETE' && req.url && req.url.startsWith('/files/')) {
      deletedPaths.push(decodeURIComponent(req.url.slice('/files/'.length)));
    }
    return nodeCtx.app(req, res);
  });
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const gwCtx = await startTestServer({
    userKeys: 'mc_94:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
    await gwCtx.cleanup();
    await nodeCtx.cleanup();
  });

  const headers = { 'X-API-Key': 'mc_94' };
  const origJpg = await sharp({
    create: { width: 2400, height: 1600, channels: 3, background: { r: 220, g: 130, b: 60 } },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
  const origSha = crypto.createHash('sha256').update(origJpg).digest('hex');

  // 1. Upload original to home_node
  const up1 = await gwCtx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'VACATION_94.JPG',
      'X-File-Sha256': origSha,
    },
    body: origJpg,
  });
  assert.equal(up1.status, 200);

  // 2. Without device proxy and without ?generate=1 -> 404 DEVICE_PROXY_MISSING
  const missRes = await gwCtx.request(`/api/photo/${origSha}/device-proxy`, { headers });
  assert.equal(missRes.status, 404);
  assert.equal((await missRes.json()).code, 'DEVICE_PROXY_MISSING');

  // 3. Client PUT /api/photo/:hash/device-proxy writes cleanly under mingchun/.device-proxies/<h[0:2]>/<h>.jpg
  const clientProxyJpg = await sharp({
    create: { width: 1280, height: 853, channels: 3, background: { r: 220, g: 130, b: 60 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  const putProxyRes = await gwCtx.request(`/api/photo/${origSha}/device-proxy`, {
    method: 'PUT',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'VACATION_94_PROXY.JPG',
    },
    body: clientProxyJpg,
  });
  assert.equal(putProxyRes.status, 200);
  const putProxyJson = await putProxyRes.json();
  assert.equal(putProxyJson.hasDeviceProxy, true);
  assert.equal(putProxyJson.deviceProxySize, clientProxyJpg.length);
  assert.equal(putProxyJson.deviceProxyMime, 'image/jpeg');
  const expectedRel = `mingchun/.device-proxies/${origSha.slice(0, 2)}/${origSha}.jpg`;
  assert.equal(putProxyJson.deviceProxyPath, expectedRel);
  assert.ok(!putProxyJson.deviceProxyPath.includes('localless/'));
  assert.ok(!putProxyJson.deviceProxyPath.startsWith('mingchun/mingchun/'));
  assert.ok(putPaths.includes(expectedRel), `Expected home_node PUT at ${expectedRel}`);

  // 4. GET /api/photos exposes hasDeviceProxy, deviceProxySize, deviceProxyMime
  const listJson = await (await gwCtx.request('/api/photos', { headers })).json();
  assert.equal(listJson.photos.length, 1);
  assert.equal(listJson.photos[0].hasDeviceProxy, true);
  assert.equal(listJson.photos[0].deviceProxySize, clientProxyJpg.length);
  assert.equal(listJson.photos[0].deviceProxyMime, 'image/jpeg');

  // 5. GET /api/photo/:hash/device-proxy streams exact mirror bytes (NOT thumb-cache)
  const getProxyRes = await gwCtx.request(`/api/photo/${origSha}/device-proxy`, { headers });
  assert.equal(getProxyRes.status, 200);
  assert.equal(getProxyRes.headers['cache-control'], 'private, max-age=3600');
  assert.deepEqual(getProxyRes.buffer, clientProxyJpg);

  // 6. Upload a second original WITHOUT client proxy and test ?generate=1 on-demand generation
  const origJpg2 = await sharp({
    create: { width: 2600, height: 1800, channels: 3, background: { r: 60, g: 160, b: 220 } },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
  const origSha2 = crypto.createHash('sha256').update(origJpg2).digest('hex');
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'GEN_94.JPG', 'X-File-Sha256': origSha2 },
        body: origJpg2,
      })
    ).status,
    200
  );
  const genRes = await gwCtx.request(`/api/photo/${origSha2}/device-proxy?generate=1`, { headers });
  assert.equal(genRes.status, 200);
  assert.equal(genRes.headers['content-type'], 'image/jpeg');
  assert.ok(genRes.buffer.length > 0);
  const genMeta = await sharp(genRes.buffer).metadata();
  assert.ok(Math.max(genMeta.width, genMeta.height) <= 2048, 'Generated device proxy must be <= 2048px long edge');
  assert.ok(putPaths.includes(`mingchun/.device-proxies/${origSha2.slice(0, 2)}/${origSha2}.jpg`));

  // 7. Upload a third original and backfill it via scripts/backfill-device-proxies.js
  const origJpg3 = await sharp({
    create: { width: 2200, height: 1400, channels: 3, background: { r: 100, g: 200, b: 120 } },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  const origSha3 = crypto.createHash('sha256').update(origJpg3).digest('hex');
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'BACKFILL_94.JPG', 'X-File-Sha256': origSha3 },
        body: origJpg3,
      })
    ).status,
    200
  );
  const dbPath = path.join(gwCtx.dataDir, 'hash-index-mingchun.sqlite');
  const dryRun = await backfillDeviceProxiesForDb({
    dbPath,
    userFolder: 'mingchun',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    apply: false,
  });
  assert.equal(dryRun.alreadyMirrored, 2);
  assert.equal(dryRun.queued, 1);

  const applyRun = await backfillDeviceProxiesForDb({
    dbPath,
    userFolder: 'mingchun',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    apply: true,
    concurrency: 1,
  });
  assert.equal(applyRun.generated, 1);
  assert.equal(applyRun.failed, 0);
  assert.ok(applyRun.backupPath);
  assert.ok(putPaths.includes(`mingchun/.device-proxies/${origSha3.slice(0, 2)}/${origSha3}.jpg`));

  // 8. When node1 goes offline and HYBRID_FALLBACK_TO_S3=false -> 503 HOME_NODE_OFFLINE (fail-closed)
  nodeOnline = false;
  resetHomeNodeHealthCache();
  const offlinePut = await gwCtx.request(`/api/photo/${origSha}/device-proxy`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'image/jpeg' },
    body: clientProxyJpg,
  });
  assert.equal(offlinePut.status, 503);
  assert.equal((await offlinePut.json()).code, 'HOME_NODE_OFFLINE');

  const offlineGet = await gwCtx.request(`/api/photo/${origSha}/device-proxy`, { headers });
  assert.equal(offlineGet.status, 503);
  assert.equal((await offlineGet.json()).code, 'HOME_NODE_OFFLINE');

  // Re-online node1 so permanent delete can remove original + device-proxy mirror cleanly
  nodeOnline = true;
  resetHomeNodeHealthCache();
  const delRes = await gwCtx.request(`/api/photo/${origSha}`, { method: 'DELETE', headers });
  assert.equal(delRes.status, 200);
  assert.ok(deletedPaths.includes(expectedRel), 'Permanent delete must remove device-proxy mirror on node1');
});

test('95. Live Photo pairing (either upload order), paired_video hidden from /api/photos, and cascading trash/restore/delete', async (t) => {
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  resetHomeNodeHealthCache();

  const NODE_KEY = 'live-photo-key-95';
  const deletedPaths = [];
  const nodeCtx = await startTestServer({ homeNodeApiKey: NODE_KEY, rateLimitEnabled: false });
  const nodeServer = http.createServer((req, res) => {
    if (req.method === 'DELETE' && req.url && req.url.startsWith('/files/')) {
      deletedPaths.push(decodeURIComponent(req.url.slice('/files/'.length)));
    }
    return nodeCtx.app(req, res);
  });
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const gwCtx = await startTestServer({
    userKeys: 'mc_95:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
    await gwCtx.cleanup();
    await nodeCtx.cleanup();
  });

  const headers = { 'X-API-Key': 'mc_95' };

  // Pair A: Upload primary still FIRST, then paired_video SECOND
  const stillA = Buffer.from('LIVE-STILL-A-BYTES');
  const stillASha = crypto.createHash('sha256').update(stillA).digest('hex');
  const movA = Buffer.from('LIVE-MOV-A-BYTES');
  const movASha = crypto.createHash('sha256').update(movA).digest('hex');

  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'image/heic',
          'X-File-Name': 'IMG_LIVE_A.HEIC',
          'X-File-Sha256': stillASha,
          'X-Live-Group-Id': 'LIVE-GROUP-A',
          'X-Asset-Role': 'primary',
        },
        body: stillA,
      })
    ).status,
    200
  );
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'video/quicktime',
          'X-File-Name': 'IMG_LIVE_A.MOV',
          'X-File-Sha256': movASha,
          'X-Live-Group-Id': 'LIVE-GROUP-A',
          'X-Asset-Role': 'paired_video',
        },
        body: movA,
      })
    ).status,
    200
  );

  // Pair B: Upload paired_video FIRST, then primary still SECOND (reverse order!)
  const stillB = Buffer.from('LIVE-STILL-B-BYTES');
  const stillBSha = crypto.createHash('sha256').update(stillB).digest('hex');
  const movB = Buffer.from('LIVE-MOV-B-BYTES');
  const movBSha = crypto.createHash('sha256').update(movB).digest('hex');

  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'video/quicktime',
          'X-File-Name': 'IMG_LIVE_B.MOV',
          'X-File-Sha256': movBSha,
          'X-Live-Group-Id': 'LIVE-GROUP-B',
          'X-Asset-Role': 'paired_video',
        },
        body: movB,
      })
    ).status,
    200
  );
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'image/heic',
          'X-File-Name': 'IMG_LIVE_B.HEIC',
          'X-File-Sha256': stillBSha,
          'X-Live-Group-Id': 'LIVE-GROUP-B',
          'X-Asset-Role': 'primary',
        },
        body: stillB,
      })
    ).status,
    200
  );

  // Upload a device proxy for Pair A so we can verify permanent delete cascades to it too
  const proxyABytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  assert.equal(
    (
      await gwCtx.request(`/api/photo/${stillASha}/device-proxy`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'image/jpeg' },
        body: proxyABytes,
      })
    ).status,
    200
  );

  // GET /api/photos must show ONLY the 2 primary stills (paired_video hidden) and both linked as Live Photos
  const list = await (await gwCtx.request('/api/photos', { headers })).json();
  assert.equal(list.photos.length, 2);
  const itemA = list.photos.find((p) => p.hash === stillASha);
  const itemB = list.photos.find((p) => p.hash === stillBSha);
  assert.ok(itemA && itemA.isLivePhoto === true && itemA.pairedVideoHash === movASha);
  assert.ok(itemB && itemB.isLivePhoto === true && itemB.pairedVideoHash === movBSha);
  assert.equal(list.photos.some((p) => p.hash === movASha || p.hash === movBSha), false);

  // Trash primary A -> cascades to paired_video A
  const trashRes = await (
    await gwCtx.request('/api/photos/trash', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: [stillASha] }),
    })
  ).json();
  assert.equal(trashRes.success, true);
  assert.ok(trashRes.trashed.includes(stillASha));
  assert.ok(trashRes.trashed.includes(movASha));

  // Restore primary A -> cascades to paired_video A
  const restoreRes = await (
    await gwCtx.request('/api/photos/trash/restore', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: [stillASha] }),
    })
  ).json();
  assert.equal(restoreRes.success, true);
  assert.ok(restoreRes.restored.includes(stillASha));
  assert.ok(restoreRes.restored.includes(movASha));

  // Permanent delete primary A -> cascades to paired_video A + device-proxy mirror A
  const delRes = await (await gwCtx.request(`/api/photo/${stillASha}`, { method: 'DELETE', headers })).json();
  assert.equal(delRes.success, true);
  assert.ok(delRes.deleted.includes(stillASha));
  assert.ok(delRes.deleted.includes(movASha));
  assert.ok(
    deletedPaths.includes(`mingchun/.device-proxies/${stillASha.slice(0, 2)}/${stillASha}.jpg`),
    'Permanent delete of Live Photo must also remove its device-proxy mirror'
  );
  // Only Pair B remains
  const afterDelList = await (await gwCtx.request('/api/photos', { headers })).json();
  assert.equal(afterDelList.photos.length, 1);
  assert.equal(afterDelList.photos[0].hash, stillBSha);
});

test('96. Tier 1 Motion Handling: XMP scanner, static-only proxy guards, paired_video rejection, and MP4/XMP stripping', async (t) => {
  const sharp = require('sharp');
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  const { detectMotionPhotoFromBuffer } = require('../src/services/motionPhotoService');
  resetHomeNodeHealthCache();

  // 1. Unit-test XMP + EOF box verifier directly: v1, v2, stale XMP, and normal JPEG
  const sampleMp4Box = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
    0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
  ]);
  const v1Buf = Buffer.concat([
    Buffer.from(
      `\xff\xd8\xff\xe1\x00\x80http://ns.adobe.com/xap/1.0/\0<rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${sampleMp4Box.length}"/>\xff\xd9`,
      'latin1'
    ),
    sampleMp4Box,
  ]);
  const v1Res = detectMotionPhotoFromBuffer(v1Buf);
  assert.equal(v1Res.isMotionPhoto, true);
  assert.equal(v1Res.motionPhotoFormat, 'gcamera_microvideo');

  const v2Buf = Buffer.concat([
    Buffer.from(
      `\xff\xd8\xff\xe1\x00\x90http://ns.adobe.com/xap/1.0/\0<rdf:Description Camera:MotionPhoto="1" Item:Semantic="MotionPhoto" Item:Length="${sampleMp4Box.length}"/>\xff\xd9`,
      'latin1'
    ),
    sampleMp4Box,
  ]);
  const v2Res = detectMotionPhotoFromBuffer(v2Buf);
  assert.equal(v2Res.isMotionPhoto, true);
  assert.equal(v2Res.motionPhotoFormat, 'motion_photo_xmp');

  const normalJpg = await sharp({
    create: { width: 1200, height: 800, channels: 3, background: { r: 80, g: 140, b: 200 } },
  })
    .jpeg({ quality: 88 })
    .toBuffer();
  const normalRes = detectMotionPhotoFromBuffer(normalJpg);
  assert.equal(normalRes.isMotionPhoto, false);
  assert.equal(normalRes.motionPhotoFormat, null);

  // Build a realistic Android Motion Photo JPEG: valid JPEG + APP1 XMP Camera:MotionPhoto="1" + Item:Length + trailing MP4 bytes after EOI
  const trailingMp4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x6d, 0x70, 0x34, 0x32, 0x4d, 0x4f, 0x56, 0x49,
    0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65,
  ]);
  const xmpPayload = Buffer.from(
    `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:RDF><rdf:Description Camera:MotionPhoto="1" Item:Semantic="MotionPhoto" Item:Length="${trailingMp4.length}"/></rdf:RDF></x:xmpmeta>`,
    'latin1'
  );
  const app1Header = Buffer.alloc(4);
  app1Header[0] = 0xff;
  app1Header[1] = 0xe1;
  app1Header.writeUInt16BE(xmpPayload.length + 2, 2);
  const motionPhotoBytes = Buffer.concat([
    normalJpg.subarray(0, 2),
    app1Header,
    xmpPayload,
    normalJpg.subarray(2),
    trailingMp4,
  ]);
  const motionSha = crypto.createHash('sha256').update(motionPhotoBytes).digest('hex');

  const NODE_KEY = 'tier1-motion-key-96';
  const nodeCtx = await startTestServer({ homeNodeApiKey: NODE_KEY, rateLimitEnabled: false });
  const nodeServer = http.createServer(nodeCtx.app);
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const gwCtx = await startTestServer({
    userKeys: 'mc_96:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
    await gwCtx.cleanup();
    await nodeCtx.cleanup();
  });

  const headers = { 'X-API-Key': 'mc_96' };

  // 2. Upload Motion Photo without explicit client header -> backend XMP scanner auto-detects isMotionPhoto: true
  const upMotion = await gwCtx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'PXL_MOTION_96.MP.jpg',
      'X-File-Sha256': motionSha,
    },
    body: motionPhotoBytes,
  });
  assert.equal(upMotion.status, 200);

  // 3. Upload a Live Photo pair (primary + paired_video)
  const liveStillSha = crypto.createHash('sha256').update(normalJpg).digest('hex');
  const liveMovBytes = Buffer.from('LIVE-MOV-96-CONTENT');
  const liveMovSha = crypto.createHash('sha256').update(liveMovBytes).digest('hex');
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'image/jpeg',
          'X-File-Name': 'IMG_LIVE_96.JPG',
          'X-File-Sha256': liveStillSha,
          'X-Live-Group-Id': 'GROUP-96',
          'X-Asset-Role': 'primary',
        },
        body: normalJpg,
      })
    ).status,
    200
  );
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'video/quicktime',
          'X-File-Name': 'IMG_LIVE_96.MOV',
          'X-File-Sha256': liveMovSha,
          'X-Live-Group-Id': 'GROUP-96',
          'X-Asset-Role': 'paired_video',
        },
        body: liveMovBytes,
      })
    ).status,
    200
  );

  // 4. GET /api/photos exposes isMotionPhoto: true and isLivePhoto: true (and hides paired_video)
  const listJson = await (await gwCtx.request('/api/photos', { headers })).json();
  assert.equal(listJson.photos.length, 2);
  const motionItem = listJson.photos.find((p) => p.hash === motionSha);
  const liveItem = listJson.photos.find((p) => p.hash === liveStillSha);
  assert.equal(motionItem.isMotionPhoto, true);
  assert.equal(motionItem.motionPhotoFormat, 'motion_photo_xmp');
  assert.equal(liveItem.isLivePhoto, true);
  assert.equal(liveItem.pairedVideoHash, liveMovSha);

  // 5. PUT /api/photo/:hash/device-proxy rejects paired_video with 400 PAIRED_VIDEO_PROXY_NOT_ALLOWED
  const rejPaired = await gwCtx.request(`/api/photo/${liveMovSha}/device-proxy`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'video/mp4' },
    body: Buffer.from('fake-mp4-proxy'),
  });
  assert.equal(rejPaired.status, 400);
  assert.equal((await rejPaired.json()).code, 'PAIRED_VIDEO_PROXY_NOT_ALLOWED');

  // 6. PUT /api/photo/:hash/device-proxy rejects video/* MIME on isLivePhoto & isMotionPhoto records
  const rejLiveVid = await gwCtx.request(`/api/photo/${liveStillSha}/device-proxy`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'video/mp4' },
    body: Buffer.from('fake-mp4-proxy'),
  });
  assert.equal(rejLiveVid.status, 400);
  assert.equal((await rejLiveVid.json()).code, 'STATIC_PROXY_REQUIRED_FOR_MOTION');

  const rejMotionVid = await gwCtx.request(`/api/photo/${motionSha}/device-proxy`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'video/mp4' },
    body: Buffer.from('fake-mp4-proxy'),
  });
  assert.equal(rejMotionVid.status, 400);
  assert.equal((await rejMotionVid.json()).code, 'STATIC_PROXY_REQUIRED_FOR_MOTION');

  // 7. Generate Tier 1 static device proxy from Motion Photo -> strips trailing MP4 & XMP motion tags
  const genMotionProxy = await gwCtx.request(`/api/photo/${motionSha}/device-proxy?generate=1`, { headers });
  assert.equal(genMotionProxy.status, 200);
  assert.equal(genMotionProxy.headers['content-type'], 'image/jpeg');
  assert.equal(detectMotionPhotoFromBuffer(genMotionProxy.buffer).isMotionPhoto, false, 'Generated proxy must strip XMP motion tags');
  assert.equal(genMotionProxy.buffer.includes(Buffer.from('ftypmp42')), false, 'Generated proxy must strip trailing MP4 bytes');
  assert.equal(genMotionProxy.buffer[genMotionProxy.buffer.length - 2], 0xff);
  assert.equal(genMotionProxy.buffer[genMotionProxy.buffer.length - 1], 0xd9);

  // 8. Original Motion Photo on node1 remains 100% untouched bit-for-bit
  const dlOrig = await gwCtx.request(`/api/photo/${motionSha}?download=1`, { headers });
  assert.equal(dlOrig.status, 200);
  assert.deepEqual(dlOrig.buffer, motionPhotoBytes);
});

test('97. End-to-end Live Photo pairing/healing, strict Motion Photo verification, /api/check & fail-closed offline', async (t) => {
  const { resetHomeNodeHealthCache } = require('../src/services/homeNodeService');
  const { detectMotionPhotoFromBuffer } = require('../src/services/motionPhotoService');
  resetHomeNodeHealthCache();

  // 1. Strict Motion Photo verification: reject stale XMP without trailing video, accept v1/v2/heic_mpvd/samsung_sef
  const staleV2 = Buffer.from(
    '\xff\xd8\xff\xe1\x00\x90http://ns.adobe.com/xap/1.0/\0<rdf:Description Camera:MotionPhoto="1" Item:Semantic="MotionPhoto" Item:Length="24"/>\xff\xd9',
    'latin1'
  );
  assert.equal(detectMotionPhotoFromBuffer(staleV2).isMotionPhoto, false, 'Stale Camera:MotionPhoto="1" with no trailing ftyp must be rejected');

  const staleV1 = Buffer.from(
    '\xff\xd8\xff\xe1\x00\x90http://ns.adobe.com/xap/1.0/\0<rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="24"/>\xff\xd9',
    'latin1'
  );
  assert.equal(detectMotionPhotoFromBuffer(staleV1).isMotionPhoto, false, 'Stale GCamera:MicroVideo="1" with no trailing ftyp must be rejected');

  const heicMpvd = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31]),
    Buffer.from([0x00, 0x00, 0x00, 0x10, 0x6d, 0x70, 0x76, 0x64, 0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65]),
  ]);
  const heicRes = detectMotionPhotoFromBuffer(heicMpvd);
  assert.equal(heicRes.isMotionPhoto, true);
  assert.equal(heicRes.motionPhotoFormat, 'heic_mpvd');

  const samsungSef = Buffer.concat([
    Buffer.from('\xff\xd8\xff\xe0\x00\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xd9MotionPhoto_Data', 'latin1'),
    Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00, 0x69, 0x73, 0x6f, 0x6d]),
    Buffer.from('SEFT', 'ascii'),
  ]);
  const sefRes = detectMotionPhotoFromBuffer(samsungSef);
  assert.equal(sefRes.isMotionPhoto, true);
  assert.equal(sefRes.motionPhotoFormat, 'samsung_sef');

  // 2. Spin up Home Node + Gateway in fail-closed hybrid mode
  const NODE_KEY = 'e2e-motion-live-key-97';
  const nodeCtx = await startTestServer({ homeNodeApiKey: NODE_KEY, rateLimitEnabled: false });
  const nodeServer = http.createServer(nodeCtx.app);
  await new Promise((r) => nodeServer.listen(0, '127.0.0.1', r));
  const liveNodeUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const gwCtx = await startTestServer({
    userKeys: 'mc_97:mingchun',
    storageMode: 'hybrid',
    homeNodeUrl: liveNodeUrl,
    homeNodeApiKey: NODE_KEY,
    homeNodeAllowedUsers: 'mingchun',
    hybridPrimaryTarget: 'home_node',
    hybridFallbackToS3: false,
    rateLimitEnabled: false,
  });

  t.after(async () => {
    resetHomeNodeHealthCache();
    if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
    await gwCtx.cleanup();
    await nodeCtx.cleanup();
  });

  const headers = { 'X-API-Key': 'mc_97' };

  // 3. Reverse upload order (paired_video FIRST, then primary) using contentIdentifier
  const revMovBytes = Buffer.from('REV-LIVE-MOV-97-DATA');
  const revMovSha = crypto.createHash('sha256').update(revMovBytes).digest('hex');
  const revStillBytes = Buffer.from('\xff\xd8\xff\xe0\x00\x10JFIF-REV-STILL-97\xff\xd9', 'latin1');
  const revStillSha = crypto.createHash('sha256').update(revStillBytes).digest('hex');

  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'video/quicktime',
          'X-File-Name': 'IMG_REV_97.MOV',
          'X-File-Sha256': revMovSha,
          'X-Content-Identifier': 'UUID-REV-PAIR-97',
          'X-Asset-Role': 'paired_video',
        },
        body: revMovBytes,
      })
    ).status,
    200
  );
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'image/jpeg',
          'X-File-Name': 'IMG_REV_97.HEIC',
          'X-File-Sha256': revStillSha,
          'X-Content-Identifier': 'UUID-REV-PAIR-97',
          'X-Asset-Role': 'primary',
        },
        body: revStillBytes,
      })
    ).status,
    200
  );

  // 4. Incomplete Live Photo heal via /api/check (still uploaded first -> /api/check reports pairedVideoHash: null -> upload .mov -> paired!)
  const healStillBytes = Buffer.from('\xff\xd8\xff\xe0\x00\x10JFIF-HEAL-STILL-97\xff\xd9', 'latin1');
  const healStillSha = crypto.createHash('sha256').update(healStillBytes).digest('hex');
  const healMovBytes = Buffer.from('HEAL-MOV-97-DATA');
  const healMovSha = crypto.createHash('sha256').update(healMovBytes).digest('hex');

  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'image/jpeg',
          'X-File-Name': 'IMG_HEAL_97.HEIC',
          'X-File-Sha256': healStillSha,
          'X-Live-Group-Id': 'HEAL-GROUP-97',
          'X-Asset-Role': 'primary',
        },
        body: healStillBytes,
      })
    ).status,
    200
  );

  const checkBeforeHeal = await (await gwCtx.request(`/api/check/${healStillSha}`, { headers })).json();
  assert.equal(checkBeforeHeal.exists, true);
  assert.equal(checkBeforeHeal.isLivePhoto, false);
  assert.equal(checkBeforeHeal.pairedVideoHash, null);
  assert.equal(checkBeforeHeal.isTrashed, false);

  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'video/quicktime',
          'X-File-Name': 'IMG_HEAL_97.MOV',
          'X-File-Sha256': healMovSha,
          'X-Live-Group-Id': 'HEAL-GROUP-97',
          'X-Asset-Role': 'paired_video',
        },
        body: healMovBytes,
      })
    ).status,
    200
  );

  const checkAfterHeal = await (await gwCtx.request(`/api/check/${healStillSha}`, { headers })).json();
  assert.equal(checkAfterHeal.exists, true);
  assert.equal(checkAfterHeal.isLivePhoto, true);
  assert.equal(checkAfterHeal.pairedVideoHash, healMovSha);

  // 5. Upload Samsung SEF Motion Photo with Pixel-style filename & verify GET /api/photos + exact-byte download
  const mpSha = crypto.createHash('sha256').update(samsungSef).digest('hex');
  assert.equal(
    (
      await gwCtx.request('/api/upload', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'image/jpeg',
          'X-File-Name': 'PXL_20261205_123456.MP.jpg',
          'X-File-Sha256': mpSha,
        },
        body: samsungSef,
      })
    ).status,
    200
  );

  const listRes = await gwCtx.request('/api/photos', { headers });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers['cache-control'], 'no-store');
  const listBody = await listRes.json();
  // Exactly 3 items (2 Live Photo stills + 1 Motion Photo; both paired_video records excluded)
  assert.equal(listBody.photos.length, 3);
  const revItem = listBody.photos.find((p) => p.hash === revStillSha);
  const mpItem = listBody.photos.find((p) => p.hash === mpSha);
  assert.equal(revItem.mediaType, 'photo');
  assert.equal(revItem.isLivePhoto, true);
  assert.equal(revItem.pairedVideoHash, revMovSha);
  assert.equal(revItem.pairedVideoSize, revMovBytes.length);
  assert.equal(revItem.hasDeviceProxy, false);
  assert.equal(revItem.deviceProxySize, null);
  assert.equal(mpItem.mediaType, 'photo');
  assert.equal(mpItem.isMotionPhoto, true);
  assert.equal(mpItem.motionPhotoFormat, 'samsung_sef');
  assert.equal(mpItem.originalFilename, 'PXL_20261205_123456.MP.jpg');

  const dlRes = await gwCtx.request(`/api/photo/${mpSha}?download=1`, { headers });
  assert.equal(dlRes.status, 200);
  assert.equal(Number(dlRes.headers['content-length']), samsungSef.length);
  assert.match(String(dlRes.headers['content-disposition'] || ''), /PXL_20261205_123456\.MP\.jpg/);
  assert.deepEqual(dlRes.buffer, samsungSef);

  // 6. Cascading trash -> /api/check reports isTrashed: true -> restore -> permanent delete
  assert.equal(
    (
      await gwCtx.request('/api/photos/trash', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes: [revStillSha] }),
      })
    ).status,
    200
  );
  const checkTrashedStill = await (await gwCtx.request(`/api/check/${revStillSha}`, { headers })).json();
  assert.equal(checkTrashedStill.exists, false);
  assert.equal(checkTrashedStill.isTrashed, true);
  const checkTrashedMov = await (await gwCtx.request(`/api/check/${revMovSha}`, { headers })).json();
  assert.equal(checkTrashedMov.exists, false);
  assert.equal(checkTrashedMov.isTrashed, true);

  assert.equal(
    (
      await gwCtx.request('/api/photos/trash/restore', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes: [revStillSha] }),
      })
    ).status,
    200
  );
  const checkRestoredStill = await (await gwCtx.request(`/api/check/${revStillSha}`, { headers })).json();
  assert.equal(checkRestoredStill.exists, true);
  assert.equal(checkRestoredStill.isTrashed, false);

  // 7. Fail-closed 503 HOME_NODE_OFFLINE when node1 goes offline
  if (typeof nodeServer.closeAllConnections === 'function') nodeServer.closeAllConnections();
  await new Promise((r) => nodeServer.close(r));
  resetHomeNodeHealthCache();

  const offlineBytes = Buffer.from('\xff\xd8\xff\xe0OFFLINE-97\xff\xd9', 'latin1');
  const offlineSha = crypto.createHash('sha256').update(offlineBytes).digest('hex');
  const offlineRes = await gwCtx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'OFFLINE_97.jpg',
      'X-File-Sha256': offlineSha,
    },
    body: offlineBytes,
  });
  assert.equal(offlineRes.status, 503);
  assert.equal((await offlineRes.json()).code, 'HOME_NODE_OFFLINE');
});

test('98. S3 SSD Staging Buffer + Drain Worker: offline staging, Range/filename reads, HeadObject verify, crash recovery, retry-failed & 507 watermarks', async (t) => {
  const s3Objects = new Map(); // key -> { buffer, contentType, metadata }
  let s3FailWrites = true;
  let headCalls = 0;

  const mockS3 = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const parts = parsed.pathname.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));

    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (s3FailWrites) {
          res.statusCode = 503;
          res.end('Garage S3 temporarily offline');
          return;
        }
        const buf = Buffer.concat(chunks);
        const metadata = {};
        for (const [hk, hv] of Object.entries(req.headers)) {
          if (hk.toLowerCase().startsWith('x-amz-meta-')) {
            metadata[hk.toLowerCase().slice('x-amz-meta-'.length)] = String(hv);
          }
        }
        s3Objects.set(key, {
          buffer: buf,
          contentType: req.headers['content-type'] || 'application/octet-stream',
          metadata,
        });
        res.setHeader('ETag', `"${crypto.createHash('md5').update(buf).digest('hex')}"`);
        res.statusCode = 200;
        res.end();
      });
      return;
    }

    if (req.method === 'HEAD') {
      headCalls += 1;
      const obj = s3Objects.get(key);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Length', String(obj.buffer.length));
      res.setHeader('Content-Type', obj.contentType);
      for (const [mk, mv] of Object.entries(obj.metadata || {})) {
        res.setHeader(`x-amz-meta-${mk}`, mv);
      }
      res.statusCode = 200;
      res.end();
      return;
    }

    if (req.method === 'GET') {
      const obj = s3Objects.get(key);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const rangeHeader = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', obj.contentType);
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(rangeHeader));
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] !== '' ? Math.min(obj.buffer.length - 1, Number(m[2])) : obj.buffer.length - 1;
        const slice = obj.buffer.subarray(start, end + 1);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${obj.buffer.length}`);
        res.setHeader('Content-Length', String(slice.length));
        res.end(slice);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', String(obj.buffer.length));
      res.end(obj.buffer);
      return;
    }

    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  await new Promise((r) => mockS3.listen(0, '127.0.0.1', r));
  const s3Endpoint = `http://127.0.0.1:${mockS3.address().port}`;
  let mockFreeDiskBytes = 500 * 1024 * 1024;

  const ctx = await startTestServer({
    userKeys: 'buf_98:alice',
    adminKey: 'admin_98_secret',
    storageBackend: 's3',
    storageMode: 's3',
    s3Endpoint,
    s3Bucket: 'garage-photohub',
    s3Region: 'garage',
    s3AccessKeyId: 'GK_TEST',
    s3SecretAccessKey: 'SECRET_TEST',
    s3ForcePathStyle: true,
    s3SsdBufferEnabled: true,
    vpsStagingMaxBytes: 50 * 1024, // 50 KB cap for fast 507 testing
    vpsCacheMaxBytes: 50 * 1024,
    vpsMinFreeBytes: 10 * 1024 * 1024, // 10 MB reserve
    stagingDrainPollMs: 60,
    stagingDrainMaxRetries: 2,
    stagingDrainBackoffMs: [20, 20],
    ssdBufferStatfsFn: async () => ({ freeBytes: mockFreeDiskBytes }),
    rateLimitEnabled: false,
  });

  t.after(async () => {
    await ctx.cleanup();
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    await new Promise((r) => mockS3.close(r));
  });

  const headers = { 'X-API-Key': 'buf_98' };
  const adminHeaders = { 'X-API-Key': 'buf_98', 'X-Admin-Key': 'admin_98_secret' };
  const waitFor = async (predicate, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return true;
      await new Promise((r) => setTimeout(r, 30));
    }
    return false;
  };

  // 1. Upload succeeds fast into staging/ even while Garage S3 returns 503
  const photoBytes = Buffer.from('\xff\xd8\xff\xe0JFIF-STAGED-MOTION-98-BYTES-0123456789\xff\xd9', 'latin1');
  const photoSha = crypto.createHash('sha256').update(photoBytes).digest('hex');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'PXL_20261231_101010.MP.jpg',
      'X-File-Sha256': photoSha,
    },
    body: photoBytes,
  });
  assert.equal(upRes.status, 200);
  const upJson = await upRes.json();
  assert.equal(upJson.storageState, 'staged');
  assert.equal(upJson.safeToDeleteLocal, false);

  // /api/check reflects staged/syncing & safeToDeleteLocal: false
  const chkStaged = await (await ctx.request(`/api/check/${photoSha}`, { headers })).json();
  assert.equal(chkStaged.exists, true);
  assert.ok(['staged', 'syncing'].includes(chkStaged.storageState), `Expected staged or syncing, got ${chkStaged.storageState}`);
  assert.equal(chkStaged.safeToDeleteLocal, false);

  // 2. Immediate read serves exact bytes + HTTP 206 Range + originalFilename from staging/ (X-Cache: STAGING)
  const stagedFull = await ctx.request(`/api/photo/${photoSha}?download=1`, { headers });
  assert.equal(stagedFull.status, 200);
  assert.equal(stagedFull.headers['x-cache'], 'STAGING');
  assert.match(String(stagedFull.headers['content-disposition'] || ''), /PXL_20261231_101010\.MP\.jpg/);
  assert.deepEqual(stagedFull.buffer, photoBytes);

  const stagedRange = await ctx.request(`/api/photo/${photoSha}`, {
    headers: { ...headers, Range: 'bytes=0-15' },
  });
  assert.equal(stagedRange.status, 206);
  assert.equal(stagedRange.headers['x-cache'], 'STAGING');
  assert.equal(stagedRange.headers['accept-ranges'], 'bytes');
  assert.equal(stagedRange.headers['content-range'], `bytes 0-15/${photoBytes.length}`);
  assert.deepEqual(stagedRange.buffer, photoBytes.subarray(0, 16));

  // 3. Exhausted retries mark record as "failed" WITHOUT deleting staged file
  const reachedFailed = await waitFor(async () => {
    const status = await (await ctx.request('/api/storage/buffer-status', { headers: adminHeaders })).json();
    return status.failedCount >= 1;
  });
  assert.equal(reachedFailed, true, 'Staged upload should transition to failed after exhausting retries');
  const bufStatusFailed = await (await ctx.request('/api/storage/buffer-status', { headers: adminHeaders })).json();
  assert.equal(bufStatusFailed.enabled, true);
  assert.equal(bufStatusFailed.stagingFiles, 1, 'Staged file MUST NOT be deleted on failure');
  assert.ok(bufStatusFailed.lastDrainError);

  // 4. Bring Garage S3 online and trigger POST /api/storage/drain/retry-failed -> drains, verifies HeadObject, moves to cache/
  s3FailWrites = false;
  const retryRes = await ctx.request('/api/storage/drain/retry-failed', { method: 'POST', headers: adminHeaders });
  assert.equal(retryRes.status, 200);
  assert.equal((await retryRes.json()).requeued, 1);

  const reachedSynced = await waitFor(async () => {
    const chk = await (await ctx.request(`/api/check/${photoSha}`, { headers })).json();
    return chk.storageState === 'synced' && chk.safeToDeleteLocal === true;
  });
  assert.equal(reachedSynced, true, 'Drain worker must upload, HeadObject-verify, and transition to synced');
  assert.ok(headCalls >= 1, 'HeadObject verification must execute before marking synced');
  assert.equal(s3Objects.has(upJson.savedPath), true);
  assert.equal(s3Objects.get(upJson.savedPath).metadata.sha256, photoSha);

  // Reading now serves from SSD LRU cache (X-Cache: HIT, X-Storage-State: synced)
  const cacheHit = await ctx.request(`/api/photo/${photoSha}`, { headers });
  assert.equal(cacheHit.status, 200);
  assert.equal(cacheHit.headers['x-cache'], 'HIT');
  assert.equal(cacheHit.headers['x-storage-state'], 'synced');
  assert.deepEqual(cacheHit.buffer, photoBytes);

  // 5. Hard disk watermark checks -> HTTP 507 STAGING_BUFFER_FULL with zero leftover .tmp files
  const oversized = Buffer.alloc(60 * 1024, 0x42); // > 50 KB vpsStagingMaxBytes
  const overRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'TOO_BIG_STAGE.jpg' },
    body: oversized,
  });
  assert.equal(overRes.status, 507);
  assert.equal((await overRes.json()).code, 'STAGING_BUFFER_FULL');

  mockFreeDiskBytes = 5 * 1024 * 1024; // < 10 MB vpsMinFreeBytes
  const lowDiskRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'LOW_DISK.jpg' },
    body: Buffer.from('\xff\xd8\xff\xe0LOW-DISK-TEST\xff\xd9', 'latin1'),
  });
  assert.equal(lowDiskRes.status, 507);
  assert.equal((await lowDiskRes.json()).code, 'STAGING_BUFFER_FULL');

  const tmpLeftovers = await fsp.readdir(ctx.app.locals.ssdBufferService.stagingTmpDir);
  assert.equal(tmpLeftovers.length, 0, 'No leftover .tmp files should remain after 507 rejections');
  mockFreeDiskBytes = 500 * 1024 * 1024;

  // 6. Simulated crash recovery: manually leave a record in "syncing" on disk, restart app against same dataDir
  const crashBytes = Buffer.from('\xff\xd8\xff\xe0CRASH-RECOVERY-TEST-98\xff\xd9', 'latin1');
  const crashSha = crypto.createHash('sha256').update(crashBytes).digest('hex');
  const crashKey = `alice/2026/2026-12-31/${crashSha.slice(0, 8)}_CRASH_98.jpg`;
  await ctx.app.locals.ssdBufferService.writeBufferToStaging({ s3Key: crashKey, buffer: crashBytes });
  const aliceCtx = ctx.app.locals.folderContexts.get('alice');
  await aliceCtx.hashIndex.set(crashSha, {
    hash: crashSha,
    diskHash: crashSha,
    storageType: 's3',
    storageBackend: 's3',
    storageState: 'syncing', // simulated crash mid-upload
    stagingPath: crashKey,
    relativePath: crashKey,
    originalName: 'CRASH_98.jpg',
    size: crashBytes.length,
    photoDate: '2026-12-31',
    uploadedAt: new Date().toISOString(),
  });
  await ctx.app.locals.stopBackgroundWorkers(3000);
  await ctx.app.locals.flushAllIndexes({ close: true });

  const restartedApp = await createApp({
    port: 0,
    storageDir: ctx.storageDir,
    dataDir: ctx.dataDir,
    userKeys: 'buf_98:alice',
    storageBackend: 's3',
    storageMode: 's3',
    s3Endpoint,
    s3Bucket: 'garage-photohub',
    s3Region: 'garage',
    s3AccessKeyId: 'GK_TEST',
    s3SecretAccessKey: 'SECRET_TEST',
    s3ForcePathStyle: true,
    s3SsdBufferEnabled: true,
    vpsStagingMaxBytes: 50 * 1024,
    vpsCacheMaxBytes: 50 * 1024,
    vpsMinFreeBytes: 10 * 1024 * 1024,
    stagingDrainPollMs: 60,
    ssdBufferStatfsFn: async () => ({ freeBytes: mockFreeDiskBytes }),
    rateLimitEnabled: false,
  });
  try {
    const recoveredSynced = await waitFor(async () => {
      const rec = restartedApp.locals.folderContexts.get('alice').hashIndex.records.get(crashSha);
      return Boolean(rec && rec.storageState === 'synced' && s3Objects.has(crashKey));
    });
    assert.equal(recoveredSynced, true, 'Crash recovery must reset stuck syncing rows to staged and finish drain on restart');
  } finally {
    await restartedApp.locals.stopBackgroundWorkers(3000);
    await restartedApp.locals.flushAllIndexes({ close: true });
  }
});

test('99. S3 SSD LRU Read Cache: cold MISS->HIT, Range bypass, pinned device-proxy immunity, active reader lock & cascading delete', async (t) => {
  const s3Objects = new Map();

  const mockS3 = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const parts = parsed.pathname.replace(/^\/+/, '').split('/');
    const key = decodeURIComponent(parts.slice(1).join('/'));

    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const metadata = {};
        for (const [hk, hv] of Object.entries(req.headers)) {
          if (hk.toLowerCase().startsWith('x-amz-meta-')) {
            metadata[hk.toLowerCase().slice('x-amz-meta-'.length)] = String(hv);
          }
        }
        s3Objects.set(key, {
          buffer: buf,
          contentType: req.headers['content-type'] || 'application/octet-stream',
          metadata,
        });
        res.statusCode = 200;
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const obj = s3Objects.get(key);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Length', String(obj.buffer.length));
      res.setHeader('Content-Type', obj.contentType);
      for (const [mk, mv] of Object.entries(obj.metadata || {})) {
        res.setHeader(`x-amz-meta-${mk}`, mv);
      }
      res.statusCode = 200;
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const obj = s3Objects.get(key);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', obj.contentType);
      if (req.headers.range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range));
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] !== '' ? Math.min(obj.buffer.length - 1, Number(m[2])) : obj.buffer.length - 1;
        const slice = obj.buffer.subarray(start, end + 1);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${obj.buffer.length}`);
        res.setHeader('Content-Length', String(slice.length));
        res.end(slice);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', String(obj.buffer.length));
      res.end(obj.buffer);
      return;
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 405;
    res.end();
  });

  await new Promise((r) => mockS3.listen(0, '127.0.0.1', r));
  const s3Endpoint = `http://127.0.0.1:${mockS3.address().port}`;

  // Cache budget = 5000 bytes so 3 x 2200-byte originals trigger deterministic LRU eviction
  const ctx = await startTestServer({
    userKeys: 'lru_99:bob',
    adminKey: 'admin_99_secret',
    storageBackend: 's3',
    storageMode: 's3',
    s3Endpoint,
    s3Bucket: 'garage-lru',
    s3Region: 'garage',
    s3AccessKeyId: 'GK_LRU',
    s3SecretAccessKey: 'SECRET_LRU',
    s3ForcePathStyle: true,
    s3SsdBufferEnabled: true,
    vpsStagingMaxBytes: 5 * 1024 * 1024,
    vpsCacheMaxBytes: 5000,
    vpsMinFreeBytes: 1024,
    cachePinDeviceProxies: true,
    stagingDrainPollMs: 40,
    ssdBufferStatfsFn: async () => ({ freeBytes: 500 * 1024 * 1024 }),
    rateLimitEnabled: false,
  });

  t.after(async () => {
    await ctx.cleanup();
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    await new Promise((r) => mockS3.close(r));
  });

  const headers = { 'X-API-Key': 'lru_99' };
  const adminHeaders = { 'X-API-Key': 'lru_99', 'X-Admin-Key': 'admin_99_secret' };
  const ssd = ctx.app.locals.ssdBufferService;
  const waitFor = async (predicate, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };

  // Seed a cold S3 object (only in S3, not in cache/) to test cold Range bypass vs full MISS -> HIT
  const coldBytes = Buffer.concat([Buffer.from('\xff\xd8\xff\xe0', 'latin1'), Buffer.alloc(1800, 0x33), Buffer.from('\xff\xd9', 'latin1')]);
  const coldSha = crypto.createHash('sha256').update(coldBytes).digest('hex');
  const coldKey = `bob/2026/2026-12-30/${coldSha.slice(0, 8)}_COLD.jpg`;
  s3Objects.set(coldKey, { buffer: coldBytes, contentType: 'image/jpeg', metadata: { sha256: coldSha } });
  const bobIndex = ctx.app.locals.folderContexts.get('bob').hashIndex;
  await bobIndex.set(coldSha, {
    hash: coldSha,
    diskHash: coldSha,
    storageType: 's3',
    storageBackend: 's3',
    storageState: 'synced',
    relativePath: coldKey,
    originalName: 'COLD.jpg',
    size: coldBytes.length,
    photoDate: '2026-12-30',
    uploadedAt: new Date().toISOString(),
  });

  // 1. Cold Range GET passes straight through to S3 (X-Cache: MISS) and MUST NOT write a partial cache file
  const coldRange = await ctx.request(`/api/photo/${coldSha}`, {
    headers: { ...headers, Range: 'bytes=0-31' },
  });
  assert.equal(coldRange.status, 206);
  assert.equal(coldRange.headers['x-cache'], 'MISS');
  assert.deepEqual(coldRange.buffer, coldBytes.subarray(0, 32));
  assert.equal(await ssd.findCacheFile(coldKey), null, 'Range MISS must NOT write a partial cache file');

  // 2. Cold full GET populates cache/ (X-Cache: MISS -> next request X-Cache: HIT)
  const coldFull1 = await ctx.request(`/api/photo/${coldSha}`, { headers });
  assert.equal(coldFull1.status, 200);
  assert.equal(coldFull1.headers['x-cache'], 'MISS');
  assert.deepEqual(coldFull1.buffer, coldBytes);

  const cachedNow = await waitFor(async () => Boolean(await ssd.findCacheFile(coldKey)));
  assert.equal(cachedNow, true, 'Full 200 GET MISS must populate cache/');

  const coldFull2 = await ctx.request(`/api/photo/${coldSha}`, { headers });
  assert.equal(coldFull2.status, 200);
  assert.equal(coldFull2.headers['x-cache'], 'HIT');
  assert.deepEqual(coldFull2.buffer, coldBytes);

  // 3. Upload pinned device-proxy mirror for coldSha + two 2200-byte originals -> triggers LRU eviction
  const proxyBytes = Buffer.concat([Buffer.from('\xff\xd8\xff\xe0', 'latin1'), Buffer.alloc(1200, 0x55), Buffer.from('\xff\xd9', 'latin1')]);
  const putProxyRes = await ctx.request(`/api/photo/${coldSha}/device-proxy`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'COLD.jpg' },
    body: proxyBytes,
  });
  assert.equal(putProxyRes.status, 200);
  const putProxyJson = await putProxyRes.json();
  assert.equal(putProxyJson.deviceProxyStorageState, 'staged');

  const proxySynced = await waitFor(async () => {
    const rec = bobIndex.records.get(coldSha);
    return Boolean(rec && rec.deviceProxyStorageState === 'synced' && (await ssd.findCacheFile(putProxyJson.deviceProxyPath)));
  });
  assert.equal(proxySynced, true, 'Device proxy should drain to S3 and be pinned in cache/');

  // Upload Live Photo pair (primary 2200 B + paired_video 2200 B)
  const liveStillBytes = Buffer.concat([Buffer.from('\xff\xd8\xff\xe0', 'latin1'), Buffer.alloc(2200, 0x61), Buffer.from('\xff\xd9', 'latin1')]);
  const liveStillSha = crypto.createHash('sha256').update(liveStillBytes).digest('hex');
  const liveMovBytes = Buffer.alloc(2200, 0x62);
  const liveMovSha = crypto.createHash('sha256').update(liveMovBytes).digest('hex');

  // Pin active reader on coldKey BEFORE uploading liveStill + liveMov so active-reader protection is proven
  ssd.acquireReader(coldKey);
  const upStill = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'image/jpeg',
        'X-File-Name': 'LIVE_99.jpg',
        'X-File-Sha256': liveStillSha,
        'X-Live-Group-Id': 'LIVE-LRU-99',
        'X-Asset-Role': 'primary',
      },
      body: liveStillBytes,
    })
  ).json();
  const upMov = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'video/quicktime',
        'X-File-Name': 'LIVE_99.MOV',
        'X-File-Sha256': liveMovSha,
        'X-Live-Group-Id': 'LIVE-LRU-99',
        'X-Asset-Role': 'paired_video',
      },
      body: liveMovBytes,
    })
  ).json();

  const pairSynced = await waitFor(async () => {
    const r1 = bobIndex.records.get(liveStillSha);
    const r2 = bobIndex.records.get(liveMovSha);
    return Boolean(r1 && r1.storageState === 'synced' && r2 && r2.storageState === 'synced');
  });
  assert.equal(pairSynced, true);

  // While coldKey has an active reader, it MUST NOT have been evicted!
  assert.ok(await ssd.findCacheFile(coldKey), 'Active reader lock must prevent eviction of coldKey');
  assert.ok(await ssd.findCacheFile(putProxyJson.deviceProxyPath), 'Pinned .device-proxies/ entry must NEVER be evicted');

  // Release active reader on coldKey and upload one more 2200-byte original -> total unpinned exceeds 5000 B,
  // so coldKey (oldest unpinned without active reader) is evicted while pinned device proxy survives!
  ssd.releaseReader(coldKey);
  const thirdBytes = Buffer.concat([Buffer.from('\xff\xd8\xff\xe0', 'latin1'), Buffer.alloc(2200, 0x63), Buffer.from('\xff\xd9', 'latin1')]);
  const thirdSha = crypto.createHash('sha256').update(thirdBytes).digest('hex');
  await ctx.request('/api/upload', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-File-Name': 'THIRD_99.jpg', 'X-File-Sha256': thirdSha },
    body: thirdBytes,
  });
  const thirdSynced = await waitFor(async () => {
    const r3 = bobIndex.records.get(thirdSha);
    return Boolean(r3 && r3.storageState === 'synced');
  });
  assert.equal(thirdSynced, true);
  assert.equal(await ssd.findCacheFile(coldKey), null, 'Oldest unpinned original must be evicted once reader releases');
  assert.ok(await ssd.findCacheFile(putProxyJson.deviceProxyPath), 'Pinned device proxy must survive LRU eviction');

  const statusAfterEvict = await (await ctx.request('/api/storage/buffer-status', { headers: adminHeaders })).json();
  assert.ok(statusAfterEvict.pinnedProxyBytes >= proxyBytes.length);

  // 4. Permanent delete of Live Photo primary cascades to paired_video and cleans staging/, cache/, cache_entries & S3
  const delLive = await ctx.request(`/api/photo/${liveStillSha}?permanent=1`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delLive.status, 200);
  assert.equal(await ssd.findCacheFile(upStill.savedPath), null);
  assert.equal(await ssd.findCacheFile(upMov.savedPath), null);
  assert.equal(s3Objects.has(upStill.savedPath), false, 'S3 primary object must be deleted');
  assert.equal(s3Objects.has(upMov.savedPath), false, 'Cascaded S3 paired_video object must be deleted');

  // Permanent delete of coldSha also cleans pinned device-proxy from cache/ + S3
  const delCold = await ctx.request(`/api/photo/${coldSha}?permanent=1`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delCold.status, 200);
  assert.equal(await ssd.findCacheFile(putProxyJson.deviceProxyPath), null);
  assert.equal(s3Objects.has(putProxyJson.deviceProxyPath), false);
});

test('100. Static reusable storage-pool & share links, rotate reset, and batch POST /api/check (1-100 hashes)', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'owner_100:owner100,friend_a_100:frienda100,friend_b_100:friendb100,friend_c_100:friendc100',
    publicUrl: 'https://page.mingchun.us.ci',
    defaultQuotaGb: 100,
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const ownerHeaders = { 'X-API-Key': 'owner_100', 'Content-Type': 'application/json' };
  const friendAHeaders = { 'X-API-Key': 'friend_a_100', 'Content-Type': 'application/json' };
  const friendBHeaders = { 'X-API-Key': 'friend_b_100', 'Content-Type': 'application/json' };
  const friendCHeaders = { 'X-API-Key': 'friend_c_100', 'Content-Type': 'application/json' };

  // 1. Idempotent invite read/create returns the exact same static token (expiresAt: null, isReusable: true)
  const invGet1 = await (await ctx.request('/api/storage-pools/me/invite', { headers: ownerHeaders })).json();
  const invGet2 = await (await ctx.request('/api/storage-pool/invite', { headers: ownerHeaders })).json();
  const invPost = await (
    await ctx.request('/api/storage-pool/invites', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({}),
    })
  ).json();

  assert.equal(invGet1.success, true);
  assert.ok(invGet1.inviteToken && invGet1.inviteToken.length >= 24);
  assert.equal(invGet2.inviteToken, invGet1.inviteToken, 'Repeated GET must return identical static token');
  assert.equal(invPost.invite.token, invGet1.inviteToken, 'Repeated POST must not overwrite active static token');
  assert.equal(invGet1.invite.isReusable, true);
  assert.equal(invGet1.invite.expiresAt, null);
  assert.equal(invGet1.invite.maxUses, null);
  assert.equal(invGet1.invite.revokedAt, null);
  assert.equal(
    invGet1.shareUrl,
    `https://page.mingchun.us.ci/join-storage?token=${encodeURIComponent(invGet1.inviteToken)}`
  );

  // 2. Two different users join with the SAME static token; useCount increments to 2 and token stays active
  const joinA = await ctx.request(`/api/storage-pools/join/${encodeURIComponent(invGet1.inviteToken)}`, {
    method: 'POST',
    headers: friendAHeaders,
  });
  assert.equal(joinA.status, 200);
  const joinAJson = await joinA.json();
  assert.equal(joinAJson.success, true);
  assert.equal(joinAJson.joined, true);
  assert.equal(joinAJson.alreadyMember, false);

  const joinB = await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: friendBHeaders,
    body: JSON.stringify({ token: invGet1.inviteToken }),
  });
  assert.equal(joinB.status, 200);
  const joinBJson = await joinB.json();
  assert.equal(joinBJson.success, true);
  assert.equal(joinBJson.joined, true);
  assert.equal(joinBJson.alreadyMember, false);

  // 3. Re-joining as an existing member returns 200 OK with alreadyMember: true (without double-counting useCount)
  const rejoinA = await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: friendAHeaders,
    body: JSON.stringify({ token: invGet1.inviteToken }),
  });
  assert.equal(rejoinA.status, 200);
  const rejoinAJson = await rejoinA.json();
  assert.equal(rejoinAJson.success, true);
  assert.equal(rejoinAJson.alreadyMember, true);

  const poolState = await (await ctx.request('/api/storage-pool', { headers: ownerHeaders })).json();
  assert.equal(poolState.pool.members.length, 2);
  assert.equal(poolState.pool.invite.useCount, 2);
  assert.equal(poolState.pool.invite.token, invGet1.inviteToken);

  // 4. Explicit rotate invalidates old token and issues a new active static token
  const rotateRes = await ctx.request('/api/storage-pools/me/invite/rotate', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(rotateRes.status, 200);
  const rotateJson = await rotateRes.json();
  assert.equal(rotateJson.rotated, true);
  assert.ok(rotateJson.inviteToken && rotateJson.inviteToken !== invGet1.inviteToken);
  assert.equal(rotateJson.invite.isReusable, true);
  assert.equal(rotateJson.invite.expiresAt, null);

  // Old token is now rejected for friend C, while new token succeeds
  const oldJoinC = await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: friendCHeaders,
    body: JSON.stringify({ token: invGet1.inviteToken }),
  });
  assert.equal(oldJoinC.status, 400);

  const newJoinC = await ctx.request('/api/storage-pool/join', {
    method: 'POST',
    headers: friendCHeaders,
    body: JSON.stringify({ token: rotateJson.inviteToken }),
  });
  assert.equal(newJoinC.status, 200);
  assert.equal((await newJoinC.json()).joined, true);

  // 5. Persistent share links default to expiresAt: null, isReusable: true, and support /rotate
  const photo1 = Buffer.from('\xff\xd8\xff\xe0STATIC-SHARE-100-A\xff\xd9', 'latin1');
  const photo2 = Buffer.from('\xff\xd8\xff\xe0STATIC-SHARE-100-B\xff\xd9', 'latin1');
  const up1 = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'IMG_100_A.jpg' },
      body: photo1,
    })
  ).json();
  const up2 = await (
    await ctx.request('/api/upload', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'image/jpeg', 'X-File-Name': 'IMG_100_B.jpg' },
      body: photo2,
    })
  ).json();

  const shareCreate = await (
    await ctx.request('/api/shares', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ hashes: [up1.hash], title: 'Permanent Album' }),
    })
  ).json();
  assert.equal(shareCreate.success, true);
  assert.equal(shareCreate.share.expiresAt, null);
  assert.equal(shareCreate.share.isReusable, true);

  const shareRotate = await (
    await ctx.request(`/api/shares/${encodeURIComponent(shareCreate.share.token)}/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
    })
  ).json();
  assert.equal(shareRotate.success, true);
  assert.notEqual(shareRotate.share.token, shareCreate.share.token);
  assert.equal((await ctx.request(`/api/public/share/${encodeURIComponent(shareCreate.share.token)}`)).status, 404);
  assert.equal((await ctx.request(`/api/public/share/${encodeURIComponent(shareRotate.share.token)}`)).status, 200);

  // 6. Batch POST /api/check handles 1-100 hashes accurately + preserves single-hash compatibility & user isolation
  const missingHash = 'f'.repeat(64);
  const batchRes = await ctx.request('/api/check', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ hashes: [up1.hash, up2.hash, missingHash] }),
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(batchJson.success, true);
  assert.equal(batchJson.results[up1.hash].exists, true);
  assert.equal(batchJson.results[up1.hash].safeToDeleteLocal, true);
  assert.equal(batchJson.results[up1.hash].storageState, 'synced');
  assert.equal(batchJson.results[up1.hash].inTrash, false);
  assert.equal(batchJson.results[up1.hash].assetRole, 'primary');
  assert.equal(batchJson.results[up2.hash].exists, true);
  assert.equal(batchJson.results[missingHash].exists, false);

  // User isolation: friend A must NOT see owner's uploaded hashes
  const friendBatch = await (
    await ctx.request('/api/check', {
      method: 'POST',
      headers: friendAHeaders,
      body: JSON.stringify({ hashes: [up1.hash] }),
    })
  ).json();
  assert.equal(friendBatch.results[up1.hash].exists, false);

  // Rejects > 100 hashes on POST /api/check
  const tooMany = Array.from({ length: 101 }, (_, i) => String(i).padStart(64, 'a'));
  const overLimitRes = await ctx.request('/api/check', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ hashes: tooMany }),
  });
  assert.equal(overLimitRes.status, 400);

  // Backward compatibility: single-hash POST /api/check still works identically
  const singleRes = await ctx.request('/api/check', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ hash: up1.hash }),
  });
  assert.equal(singleRes.status, 200);
  const singleJson = await singleRes.json();
  assert.equal(singleJson.exists, true);
  assert.equal(singleJson.hash, up1.hash);
});

test('101. Role separation on storage health endpoints (401/403 ADMIN_REQUIRED vs 200 admin) & user-scoped my-sync-status', async (t) => {
  const s3Objects = new Map();
  let s3FailWrites = true;

  const mockS3 = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const parts = parsed.pathname.replace(/^\/+/, '').split('/');
    const key = parts.slice(1).map((p) => decodeURIComponent(p)).join('/');
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (s3FailWrites) {
          res.statusCode = 503;
          res.end('<Error><Code>ServiceUnavailable</Code></Error>');
          return;
        }
        s3Objects.set(key, {
          buffer: Buffer.concat(chunks),
          contentType: req.headers['content-type'] || 'application/octet-stream',
        });
        res.statusCode = 200;
        res.setHeader('ETag', '"etag-101"');
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const obj = s3Objects.get(key);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', String(obj.buffer.length));
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((r) => mockS3.listen(0, '127.0.0.1', r));
  const s3Endpoint = `http://127.0.0.1:${mockS3.address().port}`;

  const ctx = await startTestServer({
    userKeys: 'alice_101:alice101,bob_101:bob101',
    adminKey: 'super_admin_101',
    storageBackend: 's3',
    storageMode: 's3',
    s3Endpoint,
    s3Bucket: 'garage-role-101',
    s3Region: 'garage',
    s3AccessKeyId: 'GK_101',
    s3SecretAccessKey: 'SECRET_101',
    s3ForcePathStyle: true,
    s3SsdBufferEnabled: true,
    vpsStagingMaxBytes: 5 * 1024 * 1024,
    vpsCacheMaxBytes: 5 * 1024 * 1024,
    vpsMinFreeBytes: 1024,
    stagingDrainPollMs: 40,
    stagingDrainMaxRetries: 1,
    stagingDrainBackoffMs: [15],
    ssdBufferStatfsFn: async () => ({ freeBytes: 500 * 1024 * 1024 }),
    rateLimitEnabled: false,
  });

  t.after(async () => {
    await ctx.cleanup();
    if (typeof mockS3.closeAllConnections === 'function') mockS3.closeAllConnections();
    await new Promise((r) => mockS3.close(r));
  });

  const aliceHeaders = { 'X-API-Key': 'alice_101' };
  const bobHeaders = { 'X-API-Key': 'bob_101' };
  const adminHeaders = { 'X-API-Key': 'alice_101', 'X-Admin-Key': 'super_admin_101' };

  // 1. Unauthenticated requests -> 401
  assert.equal((await ctx.request('/api/storage/buffer-status')).status, 401);
  assert.equal((await ctx.request('/api/storage/drain/retry-failed', { method: 'POST' })).status, 401);
  assert.equal((await ctx.request('/api/storage/my-sync-status')).status, 401);

  // 2. Authenticated non-admin -> 403 ADMIN_REQUIRED on both admin infrastructure endpoints
  const nonAdminBuf = await ctx.request('/api/storage/buffer-status', { headers: aliceHeaders });
  assert.equal(nonAdminBuf.status, 403);
  const nonAdminBufJson = await nonAdminBuf.json();
  assert.equal(nonAdminBufJson.success, false);
  assert.equal(nonAdminBufJson.code, 'ADMIN_REQUIRED');

  const nonAdminRetry = await ctx.request('/api/storage/drain/retry-failed', { method: 'POST', headers: bobHeaders });
  assert.equal(nonAdminRetry.status, 403);
  const nonAdminRetryJson = await nonAdminRetry.json();
  assert.equal(nonAdminRetryJson.success, false);
  assert.equal(nonAdminRetryJson.code, 'ADMIN_REQUIRED');

  // 3. Upload a staged item as Alice while Garage S3 is down -> transitions to failed
  const aliceBytes = Buffer.from('\xff\xd8\xff\xe0ALICE-ROLE-101-BYTES\xff\xd9', 'latin1');
  const aliceSha = crypto.createHash('sha256').update(aliceBytes).digest('hex');
  const upRes = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...aliceHeaders,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'ALICE_101.jpg',
      'X-File-Sha256': aliceSha,
    },
    body: aliceBytes,
  });
  assert.equal(upRes.status, 200);

  // Wait for Alice's item to reach failed
  const deadline = Date.now() + 3000;
  let aliceSync = null;
  while (Date.now() < deadline) {
    aliceSync = await (await ctx.request('/api/storage/my-sync-status', { headers: aliceHeaders })).json();
    if (aliceSync.failedCount >= 1) break;
    await new Promise((r) => setTimeout(r, 30));
  }

  // 4. GET /api/storage/my-sync-status returns ONLY per-user counts + acceptingUploads (zero VPS infra fields)
  assert.equal(aliceSync.success, true);
  assert.equal(aliceSync.failedCount, 1);
  assert.equal(aliceSync.pendingCount, 0);
  assert.equal(aliceSync.syncingCount, 0);
  assert.equal(aliceSync.acceptingUploads, true);
  assert.deepEqual(
    Object.keys(aliceSync).sort(),
    ['acceptingUploads', 'failedCount', 'pendingCount', 'success', 'syncingCount']
  );

  // Bob's my-sync-status MUST NOT see Alice's failed upload
  const bobSync = await (await ctx.request('/api/storage/my-sync-status', { headers: bobHeaders })).json();
  assert.equal(bobSync.success, true);
  assert.equal(bobSync.pendingCount, 0);
  assert.equal(bobSync.syncingCount, 0);
  assert.equal(bobSync.failedCount, 0);
  assert.equal(bobSync.acceptingUploads, true);

  // 5. Authenticated Admin -> 200 on buffer-status (includes perUserCache array) & 200 on retry-failed
  const adminBufRes = await ctx.request('/api/storage/buffer-status', { headers: adminHeaders });
  assert.equal(adminBufRes.status, 200);
  const adminBuf = await adminBufRes.json();
  assert.equal(adminBuf.enabled, true);
  assert.equal(adminBuf.failedCount, 1);
  assert.ok(Array.isArray(adminBuf.perUserCache));

  s3FailWrites = false;
  const adminRetryRes = await ctx.request('/api/storage/drain/retry-failed', {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(adminRetryRes.status, 200);
  assert.equal((await adminRetryRes.json()).requeued, 1);

  // Wait for drain to finish -> Alice's my-sync-status returns all zeros, and perUserCache shows alice101
  const syncDeadline = Date.now() + 3000;
  let aliceDone = null;
  while (Date.now() < syncDeadline) {
    aliceDone = await (await ctx.request('/api/storage/my-sync-status', { headers: aliceHeaders })).json();
    if (aliceDone.pendingCount === 0 && aliceDone.syncingCount === 0 && aliceDone.failedCount === 0) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(aliceDone.pendingCount, 0);
  assert.equal(aliceDone.syncingCount, 0);
  assert.equal(aliceDone.failedCount, 0);

  const adminAfter = await (await ctx.request('/api/storage/buffer-status', { headers: adminHeaders })).json();
  assert.ok(
    adminAfter.perUserCache.some((u) => u.userFolder === 'alice101' && u.files >= 1 && u.totalBytes >= aliceBytes.length),
    `Expected perUserCache to include alice101, got ${JSON.stringify(adminAfter.perUserCache)}`
  );
});

test('102. GET /api/photos pagination >1300 items, totalCount accuracy, null assetRole/staged visibility, and paired_video exclusion', async (t) => {
  const ctx = await startTestServer({
    userKeys: 'reconcile_102:reconcile102',
    rateLimitEnabled: false,
  });
  t.after(() => ctx.cleanup());

  const headers = { 'X-API-Key': 'reconcile_102' };
  const idx = ctx.app.locals.folderContexts.get('reconcile102').hashIndex;

  // Seed 1,348 standalone items (including assetRole: null, standalone videos, and staged items)
  // plus 1 Live Photo pair (primary still + genuine paired_video companion) -> 1,349 visible items total!
  const TOTAL_STANDALONE = 1348;
  for (let i = 0; i < TOTAL_STANDALONE; i++) {
    const h = i.toString(16).padStart(64, '0');
    const isVid = i % 10 === 0;
    const isStaged = i === 0;
    idx.records.set(h, {
      hash: h,
      diskHash: h,
      relativePath: `reconcile102/2026/2026-12-01/ITEM_${i}.${isVid ? 'MP4' : 'JPG'}`,
      originalName: `ITEM_${i}.${isVid ? 'MP4' : 'JPG'}`,
      size: 1024 + i,
      photoDate: '2026-12-01',
      uploadedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
      storageType: isStaged ? 's3' : 'disk',
      storageBackend: isStaged ? 's3' : 'local',
      storageState: isStaged ? 'staged' : 'synced',
      assetRole: i % 3 === 0 ? null : 'primary',
    });
  }

  // Seed 1 genuine Live Photo pair (primary still + paired_video)
  const liveStillHash = 'a'.repeat(64);
  const liveMovHash = 'b'.repeat(64);
  idx.records.set(liveStillHash, {
    hash: liveStillHash,
    diskHash: liveStillHash,
    relativePath: 'reconcile102/2026/2026-12-02/IMG_LIVE.HEIC',
    originalName: 'IMG_LIVE.HEIC',
    size: 4096,
    photoDate: '2026-12-02',
    uploadedAt: '2026-12-02T12:00:00.000Z',
    storageType: 'disk',
    storageState: 'synced',
    liveGroupId: 'LIVE-102',
    assetRole: 'primary',
    isLivePhoto: true,
    pairedVideoHash: liveMovHash,
  });
  idx.records.set(liveMovHash, {
    hash: liveMovHash,
    diskHash: liveMovHash,
    relativePath: 'reconcile102/2026/2026-12-02/IMG_LIVE.MOV',
    originalName: 'IMG_LIVE.MOV',
    size: 8192,
    photoDate: '2026-12-02',
    uploadedAt: '2026-12-02T12:00:01.000Z',
    storageType: 'disk',
    storageState: 'synced',
    liveGroupId: 'LIVE-102',
    assetRole: 'paired_video',
    isLivePhoto: true,
    primaryPhotoHash: liveStillHash,
  });
  idx._markDirty();

  const expectedVisible = TOTAL_STANDALONE + 1; // 1,349 (excludes genuine paired_video)

  // Paginate across multiple pages with limit=500 and verify total, totalCount, Cache-Control: no-store, and full retrieval
  const collected = [];
  let offset = 0;
  let pages = 0;
  while (true) {
    const res = await ctx.request(`/api/photos?limit=500&offset=${offset}`, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const json = await res.json();
    assert.equal(json.total, expectedVisible);
    assert.equal(json.totalCount, expectedVisible);
    collected.push(...json.photos);
    pages++;
    offset += json.photos.length;
    if (!json.hasMore || json.photos.length === 0) break;
  }

  assert.equal(pages, 3, 'Should paginate across 3 pages (500 + 500 + 349)');
  assert.equal(collected.length, expectedVisible);
  assert.equal(
    collected.some((p) => p.hash === liveMovHash),
    false,
    'Genuine Live Photo paired_video must remain excluded from gallery grid'
  );
  assert.equal(
    collected.some((p) => p.hash === liveStillHash && p.isLivePhoto === true && p.pairedVideoHash === liveMovHash),
    true,
    'Live Photo primary still must be visible with pairedVideoHash'
  );

  // Staged item (hash = 0000...0000) must be visible with safeToDeleteLocal: false
  const stagedItem = collected.find((p) => p.hash === '0'.repeat(64));
  assert.ok(stagedItem, 'Staged item must not be hidden from GET /api/photos');
  assert.equal(stagedItem.storageState, 'staged');
  assert.equal(stagedItem.safeToDeleteLocal, false);

  // getStorageUsage().itemCount must match visible totalCount (not double-counting paired_video!)
  const usage = idx.getStorageUsage();
  assert.equal(usage.itemCount, expectedVisible);

  // Uploading a standalone image with accidental X-Asset-Role: paired_video must NOT hide it
  const imgBytes = Buffer.from('\xff\xd8\xff\xe0STANDALONE-IMAGE-102\xff\xd9', 'latin1');
  const imgSha = crypto.createHash('sha256').update(imgBytes).digest('hex');
  const imgUp = await ctx.request('/api/upload', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'image/jpeg',
      'X-File-Name': 'NOT_A_PAIRED_VIDEO.jpg',
      'X-File-Sha256': imgSha,
      'X-Live-Group-Id': 'ACCIDENTAL-GROUP-102',
      'X-Asset-Role': 'paired_video',
    },
    body: imgBytes,
  });
  assert.equal(imgUp.status, 200);
  const afterUp = await (await ctx.request('/api/photos?limit=5&offset=0', { headers })).json();
  assert.equal(afterUp.totalCount, expectedVisible + 1);
  assert.ok(afterUp.photos.some((p) => p.hash === imgSha));
});
