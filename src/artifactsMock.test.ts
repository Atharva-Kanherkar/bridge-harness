import { expect, it } from "vitest";
import { mockOgImages, mockPublishArtifact, mockPutArtifactOgImage, mockShareArtifact, resetArtifactsMock } from "./artifactsMock";

it("forgets preview images on reset", () => {
  const { artifact } = mockPublishArtifact({ pageId: "page_og" } as Parameters<typeof mockPublishArtifact>[0], "words", "Title");
  mockShareArtifact({ artifactId: artifact.id, publicLink: "viewer" });
  mockPutArtifactOgImage(artifact.id, "iVBORw0KGgo=");
  expect(mockOgImages.size).toBe(1);
  resetArtifactsMock();
  expect(mockOgImages.size).toBe(0);
});
