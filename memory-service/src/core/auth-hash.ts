// API キーのハッシュ（SHA-256 の 16 進。Python 版の hash_api_key と同じ値）。Web Crypto は Workers と Node の両方にある。

/** API キーをハッシュにする */
export async function hashApiKey(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
