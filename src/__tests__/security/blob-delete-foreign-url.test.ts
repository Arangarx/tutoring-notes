/**
 * @jest-environment node
 *
 * Real deleteBlob and getBlobMetadata must refuse a foreign URL and never
 * call the Vercel del / head APIs.
 */

const mockDel = jest.fn();
const mockHead = jest.fn();

jest.mock("@vercel/blob", () => ({
  __esModule: true,
  del: (...args: unknown[]) => mockDel(...args),
  head: (...args: unknown[]) => mockHead(...args),
  getDownloadUrl: (u: string) => u,
  list: jest.fn(),
}));

import { BlobUrlRejectedError } from "@/lib/blob-url-guard";
import { deleteBlob, getBlobMetadata } from "@/lib/blob";

const FOREIGN = "https://evil.example/sessions/own/x.webm";

describe("deleteBlob and getBlobMetadata on a foreign URL", () => {
  beforeEach(() => {
    mockDel.mockReset();
    mockHead.mockReset();
    delete process.env.PLAYWRIGHT_TEST;
    delete process.env.BLOB_HARNESS_LOCAL;
  });

  it("deleteBlob throws and never calls del", async () => {
    await expect(deleteBlob(FOREIGN)).rejects.toBeInstanceOf(BlobUrlRejectedError);
    expect(mockDel).not.toHaveBeenCalled();
  });

  it("getBlobMetadata throws and never calls head", async () => {
    await expect(getBlobMetadata(FOREIGN)).rejects.toBeInstanceOf(BlobUrlRejectedError);
    expect(mockHead).not.toHaveBeenCalled();
  });
});
