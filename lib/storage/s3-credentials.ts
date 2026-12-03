import { awsCredentialsProvider } from "@vercel/functions/oidc"

/**
 * Credentials for the S3 client. Compass never reads an access key itself.
 *
 * - On Vercel with `AWS_ROLE_ARN` set, the role is assumed through Vercel's OIDC token (the same pattern as
 *   `lib/admin-dsql-pool.ts` and `lib/agent-web-search.ts`), so no long-lived key exists.
 * - Anywhere else (an ECS task role, an instance profile, `aws sso login`, a local MinIO) the SDK's default credential
 *   chain applies; this returns `undefined` and the client is built without an explicit provider.
 */
export function s3CredentialsProvider(
  env: Record<string, string | undefined> = process.env,
  region?: string,
): ReturnType<typeof awsCredentialsProvider> | undefined {
  const roleArn = env.AWS_ROLE_ARN?.trim()
  if (!roleArn || !env.VERCEL) return undefined
  return awsCredentialsProvider({ roleArn, ...(region ? { clientConfig: { region } } : {}) })
}
