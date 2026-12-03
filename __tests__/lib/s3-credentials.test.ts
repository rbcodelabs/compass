import { beforeEach, describe, expect, it, vi } from "vitest"

const awsCredentialsProvider = vi.fn(() => async () => ({ accessKeyId: "x", secretAccessKey: "y" }))
vi.mock("@vercel/functions/oidc", () => ({ awsCredentialsProvider }))

const { s3CredentialsProvider } = await import("@/lib/storage/s3-credentials")

describe("s3CredentialsProvider", () => {
  beforeEach(() => awsCredentialsProvider.mockClear())

  it("assumes AWS_ROLE_ARN through Vercel OIDC on Vercel", () => {
    const provider = s3CredentialsProvider({ VERCEL: "1", AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/compass-s3" }, "us-east-1")
    expect(provider).toBeTypeOf("function")
    expect(awsCredentialsProvider).toHaveBeenCalledWith({ roleArn: "arn:aws:iam::123456789012:role/compass-s3", clientConfig: { region: "us-east-1" } })
  })

  it("uses the SDK default chain (no explicit provider) off Vercel or without a role", () => {
    expect(s3CredentialsProvider({ AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/compass-s3" })).toBeUndefined()
    expect(s3CredentialsProvider({ VERCEL: "1" })).toBeUndefined()
    expect(s3CredentialsProvider({ VERCEL: "1", AWS_ROLE_ARN: "  " })).toBeUndefined()
    expect(awsCredentialsProvider).not.toHaveBeenCalled()
  })

  it("never reads static keys", () => {
    s3CredentialsProvider({ VERCEL: "1", AWS_ROLE_ARN: "arn:aws:iam::1:role/x", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "s" })
    expect(JSON.stringify(awsCredentialsProvider.mock.calls)).not.toMatch(/AKIA/)
  })
})
