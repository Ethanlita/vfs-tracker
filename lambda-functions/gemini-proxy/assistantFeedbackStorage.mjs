/** Adapter for the assistant's dedicated, private, non-versioned feedback bucket. */
let shared;

export async function feedbackStorage() {
  const bucket = process.env.ASSISTANT_FEEDBACK_BUCKET;
  if (!bucket) throw Object.assign(new Error('assistant_feedback_unconfigured'), { code: 'assistant_feedback_unconfigured', status: 503, statusCode: 503 });
  if (shared) return shared;
  const { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } = await import('@aws-sdk/client-s3');
  const client = new S3Client({});
  const command = (Type, args) => client.send(new Type({ Bucket: bucket, ...args }));
  shared = {
    async read(key) {
      try {
        const data = await command(GetObjectCommand, { Key: key });
        return { body: Buffer.from(await data.Body.transformToByteArray()), etag: data.ETag };
      } catch (error) {
        if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NoSuchKey') return null;
        throw error;
      }
    },
    async write(key, bytes, type, etag) {
      const guard = etag ? { IfMatch: etag } : { IfNoneMatch: '*' };
      await command(PutObjectCommand, { Key: key, Body: bytes, ContentType: type, ServerSideEncryption: 'AES256', ...guard });
    },
    async remove(key) { await command(DeleteObjectCommand, { Key: key }); },
    async nextOwner(prefix, after) {
      const page = await command(ListObjectsV2Command, { Prefix: prefix, Delimiter: '/', MaxKeys: 1,
        ...(after && { StartAfter: prefix + after + '/' }) });
      return page.CommonPrefixes?.[0]?.Prefix?.slice(prefix.length, -1) || null;
    },
    async list(prefix, cursor, limit) {
      const page = await command(ListObjectsV2Command, { Prefix: prefix, ContinuationToken: cursor, MaxKeys: limit });
      return { keys: (page.Contents || []).map(row => row.Key), nextCursor: page.NextContinuationToken };
    },
  };
  return shared;
}
