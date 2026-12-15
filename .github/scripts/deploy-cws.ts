import { readFile } from "node:fs/promises";

interface TokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

interface UploadResponse {
  id?: string;
  uploadState?: string;
  itemError?: Array<{
    error_code?: string;
    error_detail?: string;
  }>;
}

interface PublishResponse {
  status?: string[];
  statusDetail?: string[];
}

async function main() {
  const zipPath = process.argv[2];
  if (!zipPath) {
    throw new Error("Usage: bun .github/scripts/deploy-cws.ts <path-to-zip>");
  }

  const extensionId =
    process.env.CHROME_EXTENSION_ID?.trim() || "dopahpobcogpelhlepodioihbegakdmb";
  const clientId = process.env.CHROME_CLIENT_ID?.trim();
  const clientSecret = process.env.CHROME_CLIENT_SECRET?.trim();
  const refreshToken = process.env.CHROME_REFRESH_TOKEN?.trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "Missing required Chrome Web Store OAuth credentials (CHROME_CLIENT_ID, CHROME_CLIENT_SECRET, CHROME_REFRESH_TOKEN).",
    );
  }

  const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  const tokenJson = (await tokenResp.json()) as TokenResponse;
  if (!tokenResp.ok || !tokenJson.access_token) {
    throw new Error(
      `Failed to refresh Chrome Web Store OAuth token: ${tokenJson.error ?? tokenResp.status} ${tokenJson.error_description ?? ""}`,
    );
  }

  const zipBytes = await readFile(zipPath);
  const uploadResp = await fetch(
    `https://www.googleapis.com/upload/chromewebstore/v1.1/items/${extensionId}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        "x-goog-api-version": "2",
      },
      body: zipBytes,
    },
  );

  const uploadJson = (await uploadResp.json()) as UploadResponse;
  if (!uploadResp.ok || uploadJson.uploadState === "FAILURE") {
    throw new Error(
      `Chrome Web Store upload failed (${uploadResp.status}): ${JSON.stringify(uploadJson)}`,
    );
  }
  console.log("Chrome Web Store upload succeeded:", uploadJson.uploadState);

  const publishResp = await fetch(
    `https://www.googleapis.com/chromewebstore/v1.1/items/${extensionId}/publish`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        "x-goog-api-version": "2",
        "Content-Length": "0",
      },
    },
  );

  const publishJson = (await publishResp.json()) as PublishResponse;
  if (!publishResp.ok) {
    throw new Error(
      `Chrome Web Store publish failed (${publishResp.status}): ${JSON.stringify(publishJson)}`,
    );
  }
  console.log("Chrome Web Store publish response:", JSON.stringify(publishJson));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
