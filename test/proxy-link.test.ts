// Five repos make or open the same tokens, so each one checks itself against the same file.
import { expect, test } from "bun:test";
import { linkExpiry, type ProxyLink, sealLink } from "../src/utils/proxy-link";
import vectors from "./seal-vectors.json";

for (const { name, secret, link, sealed } of vectors.links) {
  test(`seals "${name}"`, async () => {
    // SAFETY: the file holds only routes that ProxyRoute names.
    expect(await sealLink(secret, link as ProxyLink)).toBe(sealed);
  });
}

test("steps the expiry at the same moments", () => {
  for (const { url, min, step, now, expires } of vectors.expiries) {
    expect(linkExpiry(url, min, step, now)).toBe(expires);
  }
});
